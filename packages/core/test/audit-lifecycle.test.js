import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ProjectsRepo,
  SqliteDatabase,
  buildL1AuditPack,
  compileRuleFromFinding,
  exportRule,
  findingFingerprint,
  listAuditModuleStates,
  listRuleRows,
  loadCompiledRules,
  persistRule,
  planIncrementalAudit,
  recordAuditModules,
  runCompiledRules,
  runMigrations,
  saveBaselineToDb,
  setRuleEnabled,
  syncFindingsToDb,
} from '../dist/index.js';

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeDb(projectDir) {
  const db = new SqliteDatabase(':memory:');
  runMigrations(db);
  const project = new ProjectsRepo(db).insert({ slug: 'audit-demo', displayName: 'Audit Demo', path: projectDir });
  return { db, projectId: project.id };
}

function makeProject() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-lifecycle-'));
  const projectDir = path.join(base, 'project');
  mkdirSync(projectDir, { recursive: true });
  return { base, projectDir };
}

test('finding 生命周期：新增 → 持续 → 消失 resolved → 回归 reopened', () => {
  const { base, projectDir } = makeProject();
  const { db, projectId } = makeDb(projectDir);
  try {
    const baseFindings = {
      ruleId: 'todo-comment',
      severity: 'P2',
      file: 'src/a.ts',
      message: '发现 TODO 注释',
    };
    const run1 = syncFindingsToDb(db, projectId, 'run1', [baseFindings]);
    assert.equal(run1.newCount, 1);
    const run2 = syncFindingsToDb(db, projectId, 'run2', [baseFindings]);
    assert.equal(run2.newCount, 0);
    assert.equal(run2.unchangedCount, 1);
    const rowAfterRun2 = db.get('SELECT * FROM findings WHERE project_id = ?', [projectId]);
    assert.equal(rowAfterRun2.status, 'open');
    assert.equal(rowAfterRun2.occurrences, 2);

    const run3 = syncFindingsToDb(db, projectId, 'run3', []);
    assert.equal(run3.resolvedCount, 1);
    const resolved = db.get('SELECT * FROM findings WHERE project_id = ?', [projectId]);
    assert.equal(resolved.status, 'resolved');
    assert.ok(resolved.resolved_at);

    const run4 = syncFindingsToDb(db, projectId, 'run4', [baseFindings]);
    assert.equal(run4.reopenedCount, 1);
    const reopened = db.get('SELECT * FROM findings WHERE project_id = ?', [projectId]);
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.reopened_count, 1);

    // 已 waived 的不再被重新打开
    db.run("UPDATE findings SET status = 'waived' WHERE project_id = ?", [projectId]);
    const run5 = syncFindingsToDb(db, projectId, 'run5', [baseFindings]);
    const waived = db.get('SELECT * FROM findings WHERE project_id = ?', [projectId]);
    assert.equal(waived.status, 'waived');
    assert.equal(waived.occurrences, 4);
    assert.equal(run5.reopenedCount, 0);

    // 行号变化不影响稳定指纹
    const a = findingFingerprint({ ruleId: 'r', file: 'x.ts', message: '第 12 行有问题' });
    const b = findingFingerprint({ ruleId: 'r', file: 'x.ts', message: '第 88 行有问题' });
    assert.equal(a, b);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('L0 基线落库：第二轮缺失的发现变 resolved，audit_runs 记录生命周期计数', () => {
  const { base, projectDir } = makeProject();
  const { db, projectId } = makeDb(projectDir);
  try {
    const baseline = {
      schema: 1,
      runId: 'L0-run1',
      generatedAt: '2026-01-01T00:00:00Z',
      slug: 'audit-demo',
      path: projectDir,
      tree: null,
      findings: [
        { id: 'a', ruleId: 'secret', severity: 'P0', title: '密钥', file: 'src/a.ts', message: '明文密钥', evidence: 'AKIA***' },
        { id: 'b', ruleId: 'todo', severity: 'P2', title: 'TODO', file: 'src/b.ts', message: 'TODO 注释', evidence: null },
      ],
      summary: { P0: 1, P1: 0, P2: 1, P3: 0, total: 2 },
      stats: { filesScanned: 2, bytes: 100, truncated: false },
    };
    const first = saveBaselineToDb(db, projectId, baseline);
    assert.equal(first.inserted, 2);
    assert.equal(first.lifecycle.newCount, 2);

    const second = saveBaselineToDb(db, projectId, {
      ...baseline,
      runId: 'L0-run2',
      findings: [baseline.findings[0]],
      summary: { P0: 1, P1: 0, P2: 0, P3: 0, total: 1 },
    });
    assert.equal(second.lifecycle.resolvedCount, 1);
    const openCount = db.get("SELECT COUNT(*) AS c FROM findings WHERE project_id = ? AND status = 'open'", [projectId]);
    assert.equal(openCount.c, 1);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('规则编译：TODO 规则持久化、复检、导出 ESLint/Semgrep/Ruff', async () => {
  const { base, projectDir } = makeProject();
  const { db, projectId } = makeDb(projectDir);
  try {
    writeFile(path.join(projectDir, 'src', 'a.ts'), 'export const a = 1;\n// TODO: 提取函数\nexport const b = 2;\n');
    writeFile(path.join(projectDir, 'src', 'b.ts'), 'export const c = 3;\n');
    const compiled = compileRuleFromFinding({
      ruleId: 'todo-comment',
      severity: 'P2',
      message: '发现 TODO 注释',
      file: 'src/a.ts',
    });
    assert.equal(compiled.ok, true, JSON.stringify(compiled));
    if (!compiled.ok) return;
    const rule = compiled.rule;
    assert.match(rule.id, /^R-/);
    assert.match(rule.pattern, /TODO/);

    await persistRule(projectDir, db, projectId, rule);
    const rows = listRuleRows(db, projectId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, 'todo-comment');

    const loaded = await loadCompiledRules(projectDir, db, projectId);
    assert.equal(loaded.length, 1);
    const hits = await runCompiledRules(projectDir, loaded, { files: ['src/a.ts', 'src/b.ts'] });
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /TODO/);
    assert.equal(hits[0].file, 'src/a.ts');

    const eslint = exportRule(rule, 'eslint');
    const semgrep = exportRule(rule, 'semgrep');
    const ruff = exportRule(rule, 'ruff');
    assert.match(eslint, /aihub\/R-/);
    assert.match(semgrep, /pattern-regex/);
    assert.match(ruff, /PATTERN = re\.compile/);

    assert.equal(setRuleEnabled(db, rule.id, false), true);
    assert.equal((await loadCompiledRules(projectDir, db, projectId)).length, 0);

    const invalid = compileRuleFromFinding({
      ruleId: 'x',
      severity: 'P2',
      message: 'x',
      pattern: '(',
    });
    assert.equal(invalid.ok, false);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('L1 审计包：预算内只装变更模块、规则预检不重复、输出格式明确', async () => {
  const { base, projectDir } = makeProject();
  const { db, projectId } = makeDb(projectDir);
  try {
    for (const module of ['a', 'b', 'c', 'd']) {
      writeFile(path.join(projectDir, module, 'index.ts'), `export const ${module} = '${module}';\n`);
    }
    writeFile(path.join(projectDir, 'a', 'index.ts'), "// TODO: 补测试\nexport const a = 'a';\n");
    await planIncrementalAudit({ projectDir, db, projectId });
    writeFile(path.join(projectDir, 'a', 'index.ts'), "// TODO: 补测试\nexport const a = 'a2';\n");
    const plan = await planIncrementalAudit({ projectDir, db, projectId });
    assert.deepEqual(plan.auditedModules, ['a']);

    const compiled = compileRuleFromFinding({ ruleId: 'todo', severity: 'P2', message: 'TODO 注释', pattern: '\\bTODO\\b', fileGlob: '**/*.ts' });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const pack = await buildL1AuditPack({
      projectDir,
      db,
      projectId,
      plan,
      budget: 900,
      rules: [compiled.rule],
    });
    assert.match(pack.markdown, /L1 增量审计包/);
    assert.match(pack.markdown, /模块 `a`/);
    assert.match(pack.markdown, /确定性规则预检/);
    assert.match(pack.markdown, /输出格式/);
    assert.ok(pack.tokens <= 1200, `tokens=${pack.tokens}`);
    assert.ok(pack.includedModules.includes('a'));
    assert.equal(pack.precheckFindings.length, 1);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('审计模块状态：记录覆盖模块并可查询', async () => {
  const { base, projectDir } = makeProject();
  const { db, projectId } = makeDb(projectDir);
  try {
    writeFile(path.join(projectDir, 'm1', 'x.ts'), 'export const x = 1;\n');
    writeFile(path.join(projectDir, 'm2', 'y.ts'), 'export const y = 1;\n');
    const plan = await planIncrementalAudit({ projectDir, db, projectId });
    recordAuditModules(db, projectId, plan, 'run-1');
    const states = listAuditModuleStates(db, projectId);
    assert.equal(states.length, 2);
    assert.ok(states.every((state) => state.lastTreeHash === plan.rootHash));
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});
