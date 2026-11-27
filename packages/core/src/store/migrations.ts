import type { Logger } from '../logger.js';
import type { SqliteDatabase } from './sqlite.js';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/**
 * schema v1：与 docs/01 §15 的数据模型一致（按需精简了 M1 用不到的列）。
 * 规则：只增不改；改结构必须新增 migration 并升 DB_SCHEMA_VERSION。
 */
const SCHEMA_V1 = /* sql */ `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  path TEXT NOT NULL,
  repo_url TEXT,
  default_branch TEXT NOT NULL DEFAULT 'main',
  dev_branch TEXT NOT NULL DEFAULT 'dev',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','archived')),
  import_mode TEXT NOT NULL DEFAULT 'in-place' CHECK (import_mode IN ('in-place','moved','linked')),
  health_score INTEGER CHECK (health_score IS NULL OR (health_score BETWEEN 0 AND 100)),
  created_at TEXT NOT NULL,
  last_activity_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);
CREATE INDEX IF NOT EXISTS idx_projects_last_activity ON projects(last_activity_at DESC);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT,
  config_path TEXT,
  adapter TEXT,
  mode TEXT NOT NULL DEFAULT 'observer' CHECK (mode IN ('observer','orchestrator')),
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_id TEXT,
  type TEXT NOT NULL DEFAULT 'dev' CHECK (type IN ('dev','qa','audit','tidy','merge','fix')),
  intent TEXT NOT NULL DEFAULT '',
  branch TEXT,
  worktree TEXT,
  status TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed','working','checkpointed','validated','merging','merged','conflict','closed','aborted')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  llm_tokens INTEGER NOT NULL DEFAULT 0,
  log_path TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS modules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'dir',
  loc INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT,
  exports_json TEXT,
  deps_json TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, path)
);

CREATE TABLE IF NOT EXISTS audit_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('L0','L1','L2')),
  tree_hash TEXT,
  ruleset_hash TEXT,
  model TEXT,
  findings_new INTEGER NOT NULL DEFAULT 0,
  findings_resolved INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  report_path TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_runs_project ON audit_runs(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id TEXT,
  rule_id TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('P0','P1','P2','P3')),
  module_path TEXT,
  file TEXT,
  line INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','waived','stale')),
  fingerprint TEXT NOT NULL,
  message TEXT,
  evidence TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  waived_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_findings_project_status ON findings(project_id, status, severity);
CREATE INDEX IF NOT EXISTS idx_findings_fingerprint ON findings(fingerprint);

CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('builtin','generated','human')),
  language TEXT NOT NULL,
  body_path TEXT NOT NULL,
  precision REAL,
  hits INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cache_entries (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  invalidated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cache_entries_kind ON cache_entries(kind);

CREATE TABLE IF NOT EXISTS git_ops (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  ref_from TEXT,
  ref_to TEXT,
  result TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'P2',
  status TEXT NOT NULL DEFAULT 'open',
  payload_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS locks (
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  session_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (project_id, scope, session_id)
);

CREATE TABLE IF NOT EXISTS metrics_daily (
  date TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  tokens_used INTEGER NOT NULL DEFAULT 0,
  tokens_saved INTEGER NOT NULL DEFAULT 0,
  cache_hits INTEGER NOT NULL DEFAULT 0,
  audits INTEGER NOT NULL DEFAULT 0,
  findings_new INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date, project_id)
);

CREATE TABLE IF NOT EXISTS settings (
  "key" TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const SCHEMA_V2 = /* sql */ `
ALTER TABLE projects ADD COLUMN link_path TEXT;
`;

/** schema v3：M5 增量审计（文件/模块指纹、审计模块状态、finding 生命周期、规则元数据） */
const SCHEMA_V3 = /* sql */ `
CREATE TABLE IF NOT EXISTS file_fingerprints (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  raw_sha TEXT NOT NULL,
  ast_sha TEXT,
  size INTEGER NOT NULL,
  module_path TEXT NOT NULL,
  imports_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, path)
);
CREATE INDEX IF NOT EXISTS idx_file_fp_project_module ON file_fingerprints(project_id, module_path);

CREATE TABLE IF NOT EXISTS module_fingerprints (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  module_sha TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, path)
);

CREATE TABLE IF NOT EXISTS audit_modules (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'L0' CHECK (level IN ('L0','L1','L2')),
  last_tree_hash TEXT,
  last_run_id TEXT,
  last_audited_at TEXT,
  findings_open INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, path)
);

ALTER TABLE findings ADD COLUMN occurrences INTEGER NOT NULL DEFAULT 1;
ALTER TABLE findings ADD COLUMN reopened_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE findings ADD COLUMN resolved_at TEXT;
ALTER TABLE findings ADD COLUMN last_run_id TEXT;
ALTER TABLE rules ADD COLUMN name TEXT;
ALTER TABLE rules ADD COLUMN updated_at TEXT;
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: '0001-init', sql: SCHEMA_V1 },
  { version: 2, name: '0002-project-link', sql: SCHEMA_V2 },
  { version: 3, name: '0003-incremental-audit', sql: SCHEMA_V3 },
];

export interface MigrationResult {
  applied: number[];
  currentVersion: number;
  alreadyCurrent: boolean;
  total: number;
}

export function currentSchemaVersion(db: SqliteDatabase): number {
  const row = db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM _migrations');
  return row?.version ?? 0;
}

export function runMigrations(db: SqliteDatabase, logger?: Logger): MigrationResult {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db.all<{ version: number }>('SELECT version FROM _migrations ORDER BY version ASC');
  const applied = new Set(appliedRows.map((row) => row.version));
  const newlyApplied: number[] = [];

  for (const migration of [...MIGRATIONS].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.run('INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)', [
        migration.version,
        migration.name,
        new Date().toISOString(),
      ]);
      db.setUserVersion(migration.version);
    });
    newlyApplied.push(migration.version);
    logger?.info('migration applied', { version: migration.version, name: migration.name });
  }

  return {
    applied: newlyApplied,
    currentVersion: currentSchemaVersion(db),
    alreadyCurrent: newlyApplied.length === 0,
    total: MIGRATIONS.length,
  };
}
