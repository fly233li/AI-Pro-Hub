import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HubPaths } from '../paths.js';
import { HubError } from '../errors.js';
import { ensureDir, readJsonFile, writeJsonAtomic } from '../fs-utils.js';
import { runCommand } from '../process.js';
import {
  addWorktreeForBranch,
  branchExists,
  createBranch,
  currentBranch,
  gitHead,
  isGitRepo,
  mergeBranch,
  removeWorktree,
  type MergeMode,
} from '../git/index.js';
import { runValidations } from './validate.js';
import { commitAll } from './git.js';
import { repairLogChain, readPassportState } from '../passport/state.js';
import { renderProjectPassport } from '../passport/init.js';
import { TicketsRepo, type TicketRecord } from '../store/repositories.js';
import type { SqliteDatabase } from '../store/sqlite.js';

export interface MergeSessionOptions {
  projectDir: string;
  /** 待合入的会话分支 */
  branch: string;
  /** 目标分支（默认 dev） */
  targetBranch: string;
  mode?: MergeMode;
  message?: string;
  hubRoot?: string | null;
  hubPaths?: HubPaths | null;
  slug: string;
  /** 合流后在 worktree 里跑验证命令（来自护照 state.commands） */
  commands?: Record<string, string>;
  db?: SqliteDatabase;
  projectId?: string;
}

export interface MergeSessionResult {
  ok: boolean;
  status: 'merged' | 'conflict' | 'validation_failed' | 'error';
  commit: string | null;
  conflicts: string[];
  ticketId: string | null;
  error: string | null;
  validationOutput: string | null;
  passportRev: number | null;
}

export interface MergeLockOptions {
  hubRoot?: string | null;
  timeoutMs?: number;
  now?: () => number;
}

async function withMergeLock<T>(options: MergeLockOptions, fn: () => Promise<T>): Promise<T> {
  const hubRoot = options.hubRoot ?? null;
  if (hubRoot === null) return fn();
  const lockFile = path.join(hubRoot, '_cache', 'merge.lock');
  await ensureDir(path.dirname(lockFile));
  const timeoutMs = options.timeoutMs ?? 120_000;
  const started = Date.now();
  for (;;) {
    try {
      const handle = await fsp.open(lockFile, 'wx');
      await handle.writeFile(`${process.pid}`);
      await handle.close();
      try {
        return await fn();
      } finally {
        await fsp.rm(lockFile, { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const stat = await fsp.stat(lockFile);
        if (Date.now() - stat.mtimeMs > 10 * 60 * 1000) {
          await fsp.rm(lockFile, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new HubError('E_CONFLICT', '合流队列繁忙：等待锁超时', { hint: '稍后重试；或删除中枢 _cache/merge.lock' });
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

async function createConflictTicket(options: {
  db?: SqliteDatabase;
  hubPaths?: HubPaths | null;
  projectId?: string;
  branch: string;
  targetBranch: string;
  conflicts: string[];
  slug: string;
}): Promise<TicketRecord | null> {
  const payload = {
    type: 'merge-conflict',
    branch: options.branch,
    targetBranch: options.targetBranch,
    conflicts: options.conflicts,
    nextSteps: [
      `检查冲突文件：${options.conflicts.slice(0, 8).join(', ')}`,
      `在两分支间解决后重新 finish：分支 ${options.branch} 保留`,
      '或在新会话里以 dev 为基解决冲突并合并',
    ],
  };
  let ticket: TicketRecord | null = null;
  if (options.db !== undefined && options.projectId !== undefined) {
    ticket = new TicketsRepo(options.db).create({ projectId: options.projectId, kind: 'conflict', severity: 'P1', payload });
  }
  if (options.hubPaths !== undefined && options.hubPaths !== null) {
    const dir = path.join(options.hubPaths.cacheDir, 'tickets');
    await ensureDir(dir);
    const id = ticket?.id ?? `tkt-manual-${Date.now()}`;
    await writeJsonAtomic(path.join(dir, `${id}.json`), {
      id,
      kind: 'conflict',
      project: options.slug,
      branch: options.branch,
      targetBranch: options.targetBranch,
      conflicts: options.conflicts,
      createdAt: new Date().toISOString(),
    });
  }
  return ticket;
}

/**
 * 通过临时 worktree 把会话分支合入目标分支（不切主工作区、串行队列、冲突保留双方分支）。
 * 合流后可选跑验证；失败则回滚目标分支到合流前。
 */
export async function mergeSessionBranch(options: MergeSessionOptions): Promise<MergeSessionResult> {
  if (!(await isGitRepo(options.projectDir))) {
    return { ok: false, status: 'error', commit: null, conflicts: [], ticketId: null, error: '项目不是 Git 仓库', validationOutput: null, passportRev: null };
  }
  return withMergeLock({ ...(options.hubRoot !== undefined ? { hubRoot: options.hubRoot } : {}) }, async () => {
    const mode = options.mode ?? 'squash';
    const message = options.message ?? `chore(aihub): merge ${options.branch} → ${options.targetBranch}`;
    const current = await currentBranch(options.projectDir);
    if (!(await branchExists(options.projectDir, options.targetBranch))) {
      const created = await createBranch(options.projectDir, options.targetBranch, current ?? 'HEAD');
      if (!created.ok) {
        return { ok: false, status: 'error', commit: null, conflicts: [], ticketId: null, error: created.error, validationOutput: null, passportRev: null };
      }
    }

    const baseDir = options.hubPaths?.worktreesDir ?? path.join(options.hubRoot ?? os.tmpdir(), '_worktrees');
    const mergeWorktree = path.join(baseDir, options.slug, `merge-${Date.now().toString(36)}`);
    await ensureDir(path.dirname(mergeWorktree));
    const added = await addWorktreeForBranch(options.projectDir, { worktreePath: mergeWorktree, branch: options.targetBranch });
    if (!added.ok) {
      return { ok: false, status: 'error', commit: null, conflicts: [], ticketId: null, error: added.error, validationOutput: null, passportRev: null };
    }

    try {
      const preMergeHead = await gitHead(mergeWorktree);
      const merged = await mergeBranch(mergeWorktree, options.branch, {
        mode,
        message,
        autoResolvePaths: ['.aihub/PROJECT.md', '.aihub/state.json', '.aihub/log/INDEX.md', '.aihub/audit/baseline.json', '.aihub/handoff/BOARD.md'],
      });
      if (!merged.ok) {
        const ticket = await createConflictTicket({
          ...(options.db !== undefined ? { db: options.db } : {}),
          ...(options.hubPaths !== undefined && options.hubPaths !== null ? { hubPaths: options.hubPaths } : {}),
          ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
          branch: options.branch,
          targetBranch: options.targetBranch,
          conflicts: merged.conflicts,
          slug: options.slug,
        });
        return {
          ok: false,
          status: 'conflict',
          commit: null,
          conflicts: merged.conflicts,
          ticketId: ticket?.id ?? null,
          error: merged.error,
          validationOutput: null,
          passportRev: null,
        };
      }

      if (options.commands !== undefined && Object.keys(options.commands).length > 0) {
        const validation = await runValidations(mergeWorktree, options.commands, { timeoutMs: 180_000 });
        if (!validation.ok) {
          // 把目标分支回滚到合流前（临时 worktree 检出着目标分支，先就地 reset）
          if (preMergeHead !== null) {
            await runCommand('git', ['-C', mergeWorktree, 'reset', '--hard', preMergeHead], { timeoutMs: 20_000 });
          }
          const failing = validation.records.filter((record) => !record.ok);
          return {
            ok: false,
            status: 'validation_failed',
            commit: null,
            conflicts: [],
            ticketId: null,
            error: `合流后验证失败：${failing.map((record) => record.command).join(', ')}`,
            validationOutput: failing.map((record) => record.outputTail).join('\n').slice(0, 4000),
            passportRev: null,
          };
        }
      }

      // 合流后重建日志链/护照（并行会话的日志编号与 prev 链会重复）
      await repairLogChain(mergeWorktree);
      await renderProjectPassport(mergeWorktree);
      const record = await commitAll(mergeWorktree, {
        message: 'docs(aihub): 合流后重建日志链与护照',
        sessionId: 'merge',
        agent: 'aihub',
        phase: 'finish',
      });
      if (!record.ok) {
        return { ok: false, status: 'error', commit: null, conflicts: [], ticketId: null, error: record.error, validationOutput: null, passportRev: null };
      }
      const finalState = await readPassportState(mergeWorktree);
      const commit = await gitHead(mergeWorktree);
      return { ok: true, status: 'merged', commit, conflicts: [], ticketId: null, error: null, validationOutput: null, passportRev: finalState?.rev ?? null };
    } finally {
      await removeWorktree(options.projectDir, mergeWorktree, { force: true }).catch(() => undefined);
    }
  });
}

/** 读取某次合流工单（DB 或 hub 缓存） */
export async function readConflictTicket(options: {
  db?: SqliteDatabase;
  hubPaths?: HubPaths | null;
  ticketId: string;
}): Promise<TicketRecord | Record<string, unknown> | null> {
  if (options.db !== undefined) {
    const ticket = new TicketsRepo(options.db).get(options.ticketId);
    if (ticket !== null) return ticket;
  }
  if (options.hubPaths !== undefined && options.hubPaths !== null) {
    return readJsonFile<Record<string, unknown>>(path.join(options.hubPaths.cacheDir, 'tickets', `${options.ticketId}.json`));
  }
  return null;
}
