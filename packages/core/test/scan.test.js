import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { initHub, openHub, scanProjects } from '../dist/index.js';

const LEAK_MARKER = 'PROMPT_TEXT_MUST_NOT_LEAK';

function zstd(buffer) {
  return zlib.zstdCompressSync(buffer);
}

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** 构造一个完整的假环境：三类智能体会话 + 若干项目 + 一个工作区容器 */
function makeFixture() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-scan-'));
  const home = path.join(base, 'home');
  const appData = path.join(base, 'appdata');
  mkdirSync(appData, { recursive: true });

  const projectA = path.join(base, 'projects', 'smart-desk');
  mkdirSync(path.join(projectA, '.git'), { recursive: true });
  writeFile(path.join(projectA, 'package.json'), JSON.stringify({ name: 'smart-desk', scripts: { test: 'vitest' } }));
  writeFile(path.join(projectA, 'tsconfig.json'), '{}');
  writeFile(path.join(projectA, 'src', 'index.ts'), 'export const a = 1;\n');
  writeFile(path.join(projectA, 'src', 'index.test.ts'), 'test("a", () => {});\n');

  const projectB = path.join(base, 'projects', 'resume-parser');
  writeFile(path.join(projectB, 'pyproject.toml'), '[project]\nname = "resume-parser"\n');
  writeFile(path.join(projectB, 'main.py'), 'print("hi")\n');
  writeFile(path.join(projectB, 'tests', 'test_main.py'), 'def test_a():\n    pass\n');
  writeFile(path.join(projectB, '.env'), 'API_KEY=SHOULD_NOT_BE_IN_REPORT\n');

  // 工作区容器：本身不是项目，但装着 3 个子项目
  const container = path.join(base, 'workspace');
  for (const name of ['p1', 'p2', 'p3']) {
    writeFile(path.join(container, name, 'package.json'), JSON.stringify({ name }));
    writeFile(path.join(container, name, 'index.js'), 'console.log(1);\n');
  }

  // Codex：zstd jsonl，第一行 session_meta 带 cwd，第二行是绝不能泄漏的对话内容
  const codexSession = path.join(home, '.codex', 'sessions', '2026', '01', '01', 'rollout-2026-01-01T00-00-00-abc.jsonl.zst');
  const codexLines = [
    JSON.stringify({ type: 'session_meta', payload: { session_id: 'cx-1', cwd: projectA, timestamp: '2026-01-01T00:00:00Z', cli_version: '0.1.0' } }),
    JSON.stringify({ type: 'response_item', payload: { content: LEAK_MARKER } }),
  ].join('\n');
  mkdirSync(path.dirname(codexSession), { recursive: true });
  writeFileSync(codexSession, zstd(codexLines));
  // 同项目但 cwd 是子目录：应归一到 git 根
  const codexSub = path.join(home, '.codex', 'sessions', '2026', '01', '02', 'rollout-2026-01-02T00-00-00-def.jsonl.zst');
  mkdirSync(path.dirname(codexSub), { recursive: true });
  writeFileSync(
    codexSub,
    zstd(JSON.stringify({ type: 'session_meta', payload: { session_id: 'cx-2', cwd: path.join(projectA, 'src') } })),
  );

  // DSH：session.v4.jsonl.zstd，首行 header 含 cwd
  const dshSession = path.join(home, '.dsh', 'sessions', '--D-base--', 'session-xyz', 'session.v4.jsonl.zstd');
  mkdirSync(path.dirname(dshSession), { recursive: true });
  writeFileSync(
    dshSession,
    zstd(
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'dsh-1',
        createdAt: '2026-01-03T00:00:00Z',
        cwd: projectA,
        agentPreset: 'default',
      }),
    ),
  );

  // Claude：明文 jsonl，cwd 在记录里
  const claudeFile = path.join(home, '.claude', 'projects', 'D--base-projects-resume-parser', 'uuid-1.jsonl');
  mkdirSync(path.dirname(claudeFile), { recursive: true });
  writeFileSync(
    claudeFile,
    [
      JSON.stringify({ type: 'user', sessionId: 'cl-1', cwd: projectB, timestamp: '2026-01-04T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', content: LEAK_MARKER }),
    ].join('\n'),
  );

  // 容器里的一次会话：容器本身应被跳过
  const containerSession = path.join(home, '.codex', 'sessions', '2026', '01', '05', 'rollout-2026-01-05T00-00-00-ghi.jsonl.zst');
  mkdirSync(path.dirname(containerSession), { recursive: true });
  writeFileSync(
    containerSession,
    zstd(JSON.stringify({ type: 'session_meta', payload: { session_id: 'cx-3', cwd: container } })),
  );

  const env = { ...process.env, USERPROFILE: home, APPDATA: appData, CODEX_HOME: path.join(home, '.codex'), DSH_HOME: path.join(home, '.dsh'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  delete env.AIHUB_HOME;
  return { base, home, env, projectA, projectB, container };
}

test('扫描：三类适配器 → 归一项目根 → 去重 → 隐私不泄漏', async () => {
  const fixture = makeFixture();
  const hubRoot = path.join(fixture.base, 'hub');
  try {
    await initHub({ root: hubRoot, env: fixture.env });
    const hub = await openHub({ root: hubRoot });
    try {
      const report = await scanProjects({
        db: hub.db,
        hubRoot,
        hubProjectsDir: hub.paths.projectsDir,
        env: fixture.env,
        includeDirectories: false,
        detectRemotes: false,
        allowTempPaths: true,
      });

      const byPath = new Map(report.candidates.map((candidate) => [path.resolve(candidate.path), candidate]));
      const projectA = byPath.get(path.resolve(fixture.projectA));
      const projectB = byPath.get(path.resolve(fixture.projectB));
      assert.ok(projectA, '应发现 smart-desk');
      assert.ok(projectB, '应发现 resume-parser');

      // 归一 + 去重：Codex 两个会话（其中一个 cwd 是 src/）+ DSH 一个 = 3 条证据
      assert.equal(projectA.sessionCount, 3);
      assert.deepEqual(projectA.agentIds, ['codex', 'dsh']);
      assert.deepEqual(projectA.agentIds, [...projectA.agentIds].sort((a, b) => ['codex', 'dsh', 'claude'].indexOf(a) - ['codex', 'dsh', 'claude'].indexOf(b)));
      assert.equal(projectA.source, 'session');
      assert.ok(projectA.languages.includes('TypeScript'));
      assert.equal(projectA.isGitRepo, true);
      assert.equal(projectA.suggestedSlug, 'smart-desk');
      assert.equal(projectA.recommendedMode, 'in-place');
      assert.ok(projectA.sessionCount > 0);

      assert.deepEqual(projectB.agentIds, ['claude']);
      assert.ok(projectB.languages.includes('Python'));
      assert.ok(projectB.sensitive.some((item) => item.startsWith('.env')), '应标记 .env 敏感文件');

      // 工作区容器不应成为候选
      assert.equal(byPath.has(path.resolve(fixture.container)), false);
      assert.ok(report.warnings.some((warning) => warning.includes('工作区容器')));

      // 隐私：报告与缓存都不能包含会话正文
      const serialized = JSON.stringify(report);
      assert.equal(serialized.includes(LEAK_MARKER), false);
      const cached = hub.db.all("SELECT value FROM cache_entries WHERE kind = 'scan'");
      assert.equal(JSON.stringify(cached).includes(LEAK_MARKER), false);
      assert.ok(cached.length >= 4);

      // 第二次扫描应命中缓存（更省时）
      const second = await scanProjects({
        db: hub.db,
        hubRoot,
        hubProjectsDir: hub.paths.projectsDir,
        env: fixture.env,
        includeDirectories: false,
        detectRemotes: false,
        allowTempPaths: true,
      });
      const codexStat = second.adapters.find((adapter) => adapter.id === 'codex');
      assert.ok(codexStat && codexStat.filesCached >= 3, `期望缓存命中，实际 ${JSON.stringify(codexStat)}`);
      assert.equal(second.candidates.length, report.candidates.length);
    } finally {
      hub.close();
    }
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test('扫描：目录特征发现 + 同名冲突标记', async () => {
  const fixture = makeFixture();
  const hubRoot = path.join(fixture.base, 'hub');
  // 两个同名项目，放在不同目录（目录扫描按 roots 限定到这里，避免全盘扫描）
  const dirRoot = path.join(fixture.base, 'workspace');
  const dupA = path.join(dirRoot, 'demo-app');
  const dupB = path.join(dirRoot, 'nested', 'demo-app');
  for (const dir of [dupA, dupB]) {
    writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo-app' }));
    writeFile(path.join(dir, 'index.js'), 'console.log(1);\n');
  }
  try {
    await initHub({ root: hubRoot, env: fixture.env });
    const hub = await openHub({ root: hubRoot });
    try {
      const report = await scanProjects({
        db: hub.db,
        hubRoot,
        hubProjectsDir: hub.paths.projectsDir,
        env: fixture.env,
        roots: [dirRoot],
        includeDirectories: true,
        detectRemotes: false,
      });
      const names = report.candidates.map((candidate) => candidate.path);
      assert.ok(names.some((name) => name.endsWith(path.join('demo-app'))));
      const merged = report.candidates.find((candidate) => path.resolve(candidate.path) === path.resolve(dupA));
      assert.ok(merged);
      assert.equal(merged.source, 'directory');
      assert.equal(merged.sessionCount, 0);
      assert.ok(merged.conflicts.length >= 1, '两个同名 demo-app 应互相标记冲突');
      assert.ok(report.stats.fromDirectories >= 2);
    } finally {
      hub.close();
    }
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});
