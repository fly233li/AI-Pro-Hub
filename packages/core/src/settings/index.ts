import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { APP_VERSION, DB_SCHEMA_VERSION } from '@aihub/shared';
import { ensureDir } from '../fs-utils.js';
import { SettingsRepo } from '../store/repositories.js';
import type { SqliteDatabase } from '../store/sqlite.js';

export type HubLogLevel = 'debug' | 'info' | 'warn';

export interface HubSettings {
  /** 自动更新：M7 默认关闭，当前版本不自动检查/下载 */
  autoUpdate: boolean;
  /** 开机自启：默认关闭；打包版显式开启后写入系统登录项 */
  autoStart: boolean;
  logLevel: HubLogLevel;
  /** 首次启动向导是否已看过（关闭/完成后置 true） */
  firstRunWizardDone: boolean;
}

export const DEFAULT_HUB_SETTINGS: HubSettings = {
  autoUpdate: false,
  autoStart: false,
  logLevel: 'info',
  firstRunWizardDone: false,
};

const SETTINGS_KEY = 'hub';

function sanitize(partial: unknown, base: HubSettings): HubSettings {
  const result: HubSettings = { ...base };
  if (partial === null || typeof partial !== 'object') return result;
  const input = partial as Record<string, unknown>;
  if (typeof input.autoUpdate === 'boolean') result.autoUpdate = input.autoUpdate;
  if (typeof input.autoStart === 'boolean') result.autoStart = input.autoStart;
  if (input.logLevel === 'debug' || input.logLevel === 'info' || input.logLevel === 'warn') result.logLevel = input.logLevel;
  if (typeof input.firstRunWizardDone === 'boolean') result.firstRunWizardDone = input.firstRunWizardDone;
  return result;
}

/** 读取中枢设置（未知/损坏值回退默认） */
export function getHubSettings(db: SqliteDatabase): HubSettings {
  const stored = new SettingsRepo(db).getJson<unknown>(SETTINGS_KEY);
  return sanitize(stored, DEFAULT_HUB_SETTINGS);
}

/** 局部更新中枢设置（只接受已知字段），返回更新后的完整设置 */
export function updateHubSettings(db: SqliteDatabase, patch: unknown): HubSettings {
  const current = getHubSettings(db);
  const next = sanitize(patch, current);
  new SettingsRepo(db).setJson(SETTINGS_KEY, next);
  return next;
}

export interface DiagnosticsReport {
  path: string;
  bytes: number;
  createdAt: string;
}

export interface DiagnosticsExtra {
  electron?: string | null;
  chrome?: string | null;
  node?: string | null;
  platform?: string;
  arch?: string;
}

/**
 * 导出诊断包：只包含版本、设置、计数、最近审计与运行环境；
 * 不包含会话内容、日志正文、token、项目文件内容。
 */
export async function exportDiagnostics(
  db: SqliteDatabase,
  hubRoot: string,
  extra: DiagnosticsExtra = {},
): Promise<DiagnosticsReport> {
  const now = new Date();
  const createdAt = now.toISOString();
  const count = (sql: string): number => db.get<{ c: number }>(sql)?.c ?? 0;
  const severityRows = db.all<{ severity: string; c: number }>(
    `SELECT severity, COUNT(*) AS c FROM findings WHERE status = 'open' GROUP BY severity`,
  );
  const projects = db.all<{ slug: string; display_name: string; status: string }>('SELECT slug, display_name, status FROM projects ORDER BY slug');
  const recentRuns = db.all<{ id: string; project_id: string; mode: string; findings_new: number; findings_resolved: number; created_at: string }>(
    'SELECT id, project_id, mode, findings_new, findings_resolved, created_at FROM audit_runs ORDER BY created_at DESC LIMIT 20',
  );
  const report = {
    schema: 1,
    generatedAt: createdAt,
    appVersion: APP_VERSION,
    dbSchemaVersion: DB_SCHEMA_VERSION,
    hubRoot,
    settings: getHubSettings(db),
    environment: {
      platform: extra.platform ?? process.platform,
      arch: extra.arch ?? process.arch,
      node: extra.node ?? process.version,
      electron: extra.electron ?? null,
      chrome: extra.chrome ?? null,
    },
    counts: {
      projects: projects.length,
      agents: count('SELECT COUNT(*) AS c FROM agents'),
      settings: count('SELECT COUNT(*) AS c FROM settings'),
      sessions: count('SELECT COUNT(*) AS c FROM sessions'),
      findingsOpen: severityRows.reduce((sum, row) => sum + row.c, 0),
      findingsBySeverity: Object.fromEntries(severityRows.map((row) => [row.severity, row.c])),
      ticketsOpen: count(`SELECT COUNT(*) AS c FROM tickets WHERE status = 'open'`),
      rulesEnabled: count('SELECT COUNT(*) AS c FROM rules WHERE enabled = 1'),
      auditRuns: count('SELECT COUNT(*) AS c FROM audit_runs'),
      fingerprints: count('SELECT COUNT(*) AS c FROM file_fingerprints'),
    },
    projects,
    recentRuns,
  };
  const dir = path.join(hubRoot, '_cache', 'diagnostics');
  await ensureDir(dir);
  const stamp = createdAt.replace(/[:.]/g, '-');
  const file = path.join(dir, `aihub-diagnostics-${stamp}.json.gz`);
  const buffer = zlib.gzipSync(Buffer.from(JSON.stringify(report, null, 2), 'utf8'));
  await fsp.writeFile(file, buffer);
  return { path: file, bytes: buffer.length, createdAt };
}

/* ---------------- GitHub 账号凭据（桌面端加密存储，CLI 仍可用 gh/GITHUB_TOKEN） ---------------- */

export interface GitHubCredentialRecord {
  login: string;
  /** Electron safeStorage 加密后的 base64；core 不接触明文 token */
  encryptedToken: string;
  updatedAt: string;
}

const GITHUB_CREDENTIAL_KEY = 'githubCredential';

export function getGitHubCredential(db: SqliteDatabase): GitHubCredentialRecord | null {
  const raw = new SettingsRepo(db).getJson<unknown>(GITHUB_CREDENTIAL_KEY);
  if (raw === null || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  if (typeof input.login !== 'string' || typeof input.encryptedToken !== 'string' || typeof input.updatedAt !== 'string') return null;
  return { login: input.login, encryptedToken: input.encryptedToken, updatedAt: input.updatedAt };
}

export function saveGitHubCredential(db: SqliteDatabase, credential: GitHubCredentialRecord): void {
  new SettingsRepo(db).setJson(GITHUB_CREDENTIAL_KEY, credential);
}

export function clearGitHubCredential(db: SqliteDatabase): void {
  new SettingsRepo(db).delete(GITHUB_CREDENTIAL_KEY);
}
