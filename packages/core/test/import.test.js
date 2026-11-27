import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildImportPlan,
  executeImportPlan,
  initHub,
  initProjectPassport,
  loadLastScan,
  openHub,
  scanProjects,
  undoImport,
  verifyPassport,
} from '../dist/index.js';

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeBase() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-import-'));
  const appData = path.join(base, 'appdata');
  const empty = path.join(base, 'empty-agent-homes');
  mkdirSync(appData, { recursive: true });
  mkdirSync(empty, { recursive: true });
  const env = {
    ...process.env,
    USERPROFILE: path.join(base, 'home'),
    APPDATA: appData,
    CODEX_HOME: path.join(empty, 'codex'),
    DSH_HOME: path.join(empty, 'dsh'),
    CLAUDE_CONFIG_DIR: path.join(empty, 'claude'),
  };
  delete env.AIHUB_HOME;
  return { base, env, projectsRoot: path.join(base, 'projects') };
}

function makeProject(projectsRoot, folder, files) {
  const dir = path.join(projectsRoot, folder);
  for (const [name, content] of Object.entries(files)) writeFile(path.join(dir, name), content);
  return dir;
}

async function scanFixture(hub, env, projectsRoot) {
  return scanProjects({
    db: hub.db,
    hubRoot: hub.root,
    hubProjectsDir: hub.paths.projectsDir,
    env,
    roots: [projectsRoot],
    includeDirectories: true,
    detectRemotes: false,
    allowTempPaths: true,
  });
}

test('导入：干跑计划 → 原地登记 → 验证 → 撤销', async () => {
  const { base, env, projectsRoot } = makeBase();
  const hubRoot = path.join(base, 'hub');
  try {
    makeProject(projectsRoot, 'alpha-app', {
      'package.json': JSON.stringify({ name: 'alpha-app', scripts: { test: 'vitest run' } }),
      'README.md': '# alpha-app\n',
      'src/index.ts': 'export const a = 1;\n',
      'tests/a.test.ts': 'test("a", () => {});\n',
    });
    await initHub({ root: hubRoot, env });
    const hub = await openHub({ root: hubRoot });
    try {
      const report = await scanFixture(hub, env, projectsRoot);
      assert.ok(report.candidates.length >= 1);
      const plan = buildImportPlan({ report, hubRoot, hubProjectsDir: hub.paths.projectsDir, existingProjects: [] });
      assert.equal(plan.summary.import, 1);
      assert.equal(plan.items[0].mode, 'in-place');
      assert.ok(plan.items[0].willCreate.length > 0);

      // 未确认时拒绝执行
      await assert.rejects(
        () => executeImportPlan({ plan, report, hubRoot, paths: hub.paths, db: hub.db, confirm: false }),
        (error) => error.code === 'E_PERMISSION',
      );

      const result = await executeImportPlan({ plan, report, hubRoot, paths: hub.paths, db: hub.db, confirm: true });
      assert.equal(result.items.filter((item) => item.status === 'imported').length, 1);
      const item = result.items[0];
      assert.equal(item.slug, 'alpha-app');
      assert.ok(item.undoToken);

      const project = hub.projects.getBySlug('alpha-app');
      assert.ok(project);
      assert.equal(project.importMode, 'in-place');
      assert.ok(existsSync(path.join(project.path, '.aihub', 'PROJECT.md')));
      const verify = await verifyPassport(project.path, { slug: 'alpha-app' });
      assert.equal(verify.ok, true, JSON.stringify(verify.checks));

      // 记录已写入 DB（审计 run + findings）
      assert.equal(hub.db.get('SELECT COUNT(*) AS c FROM audit_runs').c, 1);

      const undo = await undoImport({ token: item.undoToken, paths: hub.paths, hubRoot, db: hub.db });
      assert.equal(undo.ok, true);
      assert.equal(existsSync(path.join(project.path, '.aihub')), false);
      assert.equal(hub.projects.getBySlug('alpha-app'), null);
    } finally {
      hub.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('导入：移入中枢有备份，撤销可还原原路径', async () => {
  const { base, env, projectsRoot } = makeBase();
  const hubRoot = path.join(base, 'hub');
  try {
    const original = makeProject(projectsRoot, 'beta-tool', {
      'pyproject.toml': '[project]\nname = "beta-tool"\n',
      'main.py': 'print("hi")\n',
    });
    await initHub({ root: hubRoot, env });
    const hub = await openHub({ root: hubRoot });
    try {
      const report = await scanFixture(hub, env, projectsRoot);
      const candidate = report.candidates.find((item) => item.path === original);
      assert.ok(candidate);
      const plan = buildImportPlan({
        report,
        hubRoot,
        hubProjectsDir: hub.paths.projectsDir,
        existingProjects: [],
        modeOverrides: { [candidate.id]: 'moved' },
      });
      assert.equal(plan.items[0].mode, 'moved');
      const result = await executeImportPlan({ plan, report, hubRoot, paths: hub.paths, db: hub.db, confirm: true });
      const item = result.items[0];
      assert.equal(item.status, 'imported', item.error ?? '');
      assert.equal(item.mode, 'moved');
      assert.equal(existsSync(original), false, '原目录应已被移走');
      const dest = path.join(hub.paths.projectsDir, 'beta-tool');
      assert.equal(item.projectPath, dest);
      assert.ok(existsSync(path.join(dest, '.aihub', 'PROJECT.md')));
      assert.ok(item.backupPath && existsSync(item.backupPath), '应生成完整备份');

      const undo = await undoImport({ token: item.undoToken, paths: hub.paths, hubRoot, db: hub.db });
      assert.equal(undo.ok, true);
      assert.equal(existsSync(original), true, '撤销后应还原原目录');
      assert.equal(existsSync(dest), false, '中枢目录应被移除');
      assert.equal(hub.projects.getBySlug('beta-tool'), null);
    } finally {
      hub.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('导入：链接模式建立 junction，撤销后链接消失', async () => {
  const { base, env, projectsRoot } = makeBase();
  const hubRoot = path.join(base, 'hub');
  try {
    const original = makeProject(projectsRoot, 'gamma-cli', {
      'package.json': JSON.stringify({ name: 'gamma-cli' }),
      'README.md': '# gamma\n',
    });
    await initHub({ root: hubRoot, env });
    const hub = await openHub({ root: hubRoot });
    try {
      const report = await scanFixture(hub, env, projectsRoot);
      const candidate = report.candidates.find((item) => item.path === original);
      assert.ok(candidate);
      const plan = buildImportPlan({
        report,
        hubRoot,
        hubProjectsDir: hub.paths.projectsDir,
        existingProjects: [],
        modeOverrides: { [candidate.id]: 'linked' },
      });
      const result = await executeImportPlan({ plan, report, hubRoot, paths: hub.paths, db: hub.db, confirm: true });
      const item = result.items[0];
      assert.equal(item.status, 'imported', item.error ?? '');
      assert.equal(item.mode, 'linked');
      assert.equal(item.projectPath, original);
      const project = hub.projects.getBySlug('gamma-cli');
      assert.ok(project?.linkPath);
      assert.equal(project.path, original);

      const undo = await undoImport({ token: item.undoToken, paths: hub.paths, hubRoot, db: hub.db });
      assert.equal(undo.ok, true);
      assert.equal(existsSync(project.linkPath), false);
      assert.equal(existsSync(path.join(original, '.aihub')), false);
      assert.equal(hub.projects.getBySlug('gamma-cli'), null);
    } finally {
      hub.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('import 计划：同名冲突默认不导入，--mode 可强制', async () => {
  const { base, env, projectsRoot } = makeBase();
  const hubRoot = path.join(base, 'hub');
  try {
    makeProject(projectsRoot, 'dup-app', { 'package.json': '{"name":"dup"}' });
    makeProject(path.join(projectsRoot, 'nested'), 'dup-app', { 'package.json': '{"name":"dup"}' });
    await initHub({ root: hubRoot, env });
    const hub = await openHub({ root: hubRoot });
    try {
      const report = await scanFixture(hub, env, projectsRoot);
      const plan = buildImportPlan({ report, hubRoot, hubProjectsDir: hub.paths.projectsDir, existingProjects: [] });
      const conflicts = plan.items.filter((item) => item.action === 'conflict');
      assert.ok(conflicts.length >= 1, '同名应标记冲突');

      const forced = buildImportPlan({
        report,
        hubRoot,
        hubProjectsDir: hub.paths.projectsDir,
        existingProjects: [],
        modeOverrides: Object.fromEntries(report.candidates.map((candidate) => [candidate.id, 'in-place'])),
      });
      assert.equal(forced.summary.import, 2);
      const slugs = forced.items.filter((item) => item.action === 'import').map((item) => item.slug);
      assert.equal(new Set(slugs).size, 2, `slug 应自动去重：${slugs.join(',')}`);
    } finally {
      hub.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void initProjectPassport;
void loadLastScan;
void readFileSync;

test('连续导入两个含相同 L0 发现的项目不会主键冲突（回归）', async () => {
  const { base, env, projectsRoot } = makeBase();
  const hubRoot = path.join(base, 'hub');
  try {
    // 两个项目结构几乎一致（都没有 README/License/测试），L0 会产出相同规则的发现
    makeProject(projectsRoot, 'first-app', { 'package.json': JSON.stringify({ name: 'first-app' }), 'src/main.js': 'console.log(1);\n' });
    makeProject(projectsRoot, 'second-app', { 'package.json': JSON.stringify({ name: 'second-app' }), 'src/main.js': 'console.log(2);\n' });
    await initHub({ root: hubRoot, env });
    const hub = await openHub({ root: hubRoot });
    try {
      const report = await scanFixture(hub, env, projectsRoot);
      assert.equal(report.candidates.length, 2);
      const plan = buildImportPlan({ report, hubRoot, hubProjectsDir: hub.paths.projectsDir, existingProjects: [] });
      const result = await executeImportPlan({ plan, report, hubRoot, paths: hub.paths, db: hub.db, confirm: true });
      const imported = result.items.filter((item) => item.status === 'imported');
      assert.equal(imported.length, 2, JSON.stringify(result.items));
      assert.equal(hub.projects.count(), 2);
      assert.equal(hub.db.get('SELECT COUNT(*) AS c FROM audit_runs').c, 2);
      const findings = hub.db.get('SELECT COUNT(*) AS c FROM findings').c;
      assert.ok(findings >= 4, `两个项目的 findings 都应入库，实际 ${findings}`);
      // 每个项目都有 passport
      for (const item of imported) {
        assert.ok(existsSync(path.join(item.projectPath, '.aihub', 'PROJECT.md')));
        const verify = await verifyPassport(item.projectPath, { slug: item.slug });
        assert.equal(verify.ok, true, JSON.stringify(verify.checks));
      }
    } finally {
      hub.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});