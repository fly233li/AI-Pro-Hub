import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { initHub, initProjectPassport, openHub, ProjectsRepo } from '@aihub/core';

const MCP_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

async function setup() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-mcp-test-'));
  const hubRoot = path.join(base, 'hub');
  const projectDir = path.join(base, 'demo-app');
  writeFile(path.join(projectDir, 'README.md'), '# demo-app\n');
  writeFile(path.join(projectDir, 'src', 'index.js'), 'console.log(1);\n');
  writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'demo-app', scripts: { test: 'node --version' } }, null, 2));
  assert.equal(git(['init', '-b', 'main'], projectDir).status, 0);
  assert.equal(git(['add', '-A'], projectDir).status, 0);
  assert.equal(git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], projectDir).status, 0);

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
    AIHUB_HOME: hubRoot,
  };
  await initHub({ root: hubRoot, env });
  const hub = await openHub({ root: hubRoot });
  try {
    const project = new ProjectsRepo(hub.db).insert({ slug: 'demo-app', displayName: 'Demo App', path: projectDir });
    await initProjectPassport({ projectDir, slug: 'demo-app', displayName: 'Demo App', agents: ['codex'], db: hub.db, projectId: project.id });
  } finally {
    hub.close();
  }
  return { base, hubRoot, projectDir, env };
}

function makeClient(env, cwd) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_ENTRY],
    env,
    cwd,
    stderr: 'pipe',
  });
  return { client: new Client({ name: 'aihub-mcp-test', version: '1.0.0' }), transport };
}

test('MCP：工具/资源/提示词 + 会话全链路（stdio）', async () => {
  const fixture = await setup();
  const { client, transport } = makeClient(
    { ...fixture.env, AIHUB_HOME: fixture.hubRoot } ,
    fixture.projectDir,
  );
  try {
    await client.connect(transport);

    const tools = await client.listTools();
    const toolNames = tools.tools.map((tool) => tool.name);
    for (const expected of [
      'project.context',
      'project.passport_head',
      'session.begin',
      'session.checkpoint',
      'session.validate',
      'session.finish',
      'audit.findings',
    ]) {
      assert.ok(toolNames.includes(expected), `缺少工具 ${expected}`);
    }
    assert.ok(toolNames.length >= 15);

    const head = await client.callTool({ name: 'project.passport_head', arguments: { slug: 'demo-app' } });
    const headPayload = JSON.parse(head.content[0].text);
    assert.equal(headPayload.slug, 'demo-app');
    assert.equal(headPayload.rev, 1);

    const context = await client.callTool({ name: 'project.context', arguments: { slug: 'demo-app', level: 1, task: '实现登录' } });
    assert.match(context.content[0].text, /AIHUB 上下文包/);

    const noSession = await client.callTool({ name: 'session.checkpoint', arguments: { slug: 'demo-app', sessionId: 'nope', summary: 'x' } });
    assert.equal(noSession.isError, true);
    assert.match(noSession.content[0].text, /展开|会话|session/i);

    const begin = await client.callTool({ name: 'session.begin', arguments: { slug: 'demo-app', agent: 'codex', intent: 'MCP 全链路' } });
    const beginPayload = JSON.parse(begin.content[0].text);
    assert.match(beginPayload.sessionId, /codex/);
    assert.ok(beginPayload.contextTokens > 0);

    writeFile(path.join(fixture.projectDir, 'src', 'login.js'), 'export const login = () => true;\n');
    const checkpoint = await client.callTool({
      name: 'session.checkpoint',
      arguments: { slug: 'demo-app', sessionId: beginPayload.sessionId, summary: '新增登录模块' },
    });
    assert.notEqual(checkpoint.isError, true);

    const validate = await client.callTool({ name: 'session.validate', arguments: { slug: 'demo-app', sessionId: beginPayload.sessionId } });
    assert.equal(JSON.parse(validate.content[0].text).ok, true);

    const finish = await client.callTool({
      name: 'session.finish',
      arguments: { slug: 'demo-app', sessionId: beginPayload.sessionId, status: 'done', summary: 'MCP 收尾', nextSteps: ['补测试'] },
    });
    const finishPayload = JSON.parse(finish.content[0].text);
    assert.equal(finishPayload.ok, true, finish.content[0].text);
    assert.equal(finishPayload.passportRev, 2);

    const passportResource = await client.readResource({ uri: 'aihub://project/demo-app/passport' });
    const passportText = passportResource.contents[0].text;
    assert.match(passportText, /rev=2/);
    assert.match(passportText, /MCP 全链路/);

    const board = await client.readResource({ uri: 'aihub://project/demo-app/board' });
    assert.match(board.contents[0].text, /补测试/);

    const projects = await client.readResource({ uri: 'aihub://projects' });
    assert.match(projects.contents[0].text, /demo-app/);

    const prompts = await client.listPrompts();
    assert.deepEqual(
      prompts.prompts.map((prompt) => prompt.name).sort(),
      ['aihub-audit-fix', 'aihub-handoff', 'aihub-onboard'],
    );
    const onboard = await client.getPrompt({ name: 'aihub-onboard', arguments: { slug: 'demo-app' } });
    assert.match(onboard.messages[0].content.text, /project\.context/);

    const logs = await client.callTool({ name: 'log.list', arguments: { slug: 'demo-app', limit: 10 } });
    const logPayload = JSON.parse(logs.content[0].text);
    assert.equal(logPayload.length, 2);

    const findings = await client.callTool({ name: 'audit.findings', arguments: { slug: 'demo-app' } });
    assert.ok(Array.isArray(JSON.parse(findings.content[0].text)));
  } finally {
    await client.close().catch(() => undefined);
    rmSync(fixture.base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});
