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
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-cli-m4-'));
  const projectDir = path.join(base, 'cli-m4-demo');
  writeFile(path.join(projectDir, 'README.md'), '# cli-m4-demo\n');
  writeFile(path.join(projectDir, 'src', 'index.js'), 'console.log(1);\n');
  writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'cli-m4-demo', scripts: { test: 'node --version' } }, null, 2));
  assert.equal(git(['init', '-b', 'main'], projectDir).status, 0);
  assert.equal(git(['config', 'user.name', 'test'], projectDir).status, 0);
  assert.equal(git(['config', 'user.email', 'test@example.com'], projectDir).status, 0);
  assert.equal(git(['add', '-A'], projectDir).status, 0);
  assert.equal(git(['commit', '-m', 'init'], projectDir).status, 0);
  const env = makeEnv(base);
  return { base, projectDir, env, hubRoot: path.join(base, 'hub'), bare: path.join(base, 'remote.git') };
}

function runCli(args, env, cwd) {
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...args], { encoding: 'utf8', env, cwd });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseJson(text) {
  return JSON.parse(text.trim());
}

test('CLI M4：git/repo/ticket 命令 + 本地 bare remote 推送', () => {
  const fixture = makeFixture();
  const { base, projectDir, env, hubRoot, bare } = fixture;
  try {
    assert.equal(runCli(['init', '--json', '--root', hubRoot], env).code, 0);
    const scan = runCli(['scan', '--json', '--root', hubRoot, '--roots', base, '--no-remotes'], env);
    assert.equal(scan.code, 0, scan.stderr);
    const candidate = parseJson(scan.stdout).candidates.find((item) => item.path.toLowerCase().endsWith('cli-m4-demo'));
    assert.ok(candidate);
    const imported = runCli(['import', '--yes', '--json', '--root', hubRoot, '--select', candidate.id], env);
    assert.equal(imported.code, 0, imported.stderr);

    const initRepo = runCli(['repo', 'init', '--json'], env, projectDir);
    assert.equal(initRepo.code, 0, initRepo.stderr);
    const repoInit = parseJson(initRepo.stdout);
    assert.equal(repoInit.defaultBranch, 'main');
    assert.equal(repoInit.devBranch, 'dev');

    const status = runCli(['git', 'status', '--json'], env, projectDir);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(parseJson(status.stdout).branch, 'main');

    const branches = runCli(['git', 'branches', '--json'], env, projectDir);
    assert.equal(parseJson(branches.stdout).some((item) => item.name === 'dev'), true);

    assert.equal(git(['init', '--bare', bare], base).status, 0);
    assert.equal(git(['remote', 'add', 'origin', bare], projectDir).status, 0);

    const guard = runCli(['repo', 'guard', '--json'], env, projectDir);
    assert.equal(guard.code, 0, guard.stderr);
    assert.equal(parseJson(guard.stdout).ok, true);

    const push = runCli(['repo', 'push', '--yes', '--json'], env, projectDir);
    assert.equal(push.code, 0, push.stderr);
    const pushPayload = parseJson(push.stdout);
    assert.equal(pushPayload.ok, true);
    assert.deepEqual(pushPayload.pushedBranches.sort(), ['dev', 'main']);
    assert.equal(git(['--git-dir', bare, 'rev-parse', 'main']).status, 0);
    assert.equal(git(['--git-dir', bare, 'rev-parse', 'dev']).status, 0);

    const sync = runCli(['repo', 'sync', '--json'], env, projectDir);
    assert.equal(sync.code, 0, sync.stderr);
    assert.equal(parseJson(sync.stdout).ahead, 0);

    const plan = runCli(['repo', 'plan', '--owner', 'testuser', '--json'], env, projectDir);
    assert.equal(plan.code, 0, plan.stderr);
    const planPayload = parseJson(plan.stdout);
    assert.equal(planPayload.action, 'create');
    assert.match(planPayload.repoName, /^AI-project-/);
    assert.match(planPayload.remoteUrl, /github\.com\/testuser\//);

    const tag = runCli(['git', 'tag', 'v0.1.0', '--message', '首个版本', '--json'], env, projectDir);
    assert.equal(tag.code, 0, tag.stderr);
    assert.match(git(['tag', '--list'], projectDir).stdout, /v0\.1\.0/);

    const tickets = runCli(['ticket', 'list', '--json'], env, projectDir);
    assert.equal(tickets.code, 0, tickets.stderr);
    assert.ok(Array.isArray(parseJson(tickets.stdout)));
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});
