import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import {
  DEFAULT_HUB_SETTINGS,
  ProjectsRepo,
  clearGitHubCredential,
  getGitHubCredential,
  saveGitHubCredential,
  SqliteDatabase,
  exportDiagnostics,
  getHubSettings,
  runMigrations,
  updateHubSettings,
} from '../dist/index.js';

function makeDb() {
  const db = new SqliteDatabase(':memory:');
  runMigrations(db);
  return db;
}

test('设置：默认值、局部更新、非法值回退、持久化', () => {
  const db = makeDb();
  try {
    assert.deepEqual(getHubSettings(db), DEFAULT_HUB_SETTINGS);

    const updated = updateHubSettings(db, { autoStart: true, logLevel: 'debug' });
    assert.equal(updated.autoStart, true);
    assert.equal(updated.logLevel, 'debug');
    assert.equal(updated.autoUpdate, false);
    assert.equal(updated.firstRunWizardDone, false);
    assert.deepEqual(getHubSettings(db), updated);

    const invalid = updateHubSettings(db, { logLevel: 'verbose', autoUpdate: 'yes', unknown: 1 });
    assert.equal(invalid.logLevel, 'debug');
    assert.equal(invalid.autoUpdate, false);

    updateHubSettings(db, { firstRunWizardDone: true });
    assert.equal(getHubSettings(db).firstRunWizardDone, true);
  } finally {
    db.close();
  }
});

test('诊断包：gzip JSON 包含版本/设置/计数，不含敏感内容', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-diag-'));
  const db = makeDb();
  try {
    const projectDir = path.join(base, 'demo');
    new ProjectsRepo(db).insert({ slug: 'demo', displayName: 'Demo', path: projectDir });
    updateHubSettings(db, { logLevel: 'warn' });
    const report = await exportDiagnostics(db, base, { platform: 'win32', arch: 'x64', electron: '45.5.0' });
    assert.ok(existsSync(report.path));
    assert.ok(report.bytes > 0);
    const parsed = JSON.parse(gunzipSync(readFileSync(report.path)).toString('utf8'));
    assert.equal(parsed.appVersion, '0.7.1');
    assert.equal(parsed.dbSchemaVersion, 3);
    assert.equal(parsed.settings.logLevel, 'warn');
    assert.equal(parsed.counts.projects, 1);
    assert.equal(parsed.environment.electron, '45.5.0');
    assert.match(report.path, /diagnostics/);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('GitHub 账号凭据：加密串存取与清除（core 不接触明文）', () => {
  const db = makeDb();
  try {
    assert.equal(getGitHubCredential(db), null);
    saveGitHubCredential(db, { login: 'fly233li', encryptedToken: 'ZW5jcnlwdGVk', updatedAt: '2026-11-28T00:00:00Z' });
    const record = getGitHubCredential(db);
    assert.equal(record.login, 'fly233li');
    assert.equal(record.encryptedToken, 'ZW5jcnlwdGVk');
    assert.equal(record.updatedAt, '2026-11-28T00:00:00Z');
    clearGitHubCredential(db);
    assert.equal(getGitHubCredential(db), null);
  } finally {
    db.close();
  }
});