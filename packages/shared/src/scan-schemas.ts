/** 扫描与导入计划的跨进程契约：CLI --json、桌面 IPC、缓存文件共用同一套 schema */
import { z } from 'zod';
import { importModeSchema, type ImportMode } from './schemas.js';

export const scanSourceSchema = z.enum(['session', 'directory', 'both']);
export type ScanSource = z.infer<typeof scanSourceSchema>;

/** 与 DB 的 import_mode 对齐；ignore 仅用于计划建议 */
export { importModeSchema };
export type { ImportMode };

export const recommendedModeSchema = z.union([importModeSchema, z.literal('ignore')]);
export type RecommendedMode = z.infer<typeof recommendedModeSchema>;

export const scanCandidateSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  displayName: z.string().min(1),
  suggestedSlug: z.string().min(1),
  source: scanSourceSchema,
  agentIds: z.array(z.string()),
  sessionCount: z.number().int().nonnegative(),
  languages: z.array(z.string()),
  markers: z.array(z.string()),
  isGitRepo: z.boolean(),
  gitRemote: z.string().nullable(),
  fileCount: z.number().int().nonnegative(),
  sizeBytes: z.number().nonnegative(),
  lastActivityAt: z.string().nullable(),
  sensitive: z.array(z.string()),
  recommendedMode: recommendedModeSchema,
  reasons: z.array(z.string()),
  conflicts: z.array(z.string()),
  existingProjectSlug: z.string().nullable(),
  alreadyInHub: z.boolean(),
});
export type ScanCandidate = z.infer<typeof scanCandidateSchema>;

export const scanAdapterStatSchema = z.object({
  id: z.string(),
  name: z.string(),
  filesFound: z.number().int().nonnegative(),
  filesParsed: z.number().int().nonnegative(),
  filesCached: z.number().int().nonnegative(),
  filesSkipped: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  warnings: z.array(z.string()),
});
export type ScanAdapterStat = z.infer<typeof scanAdapterStatSchema>;

export const scanReportSchema = z.object({
  generatedAt: z.string(),
  durationMs: z.number().nonnegative(),
  hubRoot: z.string(),
  roots: z.array(z.string()),
  adapters: z.array(scanAdapterStatSchema),
  candidates: z.array(scanCandidateSchema),
  warnings: z.array(z.string()),
  stats: z.object({
    sessions: z.number().int().nonnegative(),
    projects: z.number().int().nonnegative(),
    fromSessions: z.number().int().nonnegative(),
    fromDirectories: z.number().int().nonnegative(),
    alreadyInHub: z.number().int().nonnegative(),
  }),
});
export type ScanReport = z.infer<typeof scanReportSchema>;

export const importPlanItemSchema = z.object({
  candidateId: z.string(),
  path: z.string(),
  displayName: z.string(),
  slug: z.string(),
  mode: recommendedModeSchema,
  action: z.enum(['import', 'skip', 'conflict']),
  reason: z.string(),
  willCreate: z.array(z.string()),
  warnings: z.array(z.string()),
});
export type ImportPlanItem = z.infer<typeof importPlanItemSchema>;

export const importPlanSchema = z.object({
  generatedAt: z.string(),
  hubRoot: z.string(),
  items: z.array(importPlanItemSchema),
  summary: z.object({
    total: z.number().int().nonnegative(),
    import: z.number().int().nonnegative(),
    skip: z.number().int().nonnegative(),
    conflict: z.number().int().nonnegative(),
    byMode: z.object({
      'in-place': z.number().int().nonnegative(),
      moved: z.number().int().nonnegative(),
      linked: z.number().int().nonnegative(),
      ignore: z.number().int().nonnegative(),
    }),
  }),
});
export type ImportPlan = z.infer<typeof importPlanSchema>;

export const importResultItemSchema = z.object({
  candidateId: z.string(),
  slug: z.string(),
  mode: importModeSchema,
  status: z.enum(['imported', 'skipped', 'failed']),
  projectPath: z.string().nullable(),
  backupPath: z.string().nullable(),
  undoToken: z.string().nullable(),
  error: z.string().nullable(),
});
export type ImportResultItem = z.infer<typeof importResultItemSchema>;

export const importResultSchema = z.object({
  generatedAt: z.string(),
  hubRoot: z.string(),
  items: z.array(importResultItemSchema),
});
export type ImportResult = z.infer<typeof importResultSchema>;

export const passportCheckSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['ok', 'warn', 'fail', 'skip']),
  detail: z.string(),
});
export type PassportCheck = z.infer<typeof passportCheckSchema>;

export const passportVerifyReportSchema = z.object({
  slug: z.string(),
  path: z.string(),
  ok: z.boolean(),
  rev: z.number().int().nullable(),
  checks: z.array(passportCheckSchema),
  summary: z.object({
    ok: z.number().int(),
    warn: z.number().int(),
    fail: z.number().int(),
    skip: z.number().int(),
  }),
});
export type PassportVerifyReport = z.infer<typeof passportVerifyReportSchema>;
