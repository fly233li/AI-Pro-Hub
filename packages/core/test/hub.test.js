import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HubError, getHubSnapshot, initHub, openHub, runDoctor } from '../dist/index.js';

function makeTempEnv() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-hub-'));
  const appData = path.join(base, 'appdata');
  mkdirSync(appData, { recursive: true });
  const env = { ...process.env, APPDATA: appData };
  delete env.AIHUB_HOME;
  return { base, env };
}

test('initHub 新建中枢并可幂等重入', async () => {
  const { base, env } = makeTempEnv();
  const hubRoot = path.join(base, 'hub');
  try {
    const first = await initHub({ root: hubRoot, env });
    assert.equal(first.created, true);
    assert.equal(first.schemaVersion, 3);
    assert.ok(first.locatorPath.startsWith(appDataOf(env)));

    const second = await initHub({ root: hubRoot, env });
    assert.equal(second.created, false);
    assert.equal(second.schemaVersion, 3);

    const snapshot = await getHubSnapshot({ root: hubRoot, env });
    assert.equal(snapshot.initialized, true);
    assert.equal(snapshot.dbExists, true);
    assert.equal(snapshot.dbSchemaVersion, 3);
    assert.equal(snapshot.projects, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('initHub 拒绝向非空且不像中枢的目录写入（需 force）', async () => {
  const { base, env } = makeTempEnv();
  const busy = path.join(base, 'busy');
  mkdirSync(busy, { recursive: true });
  writeFileSync(path.join(busy, 'keep.txt'), 'important');
  try {
    await assert.rejects(
      () => initHub({ root: busy, env }),
      (error) => error instanceof HubError && error.code === 'E_CONFLICT',
    );
    const forced = await initHub({ root: busy, env, force: true });
    assert.equal(forced.created, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('openHub 在未初始化目录上给出 E_ENV 与可执行提示', async () => {
  const { base, env } = makeTempEnv();
  try {
    await assert.rejects(
      () => openHub({ root: path.join(base, 'missing') }),
      (error) => error instanceof HubError && error.code === 'E_ENV' && /aihub init/.test(error.hint ?? ''),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('runDoctor 未初始化时仍健康（warn 不阻塞）', async () => {
  const { base, env } = makeTempEnv();
  const hubRoot = path.join(base, 'hub');
  try {
    const report = await runDoctor({ hubRoot, env, includeAgents: false });
    assert.equal(report.healthy, true);
    assert.equal(report.summary.fail, 0);
    assert.ok(report.summary.warn >= 1);
    const database = report.checks.find((check) => check.id === 'hub-database');
    assert.equal(database?.status, 'skip');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('runDoctor 初始化后数据库检查通过且报告可被 schema 解析', async () => {
  const { base, env } = makeTempEnv();
  const hubRoot = path.join(base, 'hub');
  try {
    await initHub({ root: hubRoot, env });
    const report = await runDoctor({ hubRoot, env, includeAgents: false });
    assert.equal(report.healthy, true);
    assert.equal(report.hub.initialized, true);
    assert.equal(report.hub.dbSchemaVersion, 3);
    const database = report.checks.find((check) => check.id === 'hub-database');
    assert.equal(database?.status, 'ok');
    assert.match(database?.detail ?? '', /schema v3/);
    // 结果形状（键名）稳定，桌面端与 CLI --json 共用
    assert.deepEqual(Object.keys(report.summary).sort(), ['fail', 'ok', 'skip', 'warn']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function appDataOf(env) {
  return path.join(env.APPDATA, 'aihub');
}
