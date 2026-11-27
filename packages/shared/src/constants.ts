/** 全局常量：只放不会随运行环境变化的值 */

export const APP_NAME = 'AI-Pro Hub';
export const APP_NAME_ZH = 'AI 项目中枢';
export const APP_ID = 'cn.aiprohub.desktop';
export const APP_VERSION = '0.7.1';

/** 数据层 schema 版本（迁移脚本按此递增） */
export const DB_SCHEMA_VERSION = 3;

/** node:sqlite 需要 Node >= 23.4；Electron 内置 Node 24 */
export const MIN_NODE_VERSION = '23.4.0';

export const DEFAULT_HUB_DIR_NAME = 'AI-Pro-Hub';
export const LOCATOR_FILE = 'locator.json';

/** 进程退出码：CLI 与桌面端共用语义 */
export const EXIT_CODE = {
  ok: 0,
  general: 1,
  usage: 2,
  validation: 3,
  conflict: 4,
  permission: 5,
  environment: 6,
} as const;

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

/** IPC 通道名，主进程 / preload / 渲染层共用，避免字符串漂移 */
export const IPC = {
  doctorReport: 'aihub:doctor-report',
  hubInfo: 'aihub:hub-info',
  initHub: 'aihub:init-hub',
  openPath: 'aihub:open-path',
  appInfo: 'aihub:app-info',
  projectsList: 'aihub:projects-list',
  scanLast: 'aihub:scan-last',
  scanStart: 'aihub:scan-start',
  importPlan: 'aihub:import-plan',
  importExecute: 'aihub:import-execute',
  importUndo: 'aihub:import-undo',
  passportVerify: 'aihub:passport-verify',
  uiOverview: 'aihub:ui-overview',
  uiProjectDetail: 'aihub:ui-project-detail',
  uiAuditPlan: 'aihub:ui-audit-plan',
  uiAuditRun: 'aihub:ui-audit-run',
  uiAuditFindings: 'aihub:ui-audit-findings',
  uiResolveFinding: 'aihub:ui-resolve-finding',
  uiAuditRules: 'aihub:ui-audit-rules',
  uiCompileRule: 'aihub:ui-compile-rule',
  uiExportRule: 'aihub:ui-export-rule',
  uiL1Pack: 'aihub:ui-l1-pack',
  uiTickets: 'aihub:ui-tickets',
  uiResolveTicket: 'aihub:ui-resolve-ticket',
  uiAgentsStatus: 'aihub:ui-agents-status',
  uiInjectInstructions: 'aihub:ui-inject-instructions',
  uiInstallMcp: 'aihub:ui-install-mcp',
  uiRepoPlan: 'aihub:ui-repo-plan',
  uiRepoPush: 'aihub:ui-repo-push',
  uiAbortSession: 'aihub:ui-abort-session',
  uiSettingsGet: 'aihub:ui-settings-get',
  uiSettingsSet: 'aihub:ui-settings-set',
  uiDiagnosticsExport: 'aihub:ui-diagnostics-export',
  uiGithubStatus: 'aihub:ui-github-status',
  uiGithubSetToken: 'aihub:ui-github-set-token',
  uiGithubClearToken: 'aihub:ui-github-clear-token',
  uiRepoCreate: 'aihub:ui-repo-create',
  gotoPage: 'aihub:goto-page',
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];
