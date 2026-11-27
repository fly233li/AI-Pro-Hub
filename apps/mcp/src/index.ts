#!/usr/bin/env node
import path from 'node:path';
import { z } from 'zod';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  HubError,
  ProjectsRepo,
  abortSession,
  appendLog,
  beginSession,
  buildContextPack,
  checkpointSession,
  finishSession,
  listActiveSessions,
  listLogEntries,
  localBranches,
  openHub,
  planProjectRepo,
  passportPaths,
  readActiveSession,
  readPassportState,
  resolveProjectByCwd,
  TicketsRepo,
  updateBoard,
  validateSession,
  verifyPassport,
  currentBranch,
} from '@aihub/core';
import { APP_VERSION } from '@aihub/shared';

type Hub = Awaited<ReturnType<typeof openHub>>;

const SERVER_NAME = 'aihub-mcp';

function text(value: string): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: value }] };
}

function json(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return text(JSON.stringify(value, null, 2));
}

function fail(error: unknown): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  const message = error instanceof HubError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
  const hint = error instanceof HubError && error.hint ? `\n提示：${error.hint}` : '';
  return { content: [{ type: 'text', text: `✖ ${message}${hint}` }], isError: true };
}

async function withHub<T>(fn: (hub: Hub) => Promise<T>): Promise<T> {
  const hub = await openHub();
  try {
    return await fn(hub);
  } finally {
    hub.close();
  }
}

interface ResolvedProject {
  projectDir: string;
  slug: string;
  rev: number;
}

/** slug 优先走中枢 DB；否则从 MCP 进程的 cwd 向上找受管项目 */
async function resolveProject(input: { slug?: string | undefined }): Promise<ResolvedProject> {
  if (input.slug !== undefined && input.slug.trim().length > 0) {
    const slug = input.slug.trim();
    return withHub(async (hub) => {
      const project = new ProjectsRepo(hub.db).getBySlug(slug);
      if (project === null) throw new HubError('E_VALIDATION', `找不到项目：${slug}`, { hint: 'project.list 查看已导入项目' });
      const state = await readPassportState(project.path);
      return { projectDir: project.path, slug, rev: state?.rev ?? 0 };
    });
  }
  const found = await resolveProjectByCwd(process.cwd());
  if (found === null) {
    throw new HubError('E_ENV', '当前目录不在任何受管项目内，且没有传 slug', { hint: '传 slug 参数，或在项目目录里启动 MCP server' });
  }
  return { projectDir: found.projectDir, slug: found.state.project.slug, rev: found.state.rev };
}

async function requireSession(projectDir: string, sessionId?: string) {
  const session = await readActiveSession(projectDir);
  if (session === null) {
    throw new HubError('E_VALIDATION', '没有进行中的会话：先调用 session.begin', { hint: 'session.begin({ agent, intent })' });
  }
  if (sessionId !== undefined && session.id !== sessionId) {
    throw new HubError('E_VALIDATION', `会话不匹配：当前是 ${session.id}`, { hint: 'session.list 或使用当前 sessionId' });
  }
  return session;
}

const slugArg = z.string().min(1).optional();

function registerTools(server: McpServer): void {
  /* ---------- 只读 ---------- */

  server.registerTool(
    'project.list',
    { title: '列出受管项目', description: '列出中枢里已导入的项目（slug / 路径 / 状态 / L0 发现计数）。' },
    async () =>
      withHub(async (hub) => {
        const projects = new ProjectsRepo(hub.db).list();
        return json(
          projects.map((project) => {
            const rows = hub.db.all<{ severity: string; c: number }>(
              `SELECT severity, COUNT(*) AS c FROM findings WHERE project_id = ? AND status = 'open' GROUP BY severity`,
              [project.id],
            );
            return { slug: project.slug, displayName: project.displayName, path: project.path, importMode: project.importMode, openFindings: rows };
          }),
        );
      }),
  );

  server.registerTool(
    'project.passport_head',
    {
      title: '读取护照头部',
      description: '轻量读取项目护照状态（rev / slug / 路径 / 命令数 / 未决发现），适合开工前校验信息版本。',
      inputSchema: { slug: slugArg },
    },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const state = await readPassportState(project.projectDir);
        if (state === null) throw new HubError('E_VALIDATION', '项目缺少护照');
        return json({
          slug: state.project.slug,
          displayName: state.project.displayName,
          path: state.project.path,
          rev: state.rev,
          branch: state.repo.branch,
          commands: state.commands,
          openBySeverity: state.audit.openBySeverity,
          lastAudit: state.audit.lastRunId,
          logSeq: state.log.seq,
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'project.context',
    {
      title: '编译上下文包',
      description: '按等级与预算编译最小上下文（命令/红线/看板/模块/日志/未决发现）。开工前先调用它，不要整仓扫描。',
      inputSchema: {
        slug: slugArg,
        level: z.number().int().min(0).max(3).optional(),
        budget: z.number().int().positive().max(50_000).optional(),
        task: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const pack = await buildContextPack({
          projectDir: project.projectDir,
          ...(args.level !== undefined ? { level: args.level as 0 | 1 | 2 | 3 } : {}),
          ...(args.budget !== undefined ? { budget: args.budget } : {}),
          ...(args.task !== undefined ? { task: args.task } : {}),
        });
        return text(pack.markdown);
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'handoff.get',
    { title: '读取交接看板', description: '读取项目 .aihub/handoff/BOARD.md（认领/下一步/阻塞/最近交接）。', inputSchema: { slug: slugArg } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const fs = await import('node:fs/promises');
        const board = await fs.readFile(passportPaths(project.projectDir).boardFile, 'utf8').catch(() => '');
        return text(board.length > 0 ? board : '（看板为空）');
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'log.list',
    { title: '列出日志', description: '列出项目日志（倒序，最多 20 条）。', inputSchema: { slug: slugArg, limit: z.number().int().positive().max(50).optional() } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const entries = (await listLogEntries(project.projectDir)).slice(-1 * (args.limit ?? 10));
        return json(
          [...entries].reverse().map((entry) => ({
            id: entry.id,
            agent: entry.agent,
            type: entry.type,
            status: entry.status,
            intent: entry.intent,
            startedAt: entry.startedAt,
          })),
        );
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'audit.findings',
    { title: '查询 L0 发现', description: '查询项目未决发现（可按 severity 过滤）。', inputSchema: { slug: slugArg, severity: z.enum(['P0', 'P1', 'P2', 'P3']).optional() } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        return withHub(async (hub) => {
          const dbProject = new ProjectsRepo(hub.db).getBySlug(project.slug);
          if (dbProject === null) {
            const state = await readPassportState(project.projectDir);
            return json(state?.audit ?? {});
          }
          const params: Array<string | number> = [dbProject.id];
          let sql = `SELECT rule_id, severity, file, message, status, first_seen_at FROM findings WHERE project_id = ? AND status = 'open'`;
          if (args.severity !== undefined) {
            sql += ' AND severity = ?';
            params.push(args.severity);
          }
          sql += ' ORDER BY severity ASC LIMIT 50';
          return json(hub.db.all(sql, params));
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'git.status',
    { title: 'Git 状态', description: '项目 Git 工作区状态（是否干净 / 变更文件）。', inputSchema: { slug: slugArg } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const { gitStatus } = await import('@aihub/core');
        return json(await gitStatus(project.projectDir));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'passport.verify',
    { title: '校验护照', description: '校验 PROJECT.md 是否被手改/结构损坏（12 项检查）。', inputSchema: { slug: slugArg } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        return json(await verifyPassport(project.projectDir, { slug: project.slug }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  /* ---------- 会话（写） ---------- */

  server.registerTool(
    'session.begin',
    {
      title: '开始开发会话',
      description: '创建会话、申请路径租约，并返回上下文包。mode=worktree 时为本会话创建独立 worktree+分支（并行开发）。之后的写操作都必须带上 sessionId。',
      inputSchema: {
        slug: slugArg,
        agent: z.string().min(1).describe('codex | dsh | claude | 其它'),
        intent: z.string().min(1),
        scopes: z.array(z.string().min(1)).optional(),
        level: z.number().int().min(0).max(3).optional(),
        model: z.string().optional(),
        mode: z.enum(['shared', 'worktree']).optional(),
      },
    },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const hub = args.mode === 'worktree' ? await openHub() : null;
        try {
          const result = await beginSession({
            projectDir: project.projectDir,
            agent: args.agent,
            intent: args.intent,
            ...(args.scopes !== undefined ? { scopes: args.scopes } : {}),
            ...(args.level !== undefined ? { level: args.level as 0 | 1 | 2 | 3 } : {}),
            ...(args.model !== undefined ? { model: args.model } : {}),
            ...(args.mode !== undefined ? { mode: args.mode } : {}),
            ...(hub !== null ? { hubRoot: hub.root } : {}),
          });
          return json({
            sessionId: result.session.id,
            session: result.session,
            contextTokens: result.context.tokens,
            contextHash: result.context.hash,
            context: result.context.markdown,
          });
        } finally {
          hub?.close();
        }
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'session.checkpoint',
    {
      title: '提交检查点',
      description: 'git commit 当前改动（带 AIHUB trailers），不写日志。大改动中途也应调用。',
      inputSchema: { slug: slugArg, sessionId: z.string().min(1), summary: z.string().min(1) },
    },
    async (args) => {
      try {
        const project = await resolveProject(args);
        await requireSession(project.projectDir, args.sessionId);
        return json(await checkpointSession({ projectDir: project.projectDir, sessionId: args.sessionId, summary: args.summary }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'session.validate',
    { title: '运行验证', description: '运行护照登记的 test/lint/build 命令。', inputSchema: { slug: slugArg, sessionId: z.string().min(1) } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        await requireSession(project.projectDir, args.sessionId);
        return json(await validateSession({ projectDir: project.projectDir, sessionId: args.sessionId }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'session.finish',
    {
      title: '结束会话',
      description:
        '验证门 → 破坏性守卫 → 提交 → 重跑 L0 → 写日志/看板/护照 → 释放租约；worktree 模式会自动合流到 dev（squash 默认），冲突会返回 merge_conflict 与工单。',
      inputSchema: {
        slug: slugArg,
        sessionId: z.string().min(1),
        status: z.enum(['done', 'partial', 'blocked']).optional(),
        summary: z.string().optional(),
        nextSteps: z.array(z.string()).optional(),
        risks: z.array(z.string()).optional(),
        mergeMode: z.enum(['ff', 'squash', 'no-ff']).optional(),
        allowDestructive: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const session = await requireSession(project.projectDir, args.sessionId);
        const hub = await openHub().catch(() => null);
        try {
          const result = await finishSession({
            projectDir: project.projectDir,
            sessionId: session.id,
            ...(args.status !== undefined ? { status: args.status } : {}),
            summary: args.summary ?? '',
            nextSteps: args.nextSteps ?? [],
            risks: args.risks ?? [],
            ...(args.mergeMode !== undefined ? { mergeMode: args.mergeMode } : {}),
            ...(args.allowDestructive === true ? { allowDestructive: true } : {}),
            ...(hub !== null ? { db: hub.db, hubRoot: hub.root, hubPaths: hub.paths } : {}),
          });
          return json(result);
        } finally {
          hub?.close();
        }
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'session.abort',
    { title: '放弃会话', description: '释放租约并归档会话（不写日志、不改护照）。', inputSchema: { slug: slugArg, sessionId: z.string().min(1), reason: z.string().optional() } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        await requireSession(project.projectDir, args.sessionId);
        return json(await abortSession({ projectDir: project.projectDir, sessionId: args.sessionId, ...(args.reason !== undefined ? { reason: args.reason } : {}) }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'session.status',
    { title: '会话状态', description: '查看全部进行中的会话（worktree 模式可并行，返回 sessions 数组）。', inputSchema: { slug: slugArg } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const sessions = await listActiveSessions(project.projectDir);
        return json({ count: sessions.length, sessions });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'log.append',
    {
      title: '追加日志',
      description: '追加一篇会话日志（一会话一文件、带前序哈希）。通常由 finish 自动完成，QA/审计轮可手动追加。',
      inputSchema: {
        slug: slugArg,
        sessionId: z.string().min(1),
        type: z.string().min(1).describe('dev | qa | audit | tidy | fix'),
        body: z.string().min(1),
        status: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const session = await requireSession(project.projectDir, args.sessionId);
        const result = await appendLog(project.projectDir, {
          slug: project.slug,
          type: args.type,
          agent: session.agent,
          intent: session.intent,
          status: args.status ?? 'done',
          body: args.body,
          startedAt: session.startedAt,
        });
        return json({ id: result.entry.id, file: path.basename(result.entry.file), prev: result.entry.prev });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'handoff.update',
    {
      title: '更新看板',
      description: '更新交接看板的下一步/阻塞/最近交接（需要活动会话）。',
      inputSchema: {
        slug: slugArg,
        sessionId: z.string().min(1),
        nextSteps: z.array(z.string()).optional(),
        risks: z.array(z.string()).optional(),
        handoff: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const project = await resolveProject(args);
        await requireSession(project.projectDir, args.sessionId);
        await updateBoard(project.projectDir, {
          ...(args.nextSteps !== undefined ? { nextSteps: args.nextSteps } : {}),
          ...(args.risks !== undefined ? { risks: args.risks } : {}),
          ...(args.handoff !== undefined ? { handoff: args.handoff } : {}),
        });
        return text('✔ 看板已更新');
      } catch (error) {
        return fail(error);
      }
    },
  );

  /* ---------- Git / 仓库 / 工单（M4） ---------- */

  server.registerTool(
    'git.branches',
    { title: '本地分支与 worktree', description: '查看项目本地分支、当前分支和 worktree。', inputSchema: { slug: slugArg } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        return json({
          current: await currentBranch(project.projectDir),
          branches: await localBranches(project.projectDir),
          worktrees: await (await import('@aihub/core')).listWorktrees(project.projectDir),
        });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'repo.plan',
    { title: 'GitHub 建仓计划', description: '按中文名转拼音生成 AI-project-<slug> 仓库名并给出建仓计划（不写 GitHub）。', inputSchema: { slug: slugArg, owner: z.string().optional() } },
    async (args) => {
      try {
        const project = await resolveProject(args);
        const plan = await planProjectRepo({
          projectDir: project.projectDir,
          ...(args.owner !== undefined ? { owner: args.owner } : {}),
          private: true,
        });
        return json(plan);
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    'ticket.list',
    { title: '工单列表', description: '列出合流冲突等工单（可按项目/状态过滤）。', inputSchema: { slug: slugArg, status: z.string().optional() } },
    async (args) => {
      try {
        return await withHub(async (hub) => {
          const project = args.slug !== undefined ? new ProjectsRepo(hub.db).getBySlug(args.slug) : null;
          const list = new TicketsRepo(hub.db).list({
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(project !== null ? { projectId: project.id } : {}),
          });
          return json(list);
        });
      } catch (error) {
        return fail(error);
      }
    },
  );
}

function registerResources(server: McpServer): void {
  server.registerResource(
    'projects',
    'aihub://projects',
    { title: '受管项目列表', description: 'JSON 数组：slug / 路径 / 发现计数', mimeType: 'application/json' },
    async (uri) =>
      withHub(async (hub) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              new ProjectsRepo(hub.db).list().map((project) => ({ slug: project.slug, displayName: project.displayName, path: project.path })),
              null,
              2,
            ),
          },
        ],
      })),
  );

  const template = new ResourceTemplate('aihub://project/{slug}/{kind}', {
    list: async () =>
      withHub(async (hub) => {
        const resources = [];
        for (const project of new ProjectsRepo(hub.db).list()) {
          for (const kind of ['passport', 'board', 'context']) {
            resources.push({
              uri: `aihub://project/${project.slug}/${kind}`,
              name: `${project.slug}-${kind}`,
              mimeType: 'text/markdown',
            });
          }
        }
        return { resources };
      }),
  });

  server.registerResource(
    'project-docs',
    template,
    { title: '项目护照 / 看板 / 上下文', description: 'aihub://project/<slug>/passport|board|context', mimeType: 'text/markdown' },
    async (uri, variables) => {
      const slug = String(variables.slug ?? '');
      const kind = String(variables.kind ?? '');
      const project = await resolveProject({ slug });
      const fs = await import('node:fs/promises');
      let content = '';
      if (kind === 'passport') content = await fs.readFile(passportPaths(project.projectDir).passportFile, 'utf8');
      else if (kind === 'board') content = await fs.readFile(passportPaths(project.projectDir).boardFile, 'utf8');
      else if (kind === 'context') {
        const pack = await buildContextPack({ projectDir: project.projectDir, level: 1 });
        content = pack.markdown;
      } else {
        throw new HubError('E_VALIDATION', `未知资源类型：${kind}`);
      }
      return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text: content }] };
    },
  );
}

function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    'aihub-onboard',
    { title: '接手项目', description: '让智能体先读上下文、复述理解、给出计划，再请求开始会话。', argsSchema: { slug: z.string().optional() } },
    async (args) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              '你会接手一个由 AI-Pro Hub 管理的项目。请按顺序：',
              `1) 调用 project.context（slug=${args.slug ?? '<当前项目>'}，level 1），阅读返回的上下文包；`,
              '2) 用 5 行以内复述：项目是什么、怎么跑、红线有哪些、当前看板下一步；',
              '3) 给出本轮计划（≤5 条，标注涉及路径）；',
              '4) 调用 session.begin（agent=<你的名字>，intent=<本轮意图>，scopes=[涉及路径]），然后开始工作；',
              '5) 结束前必须 session.validate 通过，再 session.finish。',
              '',
              '不要整仓扫描；不要修改 .aihub 下生成物；日志只追加。',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'aihub-handoff',
    { title: '生成交接', description: '结束会话前生成交接摘要（完成/未完成/风险/下一步）。', argsSchema: { slug: z.string().optional() } },
    async (args) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请为项目 ${args.slug ?? '<当前项目>'} 生成交接摘要：`,
              '1) 完成：做了什么、验证命令与结果；',
              '2) 未完成：还剩什么、卡在哪；',
              '3) 风险：别动的文件/未验证的假设；',
              '4) 下一步（≤5 条，按优先级）。',
              '然后调用 session.finish，把 summary / nextSteps / risks 传进去，由 Hub 写入日志与看板。',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'aihub-audit-fix',
    { title: '按发现制定修复计划', description: '读取 L0 发现，输出优先级与修复计划（只提议，不直接改）。', argsSchema: { slug: z.string().optional() } },
    async (args) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请处理项目 ${args.slug ?? '<当前项目>'} 的审计发现：`,
              '1) 调用 audit.findings 获取未决问题（先 P0/P1）；',
              '2) 对每条给出：根因假设、最小修复、验证方式；',
              '3) 输出「本轮只修哪几条」的计划，得到用户确认后再开始会话。',
              '注意：不要在没有会话与租约的情况下直接改代码。',
            ].join('\n'),
          },
        },
      ],
    }),
  );
}

async function main(): Promise<void> {
  const server = new McpServer(
    { name: SERVER_NAME, version: `aihub/${APP_VERSION}` },
    {
      instructions:
        'AI-Pro Hub MCP server. 开工先 project.context，再 session.begin；结束前 session.validate → session.finish。写操作必须带 sessionId。',
      capabilities: { tools: {}, resources: {}, prompts: {} },
    },
  );
  registerTools(server);
  registerResources(server);
  registerPrompts(server);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${SERVER_NAME}] ready (cwd=${process.cwd()})`);
}

main().catch((error: unknown) => {
  console.error(`[${SERVER_NAME}] fatal:`, error);
  process.exit(1);
});
