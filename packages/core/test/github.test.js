import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  GitHubClient,
  initProjectPassport,
  planProjectRepo,
  prepareProjectRepo,
  pushProject,
  remoteUrl,
  resolveGitHubAuth,
  scanForPush,
  setRemote,
  syncProjectStatus,
} from '../dist/index.js';

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function makeProject() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-gh-'));
  const projectDir = path.join(base, 'gh-demo');
  writeFile(path.join(projectDir, 'README.md'), '# gh-demo\n');
  writeFile(path.join(projectDir, 'src', 'index.js'), 'console.log(1);\n');
  writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'gh-demo', scripts: { test: 'node --version' } }, null, 2));
  assert.equal(git(['init', '-b', 'main'], projectDir).status, 0);
  assert.equal(git(['config', 'user.name', 'test'], projectDir).status, 0);
  assert.equal(git(['config', 'user.email', 'test@example.com'], projectDir).status, 0);
  assert.equal(git(['add', '-A'], projectDir).status, 0);
  assert.equal(git(['commit', '-m', 'init'], projectDir).status, 0);
  return { base, projectDir };
}

async function initPassport(projectDir) {
  return initProjectPassport({ projectDir, slug: 'gh-demo', displayName: 'Gh Demo', agents: ['codex'] });
}

test('推送前扫描：密钥文件/大文件/明文密钥会被阻断', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initPassport(projectDir);
    writeFile(path.join(projectDir, '.env'), 'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n');
    assert.equal(git(['add', '-A'], projectDir).status, 0);
    assert.equal(git(['commit', '-m', 'env'], projectDir).status, 0);
    const withEnv = await scanForPush(projectDir);
    assert.equal(withEnv.ok, false);
    assert.ok(withEnv.issues.some((issue) => issue.id === 'secret-file'));

    assert.equal(git(['rm', '--cached', '.env'], projectDir).status, 0);
    writeFile(path.join(projectDir, '.gitignore'), '.env\n');
    writeFile(path.join(projectDir, 'src', 'config.js'), 'export const apiKey = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";\n');
    assert.equal(git(['add', '-A'], projectDir).status, 0);
    assert.equal(git(['commit', '-m', 'config'], projectDir).status, 0);
    const withSecret = await scanForPush(projectDir);
    assert.equal(withSecret.ok, false);
    assert.ok(withSecret.issues.some((issue) => issue.id === 'secret-content'));

    writeFile(path.join(projectDir, 'src', 'config.js'), 'export const apiKey = process.env.API_KEY;\n');
    assert.equal(git(['add', '-A'], projectDir).status, 0);
    assert.equal(git(['commit', '-m', 'clean'], projectDir).status, 0);
    const withLarge = await scanForPush(projectDir, { maxFileBytes: 100 });
    assert.equal(withLarge.ok, false);
    assert.ok(withLarge.issues.some((issue) => issue.id === 'large-file'));

    const clean = await scanForPush(projectDir);
    assert.equal(clean.ok, true, JSON.stringify(clean.issues));
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test('建仓计划：中文项目名拼音 + 冲突避让 + 私有默认', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initProjectPassport({ projectDir, slug: 'tmall-db', displayName: '示例数据中台', agents: ['codex'] });
    const plan = await planProjectRepo({ projectDir, owner: 'octocat', private: true });
    assert.equal(plan.action, 'create');
    assert.match(plan.repoName, /^AI-project-[a-z0-9-]+$/);
    assert.match(plan.repoName, /shi-li/);
    assert.equal(plan.private, true);
    assert.ok(plan.topics.includes('ai-project'));
    assert.match(plan.remoteUrl ?? '', /github\.com\/octocat\/AI-project-/);

    const conflictPlan = await planProjectRepo({
      projectDir,
      owner: 'octocat',
      private: true,
      takenNames: [plan.repoName],
    });
    assert.equal(conflictPlan.repoName, `${plan.repoName}-2`);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test('本地 bare remote：准备仓库 → 推送 main/dev → 同步状态', async () => {
  const { base, projectDir } = makeProject();
  const bare = path.join(base, 'remote.git');
  try {
    await initPassport(projectDir);
    const prepared = await prepareProjectRepo(projectDir);
    assert.equal(prepared.defaultBranch, 'main');
    assert.equal(prepared.devBranch, 'dev');
    assert.equal(git(['branch', '--list', 'dev'], projectDir).stdout.includes('dev'), true);

    assert.equal(git(['init', '--bare', bare], base).status, 0);
    const set = await setRemote(projectDir, bare);
    assert.equal(set.ok, true);
    assert.equal((await remoteUrl(projectDir)), bare);

    const pushed = await pushProject(projectDir, { branches: ['main', 'dev'] });
    assert.equal(pushed.ok, true, JSON.stringify(pushed));
    assert.equal(git(['--git-dir', bare, 'rev-parse', 'main']).status, 0);
    assert.equal(git(['--git-dir', bare, 'rev-parse', 'dev']).status, 0);

    const synced = await syncProjectStatus(projectDir, { fetch: true });
    assert.equal(synced.error, null);
    assert.equal(synced.branch, 'main');
    assert.equal(synced.ahead, 0);
    assert.equal(synced.behind, 0);

    writeFile(path.join(projectDir, 'src', 'next.js'), 'export const next = 1;\n');
    assert.equal(git(['add', '-A'], projectDir).status, 0);
    assert.equal(git(['commit', '-m', 'feat: next'], projectDir).status, 0);
    const synced2 = await syncProjectStatus(projectDir, { fetch: true });
    assert.equal(synced2.ahead, 1);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

const auth = await resolveGitHubAuth();
const liveUser = auth !== null ? await new GitHubClient(auth.token).getUser() : null;
const liveLogin = liveUser !== null && liveUser.ok ? liveUser.data.login : null;

test(
  'GitHub 真实凭据只读探测（gh/PAT）',
  { skip: liveLogin === null ? '本机没有可用的 GitHub 凭据，跳过只读探测' : false },
  async () => {
    assert.ok(liveLogin !== null && liveLogin.length > 0);
    assert.match(liveLogin, /^[A-Za-z0-9-]+$/);
  },
);
