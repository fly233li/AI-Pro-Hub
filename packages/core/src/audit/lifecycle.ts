import { sha256Hex } from '../hash.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import type { L0Finding } from './l0.js';

export type FindingSeverity = 'P0' | 'P1' | 'P2' | 'P3';
export type FindingStatus = 'open' | 'resolved' | 'waived' | 'stale';

export interface FindingInput {
  ruleId: string;
  severity: FindingSeverity;
  file?: string | null;
  message: string;
  evidence?: string | null;
  modulePath?: string | null;
  line?: number | null;
}

export interface FindingSyncEntry {
  id: string;
  fingerprint: string;
  status: FindingStatus;
  isNew: boolean;
  isRegression: boolean;
  occurrences: number;
}

export interface FindingSyncSummary {
  total: number;
  newCount: number;
  resumedCount: number;
  resolvedCount: number;
  reopenedCount: number;
  unchangedCount: number;
  findings: FindingSyncEntry[];
}

/** 归一化消息：忽略大小写/空白/数字（行号），避免因为行号漂移产生"假新发现" */
export function normalizeFindingMessage(message: string): string {
  return message
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\b\d+\b/g, '#')
    .trim()
    .slice(0, 300);
}

/** 稳定指纹：规则 + 文件 + 归一化消息（不含行号/时间/runId） */
export function findingFingerprint(input: Pick<FindingInput, 'ruleId' | 'file' | 'message'>): string {
  const file = (input.file ?? '').replaceAll('\\', '/').toLowerCase();
  return sha256Hex([input.ruleId, file, normalizeFindingMessage(input.message)].join('|')).slice(0, 24);
}

export function findingId(projectId: string, fingerprint: string): string {
  return `F-${sha256Hex(`${projectId}|${fingerprint}`).slice(0, 14)}`;
}

export function modulePathForFile(file: string | null | undefined): string | null {
  if (file === null || file === undefined) return null;
  const normalized = file.replaceAll('\\', '/');
  const parts = normalized.split('/').filter((part) => part.length > 0);
  return parts.length > 1 ? (parts[0] as string) : '(root)';
}

interface FindingRow {
  id: string;
  fingerprint: string;
  status: FindingStatus;
  occurrences: number;
  reopened_count: number;
}

/**
 * finding 生命周期同步：
 * - 新发现 → open（occurrences=1）
 * - 仍存在 → 更新 last_seen、occurrences+1
 * - 曾 resolved/stale 又出现 → 重新 open、reopened_count+1（回归）
 * - waived 保持 waived（不打扰已确认忽略的项）
 * - 之前 open、本次未出现 → resolved + resolved_at
 */
export function syncFindingsToDb(
  db: SqliteDatabase,
  projectId: string,
  runId: string,
  inputs: readonly FindingInput[],
  now: Date = new Date(),
): FindingSyncSummary {
  const stamp = now.toISOString();
  const existingRows = db.all<FindingRow>(
    'SELECT id, fingerprint, status, occurrences, reopened_count FROM findings WHERE project_id = ?',
    [projectId],
  );
  const byFingerprint = new Map(existingRows.map((row) => [row.fingerprint, row]));
  const seen = new Set<string>();
  const summary: FindingSyncSummary = {
    total: inputs.length,
    newCount: 0,
    resumedCount: 0,
    resolvedCount: 0,
    reopenedCount: 0,
    unchangedCount: 0,
    findings: [],
  };

  db.transaction(() => {
    for (const input of inputs) {
      const fingerprint = findingFingerprint(input);
      seen.add(fingerprint);
      const modulePath = input.modulePath ?? modulePathForFile(input.file);
      const existing = byFingerprint.get(fingerprint);
      if (existing === undefined) {
        const id = findingId(projectId, fingerprint);
        db.run(
          `INSERT INTO findings (id, project_id, run_id, rule_id, severity, module_path, file, line, status, fingerprint, message, evidence, first_seen_at, last_seen_at, occurrences, reopened_count, last_run_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, 1, 0, ?)`,
          [
            id,
            projectId,
            runId,
            input.ruleId,
            input.severity,
            modulePath,
            input.file ?? null,
            input.line ?? null,
            fingerprint,
            input.message,
            input.evidence ?? null,
            stamp,
            stamp,
            runId,
          ],
        );
        summary.newCount++;
        summary.findings.push({ id, fingerprint, status: 'open', isNew: true, isRegression: false, occurrences: 1 });
        continue;
      }

      const wasResolved = existing.status === 'resolved' || existing.status === 'stale';
      const reopened = wasResolved;
      const nextStatus: FindingStatus = existing.status === 'waived' ? 'waived' : 'open';
      db.run(
        `UPDATE findings SET run_id = ?, last_run_id = ?, severity = ?, module_path = ?, file = ?, line = ?, status = ?, message = ?, evidence = ?,
           last_seen_at = ?, occurrences = occurrences + 1, reopened_count = reopened_count + ?, resolved_at = ?
         WHERE id = ?`,
        [
          runId,
          runId,
          input.severity,
          modulePath,
          input.file ?? null,
          input.line ?? null,
          nextStatus,
          input.message,
          input.evidence ?? null,
          stamp,
          reopened ? 1 : 0,
          reopened ? null : existing.status === 'resolved' || existing.status === 'stale' ? stamp : null,
          existing.id,
        ],
      );
      if (reopened) summary.reopenedCount++;
      else summary.unchangedCount++;
      summary.findings.push({
        id: existing.id,
        fingerprint,
        status: nextStatus,
        isNew: false,
        isRegression: reopened,
        occurrences: existing.occurrences + 1,
      });
    }

    for (const row of existingRows) {
      if (seen.has(row.fingerprint)) continue;
      if (row.status !== 'open') continue;
      db.run(`UPDATE findings SET status = 'resolved', resolved_at = ?, last_seen_at = last_seen_at WHERE id = ?`, [stamp, row.id]);
      summary.resolvedCount++;
    }
  });

  refreshModuleFindingCounts(db, projectId, now);
  return summary;
}

/** 把 open findings 计数回填到 audit_modules（供 UI/审计计划显示） */
export function refreshModuleFindingCounts(db: SqliteDatabase, projectId: string, now = new Date()): void {
  const rows = db.all<{ module_path: string | null; count: number }>(
    `SELECT module_path, COUNT(*) AS count FROM findings WHERE project_id = ? AND status = 'open' GROUP BY module_path`,
    [projectId],
  );
  db.transaction(() => {
    for (const row of rows) {
      if (row.module_path === null) continue;
      db.run('UPDATE audit_modules SET findings_open = ? WHERE project_id = ? AND path = ?', [row.count, projectId, row.module_path]);
    }
  });
  void now;
}

/** 把 L0 发现转换为生命周期输入 */
export function l0FindingToInput(finding: L0Finding): FindingInput {
  return {
    ruleId: finding.ruleId,
    severity: finding.severity,
    file: finding.file,
    message: finding.message.length > 0 ? finding.message : finding.title,
    evidence: finding.evidence,
  };
}
