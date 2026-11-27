import type { AgentRecord, ImportMode, Project, ProjectStatus } from '@aihub/shared';
import { createId } from '../ids.js';
import type { SqliteDatabase } from './sqlite.js';

/* ---------------- projects ---------------- */

interface ProjectRow {
  id: string;
  slug: string;
  display_name: string;
  path: string;
  link_path: string | null;
  repo_url: string | null;
  default_branch: string;
  dev_branch: string;
  status: ProjectStatus;
  import_mode: ImportMode;
  health_score: number | null;
  created_at: string;
  last_activity_at: string | null;
}

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    slug: row.slug,
    displayName: row.display_name,
    path: row.path,
    linkPath: row.link_path,
    repoUrl: row.repo_url,
    defaultBranch: row.default_branch,
    devBranch: row.dev_branch,
    status: row.status,
    importMode: row.import_mode,
    healthScore: row.health_score,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
  };
}

export interface ProjectInsert {
  slug: string;
  displayName: string;
  path: string;
  linkPath?: string | null;
  repoUrl?: string | null;
  defaultBranch?: string;
  devBranch?: string;
  status?: ProjectStatus;
  importMode?: ImportMode;
  healthScore?: number | null;
  lastActivityAt?: string | null;
}

export class ProjectsRepo {
  constructor(private readonly db: SqliteDatabase) {}

  count(): number {
    return this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM projects')?.c ?? 0;
  }

  list(options: { status?: ProjectStatus; limit?: number; offset?: number } = {}): Project[] {
    const params: Array<string | number> = [];
    let sql = 'SELECT * FROM projects';
    if (options.status) {
      sql += ' WHERE status = ?';
      params.push(options.status);
    }
    sql += ' ORDER BY last_activity_at DESC, created_at DESC';
    sql += ' LIMIT ? OFFSET ?';
    params.push(options.limit ?? 100, options.offset ?? 0);
    return this.db.all<ProjectRow>(sql, params).map(toProject);
  }

  getBySlug(slug: string): Project | null {
    const row = this.db.get<ProjectRow>('SELECT * FROM projects WHERE slug = ?', [slug]);
    return row ? toProject(row) : null;
  }

  insert(input: ProjectInsert): Project {
    const id = createId('proj');
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO projects (
        id, slug, display_name, path, link_path, repo_url, default_branch, dev_branch,
        status, import_mode, health_score, created_at, last_activity_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.slug,
        input.displayName,
        input.path,
        input.linkPath ?? null,
        input.repoUrl ?? null,
        input.defaultBranch ?? 'main',
        input.devBranch ?? 'dev',
        input.status ?? 'active',
        input.importMode ?? 'in-place',
        input.healthScore ?? null,
        now,
        input.lastActivityAt ?? null,
      ],
    );
    const created = this.getBySlug(input.slug);
    if (!created) throw new Error('项目写入后读取失败');
    return created;
  }

  updateStatus(slug: string, status: ProjectStatus): boolean {
    const result = this.db.run('UPDATE projects SET status = ? WHERE slug = ?', [status, slug]);
    return result.changes > 0;
  }

  touch(slug: string, iso = new Date().toISOString()): void {
    this.db.run('UPDATE projects SET last_activity_at = ? WHERE slug = ?', [iso, slug]);
  }

  deleteBySlug(slug: string): boolean {
    const result = this.db.run('DELETE FROM projects WHERE slug = ?', [slug]);
    return result.changes > 0;
  }
}

/* ---------------- agents ---------------- */

interface AgentRow {
  id: string;
  kind: string;
  name: string;
  version: string | null;
  config_path: string | null;
  adapter: string | null;
  mode: string;
  last_seen_at: string | null;
}

function toAgent(row: AgentRow): AgentRecord {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    version: row.version,
    configPath: row.config_path,
    adapter: row.adapter,
    mode: row.mode,
    lastSeenAt: row.last_seen_at,
  };
}

export interface AgentUpsert {
  id: string;
  kind: string;
  name: string;
  version?: string | null;
  configPath?: string | null;
  adapter?: string | null;
  mode?: 'observer' | 'orchestrator';
  lastSeenAt?: string | null;
}

export class AgentsRepo {
  constructor(private readonly db: SqliteDatabase) {}

  count(): number {
    return this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM agents')?.c ?? 0;
  }

  list(): AgentRecord[] {
    return this.db.all<AgentRow>('SELECT * FROM agents ORDER BY last_seen_at DESC').map(toAgent);
  }

  upsert(input: AgentUpsert): AgentRecord {
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO agents (id, kind, name, version, config_path, adapter, mode, last_seen_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind,
         name = excluded.name,
         version = excluded.version,
         config_path = excluded.config_path,
         adapter = excluded.adapter,
         mode = excluded.mode,
         last_seen_at = excluded.last_seen_at,
         updated_at = excluded.updated_at`,
      [
        input.id,
        input.kind,
        input.name,
        input.version ?? null,
        input.configPath ?? null,
        input.adapter ?? null,
        input.mode ?? 'observer',
        input.lastSeenAt ?? null,
        now,
        now,
      ],
    );
    const row = this.db.get<AgentRow>('SELECT * FROM agents WHERE id = ?', [input.id]);
    if (!row) throw new Error('智能体写入后读取失败');
    return toAgent(row);
  }
}

/* ---------------- settings ---------------- */

export class SettingsRepo {
  constructor(private readonly db: SqliteDatabase) {}

  get(key: string): string | null {
    const row = this.db.get<{ value: string }>('SELECT value FROM settings WHERE "key" = ?', [key]);
    return row?.value ?? null;
  }

  getJson<T>(key: string): T | null {
    const raw = this.get(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  set(key: string, value: string): void {
    this.db.run(
      `INSERT INTO settings ("key", value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT("key") DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, new Date().toISOString()],
    );
  }

  setJson(key: string, value: unknown): void {
    this.set(key, JSON.stringify(value));
  }

  all(): Record<string, string> {
    const rows = this.db.all<{ key: string; value: string }>('SELECT "key" AS key, value FROM settings ORDER BY "key"');
    const out: Record<string, string> = {};
    for (const row of rows) out[row.key] = row.value;
    return out;
  }

  delete(key: string): void {
    this.db.run('DELETE FROM settings WHERE "key" = ?', [key]);
  }
}

/* ---------------- tickets ---------------- */

interface TicketRow {
  id: string;
  project_id: string | null;
  kind: string;
  severity: string;
  status: string;
  payload_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface TicketRecord {
  id: string;
  projectId: string | null;
  kind: string;
  severity: string;
  status: string;
  payload: unknown;
  createdAt: string;
  updatedAt: string;
}

function toTicket(row: TicketRow): TicketRecord {
  let payload: unknown = null;
  try {
    payload = row.payload_json !== null ? JSON.parse(row.payload_json) : null;
  } catch {
    payload = row.payload_json;
  }
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    severity: row.severity,
    status: row.status,
    payload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class TicketsRepo {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: { projectId: string | null; kind: string; severity?: string; payload?: unknown }): TicketRecord {
    const id = createId('tkt');
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO tickets (id, project_id, kind, severity, status, payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?)`,
      [id, input.projectId, input.kind, input.severity ?? 'P2', JSON.stringify(input.payload ?? null), now, now],
    );
    const row = this.db.get<TicketRow>('SELECT * FROM tickets WHERE id = ?', [id]);
    if (!row) throw new Error('工单写入后读取失败');
    return toTicket(row);
  }

  list(options: { status?: string; projectId?: string } = {}): TicketRecord[] {
    const params: string[] = [];
    let sql = 'SELECT * FROM tickets';
    const clauses: string[] = [];
    if (options.status !== undefined) {
      clauses.push('status = ?');
      params.push(options.status);
    }
    if (options.projectId !== undefined) {
      clauses.push('project_id = ?');
      params.push(options.projectId);
    }
    if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC LIMIT 200';
    return this.db.all<TicketRow>(sql, params).map(toTicket);
  }

  get(id: string): TicketRecord | null {
    const row = this.db.get<TicketRow>('SELECT * FROM tickets WHERE id = ?', [id]);
    return row ? toTicket(row) : null;
  }

  resolve(id: string, note?: string): boolean {
    const ticket = this.get(id);
    if (ticket === null) return false;
    const payload = ticket.payload !== null && typeof ticket.payload === 'object' ? (ticket.payload as Record<string, unknown>) : {};
    this.db.run('UPDATE tickets SET status = ?, payload_json = ?, updated_at = ? WHERE id = ?', [
      'resolved',
      JSON.stringify({ ...payload, ...(note !== undefined ? { resolutionNote: note } : {}), resolvedAt: new Date().toISOString() }),
      new Date().toISOString(),
      id,
    ]);
    return true;
  }
}