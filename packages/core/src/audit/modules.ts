import type { SqliteDatabase } from '../store/sqlite.js';
import type { IncrementalAuditPlan } from './incremental.js';

/** 记录本轮审计覆盖的模块状态（供下一轮计划与 UI 展示） */
export function recordAuditModules(
  db: SqliteDatabase,
  projectId: string,
  plan: IncrementalAuditPlan,
  runId: string,
  level: 'L0' | 'L1' | 'L2' = 'L0',
  now: Date = new Date(),
): number {
  const stamp = now.toISOString();
  let updated = 0;
  db.transaction(() => {
    for (const decision of plan.decisions) {
      if (decision.reason === 'cached') continue;
      db.run(
        `INSERT INTO audit_modules (project_id, path, level, last_tree_hash, last_run_id, last_audited_at, findings_open)
         VALUES (?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(project_id, path) DO UPDATE SET
           level = excluded.level,
           last_tree_hash = excluded.last_tree_hash,
           last_run_id = excluded.last_run_id,
           last_audited_at = excluded.last_audited_at`,
        [projectId, decision.module, level, plan.rootHash, runId, stamp],
      );
      updated++;
    }
  });
  return updated;
}

export interface AuditModuleState {
  path: string;
  level: string;
  lastTreeHash: string | null;
  lastRunId: string | null;
  lastAuditedAt: string | null;
  findingsOpen: number;
}

export function listAuditModuleStates(db: SqliteDatabase, projectId: string): AuditModuleState[] {
  return db
    .all<{
      path: string;
      level: string;
      last_tree_hash: string | null;
      last_run_id: string | null;
      last_audited_at: string | null;
      findings_open: number;
    }>('SELECT path, level, last_tree_hash, last_run_id, last_audited_at, findings_open FROM audit_modules WHERE project_id = ? ORDER BY path', [projectId])
    .map((row) => ({
      path: row.path,
      level: row.level,
      lastTreeHash: row.last_tree_hash,
      lastRunId: row.last_run_id,
      lastAuditedAt: row.last_audited_at,
      findingsOpen: row.findings_open,
    }));
}
