import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cliEntry = fileURLToPath(new URL('../dist/index.js', import.meta.url));

function makeTemp() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-cli-'));
  const appData = path.join(base, 'appdata');
  mkdirSync(appData, { recursive: true });
  const env = { ...process.env, APPDATA: appData, NO_COLOR: '1' };
  delete env.AIHUB_HOME;
  return { base, env };
}

function runCli(args, env) {
  const result = spawnSync(process.execPath, [cliEntry, ...args], { encoding: 'utf8', env });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseJson(text) {
  return JSON.parse(text.trim());
}

test('doctor --json：未初始化也返回结构化报告且退出码 0', () => {
  const { base, env } = makeTemp();
  try {
    const run = runCli(['doctor', '--json', '--root', path.join(base, 'hub')], env);
    assert.equal(run.code, 0, run.stderr);
    const report = parseJson(run.stdout);
    assert.equal(report.app, 'AI-Pro Hub');
    assert.ok(Array.isArray(report.checks) && report.checks.length >= 8);
    assert.equal(report.hub.initialized, false);
    assert.equal(report.healthy, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('init → doctor → project list 全链路（--json 契约）', () => {
  const { base, env } = makeTemp();
  const hubRoot = path.join(base, 'hub');
  try {
    const init = runCli(['init', '--json', '--root', hubRoot], env);
    assert.equal(init.code, 0, init.stderr);
    const initPayload = parseJson(init.stdout);
    assert.equal(initPayload.ok, true);
    assert.equal(initPayload.created, true);
    assert.equal(initPayload.schemaVersion, 3);

    const initAgain = runCli(['init', '--json', '--root', hubRoot], env);
    assert.equal(initAgain.code, 0);
    assert.equal(parseJson(initAgain.stdout).created, false);

    const doctor = runCli(['doctor', '--json', '--root', hubRoot], env);
    assert.equal(doctor.code, 0, doctor.stderr);
    const report = parseJson(doctor.stdout);
    assert.equal(report.hub.initialized, true);
    assert.equal(report.hub.dbSchemaVersion, 3);
    assert.equal(report.summary.fail, 0);

    const projects = runCli(['project', 'list', '--json', '--root', hubRoot], env);
    assert.equal(projects.code, 0, projects.stderr);
    assert.deepEqual(parseJson(projects.stdout), { ok: true, projects: [] });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('错误路径的退出码语义：用法 2 / 冲突 4 / 环境 6', () => {
  const { base, env } = makeTemp();
  try {
    const usage = runCli(['nope', '--json'], env);
    assert.equal(usage.code, 2);

    const busy = path.join(base, 'busy');
    mkdirSync(busy, { recursive: true });
    writeFileSync(path.join(busy, 'keep.txt'), 'x');
    const conflict = runCli(['init', '--json', '--root', busy], env);
    assert.equal(conflict.code, 4);
    assert.equal(parseJson(conflict.stdout).error.code, 'E_CONFLICT');

    const envIssue = runCli(['project', 'list', '--json', '--root', path.join(base, 'none')], env);
    assert.equal(envIssue.code, 6);
    assert.equal(parseJson(envIssue.stdout).error.code, 'E_ENV');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('人类可读输出包含关键信息，help/version 正常', () => {
  const { base, env } = makeTemp();
  try {
    const help = runCli(['help'], env);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /aihub/);
    assert.match(help.stdout, /doctor/);

    const version = runCli(['version'], env);
    assert.equal(version.code, 0);
    assert.match(version.stdout, /v0\.7\.1/);

    const init = runCli(['init', '--no-color', '--root', path.join(base, 'hub')], env);
    assert.equal(init.code, 0, init.stderr);
    assert.match(init.stdout, /中枢初始化完成/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('CLI 导入链路：scan → import 干跑/执行 → project → passport verify → undo', () => {
  const { base, env } = makeTemp();
  const hubRoot = path.join(base, 'hub');
  const projectsRoot = path.join(base, 'projects');
  const project = path.join(projectsRoot, 'cli-demo');
  mkdirSync(path.join(project, 'src'), { recursive: true });
  writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'cli-demo', scripts: { test: 'vitest run' } }));
  writeFileSync(path.join(project, 'README.md'), '# cli-demo\n');
  writeFileSync(path.join(project, 'src', 'index.js'), 'console.log(1);\n');
  const isolatedEnv = {
    ...env,
    USERPROFILE: path.join(base, 'home'),
    CODEX_HOME: path.join(base, 'empty', 'codex'),
    DSH_HOME: path.join(base, 'empty', 'dsh'),
    CLAUDE_CONFIG_DIR: path.join(base, 'empty', 'claude'),
  };
  try {
    const init = runCli(['init', '--json', '--root', hubRoot], isolatedEnv);
    assert.equal(init.code, 0, init.stderr);

    const scan = runCli(['scan', '--json', '--root', hubRoot, '--roots', projectsRoot, '--no-remotes'], isolatedEnv);
    assert.equal(scan.code, 0, scan.stderr);
    const report = parseJson(scan.stdout);
    const candidate = report.candidates.find((item) => item.path.toLowerCase().endsWith('cli-demo'));
    assert.ok(candidate, '扫描应发现 cli-demo');

    const dryRun = runCli(['import', '--json', '--root', hubRoot, '--select', candidate.id], isolatedEnv);
    assert.equal(dryRun.code, 0, dryRun.stderr);
    const plan = parseJson(dryRun.stdout);
    assert.equal(plan.summary.import, 1);
    assert.equal(plan.items[0].mode, 'in-place');

    const exec = runCli(['import', '--yes', '--json', '--root', hubRoot, '--select', candidate.id], isolatedEnv);
    assert.equal(exec.code, 0, exec.stderr);
    const result = parseJson(exec.stdout);
    assert.equal(result.items[0].status, 'imported', result.items[0].error ?? '');
    const token = result.items[0].undoToken;
    const slug = result.items[0].slug;
    assert.ok(token);

    const list = runCli(['project', 'list', '--json', '--root', hubRoot], isolatedEnv);
    assert.equal(parseJson(list.stdout).projects.length, 1);

    const verify = runCli(['passport', 'verify', slug, '--json', '--root', hubRoot], isolatedEnv);
    assert.equal(verify.code, 0, verify.stderr);
    const verifyReport = parseJson(verify.stdout);
    assert.equal(verifyReport.ok, true);
    assert.equal(verifyReport.summary.fail, 0);

    const show = runCli(['passport', 'show', slug, '--root', hubRoot], isolatedEnv);
    assert.equal(show.code, 0);
    assert.match(show.stdout, /<!-- aihub:meta/);

    const undo = runCli(['import', '--undo', token, '--json', '--root', hubRoot], isolatedEnv);
    assert.equal(undo.code, 0, undo.stderr);
    assert.equal(parseJson(undo.stdout).ok, true);
    const listAfter = runCli(['project', 'list', '--json', '--root', hubRoot], isolatedEnv);
    assert.equal(parseJson(listAfter.stdout).projects.length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
test('安全默认：--select / --undo 缺值必须报用法错误（不能静默全选）', () => {
  const { base, env } = makeTemp();
  const hubRoot = path.join(base, 'hub');
  try {
    const init = runCli(['init', '--json', '--root', hubRoot], env);
    assert.equal(init.code, 0, init.stderr);

    const selectMissing = runCli(['import', '--select', '--yes', '--json', '--root', hubRoot], env);
    assert.equal(selectMissing.code, 2, selectMissing.stdout + selectMissing.stderr);
    assert.equal(parseJson(selectMissing.stdout).error.code, 'E_USAGE');

    const undoMissing = runCli(['import', '--undo', '--json', '--root', hubRoot], env);
    assert.equal(undoMissing.code, 2);

    const modeMissing = runCli(['import', '--mode', '--yes', '--json', '--root', hubRoot], env);
    assert.equal(modeMissing.code, 2);

    const list = runCli(['project', 'list', '--json', '--root', hubRoot], env);
    assert.equal(parseJson(list.stdout).projects.length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});