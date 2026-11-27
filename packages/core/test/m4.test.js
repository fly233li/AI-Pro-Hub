import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  abortSession,
  addWorktreeForBranch,
  beginSession,
  checkpointSession,
  finishSession,
  initHub,
  initProjectPassport,
  openHub,
  ProjectsRepo,
  planRepoName,
  readActiveSession,
  readConflictTicket,
  removeWorktree,
  slugFromRepoName,
  uniqueRepoName,
  verifyPassport,
} from '../dist/index.js';

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function makeProject(options = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-m4-'));
  const projectDir = path.join(base, 'm4-demo');
  writeFile(path.join(projectDir, 'README.md'), '# m4-demo\n');
  writeFile(path.join(projectDir, 'src', 'index.js'), 'console.log("v1");\n');
  writeFile(path.join(projectDir, 'shared.txt'), 'base\n');
  writeFile(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'm4-demo', scripts: { test: 'node --version', lint: 'node -v' } }, null, 2),
  );
  assert.equal(git(['init', '-b', 'main'], projectDir).status, 0);
  assert.equal(git(['config', 'user.name', 'test'], projectDir).status, 0);
  assert.equal(git(['config', 'user.email', 'test@example.com'], projectDir).status, 0);
  if (options.extraTrackedFiles !== undefined) {
    for (const name of options.extraTrackedFiles) writeFile(path.join(projectDir, name), `content ${name}\n`);
  }
  assert.equal(git(['add', '-A'], projectDir).status, 0);
  assert.equal(git(['commit', '-m', 'init'], projectDir).status, 0);
  return { base, projectDir, hubRoot: path.join(base, 'hub') };
}

async function initPassport(projectDir, agents = ['codex', 'dsh']) {
  return initProjectPassport({ projectDir, slug: 'm4-demo', displayName: 'M4 Demo', agents });
}

async function initHubFor(projectDir, hubRoot) {
  const base = path.dirname(projectDir);
  const env = { ...process.env, APPDATA: path.join(base, 'appdata'), USERPROFILE: path.join(base, 'home') };
  mkdirSync(env.APPDATA, { recursive: true });
  await initHub({ root: hubRoot, env });
  const hub = await openHub({ root: hubRoot });
  const project = new ProjectsRepo(hub.db).insert({ slug: 'm4-demo', displayName: 'M4 Demo', path: projectDir });
  await initProjectPassport({ projectDir, slug: 'm4-demo', displayName: 'M4 Demo', agents: ['codex', 'dsh'], db: hub.db, projectId: project.id });
  return hub;
}

test('仓库命名：中文转拼音 + 冲突避让 + 反查', () => {
  const plan = planRepoName('示例数据中台');
  assert.match(plan.repoName, /^AI-project-[a-z0-9-]+$/);
  assert.equal(plan.repoName.startsWith('AI-project-'), true);
  assert.match(plan.slug, /shi-li/);
  assert.match(plan.slug, /shu-ju/);
  assert.equal(plan.fallback, false);
  assert.equal(slugFromRepoName(plan.repoName), plan.slug);

  const fallback = planRepoName('！！！', { seed: '!!!' });
  assert.equal(fallback.fallback, true);
  assert.match(fallback.repoName, /^AI-project-proj-[0-9a-f]{6}$/);

  const taken = new Set([plan.repoName.toLowerCase()]);
  assert.equal(uniqueRepoName(plan.repoName, taken), `${plan.repoName}-2`);
  assert.equal(uniqueRepoName('AI-project-fresh', taken), 'AI-project-fresh');
});

test('并行 worktree：双会话 → squash 合流到 dev → 日志链重建 → 护照 verify 通过', async () => {
  const { base, projectDir, hubRoot } = makeProject();
  const hub = await initHubFor(projectDir, hubRoot);
  try {
    mkdirSync(hubRoot, { recursive: true });
    const beginA = await beginSession({
      projectDir,
      agent: 'codex',
      intent: '开发登录模块',
      scopes: ['src/**'],
      mode: 'worktree',
      hubRoot,
    });
    assert.equal(beginA.session.mode, 'worktree');
    assert.ok(beginA.session.worktree && existsSync(beginA.session.worktree));
    assert.match(beginA.session.branch ?? '', /^aihub\/codex\//);
    assert.equal(beginA.session.mergeTarget, 'dev');

    const beginB = await beginSession({
      projectDir,
      agent: 'dsh',
      intent: '开发文档模块',
      scopes: ['docs/**'],
      mode: 'worktree',
      hubRoot,
    });
    assert.ok(beginB.session.worktree && existsSync(beginB.session.worktree));
    writeFile(path.join(beginA.session.worktree, 'src', 'login.js'), 'export const login = () => true;\n');
    const checkpointA = await checkpointSession({ projectDir, sessionId: beginA.session.id, summary: '登录模块' });
    assert.ok(checkpointA.commit);

    writeFile(path.join(beginB.session.worktree, 'docs', 'guide.md'), '# 使用指南\n');
    const checkpointB = await checkpointSession({ projectDir, sessionId: beginB.session.id, summary: '文档模块' });
    assert.ok(checkpointB.commit);

    const finishA = await finishSession({
      projectDir,
      sessionId: beginA.session.id,
      summary: '登录模块完成',
      nextSteps: ['接前端'],
      commands: { test: 'node --version' },
      mergeMode: 'squash',
      hubRoot,
      hubPaths: hub.paths,
      db: hub.db,
    });
    assert.equal(finishA.ok, true, JSON.stringify(finishA));
    if (finishA.ok) {
      assert.equal(finishA.merged, true);
      assert.equal(finishA.mode, 'worktree');
      assert.ok(finishA.passportRev >= 2);
    }
    assert.equal(existsSync(beginA.session.worktree), false);

    const finishB = await finishSession({
      projectDir,
      sessionId: beginB.session.id,
      summary: '文档模块完成',
      nextSteps: ['补示例'],
      commands: { test: 'node --version' },
      mergeMode: 'squash',
      hubRoot,
      hubPaths: hub.paths,
      db: hub.db,
    });
    assert.equal(finishB.ok, true, JSON.stringify(finishB));
    if (finishB.ok) assert.equal(finishB.merged, true);

    // dev 分支包含两个模块
    assert.equal(git(['show', 'dev:src/login.js'], projectDir).status, 0);
    assert.equal(git(['show', 'dev:docs/guide.md'], projectDir).status, 0);
    const devFiles = git(['ls-tree', '-r', '--name-only', 'dev'], projectDir).stdout;
    assert.match(devFiles, /\.aihub\/log\/0001-/);
    assert.match(devFiles, /\.aihub\/log\/0002-/);
    assert.match(devFiles, /\.aihub\/log\/0003-/); // 第二个会话的日志被重新编号

    const stateOnDev = JSON.parse(git(['show', 'dev:.aihub/state.json'], projectDir).stdout);
    assert.ok(stateOnDev.rev >= 3);
    assert.ok(stateOnDev.log.seq >= 3);

    // 在 dev 的临时 worktree 里 verify 护照（验证日志链修复）
    const devWorktree = path.join(base, 'dev-verify');
    const added = await addWorktreeForBranch(projectDir, { worktreePath: devWorktree, branch: 'dev' });
    assert.equal(added.ok, true);
    const verify = await verifyPassport(devWorktree, { slug: 'm4-demo' });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks.filter((check) => !check.ok)));
    await removeWorktree(projectDir, devWorktree, { force: true });

    assert.equal(await readActiveSession(projectDir), null);
    const sessions = git(['branch', '--list', 'aihub/*'], projectDir).stdout.trim();
    assert.ok(sessions.length > 0, '会话分支应保留');
  } finally {
    hub.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test('合流方式：ff 与 no-ff 均可用', async () => {
  const { base, projectDir, hubRoot } = makeProject();
  try {
    await initPassport(projectDir);
    mkdirSync(hubRoot, { recursive: true });
    const first = await beginSession({ projectDir, agent: 'codex', intent: 'ff 模块', scopes: ['src/**'], mode: 'worktree', hubRoot });
    writeFile(path.join(first.session.worktree, 'src', 'ff.js'), 'export const ff = 1;\n');
    const finishFirst = await finishSession({
      projectDir,
      sessionId: first.session.id,
      summary: 'ff 完成',
      commands: {},
      skipValidate: true,
      mergeMode: 'ff',
      hubRoot,
    });
    assert.equal(finishFirst.ok, true, JSON.stringify(finishFirst));
    const devHead = git(['rev-parse', 'dev'], projectDir).stdout.trim();
    const mainHead = git(['rev-parse', 'main'], projectDir).stdout.trim();
    assert.notEqual(devHead, mainHead);

    const second = await beginSession({ projectDir, agent: 'dsh', intent: 'no-ff 模块', scopes: ['docs/**'], mode: 'worktree', hubRoot });
    writeFile(path.join(second.session.worktree, 'docs', 'nf.md'), '# no-ff\n');
    const finishSecond = await finishSession({
      projectDir,
      sessionId: second.session.id,
      summary: 'no-ff 完成',
      commands: {},
      skipValidate: true,
      mergeMode: 'no-ff',
      hubRoot,
    });
    assert.equal(finishSecond.ok, true, JSON.stringify(finishSecond));
    const merges = git(['log', '--merges', '--format=%H', 'dev'], projectDir).stdout.trim();
    assert.ok(merges.length > 0, 'no-ff 应产生合并提交');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test('破坏性变更守卫：删除过多文件被阻断，显式放行后通过', async () => {
  const { base, projectDir } = makeProject({ extraTrackedFiles: ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'] });
  try {
    await initPassport(projectDir, ['codex']);
    const begin = await beginSession({ projectDir, agent: 'codex', intent: '清理旧文件', scopes: ['**'] });
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt']) rmSync(path.join(projectDir, name));
    const blocked = await finishSession({ projectDir, summary: '删除旧文件', commands: { test: 'node --version' } });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'destructive_guard');
    if (!blocked.ok && blocked.reason === 'destructive_guard') {
      assert.ok(blocked.signals.some((signal) => signal.id === 'deleted-files'));
    }
    assert.ok(await readActiveSession(projectDir));

    const allowed = await finishSession({
      projectDir,
      summary: '删除旧文件',
      commands: { test: 'node --version' },
      allowDestructive: true,
    });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal(existsSync(path.join(projectDir, 'a.txt')), false);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

test('合流冲突：生成工单、保留双方分支、dev 不被污染', async () => {
  const { base, projectDir, hubRoot } = makeProject();
  const hub = await initHubFor(projectDir, hubRoot);
  try {
    mkdirSync(hubRoot, { recursive: true });
    const first = await beginSession({ projectDir, agent: 'codex', intent: '改 shared 为 A', scopes: ['shared.txt'], mode: 'worktree', hubRoot });
    writeFile(path.join(first.session.worktree, 'shared.txt'), 'A\n');
    const finishFirst = await finishSession({
      projectDir,
      sessionId: first.session.id,
      summary: '改为 A',
      commands: { test: 'node --version' },
      mergeMode: 'squash',
      hubRoot,
      hubPaths: hub.paths,
      db: hub.db,
    });
    assert.equal(finishFirst.ok, true, JSON.stringify(finishFirst));

    const second = await beginSession({ projectDir, agent: 'dsh', intent: '改 shared 为 B', scopes: ['shared.txt'], mode: 'worktree', hubRoot });
    writeFile(path.join(second.session.worktree, 'shared.txt'), 'B\n');
    const checkpoint = await checkpointSession({ projectDir, sessionId: second.session.id, summary: '改为 B' });
    assert.ok(checkpoint.commit);

    const conflicted = await finishSession({
      projectDir,
      sessionId: second.session.id,
      summary: '改为 B',
      commands: { test: 'node --version' },
      mergeMode: 'squash',
      hubRoot,
      hubPaths: hub.paths,
      db: hub.db,
    });
    assert.equal(conflicted.ok, false, JSON.stringify(conflicted));
    assert.equal(conflicted.reason, 'merge_conflict');
    if (!conflicted.ok && conflicted.reason === 'merge_conflict') {
      assert.match(conflicted.conflicts.join(','), /shared\.txt/);
      assert.ok(conflicted.ticketId);
      const ticket = await readConflictTicket({ db: hub.db, ticketId: conflicted.ticketId });
      assert.ok(ticket);
    }

    // dev 仍是 A（冲突未污染）
    assert.equal(git(['show', 'dev:shared.txt'], projectDir).stdout.trim(), 'A');
    // 双方分支保留
    assert.match(git(['branch', '--list', 'aihub/dsh/*'], projectDir).stdout, /aihub\/dsh\//);
    assert.equal(await readActiveSession(projectDir), null);
  } finally {
    hub.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
});

void readFileSync;
void abortSession;
