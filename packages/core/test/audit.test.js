import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ProjectsRepo,
  SqliteDatabase,
  explainAuditPlan,
  fingerprintProject,
  parseSource,
  planIncrementalAudit,
  runMigrations,
} from '../dist/index.js';

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeProject() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-audit-'));
  const projectDir = path.join(base, 'audit-demo');
  mkdirSync(projectDir, { recursive: true });
  return { base, projectDir };
}

function makeDb(projectDir) {
  const db = new SqliteDatabase(':memory:');
  runMigrations(db);
  const project = new ProjectsRepo(db).insert({ slug: 'audit-demo', displayName: 'Audit Demo', path: projectDir });
  return { db, projectId: project.id };
}

test('指纹：AST 忽略注释/格式，标识符变化会改变 AST', () => {
  const a = parseSource('a.ts', '// 注释\nexport const value = 1;\n');
  const b = parseSource('a.ts', '\n\n/* 改了注释 */\nexport const value=1;\n');
  const c = parseSource('a.ts', '// 注释\nexport const other = 1;\n');
  assert.ok(a.astSha);
  assert.equal(a.astSha, b.astSha);
  assert.notEqual(a.astSha, c.astSha);

  const py = parseSource('a.py', 'def f():\n    return 1\n');
  assert.equal(py.astSha, null);
});

test('增量计划：首次全量 → 无变化全跳过 → 单模块变更只审计该模块', async () => {
  const { base, projectDir } = makeProject();
  const { db, projectId } = makeDb(projectDir);
  try {
    for (let index = 0; index < 12; index++) {
      writeFile(path.join(projectDir, `mod${index}`, `file${index}.ts`), `export const value${index} = ${index};\n`);
    }
    const first = await planIncrementalAudit({ projectDir, db, projectId });
    assert.equal(first.previousRootHash, null);
    assert.equal(first.decisions.every((decision) => decision.reason === 'new'), true);
    assert.ok(first.auditedModules.length === 12);

    const unchanged = await planIncrementalAudit({ projectDir, db, projectId });
    assert.equal(unchanged.changedFiles.length, 0);
    assert.equal(unchanged.auditedModules.length, 0);
    assert.equal(unchanged.skippedModules.length, 12);
    assert.equal(unchanged.cacheHitRate, 1);
    assert.ok(unchanged.savedPercent > 70, `saved=${unchanged.savedPercent}`);

    writeFile(path.join(projectDir, 'mod3', 'file3.ts'), 'export const value3 = 300;\n');
    const changed = await planIncrementalAudit({ projectDir, db, projectId });
    assert.deepEqual(changed.changedFiles, ['mod3/file3.ts']);
    assert.deepEqual(changed.auditedModules, ['mod3']);
    assert.equal(changed.decisions.find((decision) => decision.module === 'mod3')?.reason, 'changed');
    assert.ok(changed.savedPercent > 60);

    const explain = explainAuditPlan(changed);
    assert.match(explain, /增量审计计划/);
    assert.match(explain, /mod3/);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('变更闭包：改被依赖模块，依赖方模块也进入审计', async () => {
  const { base, projectDir } = makeProject();
  const { db, projectId } = makeDb(projectDir);
  try {
    writeFile(path.join(projectDir, 'lib', 'util.ts'), 'export const add = (a: number, b: number) => a + b;\n');
    writeFile(path.join(projectDir, 'src', 'app.ts'), "import { add } from '../lib/util';\nexport const total = add(1, 2);\n");
    writeFile(path.join(projectDir, 'other', 'x.ts'), 'export const x = 1;\n');
    await planIncrementalAudit({ projectDir, db, projectId });

    writeFile(path.join(projectDir, 'lib', 'util.ts'), 'export const add = (a: number, b: number) => a + b + 1;\n');
    const plan = await planIncrementalAudit({ projectDir, db, projectId });
    assert.deepEqual(plan.changedFiles, ['lib/util.ts']);
    assert.ok(plan.auditedModules.includes('lib'));
    assert.ok(plan.auditedModules.includes('src'), '依赖方 src 应被纳入闭包');
    assert.equal(plan.decisions.find((decision) => decision.module === 'src')?.reason, 'dependent');
    assert.equal(plan.decisions.find((decision) => decision.module === 'other')?.reason, 'cached');
    assert.ok(plan.closure.some((edge) => edge.module === 'src'));
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('30 轮模拟审计：变更模块 0 漏报、累计 token 省 ≥80%', async () => {
  const { base, projectDir } = makeProject();
  const { db, projectId } = makeDb(projectDir);
  try {
    const moduleCount = 20;
    for (let index = 0; index < moduleCount; index++) {
      writeFile(path.join(projectDir, `mod${index}`, `file${index}.ts`), `export const base${index} = ${index};\n`);
    }
    const first = await planIncrementalAudit({ projectDir, db, projectId });
    assert.equal(first.savedPercent, 0);

    let fullTokens = 0;
    let incrementalTokens = 0;
    let audits = 0;
    const missed = [];
    for (let round = 0; round < 30; round++) {
      const target = round % moduleCount;
      writeFile(
        path.join(projectDir, `mod${target}`, `file${target}.ts`),
        `export const base${target} = ${target};\nexport const round${round} = ${round};\n`,
      );
      const plan = await planIncrementalAudit({ projectDir, db, projectId });
      const expectedModule = `mod${target}`;
      if (!plan.auditedModules.includes(expectedModule)) missed.push({ round, expectedModule });
      assert.equal(plan.changedFiles.length, 1);
      assert.equal(plan.decisions.find((decision) => decision.module === expectedModule)?.reason, 'changed');
      assert.ok(plan.savedPercent >= 80, `round ${round} saved=${plan.savedPercent.toFixed(1)}`);
      fullTokens += plan.estimatedFullTokens;
      incrementalTokens += plan.estimatedIncrementalTokens;
      audits++;
    }
    const saved = (1 - incrementalTokens / fullTokens) * 100;
    assert.deepEqual(missed, []);
    assert.ok(saved >= 80, `30 轮累计省 token=${saved.toFixed(1)}%`);
    assert.equal(audits, 30);
    assert.ok(fullTokens > 0);
    assert.ok(incrementalTokens < fullTokens);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('Merkle 根：文件内容变化会改变模块/根指纹，注释变化只改变 raw', async () => {
  const { base, projectDir } = makeProject();
  try {
    writeFile(path.join(projectDir, 'src', 'a.ts'), '// c1\nexport const a = 1;\n');
    const first = await fingerprintProject({ projectDir });
    writeFile(path.join(projectDir, 'src', 'a.ts'), '// c2\nexport const a = 1;\n');
    const formatted = await fingerprintProject({ projectDir });
    assert.notEqual(first.rootHash, formatted.rootHash);
    assert.notEqual(first.files['src/a.ts'].rawSha, formatted.files['src/a.ts'].rawSha);
    assert.equal(first.files['src/a.ts'].astSha, formatted.files['src/a.ts'].astSha);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
