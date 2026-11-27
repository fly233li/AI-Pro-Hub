import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const CLI_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function makeEnv(base) {
  const appData = path.join(base, 'appdata');
  mkdirSync(appData, { recursive: true });
  const empty = path.join(base, 'empty');
  mkdirSync(empty, { recursive: true });
  const env = {
    ...process.env,
    USERPROFILE: path.join(base, 'home'),
    APPDATA: appData,
    CODEX_HOME: path.join(empty, 'codex'),
    DSH_HOME: path.join(empty, 'dsh'),
    CLAUDE_CONFIG_DIR: path.join(empty, 'claude'),
    NO_COLOR: '1',
  };
  delete env.AIHUB_HOME;
  return env;
}

function makeFixture() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-cli-m5-'));
  const projectDir = path.join(base, 'cli-m5-demo');
  writeFile(path.join(projectDir, 'README.md'), '# cli-m5-demo\n');
  writeFile(path.join(projectDir, 'src', 'index.js'), 'console.log(1);\n');
  writeFile(path.join(projectDir, 'src', 'feature.ts'), 'export const feature = 1;\n');
  writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'cli-m5-demo', scripts: { test: 'node --version' } }, null, 2));
  assert.equal(git(['init', '-b', 'main'], projectDir).status, 0);
  assert.equal(git(['config', 'user.name', 'test'], projectDir).status, 0);
  assert.equal(git(['config', 'user.email', 'test@example.com'], projectDir).status, 0);
  assert.equal(git(['add', '-A'], projectDir).status, 0);
  assert.equal(git(['commit', '-m', 'init'], projectDir).status, 0);
  return { base, projectDir, env: makeEnv(base), hubRoot: path.join(base, 'hub') };
}

function runCli(args, env, cwd) {
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...args], { encoding: 'utf8', env, cwd });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseJson(text) {
  return JSON.parse(text.trim());
}

test('CLI M5：增量审计计划 → L0 → 变更检测 → L1 包 → 规则编译/复检/导出', () => {
  const fixture = makeFixture();
  const { base, projectDir, env, hubRoot } = fixture;
  try {
    assert.equal(runCli(['init', '--json', '--root', hubRoot], env).code, 0);
    const scan = runCli(['scan', '--json', '--root', hubRoot, '--roots', base, '--no-remotes'], env);
    assert.equal(scan.code, 0, scan.stderr);
    const candidate = parseJson(scan.stdout).candidates.find((item) => item.path.toLowerCase().endsWith('cli-m5-demo'));
    assert.ok(candidate);
    assert.equal(runCli(['import', '--yes', '--json', '--root', hubRoot, '--select', candidate.id], env).code, 0);

    const plan1 = runCli(['audit', 'plan', '--json'], env, projectDir);
    assert.equal(plan1.code, 0, plan1.stderr);
    const first = parseJson(plan1.stdout);
    assert.equal(first.previousRootHash, null);
    assert.equal(first.savedPercent, 0);

    const runL0 = runCli(['audit', 'run', '--json'], env, projectDir);
    assert.equal(runL0.code, 0, runL0.stderr);
    const l0 = parseJson(runL0.stdout);
    assert.equal(l0.level, 'L0');
    assert.ok(l0.lifecycle.newCount >= 0);

    const plan2 = runCli(['audit', 'plan', '--json'], env, projectDir);
    assert.equal(plan2.code, 0, plan2.stderr);
    const second = parseJson(plan2.stdout);
    assert.equal(second.changedFiles.length, 0);
    assert.ok(second.skippedModules.length > 0);

    writeFile(path.join(projectDir, 'src', 'feature.ts'), '// TODO: 补测试\nexport const feature = 2;\n');
    const plan3 = runCli(['audit', 'plan', '--json'], env, projectDir);
    const changed = parseJson(plan3.stdout);
    assert.ok(changed.changedFiles.includes('src/feature.ts'));

    const l1 = runCli(['audit', 'run', '--level', 'L1', '--json'], env, projectDir);
    assert.equal(l1.code, 0, l1.stderr);
    const pack = parseJson(l1.stdout);
    assert.equal(pack.level, 'L1');
    assert.ok(pack.tokens > 0);
    assert.match(pack.markdown, /L1 增量审计包/);

    const compile = runCli(
      [
        'audit', 'rules', 'compile', '--json',
        '--rule', 'todo-comment',
        '--severity', 'P2',
        '--message', 'TODO 注释',
        '--pattern', '\\bTODO\\b',
        '--file-glob', '**/*.ts',
      ],
      env,
      projectDir,
    );
    assert.equal(compile.code, 0, compile.stderr);
    const rule = parseJson(compile.stdout).rule;
    assert.match(rule.id, /^R-/);

    const rulesRun = runCli(['audit', 'run', '--level', 'rules', '--json'], env, projectDir);
    assert.equal(rulesRun.code, 0, rulesRun.stderr);
    const hits = parseJson(rulesRun.stdout);
    assert.ok(hits.findings.length >= 1, JSON.stringify(hits));
    assert.equal(hits.findings[0].file, 'src/feature.ts');

    const list = runCli(['audit', 'rules', 'list', '--json'], env, projectDir);
    assert.equal(parseJson(list.stdout).length, 1);

    const exported = runCli(['audit', 'rules', 'export', rule.id, '--format', 'eslint', '--json'], env, projectDir);
    assert.equal(exported.code, 0, exported.stderr);
    assert.match(parseJson(exported.stdout).content, /aihub\/R-/);

    const disabled = runCli(['audit', 'rules', 'disable', rule.id, '--json'], env, projectDir);
    assert.equal(disabled.code, 0, disabled.stderr);
    const afterDisable = runCli(['audit', 'rules', 'list', '--json'], env, projectDir);
    assert.equal(parseJson(afterDisable.stdout)[0].enabled, 0);

    const findings = runCli(['audit', 'findings', 'list', '--json'], env, projectDir);
    assert.equal(findings.code, 0, findings.stderr);
    assert.ok(Array.isArray(parseJson(findings.stdout)));

    const modules = runCli(['audit', 'modules', '--json'], env, projectDir);
    assert.equal(modules.code, 0, modules.stderr);
    assert.ok(Array.isArray(parseJson(modules.stdout)));

    const explain = runCli(['audit', 'explain'], env, projectDir);
    assert.equal(explain.code, 0, explain.stderr);
    assert.match(explain.stdout, /增量审计计划/);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});
