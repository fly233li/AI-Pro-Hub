import { sha256Hex } from '../hash.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import type { L0Baseline } from './l0.js';
import { l0FindingToInput, syncFindingsToDb, type FindingSyncSummary } from './lifecycle.js';

/**
 * 把一轮 L0 基线写入 DB：
 * - 写 audit_runs（幂等）
 * - finding 走生命周期同步（不再整表删除）：仍存在→保留；消失→resolved；回归→reopened
 */
export function saveBaselineToDb(
  db: SqliteDatabase,
  projectId: string,
  baseline: L0Baseline,
): { runId: string; inserted: number; lifecycle: FindingSyncSummary } {
  const dbRunId = `run_${sha256Hex(`${projectId}|${baseline.runId}`).slice(0, 18)}`;
  db.run(
    `INSERT INTO audit_runs (id, project_id, mode, tree_hash, ruleset_hash, model, findings_new, findings_resolved, tokens_used, duration_ms, report_path, created_at)
     VALUES (?, ?, 'L0', ?, 'l0-v1', NULL, ?, 0, 0, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       findings_new = excluded.findings_new,
       findings_resolved = excluded.findings_resolved,
       duration_ms = excluded.duration_ms,
       report_path = excluded.report_path`,
    [
      dbRunId,
      projectId,
      baseline.tree,
      baseline.summary.total,
      Math.round(Number(process.hrtime.bigint() / 1_000_000n) % 1000),
      'audit/baseline.json',
      baseline.generatedAt,
    ],
  );
  const lifecycle = syncFindingsToDb(
    db,
    projectId,
    dbRunId,
    baseline.findings.map(l0FindingToInput),
    new Date(baseline.generatedAt),
  );
  db.run('UPDATE audit_runs SET findings_new = ?, findings_resolved = ? WHERE id = ?', [
    lifecycle.newCount,
    lifecycle.resolvedCount,
    dbRunId,
  ]);
  return { runId: dbRunId, inserted: baseline.findings.length, lifecycle };
}
