import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  beginSession,
  checkpointSession,
  finishSession,
  initProjectPassport,
  injectManagedBlocks,
  installMcpServer,
  listLeases,
  listLogEntries,
  listSessions,
  acquireLeases,
  readActiveSession,
  releaseLeases,
  resolveProjectByCwd,
  scopesIntersect,
  validateSession,
  abortSession,
  buildContextPack,
  readPassportState,
  verifyPassport,
  writeActiveSession,
} from '../dist/index.js';

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

function makeProject(options = {}) {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-m3-'));
  const projectDir = path.join(base, 'm3-demo');
  writeFile(path.join(projectDir, 'README.md'), '# m3-demo\n');
  writeFile(path.join(projectDir, 'src', 'index.js'), 'console.log("v1");\n');
  writeFile(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'm3-demo', scripts: { test: 'node --version', lint: 'node --version' }, ...(options.scripts ?? {}) }),
  );
  assert.equal(git(['init', '-b', 'main'], projectDir).status, 0);
  assert.equal(git(['add', '-A'], projectDir).status, 0);
  assert.equal(git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], projectDir).status, 0);
  return { base, projectDir };
}

async function initPassport(projectDir, slug = 'm3-demo') {
  return initProjectPassport({ projectDir, slug, displayName: 'M3 Demo', agents: ['codex'] });
}

test('租约：scope 相交判定 + 冲突 + 释放 + TTL', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initPassport(projectDir);
    assert.equal(scopesIntersect('src/**', 'src/core/a.ts'), true);
    assert.equal(scopesIntersect('src/**', 'docs/**'), false);
    assert.equal(scopesIntersect('**', 'docs/a.md'), true);
    assert.equal(scopesIntersect('src', 'src/'), true);
    assert.equal(scopesIntersect('src/*', 'src/core'), true); // 保守判定：目录 scope 与通配 scope 视为可能相交

    const first = await acquireLeases({ projectDir, sessionId: 's1', agent: 'codex', scopes: ['src/**'] });
    assert.equal(first.ok, true);
    const conflict = await acquireLeases({ projectDir, sessionId: 's2', agent: 'dsh', scopes: ['src/core/**'] });
    assert.equal(conflict.ok, false);
    assert.ok(conflict.conflicts.length >= 1);

    const other = await acquireLeases({ projectDir, sessionId: 's2', agent: 'dsh', scopes: ['docs/**'] });
    assert.equal(other.ok, true);
    assert.equal((await listLeases(projectDir)).length, 2);

    await releaseLeases(projectDir, undefined, 's1');
    const retry = await acquireLeases({ projectDir, sessionId: 's2', agent: 'dsh', scopes: ['src/**'] });
    assert.equal(retry.ok, true);
    assert.equal((await listLeases(projectDir)).length, 2);

    // 过期租约自动失效
    const expired = await acquireLeases({ projectDir, sessionId: 's3', agent: 'claude', scopes: ['lib/**'], now: new Date(Date.now() - 60_000), ttlMs: 1000 });
    assert.equal(expired.ok, true);
    const afterExpiry = await acquireLeases({ projectDir, sessionId: 's4', agent: 'codex', scopes: ['lib/**'] });
    assert.equal(afterExpiry.ok, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('会话全链路：begin → checkpoint → validate → finish（含 git trailers/日志/看板/rev）', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initPassport(projectDir);
    const begin = await beginSession({ projectDir, agent: 'codex', intent: '实现登录功能', scopes: ['src/**'], level: 1 });
    assert.match(begin.session.id, /^\d{8}-\d{4}-codex-/);
    assert.ok(begin.context.tokens > 0);
    assert.match(begin.context.markdown, /AIHUB 上下文包/);
    assert.match(begin.context.markdown, /验证命令/);
    assert.match(begin.context.markdown, /红线/);

    await assert.rejects(
      () => beginSession({ projectDir, agent: 'dsh', intent: '并行改后端', scopes: ['src/**'] }),
      (error) => error.code === 'E_CONFLICT',
    );

    writeFile(path.join(projectDir, 'src', 'login.js'), 'export const login = () => true;\n');
    const checkpoint = await checkpointSession({ projectDir, summary: '新增登录模块' });
    assert.equal(checkpoint.nothing, false);
    assert.ok(checkpoint.commit);
    assert.equal(checkpoint.checkpointCount, 1);

    const logAfterCheckpoint = git(['log', '-1', '--format=%b'], projectDir).stdout;
    assert.match(logAfterCheckpoint, /AIHUB-Session: /);
    assert.match(logAfterCheckpoint, /AIHUB-Agent: codex/);

    const validate = await validateSession({ projectDir, commands: { test: 'node --version', lint: 'node -v' } });
    assert.equal(validate.ok, true);
    assert.equal(validate.records.length, 2);

    const finish = await finishSession({
      projectDir,
      status: 'done',
      summary: '登录模块完成',
      nextSteps: ['补测试', '接前端'],
      risks: ['未做鉴权'],
      commands: { test: 'node --version', lint: 'node -v' },
    });
    assert.equal(finish.ok, true, JSON.stringify(finish));
    assert.equal(finish.passportRev, 2);
    assert.ok(existsSync(finish.logFile));

    const logs = await listLogEntries(projectDir);
    assert.equal(logs.length, 2); // import + dev
    assert.equal(logs[1]?.intent, '实现登录功能');

    const board = readFileSync(path.join(projectDir, '.aihub', 'handoff', 'BOARD.md'), 'utf8');
    assert.match(board, /补测试/);
    assert.match(board, /登录模块完成/);

    const head = git(['log', '-2', '--format=%s%n%b'], projectDir).stdout;
    assert.match(head, /docs\(aihub\): session/);
    assert.match(head, /AIHUB-Phase: finish/);

    assert.equal(await readActiveSession(projectDir), null);
    assert.equal((await listLeases(projectDir)).length, 0);
    assert.equal((await listSessions(projectDir)).some((entry) => entry.active), false);

    const verify = await verifyPassport(projectDir, { slug: 'm3-demo' });
    assert.equal(verify.ok, true, JSON.stringify(verify.checks));
    const state = await readPassportState(projectDir);
    assert.equal(state.rev, 2);
    assert.equal(state.log.seq, 2);
    assert.ok(state.audit.lastRunId?.startsWith('L0-'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('finish 验证失败会保持会话开启；abort 可释放租约', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initPassport(projectDir);
    await beginSession({ projectDir, agent: 'codex', intent: '做一个坏改动', scopes: ['src/**'] });
    writeFile(path.join(projectDir, 'src', 'bad.js'), 'export const x = 1;\n');
    const finish = await finishSession({
      projectDir,
      summary: '失败尝试',
      commands: { test: 'node -e "process.exit(1)"' },
    });
    assert.equal(finish.ok, false);
    assert.equal(finish.reason, 'validation_failed');
    assert.ok(await readActiveSession(projectDir));

    const abort = await abortSession({ projectDir, reason: '改需求' });
    assert.equal(abort.sessionId.length > 0, true);
    assert.equal(await readActiveSession(projectDir), null);
    assert.equal((await listLeases(projectDir)).length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('崩溃恢复：心跳过期的会话会被自动归档，允许新会话', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initPassport(projectDir);
    const begin = await beginSession({ projectDir, agent: 'codex', intent: '第一轮', scopes: ['src/**'], now: new Date('2026-01-01T00:00:00Z') });
    const old = new Date('2026-01-01T00:00:00Z').toISOString();
    await writeActiveSession(projectDir, { ...begin.session, lastHeartbeatAt: old });
    const next = await beginSession({ projectDir, agent: 'dsh', intent: '第二轮', scopes: ['src/**'], now: new Date('2026-01-01T03:00:00Z') });
    assert.notEqual(next.session.id, begin.session.id);
    assert.equal(next.session.agent, 'dsh');
    const sessions = await listSessions(projectDir);
    assert.ok(sessions.some((entry) => entry.id === begin.session.id && entry.outcome === 'stale-timeout'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('上下文编译器：分级/预算/任务相关性/确定性', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initPassport(projectDir);
    const level0 = await buildContextPack({ projectDir, level: 0 });
    assert.ok(level0.tokens <= 700, `L0 tokens=${level0.tokens}`);
    assert.match(level0.markdown, /身份与坐标/);
    assert.match(level0.markdown, /红线/);
    assert.match(level0.markdown, /验证命令/);

    const tiny = await buildContextPack({ projectDir, level: 2, budget: 300 });
    assert.ok(tiny.tokens <= 400, `预算截断后 tokens=${tiny.tokens}`);
    assert.ok(tiny.omitted.length > 0);

    const focused = await buildContextPack({ projectDir, level: 1, task: '重构 src 登录模块' });
    assert.match(focused.markdown, /任务相关目录/);
    assert.match(focused.markdown, /src\/?/);

    const again = await buildContextPack({ projectDir, level: 1, task: '重构 src 登录模块' });
    assert.equal(again.hash, focused.hash);

    const byCwd = await resolveProjectByCwd(path.join(projectDir, 'src'));
    assert.equal(byCwd?.projectDir, projectDir);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('受管指令块：保留用户内容、幂等、可备份', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initPassport(projectDir);
    writeFile(path.join(projectDir, 'AGENTS.md'), '# 用户自己的说明\n\n- 保留这一行\n');
    const first = await injectManagedBlocks({ projectDir, slug: 'm3-demo' });
    assert.ok(first.updated.includes('AGENTS.md'));
    assert.ok(first.updated.includes('CLAUDE.md'));
    assert.ok(first.backups.length >= 1);
    const content = readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8');
    assert.match(content, /用户自己的说明/);
    assert.match(content, /保留这一行/);
    assert.match(content, /AIHUB:BEGIN/);
    assert.match(content, /AI-Pro Hub 管理/);

    const second = await injectManagedBlocks({ projectDir, slug: 'm3-demo' });
    assert.ok(second.unchanged.includes('AGENTS.md'));
    assert.ok(second.updated.length === 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('MCP 配置注册：codex / claude 可回读验证，dsh 给手动片段', async () => {
  const { base } = makeProject();
  try {
    const codexHome = path.join(base, 'codex-home');
    const server = { command: 'node', args: ['C:/path/to/aihub-mcp.js'] };
    // 预先存在其它配置：应保留、备份、并标记 updated
    writeFile(path.join(codexHome, 'config.toml'), '# 用户已有配置\n[other]\nkey = 1\n');
    const codex = await installMcpServer({ target: 'codex', server, env: { ...process.env, CODEX_HOME: codexHome } });
    assert.equal(codex.action, 'updated');
    assert.equal(codex.verified, true);
    assert.ok(codex.backupPath && existsSync(codex.backupPath));
    const config = readFileSync(codex.configPath, 'utf8');
    assert.match(config, /\[mcp_servers\.aihub\]/);
    assert.match(config, /aihub-mcp\.js/);
    assert.match(config, /\[other\]/);
    assert.match(config, /用户已有配置/);

    // 第二次调用应为 unchanged（幂等）
    const again = await installMcpServer({ target: 'codex', server, env: { ...process.env, CODEX_HOME: codexHome } });
    assert.equal(again.action, 'unchanged');

    const claudeConfig = path.join(base, 'claude.json');
    writeFile(claudeConfig, JSON.stringify({ userSetting: 1, mcpServers: { other: { command: 'x' } } }));
    const claude = await installMcpServer({ target: 'claude', server, configPath: claudeConfig });
    assert.equal(claude.verified, true);
    const parsed = JSON.parse(readFileSync(claudeConfig, 'utf8'));
    assert.equal(parsed.userSetting, 1);
    assert.ok(parsed.mcpServers.other);
    assert.ok(parsed.mcpServers.aihub);

    const dsh = await installMcpServer({ target: 'dsh', server });
    assert.equal(dsh.action, 'manual');
    assert.match(dsh.snippet, /mcpServers/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
