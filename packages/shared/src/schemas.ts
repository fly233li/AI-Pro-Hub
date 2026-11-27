/** 跨进程/跨命令边界的 schema：IPC、CLI --json、DB 映射都用同一套 zod 校验 */
import { z } from 'zod';

/* ---------------- 环境自检 ---------------- */

export const doctorStatusSchema = z.enum(['ok', 'warn', 'fail', 'skip']);
export type DoctorStatus = z.infer<typeof doctorStatusSchema>;

export const doctorCheckSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: doctorStatusSchema,
  detail: z.string(),
  hint: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type DoctorCheck = z.infer<typeof doctorCheckSchema>;

export const doctorSummarySchema = z.object({
  ok: z.number().int().nonnegative(),
  warn: z.number().int().nonnegative(),
  fail: z.number().int().nonnegative(),
  skip: z.number().int().nonnegative(),
});
export type DoctorSummary = z.infer<typeof doctorSummarySchema>;

export const runtimeInfoSchema = z.object({
  platform: z.string(),
  arch: z.string(),
  node: z.string(),
  electron: z.string().nullable(),
  cwd: z.string(),
});
export type RuntimeInfo = z.infer<typeof runtimeInfoSchema>;

export const hubSnapshotSchema = z.object({
  root: z.string(),
  initialized: z.boolean(),
  configPath: z.string(),
  locatorPath: z.string(),
  dbPath: z.string(),
  dbExists: z.boolean(),
  dbSchemaVersion: z.number().int().nullable(),
  projects: z.number().int().nonnegative(),
  agents: z.number().int().nonnegative(),
});
export type HubSnapshot = z.infer<typeof hubSnapshotSchema>;

export const doctorReportSchema = z.object({
  app: z.string(),
  appVersion: z.string(),
  schemaVersion: z.number().int(),
  generatedAt: z.string(),
  durationMs: z.number().nonnegative(),
  runtime: runtimeInfoSchema,
  hub: hubSnapshotSchema,
  checks: z.array(doctorCheckSchema),
  summary: doctorSummarySchema,
  healthy: z.boolean(),
});
export type DoctorReport = z.infer<typeof doctorReportSchema>;

/* ---------------- 项目/智能体 ---------------- */

export const projectStatusSchema = z.enum(['active', 'paused', 'archived']);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

export const importModeSchema = z.enum(['in-place', 'moved', 'linked']);
export type ImportMode = z.infer<typeof importModeSchema>;

export const projectSchema = z.object({
  id: z.string(),
  slug: z.string(),
  displayName: z.string(),
  path: z.string(),
  linkPath: z.string().nullable(),
  repoUrl: z.string().nullable(),
  defaultBranch: z.string(),
  devBranch: z.string(),
  status: projectStatusSchema,
  importMode: importModeSchema,
  healthScore: z.number().int().min(0).max(100).nullable(),
  createdAt: z.string(),
  lastActivityAt: z.string().nullable(),
});
export type Project = z.infer<typeof projectSchema>;

export const agentRecordSchema = z.object({
  id: z.string(),
  kind: z.string(),
  name: z.string(),
  version: z.string().nullable(),
  configPath: z.string().nullable(),
  adapter: z.string().nullable(),
  mode: z.string(),
  lastSeenAt: z.string().nullable(),
});
export type AgentRecord = z.infer<typeof agentRecordSchema>;

/* ---------------- IPC ---------------- */

export const appInfoSchema = z.object({
  name: z.string(),
  version: z.string(),
  electron: z.string().nullable(),
  chrome: z.string().nullable(),
  node: z.string(),
  locale: z.string(),
});
export type AppInfo = z.infer<typeof appInfoSchema>;

export const openPathPayloadSchema = z.object({
  path: z.string().min(1),
});
export type OpenPathPayload = z.infer<typeof openPathPayloadSchema>;

/* ---------------- 桌面端（M2）：项目 / 扫描 / 导入 ---------------- */

export const findingsBySeveritySchema = z.object({
  P0: z.number().int().nonnegative(),
  P1: z.number().int().nonnegative(),
  P2: z.number().int().nonnegative(),
  P3: z.number().int().nonnegative(),
});
export type FindingsBySeverity = z.infer<typeof findingsBySeveritySchema>;

export const managedProjectSchema = projectSchema.extend({
  findingsBySeverity: findingsBySeveritySchema,
  passportPath: z.string(),
  lastLogAt: z.string().nullable(),
});
export type ManagedProject = z.infer<typeof managedProjectSchema>;

export const importModeChoiceSchema = z.enum(['auto', 'in-place', 'moved', 'linked']);
export type ImportModeChoice = z.infer<typeof importModeChoiceSchema>;

export const scanStartPayloadSchema = z.object({
  days: z.number().int().positive().max(3650).optional(),
  includeDirectories: z.boolean().optional(),
  detectRemotes: z.boolean().optional(),
});
export type ScanStartPayload = z.infer<typeof scanStartPayloadSchema>;

export const importPlanPayloadSchema = z.object({
  selectedIds: z.array(z.string().min(1)).optional(),
  mode: importModeChoiceSchema.optional(),
});
export type ImportPlanPayload = z.infer<typeof importPlanPayloadSchema>;

export const importExecutePayloadSchema = importPlanPayloadSchema.extend({
  confirm: z.literal(true),
});
export type ImportExecutePayload = z.infer<typeof importExecutePayloadSchema>;

export const importUndoPayloadSchema = z.object({
  token: z.string().min(1),
});
export type ImportUndoPayload = z.infer<typeof importUndoPayloadSchema>;

export const passportVerifyPayloadSchema = z.object({
  slug: z.string().min(1),
});
export type PassportVerifyPayload = z.infer<typeof passportVerifyPayloadSchema>;

/* ---------------- 桌面 UI（M6） ---------------- */

export const uiSlugPayloadSchema = z.object({ slug: z.string().min(1) });
export const uiOptionalSlugPayloadSchema = z.object({ slug: z.string().min(1).optional() }).default({});
export const uiAuditRunPayloadSchema = z.object({ slug: z.string().min(1), level: z.enum(['L0']).default('L0') });
export const uiAuditFindingsPayloadSchema = z.object({
  slug: z.string().min(1),
  status: z.enum(['open', 'resolved', 'waived', 'stale']).optional(),
  severity: z.enum(['P0', 'P1', 'P2', 'P3']).optional(),
});
export const uiResolveFindingPayloadSchema = z.object({
  slug: z.string().min(1),
  findingId: z.string().min(1),
  status: z.enum(['open', 'resolved', 'waived', 'stale']),
  note: z.string().max(500).optional(),
});
export const uiCompileRulePayloadSchema = z.object({
  slug: z.string().min(1),
  rule: z.string().min(1).max(120),
  severity: z.enum(['P0', 'P1', 'P2', 'P3']),
  message: z.string().min(1).max(300),
  pattern: z.string().min(1).max(500),
  fileGlob: z.string().min(1).max(200),
});
export const uiExportRulePayloadSchema = z.object({
  slug: z.string().min(1),
  ruleId: z.string().min(1),
  format: z.enum(['eslint', 'semgrep', 'ruff']),
});
export const uiL1PackPayloadSchema = z.object({
  slug: z.string().min(1),
  budget: z.number().int().positive().max(50_000).optional(),
});
export const uiResolveTicketPayloadSchema = z.object({ ticketId: z.string().min(1), note: z.string().max(500).optional() });
export const uiInstallMcpPayloadSchema = z.object({ target: z.enum(['codex', 'claude', 'dsh']), dryRun: z.boolean().default(true) });
export const uiRepoPushPayloadSchema = z.object({ slug: z.string().min(1), confirm: z.boolean().default(false) });
export const uiAbortSessionPayloadSchema = z.object({ slug: z.string().min(1), sessionId: z.string().min(1) });

export type UiSlugPayload = z.infer<typeof uiSlugPayloadSchema>;
export type UiResolveFindingPayload = z.infer<typeof uiResolveFindingPayloadSchema>;
export type UiCompileRulePayload = z.infer<typeof uiCompileRulePayloadSchema>;
export type UiExportRulePayload = z.infer<typeof uiExportRulePayloadSchema>;
export type UiL1PackPayload = z.infer<typeof uiL1PackPayloadSchema>;
export type UiInstallMcpPayload = z.infer<typeof uiInstallMcpPayloadSchema>;
export type UiRepoPushPayload = z.infer<typeof uiRepoPushPayloadSchema>;
/* ---------------- M7 设置 / 诊断 ---------------- */

export const uiSettingsPatchSchema = z.object({
  autoUpdate: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  logLevel: z.enum(['debug', 'info', 'warn']).optional(),
  firstRunWizardDone: z.boolean().optional(),
});
export type UiSettingsPatch = z.infer<typeof uiSettingsPatchSchema>;
/* ---------------- GitHub 账号设置（M7.1） ---------------- */

export const uiGithubTokenPayloadSchema = z.object({ token: z.string().min(20).max(500) });
export const uiRepoCreatePayloadSchema = z.object({ slug: z.string().min(1), confirm: z.boolean().default(false) });

export type UiGithubTokenPayload = z.infer<typeof uiGithubTokenPayloadSchema>;
export type UiRepoCreatePayload = z.infer<typeof uiRepoCreatePayloadSchema>;