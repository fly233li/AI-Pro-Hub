import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  AgentsRepo,
  ProjectsRepo,
  SettingsRepo,
  SqliteDatabase,
  currentSchemaVersion,
  runMigrations,
} from '../dist/index.js';

function withDb(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aihub-db-'));
  const db = new SqliteDatabase(path.join(dir, 'hub.sqlite'));
  try {
    return fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('迁移幂等：第一次应用 v1，第二次无操作', () => {
  withDb((db) => {
    const first = runMigrations(db);
    assert.deepEqual(first.applied, [1, 2, 3]);
    assert.equal(first.currentVersion, 3);
    assert.equal(first.alreadyCurrent, false);

    const second = runMigrations(db);
    assert.deepEqual(second.applied, []);
    assert.equal(second.alreadyCurrent, true);
    assert.equal(currentSchemaVersion(db), 3);
    assert.equal(db.getUserVersion(), 3);
  });
});

test('v1 schema 建出核心表与索引', () => {
  withDb((db) => {
    runMigrations(db);
    const tables = db
      .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .map((row) => row.name);
    for (const required of [
      'projects',
      'agents',
      'sessions',
      'modules',
      'audit_runs',
      'findings',
      'rules',
      'cache_entries',
      'git_ops',
      'tickets',
      'locks',
      'metrics_daily',
      'settings',
      '_migrations',
    ]) {
      assert.ok(tables.includes(required), `缺少表：${required}`);
    }
    const indexes = db
      .all("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
      .map((row) => row.name);
    assert.ok(indexes.length >= 5);
  });
});

test('仓储：项目 / 智能体 / 设置 可读写', () => {
  withDb((db) => {
    runMigrations(db);
    const projects = new ProjectsRepo(db);
    const agents = new AgentsRepo(db);
    const settings = new SettingsRepo(db);

    assert.equal(projects.count(), 0);
    const created = projects.insert({
      slug: 'smart-desk',
      displayName: '智能桌面助手',
      path: 'D:\\AI\\smart-desk',
      repoUrl: null,
    });
    assert.equal(created.slug, 'smart-desk');
    assert.equal(projects.count(), 1);
    assert.equal(projects.getBySlug('smart-desk')?.displayName, '智能桌面助手');
    assert.equal(projects.list()[0]?.id, created.id);

    const agent = agents.upsert({ id: 'codex', kind: 'codex', name: 'Codex' });
    assert.equal(agent.mode, 'observer');
    assert.equal(agents.count(), 1);
    agents.upsert({ id: 'codex', kind: 'codex', name: 'Codex', version: '26.11' });
    assert.equal(agents.list()[0]?.version, '26.11');

    settings.set('hub.theme', 'light');
    settings.setJson('audit.budget', { tokens: 8000 });
    assert.equal(settings.get('hub.theme'), 'light');
    assert.deepEqual(settings.getJson('audit.budget'), { tokens: 8000 });
    assert.equal(settings.get('missing'), null);
    settings.delete('hub.theme');
    assert.equal(settings.get('hub.theme'), null);
  });
});

test('事务失败会回滚', () => {
  withDb((db) => {
    runMigrations(db);
    const projects = new ProjectsRepo(db);
    assert.throws(() =>
      db.transaction(() => {
        projects.insert({ slug: 'temp', displayName: '临时', path: 'D:\\tmp' });
        throw new Error('boom');
      }),
    );
    assert.equal(projects.count(), 0);
  });
});
