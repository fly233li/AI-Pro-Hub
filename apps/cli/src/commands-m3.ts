import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_CODE } from '@aihub/shared';
import {
  HubError,
  ProjectsRepo,
  abortSession,
  agentInstructionStatus,
  beginSession,
  buildContextPack,
  checkpointSession,
  finishSession,
  injectManagedBlocks,
  installMcpServer,
  listLogEntries,
  listSessions,
  openHub,
  readPassportState,
  resolveProjectByCwd,
  validateSession,
  writeJsonAtomic,
  type ContextLevel,
  type McpTarget,
} from '@aihub/core';
import { boolFlag, type ParsedArgs } from './args.js';
import type { CliContext } from './commands.js';
import { displayWidth, padDisplay, printJson } from './render.js';

type Hub = Awaited<ReturnType<typeof openHub>>;

function strict(parsed: ParsedArgs, name: string, example: string): string | undefined {
  const raw = parsed.flags[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new HubError('E_USAGE', `参数 --${name} 需要值`, { hint: `示例：${example}` });
  }
  return raw.trim();
}

function splitList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(/[,;|]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export async function openHubOrNull(ctx: CliContext): Promise<Hub | null> {
  try {
    return await openHub({ ...(ctx.root !== undefined ? { root: ctx.root } : {}) });
  } catch {
    return null;
  }
}

/** 解析目标项目：--slug 优先，否则从当前目录向上找 .aihub/state.json */
export async function resolveProjectDir(parsed: ParsedArgs, ctx: CliContext): Promise<string> {
  const slug = strict(parsed, 'slug', '--slug demo-app');
  if (slug !== undefined) {
    const hub = await openHub({ ...(ctx.root !== undefined ? { root: ctx.root } : {}) });
    try {
      const project = new ProjectsRepo(hub.db).getBySlug(slug);
      if (project === null) throw new HubError('E_VALIDATION', `找不到项目：${slug}`, { hint: 'aihub project list 查看' });
      return project.path;
    } finally {
      hub.close();
    }
  }
  const found = await resolveProjectByCwd(process.cwd());
  if (found !== null) return found.projectDir;
  throw new HubError('E_ENV', '当前目录不在任何受管项目内', { hint: 'cd 到项目目录，或用 --slug <slug>' });
}

function parseLevel(parsed: ParsedArgs): ContextLevel {
  const raw = strict(parsed, 'level', '--level 1');
  if (raw === undefined) return 1;
  const level = Number(raw);
  if (!Number.isInteger(level) || level < 0 || level > 3) {
    throw new HubError('E_USAGE', '--level 需要 0–3 的整数', { hint: '--level 1' });
  }
  return level as ContextLevel;
}

function parsePositiveInt(parsed: ParsedArgs, name: string, example: string): number | undefined {
  const raw = strict(parsed, name, example);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new HubError('E_USAGE', `--${name} 需要正整数`, { hint: `示例：${example}` });
  return Math.floor(value);
}

/* ---------------- context ---------------- */

export async function contextCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const projectDir = await resolveProjectDir(parsed, ctx);
  const budget = parsePositiveInt(parsed, 'budget', '--budget 4000');
  const task = strict(parsed, 'task', '--task "重构登录流程"');
  const pack = await buildContextPack({
    projectDir,
    level: parseLevel(parsed),
    ...(budget !== undefined ? { budget } : {}),
    ...(task !== undefined ? { task } : {}),
  });
  if (ctx.json) printJson(pack);
  else process.stdout.write(`${pack.markdown}${pack.markdown.endsWith('\n') ? '' : '\n'}`);
  return EXIT_CODE.ok;
}

/* ---------------- session ---------------- */

function printSessionHeader(session: { id: string; agent: string; status: string; scopes: string[]; branch: string | null }, theme: CliContext['theme']): void {
  process.stdout.write(`\n${theme.paint('green', '✔ 会话已开始')} ${theme.paint('bold', session.id)}\n`);
  process.stdout.write(`  agent=${session.agent} · status=${session.status} · branch=${session.branch ?? '—'}\n`);
  process.stdout.write(`  scopes=${session.scopes.join(', ')}\n`);
}

async function sessionBegin(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const projectDir = await resolveProjectDir(parsed, ctx);
  const agent = strict(parsed, 'agent', '--agent codex');
  if (agent === undefined) throw new HubError('E_USAGE', '缺少 --agent', { hint: '--agent codex|dsh|claude' });
  const intent = strict(parsed, 'intent', '--intent "实现登录"');
  if (intent === undefined) throw new HubError('E_USAGE', '缺少 --intent', { hint: '--intent "本轮要做什么"' });
  const scopes = splitList(strict(parsed, 'scope', '--scope "src/**"'));
  const budget = parsePositiveInt(parsed, 'budget', '--budget 4000');
  const task = strict(parsed, 'task', '--task "实现登录"');
  const model = strict(parsed, 'model', '--model "gpt-5"' );
  const useWorktree = boolFlag(parsed, 'worktree');
  let hubForWorktree: Hub | null = null;
  if (useWorktree) {
    hubForWorktree = await openHubOrNull(ctx);
    if (hubForWorktree === null) {
      throw new HubError('E_ENV', '--worktree 需要中枢已初始化', { hint: '先运行 aihub init，或改用默认 shared 模式' });
    }
  }
  let result;
  try {
    result = await beginSession({
      projectDir,
      agent,
      intent,
      ...(scopes.length > 0 ? { scopes } : {}),
      level: parseLevel(parsed),
      ...(budget !== undefined ? { budget } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(useWorktree && hubForWorktree !== null ? { mode: 'worktree' as const, hubRoot: hubForWorktree.root } : {}),
    });
  } finally {
    hubForWorktree?.close();
  }
  if (ctx.json) printJson(result);
  else {
    printSessionHeader(result.session, ctx.theme);
    if (result.session.mode === 'worktree') {
      process.stdout.write(`  worktree=${result.session.worktree ?? '—'} · 合流目标=${result.session.mergeTarget ?? 'dev'}\n`);
    }
    process.stdout.write(ctx.theme.paint('dim', `  上下文包 ~${result.context.tokens} tokens（预算 ${result.context.budget}，level ${result.context.level}）\n`));
    process.stdout.write(`\n${'-'.repeat(60)}\n${result.context.markdown}\n`);
  }
  return EXIT_CODE.ok;
}

async function sessionCheckpoint(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const projectDir = await resolveProjectDir(parsed, ctx);
  const summary = strict(parsed, 'summary', '--summary "完成登录表单"');
  if (summary === undefined) throw new HubError('E_USAGE', '缺少 --summary', { hint: '--summary "本轮改了什么"' });
  const sessionId = strict(parsed, 'session', '--session <id>');
  const result = await checkpointSession({ projectDir, summary, ...(sessionId !== undefined ? { sessionId } : {}) });
  if (ctx.json) printJson(result);
  else {
    process.stdout.write(
      `\n${ctx.theme.paint('green', '✔ checkpoint')} ${result.nothing ? '（没有改动，未产生提交）' : `commit ${result.commit?.slice(0, 8) ?? '—'}`} · 第 ${result.checkpointCount} 次\n\n`,
    );
  }
  return EXIT_CODE.ok;
}

async function sessionValidate(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const projectDir = await resolveProjectDir(parsed, ctx);
  const sessionId = strict(parsed, 'session', '--session <id>');
  const result = await validateSession({ projectDir, ...(sessionId !== undefined ? { sessionId } : {}) });
  if (ctx.json) printJson(result);
  else {
    process.stdout.write(`\n${ctx.theme.paint('bold', '验证结果')} ${result.ok ? ctx.theme.paint('green', '全部通过') : ctx.theme.paint('red', '存在失败')}\n`);
    for (const record of result.records) {
      process.stdout.write(`  ${record.ok ? ctx.theme.paint('green', '✔') : ctx.theme.paint('red', '✖')} ${record.command}（${record.exitCode ?? '—'}，${record.durationMs}ms）\n`);
      if (!record.ok && record.outputTail.length > 0) {
        process.stdout.write(`    ${ctx.theme.paint('dim', record.outputTail.split('\n').slice(-6).join('\n    '))}\n`);
      }
    }
    if (result.records.length === 0) process.stdout.write(`  ${ctx.theme.paint('yellow', '没有可运行的命令（检查护照 state.commands）')}\n`);
    process.stdout.write('\n');
  }
  return result.ok ? EXIT_CODE.ok : EXIT_CODE.validation;
}

async function sessionFinish(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const projectDir = await resolveProjectDir(parsed, ctx);
  const statusRaw = strict(parsed, 'status', '--status done');
  if (statusRaw !== undefined && statusRaw !== 'done' && statusRaw !== 'partial' && statusRaw !== 'blocked') {
    throw new HubError('E_USAGE', `非法 --status：${statusRaw}`, { hint: '--status done|partial|blocked' });
  }
  const sessionId = strict(parsed, 'session', '--session <id>');
  const mergeModeRaw = strict(parsed, 'merge-mode', '--merge-mode squash');
  if (mergeModeRaw !== undefined && mergeModeRaw !== 'ff' && mergeModeRaw !== 'squash' && mergeModeRaw !== 'no-ff') {
    throw new HubError('E_USAGE', '--merge-mode 需要 ff|squash|no-ff', { hint: '--merge-mode squash' });
  }
  const hub = await openHubOrNull(ctx);
  try {
    const result = await finishSession({
      projectDir,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(statusRaw !== undefined ? { status: statusRaw } : {}),
      summary: strict(parsed, 'summary', '--summary "完成登录功能"') ?? '',
      nextSteps: splitList(strict(parsed, 'next', '--next "补测试|接前端"')),
      risks: splitList(strict(parsed, 'risks', '--risks "迁移未验证"')),
      ...(boolFlag(parsed, 'skip-validate') ? { skipValidate: true } : {}),
      ...(boolFlag(parsed, 'allow-destructive') ? { allowDestructive: true } : {}),
      ...(mergeModeRaw !== undefined ? { mergeMode: mergeModeRaw } : {}),
      ...(hub !== null ? { db: hub.db, hubRoot: hub.root, hubPaths: hub.paths } : {}),
    });
    if (ctx.json) {
      printJson(result);
      return result.ok ? EXIT_CODE.ok : EXIT_CODE.validation;
    }
    if (result.ok) {
      process.stdout.write(`\n${ctx.theme.paint('green', '✔ 会话完成')} ${result.sessionId}（${result.status} · ${result.mode}）\n`);
      const mergedText = result.merged ? `已合流（${result.mergeCommit?.slice(0, 8) ?? '—'}）` : '未合流';
      process.stdout.write(`  commit=${result.commit?.slice(0, 8) ?? '—'} · 护照 rev=${result.passportRev} · 变更 ${result.changedFiles.length} 个文件 · ${mergedText}\n`);
      process.stdout.write(`  L0：P0×${result.baseline.summary.P0} P1×${result.baseline.summary.P1} P2×${result.baseline.summary.P2} P3×${result.baseline.summary.P3}（${result.baseline.summary.total} 条）\n`);
      process.stdout.write(`  日志：${path.relative(projectDir, result.logFile)}\n\n`);
      return EXIT_CODE.ok;
    }
    if (result.reason === 'validation_failed') {
      process.stdout.write(`\n${ctx.theme.paint('red', '✖ 验证未通过，会话保持开启')}\n`);
      for (const record of result.validations) {
        process.stdout.write(`  ${record.ok ? '✔' : '✖'} ${record.command}\n`);
        if (!record.ok) process.stdout.write(`    ${ctx.theme.paint('dim', record.outputTail.split('\n').slice(-8).join('\n    '))}\n`);
      }
      process.stdout.write(ctx.theme.paint('dim', '\n修好后再运行：aihub session finish ...\n\n'));
      return EXIT_CODE.validation;
    }
    if (result.reason === 'destructive_guard') {
      process.stdout.write(`\n${ctx.theme.paint('red', '✖ 破坏性变更守卫拦截，会话保持开启')}\n`);
      for (const signal of result.signals) {
        process.stdout.write(`  ${signal.severity === 'block' ? ctx.theme.paint('red', '阻断') : ctx.theme.paint('yellow', '警告')} ${signal.detail}\n`);
        if (signal.files.length > 0) process.stdout.write(`    ${ctx.theme.paint('dim', signal.files.join('、'))}\n`);
      }
      process.stdout.write(ctx.theme.paint('dim', '\n确认无误后加 --allow-destructive 重跑 finish；否则回滚改动。\n\n'));
      return EXIT_CODE.validation;
    }
    if (result.reason === 'merge_conflict') {
      process.stdout.write(`\n${ctx.theme.paint('red', '✖ 合流冲突，已被拦下')}\n`);
      process.stdout.write(`  冲突文件：${result.conflicts.join('、') || '（git 未列出）'}\n`);
      if (result.ticketId !== null) process.stdout.write(`  工单：${result.ticketId}（aihub ticket show ${result.ticketId}）\n`);
      process.stdout.write(ctx.theme.paint('dim', '  双方分支均已保留；在主工作区解决后可重新会话。\n\n'));
      return EXIT_CODE.validation;
    }
    process.stdout.write(`\n${ctx.theme.paint('red', '✖ 合流失败')}\n${result.error ?? ''}\n`);
    if (result.validationOutput !== null) process.stdout.write(`  ${ctx.theme.paint('dim', result.validationOutput.slice(0, 1200))}\n`);
    process.stdout.write('\n');
    return EXIT_CODE.validation;
  } finally {
    hub?.close();
  }
}

async function sessionAbort(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const projectDir = await resolveProjectDir(parsed, ctx);
  const sessionId = strict(parsed, 'session', '--session <id>');
  const result = await abortSession({
    projectDir,
    ...(sessionId !== undefined ? { sessionId } : {}),
    reason: strict(parsed, 'reason', '--reason "改需求"') ?? '',
  });
  if (ctx.json) printJson(result);
  else process.stdout.write(`\n${ctx.theme.paint('yellow', '▲ 会话已放弃')} ${result.sessionId} · 释放租约 ${result.released} 个${result.worktreeRemoved ? ' · worktree 已清理' : ''}\n\n`);
  return EXIT_CODE.ok;
}

async function sessionList(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const projectDir = await resolveProjectDir(parsed, ctx);
  const entries = await listSessions(projectDir);
  if (ctx.json) {
    printJson(entries);
    return EXIT_CODE.ok;
  }
  process.stdout.write(`\n${ctx.theme.paint('bold', `会话（${entries.length}）`)}\n`);
  const idWidth = Math.max(10, ...entries.map((entry) => displayWidth(entry.id)));
  for (const entry of entries) {
    const marker = entry.active ? ctx.theme.paint('green', '● 进行中') : ctx.theme.paint('dim', '○ 已归档');
    process.stdout.write(`  ${padDisplay(entry.id, idWidth)}  ${marker}  ${entry.agent} · ${entry.mode}${entry.branch ? ` · ${entry.branch}` : ''} · ${entry.intent}\n`);
  }
  process.stdout.write('\n');
  return EXIT_CODE.ok;
}

export async function sessionCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const sub = parsed.positionals[1] ?? 'list';
  switch (sub) {
    case 'begin':
      return sessionBegin(parsed, ctx);
    case 'checkpoint':
      return sessionCheckpoint(parsed, ctx);
    case 'validate':
      return sessionValidate(parsed, ctx);
    case 'finish':
      return sessionFinish(parsed, ctx);
    case 'abort':
      return sessionAbort(parsed, ctx);
    case 'list':
      return sessionList(parsed, ctx);
    default:
      throw new HubError('E_USAGE', `未知会话子命令：${sub}`, { hint: '可用：begin|checkpoint|validate|finish|abort|list' });
  }
}

/* ---------------- log ---------------- */

export async function logCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const sub = parsed.positionals[1] ?? 'list';
  const projectDir = await resolveProjectDir(parsed, ctx);
  const entries = await listLogEntries(projectDir);
  if (sub === 'list') {
    if (ctx.json) {
      printJson(entries.map((entry) => ({ ...entry, sha: entry.sha.slice(0, 12) })));
      return EXIT_CODE.ok;
    }
    process.stdout.write(`\n${ctx.theme.paint('bold', `日志（${entries.length}）`)}\n`);
    for (const entry of [...entries].reverse().slice(0, 20)) {
      process.stdout.write(`  #${String(entry.id).padStart(4, '0')}  ${entry.startedAt?.slice(0, 16).replace('T', ' ') ?? '—'}  ${entry.agent}  ${entry.type}  ${entry.intent}（${entry.status}）\n`);
    }
    process.stdout.write('\n');
    return EXIT_CODE.ok;
  }
  if (sub === 'show') {
    const idRaw = parsed.positionals[2];
    const id = idRaw !== undefined ? Number(idRaw) : entries.length > 0 ? (entries[entries.length - 1] as { id: number }).id : NaN;
    const entry = entries.find((item) => item.id === id);
    if (!entry) throw new HubError('E_VALIDATION', `找不到日志：${idRaw ?? '(空)'}`, { hint: 'aihub log list' });
    const text = await fsp.readFile(entry.file, 'utf8');
    if (ctx.json) printJson({ ...entry, sha: entry.sha.slice(0, 12), content: text });
    else process.stdout.write(text);
    return EXIT_CODE.ok;
  }
  throw new HubError('E_USAGE', `未知日志子命令：${sub}`, { hint: '可用：log list | log show <id>' });
}

/* ---------------- agent ---------------- */

function mcpServerSpec(): { command: string; args: string[] } {
  const envEntry = process.env.AIHUB_MCP_ENTRY?.trim();
  const cliDir = path.dirname(fileURLToPath(import.meta.url));
  const entry = envEntry && envEntry.length > 0 ? path.resolve(envEntry) : path.resolve(cliDir, '../../mcp/dist/index.js');
  return { command: process.execPath, args: [entry] };
}

export async function agentCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const sub = parsed.positionals[1] ?? 'status';

  if (sub === 'inject') {
    const projectDir = await resolveProjectDir(parsed, ctx);
    const slug = await (async () => {
      const fromFlag = strict(parsed, 'slug', '--slug demo-app');
      if (fromFlag !== undefined) return fromFlag;
      const state = await readPassportState(projectDir);
      if (state === null) throw new HubError('E_ENV', '项目缺少护照');
      return state.project.slug;
    })();
    const files = splitList(strict(parsed, 'files', '--files AGENTS.md,CLAUDE.md'));
    const result = await injectManagedBlocks({ projectDir, slug, ...(files.length > 0 ? { files } : {}) });
    if (ctx.json) printJson(result);
    else {
      process.stdout.write(`\n${ctx.theme.paint('green', '✔ 受管指令块已注入')}\n`);
      process.stdout.write(`  更新：${result.updated.join(', ') || '无'}\n`);
      process.stdout.write(`  已是最新：${result.unchanged.join(', ') || '无'}\n`);
      if (result.backups.length > 0) process.stdout.write(`  备份：${result.backups.map((file) => path.basename(file)).join(', ')}\n`);
      process.stdout.write('\n');
    }
    return EXIT_CODE.ok;
  }

  if (sub === 'status') {
    const projectDir = await resolveProjectDir(parsed, ctx);
    const entries = await agentInstructionStatus(projectDir);
    if (ctx.json) printJson(entries);
    else {
      process.stdout.write(`\n${ctx.theme.paint('bold', '智能体指令文件')}\n`);
      for (const entry of entries) {
        process.stdout.write(`  ${entry.present ? ctx.theme.paint('green', '● 已注入') : ctx.theme.paint('yellow', '○ 未注入')}  ${entry.file}\n`);
      }
      process.stdout.write('\n');
    }
    return EXIT_CODE.ok;
  }

  if (sub === 'install-mcp') {
    const targetRaw = strict(parsed, 'for', '--for codex|claude|dsh');
    if (targetRaw !== 'codex' && targetRaw !== 'claude' && targetRaw !== 'dsh') {
      throw new HubError('E_USAGE', '--for 需要 codex|claude|dsh', { hint: '--for codex' });
    }
    const target = targetRaw as McpTarget;
    const result = await installMcpServer({
      target,
      server: mcpServerSpec(),
      dryRun: boolFlag(parsed, 'dry-run'),
    });
    if (result.action === 'manual') {
      const hub = await openHubOrNull(ctx);
      if (hub !== null) {
        try {
          const snippetFile = path.join(hub.paths.cacheDir, 'mcp', 'dsh-snippet.json');
          await writeJsonAtomic(snippetFile, { target, snippet: result.snippet, notes: result.notes, at: new Date().toISOString() });
        } finally {
          hub.close();
        }
      }
    }
    if (ctx.json) printJson(result);
    else {
      process.stdout.write(`\n${result.action === 'manual' ? ctx.theme.paint('yellow', '▲ 需手动配置') : ctx.theme.paint('green', '✔ MCP 配置已更新')}（${result.target}）\n`);
      if (result.configPath) process.stdout.write(`  配置：${result.configPath}\n`);
      if (result.backupPath) process.stdout.write(`  备份：${result.backupPath}\n`);
      if (result.action !== 'manual') process.stdout.write(`  回读验证：${result.verified ? '通过' : '失败'}\n`);
      for (const note of result.notes) process.stdout.write(`  ${ctx.theme.paint('dim', note)}\n`);
      if (result.action === 'manual') process.stdout.write(`\n${result.snippet}\n`);
      process.stdout.write('\n');
    }
    return result.verified || result.action === 'manual' ? EXIT_CODE.ok : EXIT_CODE.validation;
  }

  throw new HubError('E_USAGE', `未知 agent 子命令：${sub}`, { hint: '可用：agent inject | agent status | agent install-mcp --for codex|claude|dsh' });
}

export function sessionHelpLines(): string[] {
  return [
    '  context             编译上下文包（--level 0-3 / --budget / --task / --slug）',
    '  session begin       开始会话（--agent --intent [--scope] [--level]）',
    '  session checkpoint  提交检查点（--summary）',
    '  session validate    运行护照里的验证命令',
    '  session finish      收尾（--summary --status --next --risks；验证门）',
    '  session abort       放弃会话（--reason）',
    '  session list        会话历史',
    '  log list/show       日志列表 / 查看',
    '  agent inject        注入 AGENTS.md/CLAUDE.md 受管块',
    '  agent status        检查受管块状态',
    '  agent install-mcp   注册 MCP（--for codex|claude|dsh [--dry-run]）',
  ];
}
