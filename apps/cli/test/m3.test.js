import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function makeBase() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-cli-m3-'));
  const projectDir = path.join(base, 'cli-m3-demo');
  writeFile(path.join(projectDir, 'README.md'), '# cli-m3-demo\n');
  writeFile(path.join(projectDir, 'src', 'index.js'), 'console.log(1);\n');
  writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'cli-m3-demo', scripts: { test: 'node --version' } }, null, 2));
  assert.equal(git(['init', '-b', 'main'], projectDir).status, 0);
  assert.equal(git(['add', '-A'], projectDir).status, 0);
  assert.equal(git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], projectDir).status, 0);
  const env = makeEnv(base);
  return { base, projectDir, env, hubRoot: path.join(base, 'hub') };
}

function runCli(args, env, cwd) {
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...args], { encoding: 'utf8', env, cwd });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseJson(text) {
  return JSON.parse(text.trim());
}

test('CLI M3：cwd 内 context/session 全链路 + 注入 + MCP 注册', () => {
  const { base, projectDir, env, hubRoot } = makeBase();
  try {
    const init = runCli(['init', '--json', '--root', hubRoot], env);
    assert.equal(init.code, 0, init.stderr);
    const scan = runCli(['scan', '--json', '--root', hubRoot, '--roots', base, '--no-remotes'], env);
    assert.equal(scan.code, 0, scan.stderr);
    const report = parseJson(scan.stdout);
    const candidate = report.candidates.find((item) => item.path.toLowerCase().endsWith('cli-m3-demo'));
    assert.ok(candidate);
    const imported = runCli(['import', '--yes', '--json', '--root', hubRoot, '--select', candidate.id], env);
    assert.equal(imported.code, 0, imported.stderr);
    assert.equal(parseJson(imported.stdout).items[0].status, 'imported');

    const context = runCli(['context', '--level', '1'], env, projectDir);
    assert.equal(context.code, 0, context.stderr);
    assert.match(context.stdout, /AIHUB 上下文包/);

    const begin = runCli(['session', 'begin', '--agent', 'codex', '--intent', 'CLI 全链路', '--scope', 'src/**', '--json'], env, projectDir);
    assert.equal(begin.code, 0, begin.stderr);
    const session = parseJson(begin.stdout);
    assert.match(session.session.id, /codex/);

    writeFile(path.join(projectDir, 'src', 'feature.js'), 'export const x = 1;\n');
    const checkpoint = runCli(['session', 'checkpoint', '--summary', '新增 feature', '--json'], env, projectDir);
    assert.equal(checkpoint.code, 0, checkpoint.stderr);
    assert.ok(parseJson(checkpoint.stdout).commit);

    const validate = runCli(['session', 'validate', '--json'], env, projectDir);
    assert.equal(validate.code, 0, validate.stderr);
    assert.equal(parseJson(validate.stdout).ok, true);

    const finish = runCli(['session', 'finish', '--summary', '功能完成', '--next', '补测试|接前端', '--json'], env, projectDir);
    assert.equal(finish.code, 0, finish.stderr);
    const finishPayload = parseJson(finish.stdout);
    assert.equal(finishPayload.ok, true);
    assert.equal(finishPayload.passportRev, 2);

    const verify = runCli(['passport', 'verify', '--json'], env, projectDir);
    assert.equal(verify.code, 0, verify.stderr);
    assert.equal(parseJson(verify.stdout).ok, true);

    const sessions = runCli(['session', 'list', '--json'], env, projectDir);
    assert.equal(parseJson(sessions.stdout).length, 1);

    const logs = runCli(['log', 'list', '--json'], env, projectDir);
    assert.equal(parseJson(logs.stdout).length, 2);

    const inject = runCli(['agent', 'inject', '--json'], env, projectDir);
    assert.equal(inject.code, 0, inject.stderr);
    const injectPayload = parseJson(inject.stdout);
    assert.ok(injectPayload.updated.includes('AGENTS.md'));
    assert.match(readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8'), /AIHUB:BEGIN/);

    const install = runCli(['agent', 'install-mcp', '--for', 'codex', '--json'], env, projectDir);
    assert.equal(install.code, 0, install.stderr);
    const installPayload = parseJson(install.stdout);
    assert.equal(installPayload.verified, true);
    assert.ok(existsSync(path.join(env.CODEX_HOME, 'config.toml')));
    assert.match(readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8'), /\[mcp_servers\.aihub\]/);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});
