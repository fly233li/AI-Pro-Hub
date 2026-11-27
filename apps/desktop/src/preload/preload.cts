/**
 * 沙箱 preload（CommonJS）：只暴露最小 API。
 * 通道名与 packages/shared/src/constants.ts 的 IPC 常量保持一致。
 * 注意：sandbox: true 下 preload 只能 require electron 内置模块，因此不使用 ESM/TS import。
 */
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = {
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
};

const api = {
  getAppInfo: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.appInfo),
  getDoctorReport: (options?: { force?: boolean }): Promise<unknown> =>
    ipcRenderer.invoke(CHANNELS.doctorReport, options ?? {}),
  getHubInfo: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.hubInfo),
  initHub: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.initHub),
  openPath: (path: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.openPath, { path }),
  getProjects: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.projectsList),
  getLastScan: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.scanLast),
  startScan: (options?: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.scanStart, options ?? {}),
  buildImportPlan: (options?: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.importPlan, options ?? {}),
  executeImport: (options: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.importExecute, options),
  undoImport: (token: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.importUndo, { token }),
  verifyPassport: (slug: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.passportVerify, { slug }),
  uiOverview: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiOverview),
  uiProjectDetail: (slug: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiProjectDetail, { slug }),
  uiAuditPlan: (slug: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiAuditPlan, { slug }),
  uiAuditRun: (slug: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiAuditRun, { slug }),
  uiAuditFindings: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiAuditFindings, payload),
  uiResolveFinding: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiResolveFinding, payload),
  uiAuditRules: (slug: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiAuditRules, { slug }),
  uiCompileRule: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiCompileRule, payload),
  uiExportRule: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiExportRule, payload),
  uiL1Pack: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiL1Pack, payload),
  uiTickets: (payload?: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiTickets, payload ?? {}),
  uiResolveTicket: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiResolveTicket, payload),
  uiAgentsStatus: (payload?: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiAgentsStatus, payload ?? {}),
  uiInjectInstructions: (slug: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiInjectInstructions, { slug }),
  uiInstallMcp: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiInstallMcp, payload),
  uiRepoPlan: (slug: string): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiRepoPlan, { slug }),
  uiRepoPush: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiRepoPush, payload),
  uiAbortSession: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiAbortSession, payload),
  uiSettingsGet: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiSettingsGet),
  uiSettingsSet: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiSettingsSet, payload),
  uiDiagnosticsExport: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiDiagnosticsExport),
  uiGithubStatus: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiGithubStatus),
  uiGithubSetToken: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiGithubSetToken, payload),
  uiGithubClearToken: (): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiGithubClearToken),
  uiRepoCreate: (payload: Record<string, unknown>): Promise<unknown> => ipcRenderer.invoke(CHANNELS.uiRepoCreate, payload),
  onGotoPage: (callback: (payload: { page: string; action: string | null }) => void): (() => void) => {
    const listener = (_event: unknown, payload: { page: string; action: string | null }) => callback(payload);
    ipcRenderer.on(CHANNELS.gotoPage, listener);
    return () => ipcRenderer.removeListener(CHANNELS.gotoPage, listener);
  },
};

contextBridge.exposeInMainWorld('aihub', api);
