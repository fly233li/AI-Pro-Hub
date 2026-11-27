import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HubError } from '../errors.js';
import { isDirectory, readJsonFile, writeJsonAtomic } from '../fs-utils.js';
import { buildContextPack, type ContextLevel, type ContextPack } from '../context/index.js';
import { runL0Baseline, type L0Baseline } from '../audit/l0.js';
import { saveBaselineToDb } from '../audit/store.js';
import { renderProjectPassport } from '../passport/init.js';
import { appendLog, passportPaths, readPassportState, writePassportState, type PassportState } from '../passport/state.js';
import { ProjectsRepo } from '../store/repositories.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import { pathKey } from '../scan/utils.js';
import { updateBoard } from './board.js';
import { commitAll, gitHead, gitStatus } from './git.js';
import { acquireLeases, heartbeatLeases, releaseLeases } from './locks.js';
import {
  appendJournal,
  archiveSession,
  clearActiveSession,
  listActiveSessions,
  newSessionId,
  readActiveSession,
  writeActiveSession,
  type ActiveSession,
  type ValidationRecord,
} from './types.js';
import { runValidations } from './validate.js';
import { runDestructiveGuard, type GuardSignal } from './guard.js';
import { mergeSessionBranch } from './merge.js';
import { addWorktree, ensureAihubCommitted, isGitRepo, removeWorktree } from '../git/index.js';
import type { HubPaths } from '../paths.js';
import type { MergeMode } from '../git/index.js';

export { DEFAULT_LEASE_TTL_MS, acquireLeases, heartbeatLeases, listLeases, releaseLeases, normalizeScope, pruneExpired, scopesIntersect } from './locks.js';
export * from './types.js';
export { runValidations } from './validate.js';
export { updateBoard } from './board.js';
export { commitAll, gitStatus, gitHead } from './git.js';
export { runDestructiveGuard, DEFAULT_GUARD_CONFIG, DEFAULT_PROTECTED_PATHS } from './guard.js';
export type { GuardSignal, GuardResult } from './guard.js';
export { mergeSessionBranch, readConflictTicket } from './merge.js';
export type { MergeSessionOptions, MergeSessionResult } from './merge.js';

const STALE_SESSION_MS = 2 * 60 * 60 * 1000;

export interface BeginSessionOptions {
  projectDir: string;
  agent: string;
  intent: string;
  scopes?: string[];
  ttlMs?: number;
  level?: ContextLevel;
  budget?: number;
  task?: string;
  model?: string;
  /** shared：主工作区直接开发（默认）；worktree：每会话独立 worktree + 分支 */
  mode?: 'shared' | 'worktree';
  /** worktree 模式下 worktree 的放置根（通常传 hubRoot） */
  hubRoot?: string;
  /** worktree 模式的合流目标分支（默认 state.repo.devBranch 或 dev） */
  mergeTarget?: string;
  now?: Date;
}

export interface BeginSessionResult {
  session: ActiveSession;
  context: ContextPack;
}

function staleError(session: ActiveSession): HubError {
  return new HubError('E_CONFLICT', `已有进行中的会话：${session.id}（${session.agent}）`, {
    hint: '换一个智能体前先结束它：aihub session finish；或确认放弃：aihub session abort',
    details: { sessionId: session.id, intent: session.intent, startedAt: session.startedAt },
  });
}

function safeAgentName(agent: string): string {
  return agent.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'agent';
}

export function sessionWorkdir(projectDir: string, session: ActiveSession): string {
  return session.worktree !== undefined && session.worktree !== null ? session.worktree : path.resolve(projectDir);
}

async function createSessionWorktree(options: {
  projectDir: string;
  hubRoot: string | undefined;
  slug: string;
  sessionId: string;
  agent: string;
  baseCommit: string | null;
}): Promise<{ worktree: string; branch: string; baseCommit: string | null }> {
  if (!(await isGitRepo(options.projectDir))) {
    throw new HubError('E_ENV', 'worktree 模式需要 Git 仓库', { hint: '先用 aihub repo init / 手工 git init' });
  }
  const status = await gitStatus(options.projectDir);
  const blockers = status.changed.filter((file) => file !== '.aihub' && !file.startsWith('.aihub/') && !file.startsWith('.aihub\\'));
  if (blockers.length > 0) {
    throw new HubError('E_CONFLICT', '主工作区不干净，无法创建独立 worktree', {
      hint: '先提交/暂存这些文件，或改用 shared 模式',
      details: { files: blockers.slice(0, 10) },
    });
  }
  await ensureAihubCommitted(options.projectDir);
  const branch = `aihub/${safeAgentName(options.agent)}/${options.sessionId.slice(0, 13)}`;
  const worktree = options.hubRoot !== undefined && options.hubRoot.length > 0
    ? path.join(options.hubRoot, '_worktrees', options.slug, options.sessionId)
    : path.join(os.tmpdir(), 'aihub-worktrees', options.sessionId);
  const baseCommit = (await gitHead(options.projectDir)) ?? options.baseCommit;
  const added = await addWorktree(options.projectDir, { worktreePath: worktree, branch, base: baseCommit ?? 'HEAD' });
  if (!added.ok) throw new HubError('E_FS', added.error, { hint: '检查 worktree 目录是否被占用/权限不足' });
  return { worktree, branch, baseCommit };
}

/** 开始会话：检查冲突 → 申请路径租约 →（可选）建 worktree/分支 → 写会话 → 编译上下文包 */
export async function beginSession(options: BeginSessionOptions): Promise<BeginSessionResult> {
  const projectDir = path.resolve(options.projectDir);
  const state = await readPassportState(projectDir);
  if (state === null) {
    throw new HubError('E_ENV', `项目尚未建立护照：${projectDir}`, { hint: '先运行 aihub import（M2 扫描导入）' });
  }
  const agent = options.agent.trim();
  if (agent.length === 0) throw new HubError('E_USAGE', '缺少 --agent');
  const intent = options.intent.trim();
  if (intent.length === 0) throw new HubError('E_USAGE', '缺少 --intent');

  const now = options.now ?? new Date();
  const mode = options.mode ?? 'shared';

  // 清理过期会话（崩溃恢复），再判断是否允许并行
  for (const existing of await listActiveSessions(projectDir)) {
    const lastBeat = new Date(existing.lastHeartbeatAt).getTime();
    if (now.getTime() - lastBeat > STALE_SESSION_MS) {
      await releaseLeases(projectDir, undefined, existing.id);
      if (existing.worktree !== undefined && existing.worktree !== null) {
        await removeWorktree(projectDir, existing.worktree, { force: true }).catch(() => undefined);
      }
      await archiveSession(projectDir, existing, 'stale-timeout');
      await clearActiveSession(projectDir, existing);
      await appendJournal(projectDir, { sessionId: existing.id, event: 'stale_archived', data: { at: now.toISOString() } });
    }
  }
  const actives = await listActiveSessions(projectDir);
  const sharedActive = actives.find((session) => (session.mode ?? 'shared') === 'shared');
  if (sharedActive !== undefined) throw staleError(sharedActive);
  if (mode === 'shared' && actives.length > 0) throw staleError(actives[0] as ActiveSession);

  const scopes = [...new Set((options.scopes ?? ['**']).map((scope) => scope.trim()).filter((scope) => scope.length > 0))];
  const sessionId = newSessionId(agent, now);
  const acquired = await acquireLeases({
    projectDir,
    sessionId,
    agent,
    scopes,
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    now,
  });
  if (!acquired.ok) {
    throw new HubError('E_CONFLICT', '路径租约冲突：这些 scope 正被其它会话占用', {
      hint: '等待对方 finish/abort，或换一个不重叠的 --scope',
      details: { conflicts: acquired.conflicts },
    });
  }

  let worktree: string | null = null;
  let branch: string | null = `aihub/${safeAgentName(agent)}/${sessionId.slice(0, 13)}`;
  let baseCommit = await gitHead(projectDir);
  let workdir = projectDir;
  let mergeTarget: string | null = null;

  try {
    if (mode === 'worktree') {
      const created = await createSessionWorktree({
        projectDir,
        hubRoot: options.hubRoot,
        slug: state.project.slug,
        sessionId,
        agent,
        baseCommit,
      });
      worktree = created.worktree;
      branch = created.branch;
      baseCommit = created.baseCommit;
      workdir = worktree;
      mergeTarget = options.mergeTarget ?? (state.repo.devBranch.length > 0 ? state.repo.devBranch : 'dev');
    }
  } catch (error) {
    await releaseLeases(projectDir, undefined, sessionId);
    throw error;
  }

  const session: ActiveSession = {
    schema: 1,
    id: sessionId,
    agent,
    model: options.model ?? null,
    intent,
    scopes,
    branch,
    status: 'working',
    startedAt: now.toISOString(),
    lastHeartbeatAt: now.toISOString(),
    checkpointCount: 0,
    checkpoints: [],
    validations: [],
    leaseIds: acquired.leases.map((lease) => lease.id),
    mode,
    worktree,
    baseCommit,
    mergeTarget,
    allowDestructive: false,
  };
  await writeActiveSession(projectDir, session);
  await appendJournal(projectDir, {
    sessionId,
    event: 'begin',
    data: { agent, intent, scopes, rev: state.rev, mode, worktree, branch, baseCommit },
  });

  const context = await buildContextPack({
    projectDir: workdir,
    level: options.level ?? 1,
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    task: options.task ?? intent,
    now,
  });
  return { session, context };
}

async function requireActive(projectDir: string, sessionId?: string): Promise<ActiveSession> {
  const actives = await listActiveSessions(projectDir);
  if (sessionId !== undefined) {
    const matched = actives.find((session) => session.id === sessionId);
    if (matched === undefined) {
      throw new HubError('E_VALIDATION', `找不到活动会话：${sessionId}`, { hint: 'aihub session list 查看活动会话' });
    }
    return matched;
  }
  if (actives.length === 0) {
    throw new HubError('E_VALIDATION', '没有进行中的会话', { hint: '先运行 aihub session begin' });
  }
  if (actives.length > 1) {
    throw new HubError('E_VALIDATION', '存在多个并行会话，请用 --session <id> 指定', {
      hint: 'aihub session list 查看',
      details: { sessions: actives.map((session) => ({ id: session.id, agent: session.agent, scopes: session.scopes })) },
    });
  }
  return actives[0] as ActiveSession;
}

export interface CheckpointResult {
  sessionId: string;
  commit: string | null;
  nothing: boolean;
  checkpointCount: number;
}

/** 检查点：在会话工作目录 git commit（带 AIHUB trailers）+ 更新会话状态；不写日志 */
export async function checkpointSession(options: {
  projectDir: string;
  sessionId?: string;
  summary: string;
  now?: Date;
}): Promise<CheckpointResult> {
  const projectDir = path.resolve(options.projectDir);
  const session = await requireActive(projectDir, options.sessionId);
  const workdir = sessionWorkdir(projectDir, session);
  const now = options.now ?? new Date();
  const summary = options.summary.trim() || 'checkpoint';
  const commit = await commitAll(workdir, {
    message: `chore(aihub): ${summary}`,
    sessionId: session.id,
    agent: session.agent,
    phase: 'checkpoint',
  });
  if (!commit.ok) {
    throw new HubError('E_FS', commit.error, { ...(commit.hint !== undefined ? { hint: commit.hint } : {}) });
  }
  const updated: ActiveSession = {
    ...session,
    status: 'checkpointed',
    lastHeartbeatAt: now.toISOString(),
    checkpointCount: session.checkpointCount + 1,
    checkpoints: [...session.checkpoints, { at: now.toISOString(), commit: commit.commit, summary }],
  };
  await writeActiveSession(projectDir, updated);
  await heartbeatLeases(projectDir, session.id, undefined, now);
  await appendJournal(projectDir, {
    sessionId: session.id,
    event: 'checkpoint',
    data: { summary, commit: commit.commit, nothing: commit.nothing },
  });
  return { sessionId: session.id, commit: commit.commit, nothing: commit.nothing, checkpointCount: updated.checkpointCount };
}

export interface ValidateSessionResult {
  sessionId: string;
  ok: boolean;
  records: ValidationRecord[];
  skipped: string[];
}

export async function validateSession(options: {
  projectDir: string;
  sessionId?: string;
  commands?: Record<string, string>;
  timeoutMs?: number;
  now?: Date;
}): Promise<ValidateSessionResult> {
  const projectDir = path.resolve(options.projectDir);
  const session = await requireActive(projectDir, options.sessionId);
  const workdir = sessionWorkdir(projectDir, session);
  const state = await readPassportState(workdir);
  const commands = options.commands ?? state?.commands ?? {};
  if (Object.keys(commands).length === 0) {
    throw new HubError('E_VALIDATION', '护照没有登记任何验证命令', { hint: '先在护照 state.commands 里登记 test/lint/build' });
  }
  const now = options.now ?? new Date();
  const result = await runValidations(workdir, commands, {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    now,
  });
  const updated: ActiveSession = {
    ...session,
    status: result.ok ? 'validated' : 'working',
    lastHeartbeatAt: now.toISOString(),
    validations: result.records,
  };
  await writeActiveSession(projectDir, updated);
  await heartbeatLeases(projectDir, session.id, undefined, now);
  await appendJournal(projectDir, {
    sessionId: session.id,
    event: 'validate',
    data: { ok: result.ok, commands: result.records.map((record) => record.command), skipped: result.skipped },
  });
  return { sessionId: session.id, ok: result.ok, records: result.records, skipped: result.skipped };
}

export type FinishFailureReason = 'validation_failed' | 'destructive_guard' | 'merge_conflict' | 'merge_failed';

export interface FinishSessionOptions {
  projectDir: string;
  sessionId?: string;
  status?: 'done' | 'partial' | 'blocked';
  summary?: string;
  nextSteps?: string[];
  risks?: string[];
  skipValidate?: boolean;
  commands?: Record<string, string>;
  db?: SqliteDatabase;
  hubRoot?: string;
  hubPaths?: HubPaths;
  /** 显式放行破坏性变更（需人工确认） */
  allowDestructive?: boolean;
  /** worktree 合流方式，默认 squash */
  mergeMode?: MergeMode;
  now?: Date;
}

export type FinishSessionResult =
  | {
      ok: true;
      sessionId: string;
      status: 'done' | 'partial' | 'blocked';
      commit: string | null;
      logFile: string;
      passportRev: number;
      baseline: L0Baseline;
      validations: ValidationRecord[];
      changedFiles: string[];
      mode: 'shared' | 'worktree';
      merged: boolean;
      mergeCommit: string | null;
    }
  | { ok: false; reason: 'validation_failed'; validations: ValidationRecord[] }
  | { ok: false; reason: 'destructive_guard'; signals: GuardSignal[] }
  | { ok: false; reason: 'merge_conflict'; ticketId: string | null; conflicts: string[]; error: string | null }
  | { ok: false; reason: 'merge_failed'; error: string | null; validationOutput: string | null };

function validationTable(records: readonly ValidationRecord[]): string {
  if (records.length === 0) return '| （未运行） | — |';
  return ['| 命令 | 结果 |', '|---|---|', ...records.map((record) => `| \`${record.command}\` | ${record.ok ? '通过' : '失败'}（exit ${record.exitCode ?? '—'}，${record.durationMs}ms） |`)].join('\n');
}

function logBody(input: {
  intent: string;
  summary: string;
  status: string;
  changedFiles: readonly string[];
  validations: readonly ValidationRecord[];
  nextSteps: readonly string[];
  risks: readonly string[];
  mergeInfo: string;
}): string {
  return [
    '## 意图',
    input.intent,
    '',
    '## 变更摘要',
    `- 状态：${input.status}`,
    `- 摘要：${input.summary}`,
    `- 变更文件（${input.changedFiles.length}）：${input.changedFiles.slice(0, 20).join('、') || '无'}`,
    ...(input.mergeInfo.length > 0 ? [`- ${input.mergeInfo}`] : []),
    '',
    '## 验证结果',
    validationTable(input.validations),
    '',
    '## 未完成 / 风险 / 下一步',
    ...(input.nextSteps.length > 0 ? input.nextSteps.map((step) => `- 下一步：${step}`) : ['- 下一步：待补充']),
    ...(input.risks.length > 0 ? input.risks.map((risk) => `- 风险：${risk}`) : ['- 风险：无']),
    '',
    '## 给下一个智能体的提示',
    '- 开工前先 `aihub context --level 1` 获取最新上下文；不要整仓扫描。',
    '- 不要手改 `.aihub/` 生成物；日志只追加。',
  ].join('\n');
}

async function findProjectId(db: SqliteDatabase | undefined, projectDir: string): Promise<string | null> {
  if (db === undefined) return null;
  const project = new ProjectsRepo(db).list().find((item) => pathKey(item.path) === pathKey(projectDir));
  return project?.id ?? null;
}

/**
 * 收尾：验证门 → 破坏性守卫 → 提交 → L0 基线 → 日志/看板/护照 →（worktree 模式）合流 → 释放租约。
 * 失败时保留会话/分支，便于修复或人工介入。
 */
export async function finishSession(options: FinishSessionOptions): Promise<FinishSessionResult> {
  const projectDir = path.resolve(options.projectDir);
  const session = await requireActive(projectDir, options.sessionId);
  const workdir = sessionWorkdir(projectDir, session);
  const now = options.now ?? new Date();
  const status = options.status ?? 'done';
  const summary = (options.summary ?? '').trim() || '完成本轮开发';
  const nextSteps = (options.nextSteps ?? []).map((step) => step.trim()).filter((step) => step.length > 0);
  const risks = (options.risks ?? []).map((risk) => risk.trim()).filter((risk) => risk.length > 0);
  const state = await readPassportState(workdir);
  if (state === null) throw new HubError('E_ENV', '项目护照缺失，无法 finish');

  let validations: ValidationRecord[] = session.validations;
  if (options.skipValidate !== true) {
    const allOk = validations.length > 0 && validations.every((record) => record.ok);
    if (!allOk) {
      const commands = options.commands ?? state.commands;
      if (Object.keys(commands).length === 0) {
        throw new HubError('E_VALIDATION', '没有可运行的验证命令，无法通过验证门', {
          hint: '在护照 state.commands 登记 test/lint/build，或显式使用 skipValidate（不建议）',
        });
      }
      const result = await runValidations(workdir, commands, { now });
      validations = result.records;
      const updated: ActiveSession = {
        ...session,
        validations,
        status: result.ok ? 'validated' : 'working',
        lastHeartbeatAt: now.toISOString(),
      };
      await writeActiveSession(projectDir, updated);
      if (!result.ok) {
        await appendJournal(projectDir, { sessionId: session.id, event: 'validation_failed', data: { commands: result.records.map((record) => record.command) } });
        return { ok: false, reason: 'validation_failed', validations };
      }
    }
  }

  const before = await gitStatus(workdir);
  const changedFiles = before.changed;

  // 破坏性变更守卫（对比会话起点）
  const baseRef = session.baseCommit ?? (await gitHead(workdir));
  if (baseRef !== null) {
    const guard = await runDestructiveGuard(workdir, before, { baseRef });
    const allowed = options.allowDestructive === true || session.allowDestructive === true;
    if (guard.blocked && !allowed) {
      await appendJournal(projectDir, {
        sessionId: session.id,
        event: 'destructive_guard_blocked',
        data: { signals: guard.signals.map((signal) => signal.id) },
      });
      return { ok: false, reason: 'destructive_guard', signals: guard.signals };
    }
  }

  // 1) 代码改动提交（finish trailer）
  const codeCommit = await commitAll(workdir, {
    message: `chore(aihub): finish ${summary}`.slice(0, 120),
    sessionId: session.id,
    agent: session.agent,
    phase: 'finish',
  });
  if (!codeCommit.ok) throw new HubError('E_FS', codeCommit.error, { ...(codeCommit.hint !== undefined ? { hint: codeCommit.hint } : {}) });

  // 2) L0 基线（以最新 HEAD 为准）
  const head = await gitHead(workdir);
  const baseline = await runL0Baseline(workdir, { slug: state.project.slug, tree: head, now });
  await writeJsonAtomic(passportPaths(workdir).baselineFile, baseline);

  // 3) 日志（写在前，护照附录 A 才能引用到）
  const log = await appendLog(workdir, {
    slug: state.project.slug,
    type: 'dev',
    agent: session.agent,
    intent: session.intent,
    status,
    startedAt: session.startedAt,
    endedAt: now.toISOString(),
    body: logBody({ intent: session.intent, summary, status, changedFiles, validations, nextSteps, risks, mergeInfo: '' }),
  });

  // 4) 看板
  await updateBoard(workdir, {
    clearClaims: true,
    nextSteps: nextSteps.length > 0 ? nextSteps : ['待补充：下一轮目标'],
    risks,
    handoff: `${session.agent}：${summary}`,
    now,
  });

  // 5) 重渲染护照（rev+1，附录 A 会包含新日志）
  const rendered = await renderProjectPassport(workdir);
  const refreshed = await readPassportState(workdir);
  if (refreshed !== null) {
    await writePassportState(workdir, {
      ...refreshed,
      audit: {
        lastRunId: baseline.runId,
        lastAt: baseline.generatedAt,
        mode: 'L0',
        findings: baseline.summary.total,
        openBySeverity: { P0: baseline.summary.P0, P1: baseline.summary.P1, P2: baseline.summary.P2, P3: baseline.summary.P3 },
      },
      log: { seq: log.entry.id, lastHash: log.entry.sha },
    });
  }

  // 6) 记录 .aihub 变更并提交（日志/护照/看板）
  const recordCommit = await commitAll(workdir, {
    message: `docs(aihub): session ${session.id}`,
    sessionId: session.id,
    agent: session.agent,
    phase: 'finish',
  });
  if (!recordCommit.ok) throw new HubError('E_FS', recordCommit.error);

  const mode: 'shared' | 'worktree' = session.mode === 'worktree' ? 'worktree' : 'shared';
  let merged = false;
  let mergeCommit: string | null = null;
  let mergePassportRev: number | null = null;

  // 7) worktree 模式：合流到目标分支（临时 worktree，不切主工作区）
  if (mode === 'worktree' && session.branch !== null && session.branch !== undefined) {
    const targetBranch = session.mergeTarget ?? (state.repo.devBranch.length > 0 ? state.repo.devBranch : 'dev');
    const projectId = await findProjectId(options.db, projectDir);
    const merge = await mergeSessionBranch({
      projectDir,
      branch: session.branch,
      targetBranch,
      mode: options.mergeMode ?? 'squash',
      ...(options.hubRoot !== undefined ? { hubRoot: options.hubRoot } : {}),
      ...(options.hubPaths !== undefined ? { hubPaths: options.hubPaths } : {}),
      slug: state.project.slug,
      commands: state.commands,
      ...(options.db !== undefined ? { db: options.db } : {}),
      ...(projectId !== null ? { projectId } : {}),
      message: `chore(aihub): merge ${session.id} → ${targetBranch}`,
    });
    if (!merge.ok) {
      await releaseLeases(projectDir, undefined, session.id);
      await archiveSession(projectDir, { ...session, validations, status: 'finishing' }, merge.status === 'conflict' ? 'merge-conflict' : 'merge-failed');
      await clearActiveSession(projectDir, session);
      await removeWorktree(projectDir, workdir, { force: true }).catch(() => undefined);
      await appendJournal(projectDir, {
        sessionId: session.id,
        event: 'merge_failed',
        data: { status: merge.status, conflicts: merge.conflicts, ticketId: merge.ticketId },
      });
      if (merge.status === 'conflict') {
        return { ok: false, reason: 'merge_conflict', ticketId: merge.ticketId, conflicts: merge.conflicts, error: merge.error };
      }
      return { ok: false, reason: 'merge_failed', error: merge.error, validationOutput: merge.validationOutput };
    }
    merged = true;
    mergeCommit = merge.commit;
    mergePassportRev = merge.passportRev;
    await removeWorktree(projectDir, workdir, { force: true }).catch(() => undefined);
  }

  // 8) 收尾：释放租约 / 归档会话 / 清空当前会话
  await releaseLeases(projectDir, undefined, session.id);
  await archiveSession(projectDir, { ...session, validations, status: 'finishing' }, status);
  await clearActiveSession(projectDir, session);
  await appendJournal(projectDir, {
    sessionId: session.id,
    event: 'finish',
    data: {
      status,
      summary,
      commits: [codeCommit.commit, recordCommit.commit],
      passportLines: rendered.lines,
      mode,
      merged,
      mergeCommit,
    },
  });

  // 9) 落库（findings）
  const projectId = await findProjectId(options.db, projectDir);
  if (options.db !== undefined && projectId !== null) {
    saveBaselineToDb(options.db, projectId, baseline);
  }

  const finalState = await readPassportState(workdir).catch(() => readPassportState(projectDir));
  const finalRev = mode === 'worktree' && merged ? (mergePassportRev ?? finalState?.rev ?? 0) : (finalState?.rev ?? 0);
  return {
    ok: true,
    sessionId: session.id,
    status,
    commit: recordCommit.commit ?? codeCommit.commit,
    logFile: log.entry.file,
    passportRev: finalRev,
    baseline,
    validations,
    changedFiles,
    mode,
    merged,
    mergeCommit,
  };
}

export interface AbortResult {
  sessionId: string;
  released: number;
  worktreeRemoved: boolean;
}

export async function abortSession(options: { projectDir: string; sessionId?: string; reason?: string; now?: Date }): Promise<AbortResult> {
  const projectDir = path.resolve(options.projectDir);
  const session = await requireActive(projectDir, options.sessionId);
  const workdir = sessionWorkdir(projectDir, session);
  const released = await releaseLeases(projectDir, undefined, session.id);
  let worktreeRemoved = false;
  if (session.worktree !== undefined && session.worktree !== null) {
    const removed = await removeWorktree(projectDir, workdir, { force: true });
    worktreeRemoved = removed.ok;
  }
  await archiveSession(projectDir, session, 'aborted');
  await clearActiveSession(projectDir, session);
  await appendJournal(projectDir, {
    sessionId: session.id,
    event: 'abort',
    data: { reason: options.reason ?? '', at: (options.now ?? new Date()).toISOString(), released, worktreeRemoved },
  });
  return { sessionId: session.id, released, worktreeRemoved };
}

export interface SessionListEntry {
  id: string;
  agent: string;
  intent: string;
  status: string;
  startedAt: string;
  outcome: string | null;
  active: boolean;
  mode: string;
  branch: string | null;
}

export async function listSessions(projectDir: string): Promise<SessionListEntry[]> {
  const root = path.resolve(projectDir);
  const entries: SessionListEntry[] = [];
  for (const active of await listActiveSessions(root)) {
    entries.push({
      id: active.id,
      agent: active.agent,
      intent: active.intent,
      status: active.status,
      startedAt: active.startedAt,
      outcome: null,
      active: true,
      mode: active.mode ?? 'shared',
      branch: active.branch,
    });
  }
  const dir = path.join(passportPaths(root).aihubDir, 'sessions');
  const files = await fsp.readdir(dir).catch(() => [] as string[]);
  for (const file of files.filter((name) => name.endsWith('.json')).sort().reverse().slice(0, 30)) {
    const raw = await readJsonFile<{ id?: string; agent?: string; intent?: string; startedAt?: string; outcome?: string; mode?: string; branch?: string | null }>(path.join(dir, file));
    if (!raw) continue;
    entries.push({
      id: raw.id ?? file.replace(/\.json$/, ''),
      agent: raw.agent ?? 'unknown',
      intent: raw.intent ?? '',
      status: 'archived',
      startedAt: raw.startedAt ?? '',
      outcome: raw.outcome ?? null,
      active: false,
      mode: raw.mode ?? 'shared',
      branch: raw.branch ?? null,
    });
  }
  return entries;
}

/** 从当前目录向上找受管项目；返回项目根（state.project.path），以兼容 worktree 场景 */
export async function resolveProjectByCwd(cwd: string): Promise<{ projectDir: string; state: PassportState } | null> {
  let current = path.resolve(cwd);
  for (let depth = 0; depth < 8; depth++) {
    if (await isDirectory(path.join(current, '.aihub'))) {
      const state = await readPassportState(current);
      if (state !== null) {
        const canonical = path.resolve(state.project.path);
        if (await isDirectory(canonical)) return { projectDir: canonical, state };
        return { projectDir: current, state };
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}
