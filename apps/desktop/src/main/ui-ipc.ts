import fs from 'node:fs/promises';
import path from 'node:path';
import type ElectronApi from 'electron';
import {
  IPC,
  uiAbortSessionPayloadSchema,
  uiAuditFindingsPayloadSchema,
  uiAuditRunPayloadSchema,
  uiCompileRulePayloadSchema,
  uiExportRulePayloadSchema,
  uiInstallMcpPayloadSchema,
  uiL1PackPayloadSchema,
  uiRepoPushPayloadSchema,
  uiResolveFindingPayloadSchema,
  uiResolveTicketPayloadSchema,
  uiSettingsPatchSchema,
  uiSlugPayloadSchema,
} from '@aihub/shared';
import {
  HubError,
  ProjectsRepo,
  abortSession,
  agentInstructionStatus,
  buildL1AuditPack,
  compileRuleFromFinding,
  createLogger,
  exportDiagnostics,
  exportRule,
  getHubSettings,
  getAgentCenterStatus,
  getHubOverview,
  getProjectDetail,
  githubAuthStatus,
  injectManagedBlocks,
  installMcpServer,
  listFindings,
  listRuleRows,
  listTickets,
  loadCompiledRules,
  openHub,
  persistRule,
  planIncrementalAudit,
  planProjectRepo,
  pushProject,
  recordAuditModules,
  resolveFinding,
  resolveTicket,
  runL0Baseline,
  saveBaselineToDb,
  toHubError,
  updateHubSettings,
  type CompiledRule,
} from '@aihub/core';

type IpcMain = ElectronApi.IpcMain;
type Hub = Awaited<ReturnType<typeof openHub>>;

export type UiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; hint: string | null } };

export interface UiIpcOptions {
  appRoot: string;
  app: ElectronApi.App;
  env?: NodeJS.ProcessEnv;
}

/**
 * M6 桌面端数据接口：所有 handler 统一返回 {ok,data|error} 信封，
 * 只做编排，业务逻辑在 core（可被 CLI/测试复用）。
 */
export function registerUiIpcHandlers(ipcMain: IpcMain, options: UiIpcOptions): void {
  const logger = createLogger({ level: 'info', scope: 'desktop:ui' });
  const env = options.env ?? process.env;
  const mcpEntry = env.AIHUB_MCP_ENTRY?.trim() || path.resolve(options.appRoot, '..', 'mcp', 'dist', 'index.js');

  async function withHub<T>(fn: (hub: Hub) => Promise<T>): Promise<T> {
    const hub = await openHub({ logger });
    try {
      return await fn(hub);
    } finally {
      hub.close();
    }
  }

  async function projectBySlug(hub: Hub, slug: string) {
    const project = new ProjectsRepo(hub.db).getBySlug(slug);
    if (project === null) throw new HubError('E_VALIDATION', `找不到项目：${slug}`, { hint: '先在「扫描导入」页导入项目' });
    return project;
  }

  function handle<T>(fn: (event: unknown, raw: unknown) => Promise<T>) {
    return async (event: unknown, raw: unknown): Promise<UiEnvelope<T>> => {
      try {
        return { ok: true, data: await fn(event, raw) };
      } catch (error) {
        const hubError = toHubError(error);
        logger.warn('UI IPC 失败', { code: hubError.code, message: hubError.message });
        return { ok: false, error: { code: hubError.code, message: hubError.message, hint: hubError.hint ?? null } };
      }
    };
  }

  /* ---------- 总览 / 项目 ---------- */

  ipcMain.handle(
    IPC.uiOverview,
    handle(async (_event: unknown, _raw: unknown) => withHub((hub) => getHubOverview(hub.db))),
  );

  ipcMain.handle(
    IPC.uiProjectDetail,
    handle(async (_event, raw: unknown) => {
      const payload = uiSlugPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const detail = await getProjectDetail(hub.db, payload.slug);
        if (detail === null) throw new HubError('E_VALIDATION', `找不到项目：${payload.slug}`);
        return detail;
      });
    }),
  );

  /* ---------- 审计 ---------- */

  ipcMain.handle(
    IPC.uiAuditPlan,
    handle(async (_event, raw: unknown) => {
      const payload = uiSlugPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        return planIncrementalAudit({ projectDir: project.path, db: hub.db, projectId: project.id, persist: true });
      });
    }),
  );

  ipcMain.handle(
    IPC.uiAuditRun,
    handle(async (_event, raw: unknown) => {
      const payload = uiAuditRunPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        const plan = await planIncrementalAudit({ projectDir: project.path, db: hub.db, projectId: project.id, persist: true });
        const baseline = await runL0Baseline(project.path, { slug: project.slug });
        const saved = saveBaselineToDb(hub.db, project.id, baseline);
        recordAuditModules(hub.db, project.id, plan, saved.runId, 'L0');
        return {
          runId: saved.runId,
          findings: baseline.summary,
          lifecycle: saved.lifecycle,
          plan: { auditedModules: plan.auditedModules, skippedModules: plan.skippedModules.length, savedPercent: plan.savedPercent },
        };
      });
    }),
  );

  ipcMain.handle(
    IPC.uiAuditFindings,
    handle(async (_event, raw: unknown) => {
      const payload = uiAuditFindingsPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        return listFindings(hub.db, project.id, {
          ...(payload.status !== undefined ? { status: payload.status } : {}),
          ...(payload.severity !== undefined ? { severity: payload.severity } : {}),
        });
      });
    }),
  );

  ipcMain.handle(
    IPC.uiResolveFinding,
    handle(async (_event, raw: unknown) => {
      const payload = uiResolveFindingPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        const ok = resolveFinding(hub.db, project.id, payload.findingId, payload.status, payload.note);
        if (!ok) throw new HubError('E_VALIDATION', `找不到发现：${payload.findingId}`);
        return { ok: true };
      });
    }),
  );

  ipcMain.handle(
    IPC.uiAuditRules,
    handle(async (_event, raw: unknown) => {
      const payload = uiSlugPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        return listRuleRows(hub.db, project.id);
      });
    }),
  );

  ipcMain.handle(
    IPC.uiCompileRule,
    handle(async (_event, raw: unknown) => {
      const payload = uiCompileRulePayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        const compiled = compileRuleFromFinding({
          ruleId: payload.rule,
          severity: payload.severity,
          message: payload.message,
          pattern: payload.pattern,
          fileGlob: payload.fileGlob,
        });
        if (!compiled.ok) throw new HubError('E_VALIDATION', compiled.error);
        const bodyPath = await persistRule(project.path, hub.db, project.id, compiled.rule);
        return { rule: compiled.rule, bodyPath };
      });
    }),
  );

  ipcMain.handle(
    IPC.uiExportRule,
    handle(async (_event, raw: unknown) => {
      const payload = uiExportRulePayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        const rules = await loadCompiledRules(project.path, hub.db, project.id);
        let rule: CompiledRule | undefined = rules.find((item) => item.id === payload.ruleId);
        if (rule === undefined) {
          const rawFile = await fs.readFile(path.join(project.path, '.aihub', 'rules', `${payload.ruleId}.json`), 'utf8').catch(() => null);
          if (rawFile !== null) rule = JSON.parse(rawFile) as CompiledRule;
        }
        if (rule === undefined) throw new HubError('E_VALIDATION', `找不到规则：${payload.ruleId}`);
        return { content: exportRule(rule, payload.format), format: payload.format };
      });
    }),
  );

  ipcMain.handle(
    IPC.uiL1Pack,
    handle(async (_event, raw: unknown) => {
      const payload = uiL1PackPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        const plan = await planIncrementalAudit({ projectDir: project.path, db: hub.db, projectId: project.id, persist: false });
        const rules = await loadCompiledRules(project.path, hub.db, project.id);
        const pack = await buildL1AuditPack({
          projectDir: project.path,
          db: hub.db,
          projectId: project.id,
          plan,
          rules,
          ...(payload.budget !== undefined ? { budget: payload.budget } : {}),
        });
        return {
          tokens: pack.tokens,
          budget: pack.budget,
          auditedModules: pack.auditedModules,
          includedModules: pack.includedModules,
          precheckFindings: pack.precheckFindings,
          openFindings: pack.openFindings,
          markdown: pack.markdown,
        };
      });
    }),
  );

  /* ---------- 工单 ---------- */

  ipcMain.handle(
    IPC.uiTickets,
    handle(async (_event: unknown, _raw: unknown) =>
      withHub(async (hub) => {
        const tickets = listTickets(hub.db);
        const projects = new ProjectsRepo(hub.db).list();
        const nameById = new Map(projects.map((project) => [project.id, `${project.displayName}（${project.slug}）`]));
        return tickets.map((ticket) => ({ ...ticket, projectLabel: ticket.projectId !== null ? (nameById.get(ticket.projectId) ?? null) : null }));
      }),
    ),
  );

  ipcMain.handle(
    IPC.uiResolveTicket,
    handle(async (_event, raw: unknown) => {
      const payload = uiResolveTicketPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const ok = resolveTicket(hub.db, payload.ticketId, payload.note);
        if (!ok) throw new HubError('E_VALIDATION', `找不到工单：${payload.ticketId}`);
        return { ok: true };
      });
    }),
  );

  /* ---------- 智能体 / MCP ---------- */

  ipcMain.handle(
    IPC.uiAgentsStatus,
    handle(async (_event, raw: unknown) => {
      const slug = typeof raw === 'object' && raw !== null && typeof (raw as { slug?: unknown }).slug === 'string' ? (raw as { slug: string }).slug : undefined;
      return withHub(async (hub) => {
        const center = await getAgentCenterStatus(hub.root, env);
        const project = slug !== undefined ? await projectBySlug(hub, slug) : null;
        const instructions = project !== null ? await agentInstructionStatus(project.path) : [];
        return { ...center, instructions, project: project !== null ? { slug: project.slug, path: project.path } : null };
      });
    }),
  );

  ipcMain.handle(
    IPC.uiInjectInstructions,
    handle(async (_event, raw: unknown) => {
      const payload = uiSlugPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        return injectManagedBlocks({ projectDir: project.path, slug: project.slug });
      });
    }),
  );

  ipcMain.handle(
    IPC.uiInstallMcp,
    handle(async (_event, raw: unknown) => {
      const payload = uiInstallMcpPayloadSchema.parse(raw);
      return installMcpServer({
        target: payload.target,
        server: { command: process.execPath, args: [mcpEntry] },
        env,
        dryRun: payload.dryRun,
      });
    }),
  );

  /* ---------- 仓库 ---------- */

  ipcMain.handle(
    IPC.uiRepoPlan,
    handle(async (_event, raw: unknown) => {
      const payload = uiSlugPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        const auth = await githubAuthStatus(env);
        const plan = await planProjectRepo({
          projectDir: project.path,
          owner: auth.login,
          private: true,
        });
        return { plan, auth };
      });
    }),
  );

  ipcMain.handle(
    IPC.uiRepoPush,
    handle(async (_event, raw: unknown) => {
      const payload = uiRepoPushPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        return pushProject(project.path, { dryRun: payload.confirm !== true, branches: ['main', 'dev'] });
      });
    }),
  );

  /* ---------- 设置 / 诊断 ---------- */

  ipcMain.handle(
    IPC.uiSettingsGet,
    handle(async (_event: unknown, _raw: unknown) =>
      withHub(async (hub) => getHubSettings(hub.db)),
    ),
  );

  ipcMain.handle(
    IPC.uiSettingsSet,
    handle(async (_event: unknown, raw: unknown) => {
      const patch = uiSettingsPatchSchema.parse(raw);
      return withHub(async (hub) => {
        const next = updateHubSettings(hub.db, patch);
        if (patch.autoStart !== undefined && options.app.isPackaged) {
          try {
            options.app.setLoginItemSettings({ openAtLogin: patch.autoStart, path: process.execPath });
            logger.info('开机自启设置已更新', { autoStart: patch.autoStart });
          } catch (error) {
            logger.warn('设置开机自启失败', { error: String(error) });
          }
        }
        return next;
      });
    }),
  );

  ipcMain.handle(
    IPC.uiDiagnosticsExport,
    handle(async (_event: unknown, _raw: unknown) =>
      withHub(async (hub) =>
        exportDiagnostics(hub.db, hub.root, {
          electron: process.versions.electron ?? null,
          chrome: process.versions.chrome ?? null,
          node: process.versions.node,
          platform: process.platform,
          arch: process.arch,
        }),
      ),
    ),
  );

  /* ---------- 会话 ---------- */

  ipcMain.handle(
    IPC.uiAbortSession,
    handle(async (_event, raw: unknown) => {
      const payload = uiAbortSessionPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        return abortSession({ projectDir: project.path, sessionId: payload.sessionId, reason: '桌面端手动放弃' });
      });
    }),
  );

}
