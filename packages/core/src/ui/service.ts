import fsp from 'node:fs/promises';
import path from 'node:path';
import { isDirectory } from '../fs-utils.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import { ProjectsRepo, TicketsRepo, type TicketRecord } from '../store/repositories.js';
import { readPassportState, passportPaths, listLogEntries, type LogEntry, type PassportState } from '../passport/state.js';
import { listActiveSessions, type ActiveSession } from '../session/types.js';
import { gitStatus, gitHead } from '../session/git.js';
import { localBranches, listWorktrees, type BranchInfo, type WorktreeInfo } from '../git/index.js';
import { listAuditModuleStates, type AuditModuleState } from '../audit/modules.js';
import { listRuleRows, type RuleRow } from '../audit/rules.js';
import { agentInstructionStatus } from '../agent/install.js';

export interface OverviewCounts {
  projects: number;
  openFindings: { P0: number; P1: number; P2: number; P3: number; total: number };
  openTickets: number;
  activeSessions: number;
  rules: number;
}

export interface ProjectSummaryRow {
  id: string;
  slug: string;
  displayName: string;
  path: string;
  importMode: string;
  status: string;
  openFindings: number;
  worstSeverity: string | null;
  rev: number | null;
  branch: string | null;
  dirty: boolean;
  updatedAt: string | null;
}

export interface ActiveSessionRow extends ActiveSession {
  slug: string;
}

export interface HubOverview {
  counts: OverviewCounts;
  projects: ProjectSummaryRow[];
  activeSessions: ActiveSessionRow[];
  recentTickets: TicketRecord[];
  recentRuns: Array<{ id: string; projectId: string; mode: string; findingsNew: number; findingsResolved: number; createdAt: string }>;
}

function countOpenFindings(db: SqliteDatabase, projectId?: string): OverviewCounts['openFindings'] {
  const rows =
    projectId !== undefined
      ? db.all<{ severity: string; c: number }>(`SELECT severity, COUNT(*) AS c FROM findings WHERE project_id = ? AND status = 'open' GROUP BY severity`, [projectId])
      : db.all<{ severity: string; c: number }>(`SELECT severity, COUNT(*) AS c FROM findings WHERE status = 'open' GROUP BY severity`);
  const result = { P0: 0, P1: 0, P2: 0, P3: 0, total: 0 };
  for (const row of rows) {
    if (row.severity === 'P0' || row.severity === 'P1' || row.severity === 'P2' || row.severity === 'P3') {
      result[row.severity] = row.c;
      result.total += row.c;
    }
  }
  return result;
}

async function projectDetailRow(db: SqliteDatabase, project: { id: string; slug: string; display_name: string; path: string; import_mode: string; status: string }): Promise<ProjectSummaryRow> {
  const state = await readPassportState(project.path).catch(() => null);
  const status = await gitStatus(project.path).catch(() => ({ isRepo: false, dirty: false, changed: [] as string[] }));
  const severityRows = db.all<{ severity: string }>(`SELECT DISTINCT severity FROM findings WHERE project_id = ? AND status = 'open' ORDER BY severity ASC`, [project.id]);
  const openCount = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM findings WHERE project_id = ? AND status = 'open'`, [project.id]);
  return {
    id: project.id,
    slug: project.slug,
    displayName: project.display_name,
    path: project.path,
    importMode: project.import_mode,
    status: project.status,
    openFindings: openCount?.c ?? 0,
    worstSeverity: severityRows[0]?.severity ?? null,
    rev: state?.rev ?? null,
    branch: state?.repo.branch ?? null,
    dirty: status.dirty,
    updatedAt: null,
  };
}

/** 桌面端总览：中枢级聚合（只读） */
export async function getHubOverview(db: SqliteDatabase): Promise<HubOverview> {
  const projectsRepo = new ProjectsRepo(db);
  const projects = projectsRepo.list();
  const activeSessions: ActiveSessionRow[] = [];
  const projectRows: ProjectSummaryRow[] = [];
  for (const project of projects) {
    const row = await projectDetailRow(db, {
      id: project.id,
      slug: project.slug,
      display_name: project.displayName,
      path: project.path,
      import_mode: project.importMode,
      status: project.status,
    });
    projectRows.push(row);
    if (await isDirectory(path.join(project.path, '.aihub'))) {
      for (const session of await listActiveSessions(project.path).catch(() => [])) activeSessions.push({ ...session, slug: project.slug });
    }
  }
  const ticketCount = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM tickets WHERE status = 'open'`);
  const ruleCount = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM rules WHERE enabled = 1`);
  const runs = db.all<{ id: string; project_id: string; mode: string; findings_new: number; findings_resolved: number; created_at: string }>(
    'SELECT id, project_id, mode, findings_new, findings_resolved, created_at FROM audit_runs ORDER BY created_at DESC LIMIT 8',
  );
  return {
    counts: {
      projects: projects.length,
      openFindings: countOpenFindings(db),
      openTickets: ticketCount?.c ?? 0,
      activeSessions: activeSessions.length,
      rules: ruleCount?.c ?? 0,
    },
    projects: projectRows,
    activeSessions,
    recentTickets: new TicketsRepo(db).list({ status: 'open' }).slice(0, 10),
    recentRuns: runs.map((run) => ({
      id: run.id,
      projectId: run.project_id,
      mode: run.mode,
      findingsNew: run.findings_new,
      findingsResolved: run.findings_resolved,
      createdAt: run.created_at,
    })),
  };
}

export interface ProjectDetail {
  slug: string;
  displayName: string;
  path: string;
  importMode: string;
  state: PassportState | null;
  logs: LogEntry[];
  sessions: ActiveSession[];
  git: { branch: string | null; head: string | null; dirty: boolean; changed: string[]; branches: BranchInfo[]; worktrees: WorktreeInfo[] };
  findings: { open: number; bySeverity: Array<{ severity: string; count: number }>; top: Array<Record<string, unknown>> };
  rules: RuleRow[];
  modules: AuditModuleState[];
  instructions: Array<{ file: string; present: boolean }>;
  passportMarkdown: string | null;
  boardMarkdown: string | null;
}

/** 项目详情：一次调用返回详情页需要的所有只读数据 */
export async function getProjectDetail(db: SqliteDatabase, slug: string): Promise<ProjectDetail | null> {
  const project = new ProjectsRepo(db).getBySlug(slug);
  if (project === null) return null;
  const state = await readPassportState(project.path).catch(() => null);
  const logs = await listLogEntries(project.path).catch(() => []);
  const sessions = await listActiveSessions(project.path).catch(() => []);
  const status = await gitStatus(project.path).catch(() => ({ isRepo: false, dirty: false, changed: [] as string[] }));
  const branches = await localBranches(project.path).catch(() => []);
  const worktrees = await listWorktrees(project.path).catch(() => []);
  const severityRows = db.all<{ severity: string; c: number }>(
    `SELECT severity, COUNT(*) AS c FROM findings WHERE project_id = ? AND status = 'open' GROUP BY severity ORDER BY severity ASC`,
    [project.id],
  );
  const openCount = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM findings WHERE project_id = ? AND status = 'open'`, [project.id]);
  const top = db.all<Record<string, unknown>>(
    `SELECT id, rule_id, severity, file, line, status, message, occurrences, reopened_count, first_seen_at, last_seen_at
     FROM findings WHERE project_id = ? AND status = 'open' ORDER BY severity ASC, last_seen_at DESC LIMIT 12`,
    [project.id],
  );
  const instructions = await agentInstructionStatus(project.path).catch(() => []);
  const paths = passportPaths(project.path);
  const passportMarkdown = await fsp.readFile(paths.passportFile, 'utf8').catch(() => null);
  const boardMarkdown = await fsp.readFile(paths.boardFile, 'utf8').catch(() => null);
  return {
    slug: project.slug,
    displayName: project.displayName,
    path: project.path,
    importMode: project.importMode,
    state,
    logs: logs.slice(-20).reverse(),
    sessions,
    git: {
      branch: state?.repo.branch ?? null,
      head: await gitHead(project.path).catch(() => null),
      dirty: status.dirty,
      changed: status.changed.slice(0, 50),
      branches,
      worktrees,
    },
    findings: {
      open: openCount?.c ?? 0,
      bySeverity: severityRows.map((row) => ({ severity: row.severity, count: row.c })),
      top,
    },
    rules: listRuleRows(db, project.id),
    modules: listAuditModuleStates(db, project.id),
    instructions,
    passportMarkdown,
    boardMarkdown,
  };
}

export interface FindingListRow {
  id: string;
  rule_id: string;
  severity: string;
  file: string | null;
  line: number | null;
  status: string;
  message: string | null;
  occurrences: number;
  reopened_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export function listFindings(
  db: SqliteDatabase,
  projectId: string,
  filters: { status?: string; severity?: string } = {},
): FindingListRow[] {
  const params: Array<string | number> = [projectId];
  let sql = `SELECT id, rule_id, severity, file, line, status, message, occurrences, reopened_count, first_seen_at, last_seen_at
             FROM findings WHERE project_id = ?`;
  if (filters.status !== undefined) {
    sql += ' AND status = ?';
    params.push(filters.status);
  }
  if (filters.severity !== undefined) {
    sql += ' AND severity = ?';
    params.push(filters.severity);
  }
  sql += ' ORDER BY severity ASC, last_seen_at DESC LIMIT 200';
  return db.all<FindingListRow>(sql, params);
}

export function resolveFinding(
  db: SqliteDatabase,
  projectId: string,
  findingId: string,
  status: 'open' | 'resolved' | 'waived' | 'stale',
  note?: string,
): boolean {
  const result = db.run('UPDATE findings SET status = ?, waived_reason = ? WHERE id = ? AND project_id = ?', [
    status,
    note ?? null,
    findingId,
    projectId,
  ]);
  return result.changes > 0;
}

export function listTickets(db: SqliteDatabase, filters: { status?: string; projectId?: string } = {}): TicketRecord[] {
  return new TicketsRepo(db).list(filters);
}

export function resolveTicket(db: SqliteDatabase, ticketId: string, note?: string): boolean {
  return new TicketsRepo(db).resolve(ticketId, note);
}

export interface AgentMcpStatus {
  target: 'codex' | 'claude' | 'dsh';
  configPath: string | null;
  configured: boolean;
  label: string;
}

export interface AgentCenterStatus {
  mcp: AgentMcpStatus[];
  hubRoot: string;
}

/** 智能体中心：MCP 配置是否就绪（只读，不读取 token） */
export async function getAgentCenterStatus(hubRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<AgentCenterStatus> {
  const codexHome = env.CODEX_HOME?.trim();
  const codexPath = path.join(codexHome && codexHome.length > 0 ? codexHome : path.join(env.USERPROFILE ?? env.HOME ?? '', '.codex'), 'config.toml');
  const claudePath = env.AIHUB_CLAUDE_CONFIG?.trim() || path.join(env.USERPROFILE ?? env.HOME ?? '', '.claude.json');
  const codexText = await fsp.readFile(codexPath, 'utf8').catch(() => null);
  const claudeText = await fsp.readFile(claudePath, 'utf8').catch(() => null);
  const claudeConfigured = (() => {
    if (claudeText === null) return false;
    try {
      const parsed = JSON.parse(claudeText.charCodeAt(0) === 0xfeff ? claudeText.slice(1) : claudeText) as { mcpServers?: Record<string, unknown> };
      return parsed.mcpServers?.aihub !== undefined;
    } catch {
      return false;
    }
  })();
  return {
    hubRoot,
    mcp: [
      {
        target: 'codex',
        configPath: codexPath,
        configured: codexText !== null && codexText.includes('[mcp_servers.aihub]'),
        label: 'Codex',
      },
      {
        target: 'claude',
        configPath: claudePath,
        configured: claudeConfigured,
        label: 'Claude Code',
      },
      {
        target: 'dsh',
        configPath: null,
        configured: false,
        label: 'DeepSeek Harness（手动片段）',
      },
    ],
  };
}
