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
  uiGithubTokenPayloadSchema,
  uiRepoCreatePayloadSchema,
  uiSettingsPatchSchema,
  uiSlugPayloadSchema,
} from '@aihub/shared';
import {
  GitHubClient,
  HubError,
  ProjectsRepo,
  abortSession,
  agentInstructionStatus,
  clearGitHubCredential,
  createRepoAndPush,
  buildL1AuditPack,
  compileRuleFromFinding,
  createLogger,
  exportDiagnostics,
  exportRule,
  getHubSettings,
  getAgentCenterStatus,
  getHubOverview,
  getProjectDetail,
  getGitHubCredential,
  githubAuthStatus,
  injectManagedBlocks,
  saveGitHubCredential,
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
  resolveGitHubAuth,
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

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface UiIpcOptions {
  appRoot: string;
  app: ElectronApi.App;
  safeStorage: SafeStorageLike;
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

  interface EffectiveGitHubAuth {
    token: string | null;
    login: string | null;
    source: 'settings' | 'gh' | 'env' | null;
    configured: { login: string; updatedAt: string } | null;
  }

  async function effectiveGitHubAuth(hub: Hub): Promise<EffectiveGitHubAuth> {
    const stored = getGitHubCredential(hub.db);
    const configured = stored !== null ? { login: stored.login, updatedAt: stored.updatedAt } : null;
    if (stored !== null && options.safeStorage.isEncryptionAvailable()) {
      try {
        const token = options.safeStorage.decryptString(Buffer.from(stored.encryptedToken, 'base64'));
        if (token.length > 0) return { token, login: stored.login, source: 'settings', configured };
      } catch {
        logger.warn('GitHub 令牌解密失败，回退到 gh/环境变量');
      }
    }
    const auth = await resolveGitHubAuth(env);
    if (auth !== null) {
      const status = await githubAuthStatus(env);
      return { token: auth.token, login: status.login, source: auth.source === 'gh' ? 'gh' : 'env', configured };
    }
    return { token: null, login: null, source: null, configured };
  }

  function effectiveAuthPayload(auth: EffectiveGitHubAuth, detected: Awaited<ReturnType<typeof githubAuthStatus>>): Record<string, unknown> {
    return {
      configured: auth.configured,
      effective: { login: auth.login, source: auth.source, hasToken: auth.token !== null },
      detected: { available: detected.available, source: detected.source, login: detected.login, hint: detected.hint },
    };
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
        const auth = await effectiveGitHubAuth(hub);
        const detected = await githubAuthStatus(env);
        const plan = await planProjectRepo({
          projectDir: project.path,
          owner: auth.login,
          private: true,
        });
        return { plan, auth: effectiveAuthPayload(auth, detected) };
      });
    }),
  );

  ipcMain.handle(
    IPC.uiRepoPush,
    handle(async (_event, raw: unknown) => {
      const payload = uiRepoPushPayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        const auth = await effectiveGitHubAuth(hub);
        return pushProject(project.path, {
          dryRun: payload.confirm !== true,
          branches: ['main', 'dev'],
          ...(auth.token !== null ? { token: auth.token } : {}),
        });
      });
    }),
  );

  ipcMain.handle(
    IPC.uiRepoCreate,
    handle(async (_event, raw: unknown) => {
      const payload = uiRepoCreatePayloadSchema.parse(raw);
      return withHub(async (hub) => {
        const project = await projectBySlug(hub, payload.slug);
        const auth = await effectiveGitHubAuth(hub);
        if (auth.token === null || auth.login === null) {
          throw new HubError('E_ENV', '没有可用的 GitHub 账号', { hint: '在「设置 → GitHub 账号」里填入 PAT，或先 gh auth login' });
        }
        const result = await createRepoAndPush({
          projectDir: project.path,
          client: new GitHubClient(auth.token),
          owner: auth.login,
          private: true,
          dryRun: payload.confirm !== true,
          token: auth.token,
        });
        const detected = await githubAuthStatus(env);
        return { ...result, auth: effectiveAuthPayload(auth, detected) };
      });
    }),
  );

  /* ---------- GitHub 账号 ---------- */

  ipcMain.handle(
    IPC.uiGithubStatus,
    handle(async (_event: unknown, _raw: unknown) =>
      withHub(async (hub) => {
        const auth = await effectiveGitHubAuth(hub);
        const detected = await githubAuthStatus(env);
        return effectiveAuthPayload(auth, detected);
      }),
    ),
  );

  ipcMain.handle(
    IPC.uiGithubSetToken,
    handle(async (_event: unknown, raw: unknown) => {
      const payload = uiGithubTokenPayloadSchema.parse(raw);
      if (!options.safeStorage.isEncryptionAvailable()) {
        throw new HubError('E_ENV', '系统加密不可用，无法安全保存 GitHub 令牌', { hint: '请改用 gh auth login 或 GITHUB_TOKEN 环境变量' });
      }
      const user = await new GitHubClient(payload.token).getUser();
      if (!user.ok) {
        throw new HubError('E_VALIDATION', `GitHub 令牌校验失败：${user.message}`, { hint: '确认 token 未过期且具备 repo 权限' });
      }
      const encrypted = options.safeStorage.encryptString(payload.token).toString('base64');
      return withHub(async (hub) => {
        saveGitHubCredential(hub.db, { login: user.data.login, encryptedToken: encrypted, updatedAt: new Date().toISOString() });
        const auth = await effectiveGitHubAuth(hub);
        const detected = await githubAuthStatus(env);
        return effectiveAuthPayload(auth, detected);
      });
    }),
  );

  ipcMain.handle(
    IPC.uiGithubClearToken,
    handle(async (_event: unknown, _raw: unknown) =>
      withHub(async (hub) => {
        clearGitHubCredential(hub.db);
        const auth = await effectiveGitHubAuth(hub);
        const detected = await githubAuthStatus(env);
        return effectiveAuthPayload(auth, detected);
      }),
    ),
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
