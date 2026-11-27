import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ProjectsRepo,
  SqliteDatabase,
  TicketsRepo,
  compileRuleFromFinding,
  getAgentCenterStatus,
  getHubOverview,
  getProjectDetail,
  initProjectPassport,
  listFindings,
  persistRule,
  resolveFinding,
  resolveTicket,
  runL0Baseline,
  runMigrations,
  saveBaselineToDb,
} from '../dist/index.js';

function writeFile(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeEnv() {
  const base = mkdtempSync(path.join(tmpdir(), 'aihub-ui-'));
  const projectDir = path.join(base, 'ui-demo');
  mkdirSync(projectDir, { recursive: true });
  writeFile(path.join(projectDir, 'README.md'), '# ui-demo\n');
  writeFile(path.join(projectDir, 'src', 'index.ts'), 'export const x = 1;\n');
  const db = new SqliteDatabase(':memory:');
  runMigrations(db);
  const project = new ProjectsRepo(db).insert({ slug: 'ui-demo', displayName: 'UI Demo', path: projectDir });
  return { base, projectDir, db, project };
}

test('UI 服务：总览聚合 / 项目详情 / 发现 / 工单 / 智能体状态', async () => {
  const { base, projectDir, db, project } = makeEnv();
  try {
    await initProjectPassport({ projectDir, slug: 'ui-demo', displayName: 'UI Demo', agents: ['codex'], db, projectId: project.id });
    const baseline = await runL0Baseline(projectDir, { slug: 'ui-demo' });
    saveBaselineToDb(db, project.id, baseline);
    const compiled = compileRuleFromFinding({ ruleId: 'todo', severity: 'P2', message: 'TODO 注释', pattern: '\\bTODO\\b', fileGlob: '**/*.ts' });
    assert.equal(compiled.ok, true);
    if (compiled.ok) await persistRule(projectDir, db, project.id, compiled.rule);
    const ticket = new TicketsRepo(db).create({ projectId: project.id, kind: 'conflict', severity: 'P1', payload: { conflicts: ['src/a.ts'] } });

    const overview = await getHubOverview(db);
    assert.equal(overview.counts.projects, 1);
    assert.equal(overview.counts.rules, 1);
    assert.equal(overview.counts.openTickets, 1);
    assert.ok(overview.counts.openFindings.total >= 1);
    assert.equal(overview.projects[0]?.slug, 'ui-demo');
    assert.ok(overview.recentRuns.length >= 1);

    const detail = await getProjectDetail(db, 'ui-demo');
    assert.ok(detail !== null);
    assert.equal(detail?.slug, 'ui-demo');
    assert.ok(detail?.state?.rev === 1);
    assert.ok((detail?.logs.length ?? 0) >= 1);
    assert.ok((detail?.findings.top.length ?? 0) >= 1);
    assert.equal(detail?.rules.length, 1);
    assert.ok((detail?.passportMarkdown ?? '').includes('PROJECT.md'));
    assert.equal(detail?.instructions.length, 2);

    const findings = listFindings(db, project.id, { status: 'open' });
    assert.ok(findings.length >= 1);
    assert.equal(resolveFinding(db, project.id, findings[0].id, 'waived', '测试豁免'), true);
    assert.equal(listFindings(db, project.id, { status: 'open' }).length, findings.length - 1);

    assert.equal(resolveTicket(db, ticket.id, '已处理'), true);
    const tickets = new TicketsRepo(db).list({ status: 'resolved' });
    assert.equal(tickets.length, 1);

    const center = await getAgentCenterStatus(path.join(base, 'hub'), {
      ...process.env,
      USERPROFILE: path.join(base, 'home'),
      CODEX_HOME: path.join(base, 'empty-codex'),
      AIHUB_CLAUDE_CONFIG: path.join(base, 'empty-claude.json'),
    });
    assert.equal(center.mcp.length, 3);
    assert.equal(center.mcp.every((target) => target.configured === false), true);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('UI 服务：项目不存在返回 null', async () => {
  const { base, db } = makeEnv();
  try {
    assert.equal(await getProjectDetail(db, 'not-exist'), null);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
});
