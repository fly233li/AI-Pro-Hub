import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  initProjectPassport,
  passportPaths,
  readPassportState,
  renderProjectPassport,
  runL0Baseline,
  verifyPassport,
} from '../dist/index.js';

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeProject() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-passport-'));
  const projectDir = path.join(base, 'demo-app');
  writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'demo-app', scripts: { test: 'vitest run', build: 'tsc' } }));
  writeFile(path.join(projectDir, 'README.md'), '# demo-app\n');
  writeFile(path.join(projectDir, 'src', 'index.ts'), 'export const a = 1;\n');
  writeFile(path.join(projectDir, 'tests', 'index.test.ts'), 'test("a", () => {});\n');
  writeFile(path.join(projectDir, '.env'), 'FAKE_TOKEN=not-a-real-secret\n');
  return { base, projectDir };
}

test('护照：首次导入渲染 + verify 全绿 + 日志链', async () => {
  const { base, projectDir } = makeProject();
  try {
    const result = await initProjectPassport({ projectDir, slug: 'demo-app', displayName: 'Demo App', agents: ['codex'] });
    assert.equal(result.created, true);
    assert.equal(result.state.rev, 1);
    assert.equal(result.state.log.seq, 1);
    assert.ok(result.verify.ok, JSON.stringify(result.verify.checks));
    assert.equal(result.verify.summary.fail, 0);
    assert.ok(result.verify.summary.ok >= 10);

    const paths = passportPaths(projectDir);
    const passportText = readFileSync(paths.passportFile, 'utf8');
    const state = await readPassportState(projectDir);
    assert.ok(state);
    assert.match(passportText, /<!-- aihub:meta/);
    assert.match(passportText, /## 6\. 约定与红线/);
    assert.match(passportText, /## 9\. 审计摘要/);
    assert.match(passportText, /## 附录 B · 目录清单/);
    assert.equal(state.passport.bodySha.length, 64);
    assert.ok(state.passport.lines > 100 && state.passport.lines <= 420);

    // 目录/模板/基线都在
    const files = ['.aihubignore', 'PROJECT.md', 'state.json', 'audit/baseline.json', 'context/architecture.md', 'handoff/BOARD.md', 'tasks/TASKS.md', 'log/INDEX.md'];
    for (const relativePath of files) {
      const full = path.join(paths.aihubDir, relativePath);
      assert.ok(readFileSync(full, 'utf8').length > 0, `缺少 ${relativePath}`);
    }

    // L0 应发现 .env 敏感文件（P1）
    assert.ok(result.baseline.findings.some((finding) => finding.ruleId === 'secrets/env-file-present'));

    // 幂等：再次 init 不重建
    const again = await initProjectPassport({ projectDir, slug: 'demo-app', displayName: 'Demo App', agents: ['codex'] });
    assert.equal(again.created, false);
    assert.equal(again.state.rev, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('护照：手改 PROJECT.md 会被 verify 检出，重新渲染可修复', async () => {
  const { base, projectDir } = makeProject();
  try {
    await initProjectPassport({ projectDir, slug: 'demo-app', displayName: 'Demo App', agents: [] });
    const paths = passportPaths(projectDir);
    writeFileSync(paths.passportFile, `${readFileSync(paths.passportFile, 'utf8')}\n\n手改的内容\n`, 'utf8');

    const broken = await verifyPassport(projectDir, { slug: 'demo-app' });
    assert.equal(broken.ok, false);
    assert.ok(broken.checks.some((check) => check.id === 'body-sha' && check.status === 'fail'));

    const rendered = await renderProjectPassport(projectDir);
    assert.ok(rendered.lines > 0);
    const fixed = await verifyPassport(projectDir, { slug: 'demo-app' });
    assert.equal(fixed.ok, true, JSON.stringify(fixed.checks));
    const state = await readPassportState(projectDir);
    assert.equal(state.rev, 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('L0：密钥命中为 P0 且证据被打码', async () => {
  const { base, projectDir } = makeProject();
  try {
    const fakeKey = 'sk-test0123456789abcdefghijklmn';
    writeFile(path.join(projectDir, 'src', 'leak.ts'), `export const key = "${fakeKey}";\n`);
    const baseline = await runL0Baseline(projectDir, { slug: 'demo-app' });
    const finding = baseline.findings.find((item) => item.ruleId === 'secrets/openai-key');
    assert.ok(finding, '应命中 openai-key 规则');
    assert.equal(finding.severity, 'P0');
    const serialized = JSON.stringify(baseline);
    assert.equal(serialized.includes(fakeKey), false, '基线中不能出现完整密钥');
    assert.ok(finding.evidence && finding.evidence.includes('***'));
    // 基线自身结构稳定
    assert.equal(baseline.summary.total, baseline.findings.length);
    assert.match(baseline.runId, /^L0-[0-9a-f]{12}$/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
