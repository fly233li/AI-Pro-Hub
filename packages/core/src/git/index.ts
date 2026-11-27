import fsp from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from '../process.js';
import { commitAll, gitHead, gitStatus, type CommitOptions, type CommitResult, type GitStatusInfo } from '../session/git.js';

export { commitAll, gitHead, gitStatus };
export type { CommitOptions, CommitResult, GitStatusInfo };

export interface GitOutput {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error: string | null;
}

async function git(args: string[], options: { cwd?: string; timeoutMs?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): Promise<GitOutput> {
  const result = await runCommand('git', args, {
    timeoutMs: options.timeoutMs ?? 20_000,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  return {
    ok: result.ok,
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    error: result.error,
  };
}

function failure(output: GitOutput, fallback: string): { ok: false; error: string } {
  const detail = `${output.stdout}\n${output.stderr}`.trim();
  return { ok: false, error: `${fallback}${detail.length > 0 ? `：${detail.slice(0, 800)}` : ''}` };
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(path.join(dir, '.git'));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

export async function gitPath(dir: string): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
  const output = await git(['-C', dir, 'rev-parse', '--git-dir']);
  return output.ok ? { ok: true, value: output.stdout.trim() } : failure(output, '不是 Git 仓库');
}

export async function currentBranch(dir: string): Promise<string | null> {
  const output = await git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 5000 });
  return output.ok ? output.stdout.trim() : null;
}

export async function branchExists(dir: string, branch: string): Promise<boolean> {
  const output = await git(['-C', dir, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { timeoutMs: 5000 });
  return output.ok;
}

export interface BranchInfo {
  name: string;
  current: boolean;
  head: string;
}

export async function localBranches(dir: string): Promise<BranchInfo[]> {
  const output = await git(['-C', dir, 'branch', '--format=%(refname:short)\t%(HEAD)\t%(objectname:short)'], { timeoutMs: 5000 });
  if (!output.ok) return [];
  return output.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [name = '', head = '', commit = ''] = line.split('\t');
      return { name, current: head === '*', head: commit };
    });
}

export async function createBranch(dir: string, branch: string, from = 'HEAD'): Promise<{ ok: true; branch: string } | { ok: false; error: string }> {
  const output = await git(['-C', dir, 'branch', branch, from], { timeoutMs: 10_000 });
  return output.ok ? { ok: true, branch } : failure(output, `创建分支失败：${branch}`);
}

export async function deleteBranch(dir: string, branch: string, options: { force?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  const output = await git(['-C', dir, 'branch', options.force === true ? '-D' : '-d', branch], { timeoutMs: 10_000 });
  return output.ok ? { ok: true } : { ok: false, error: `${output.stdout}\n${output.stderr}`.trim() };
}

export async function checkout(dir: string, branch: string): Promise<{ ok: boolean; error?: string }> {
  const output = await git(['-C', dir, 'checkout', branch], { timeoutMs: 20_000 });
  return output.ok ? { ok: true } : { ok: false, error: `${output.stdout}\n${output.stderr}`.trim() };
}

/* ---------------- worktree ---------------- */

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  head: string | null;
  bare: boolean;
}

export async function listWorktrees(dir: string): Promise<WorktreeInfo[]> {
  const output = await git(['-C', dir, 'worktree', 'list', '--porcelain'], { timeoutMs: 10_000 });
  if (!output.ok) return [];
  const blocks = output.stdout.split(/\r?\n\r?\n/).filter((block) => block.trim().length > 0);
  return blocks.map((block) => {
    const lines = block.split(/\r?\n/);
    const info: WorktreeInfo = { path: '', branch: null, head: null, bare: false };
    for (const line of lines) {
      if (line.startsWith('worktree ')) info.path = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) info.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) info.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      else if (line.trim() === 'bare') info.bare = true;
    }
    return info;
  });
}

export async function addWorktree(
  dir: string,
  options: { worktreePath: string; branch: string; base?: string },
): Promise<{ ok: true; worktreePath: string; branch: string } | { ok: false; error: string }> {
  const output = await git(
    ['-C', dir, 'worktree', 'add', '-b', options.branch, options.worktreePath, options.base ?? 'HEAD'],
    { timeoutMs: 60_000 },
  );
  return output.ok
    ? { ok: true, worktreePath: options.worktreePath, branch: options.branch }
    : failure(output, `创建 worktree 失败：${options.worktreePath}`);
}

/** 为已存在的分支创建 worktree（不新建分支） */
export async function addWorktreeForBranch(
  dir: string,
  options: { worktreePath: string; branch: string },
): Promise<{ ok: true; worktreePath: string } | { ok: false; error: string }> {
  const output = await git(['-C', dir, 'worktree', 'add', options.worktreePath, options.branch], { timeoutMs: 60_000 });
  return output.ok ? { ok: true, worktreePath: options.worktreePath } : failure(output, `创建合并用 worktree 失败：${options.worktreePath}`);
}

export async function removeWorktree(dir: string, worktreePath: string, options: { force?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  const args = ['-C', dir, 'worktree', 'remove', ...(options.force === true ? ['--force'] : []), worktreePath];
  const output = await git(args, { timeoutMs: 60_000 });
  if (!output.ok) return { ok: false, error: `${output.stdout}\n${output.stderr}`.trim() };
  await git(['-C', dir, 'worktree', 'prune'], { timeoutMs: 10_000 });
  return { ok: true };
}

/* ---------------- merge ---------------- */

export type MergeMode = 'ff' | 'squash' | 'no-ff';

export interface MergeResult {
  ok: boolean;
  mode: MergeMode;
  commit: string | null;
  conflicts: string[];
  nothing: boolean;
  error: string | null;
}

async function conflictedFiles(dir: string): Promise<string[]> {
  const output = await git(['-C', dir, 'diff', '--name-only', '--diff-filter=U'], { timeoutMs: 10_000 });
  if (!output.ok) return [];
  return output.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * 把 branch 合入当前分支（必须干净工作区）。冲突时自动 abort，返回冲突文件列表。
 * 若 `autoResolvePaths` 覆盖全部冲突文件，则取"ours"（当前分支）后自动完成合并。
 */
export async function mergeBranch(
  dir: string,
  branch: string,
  options: { mode?: MergeMode; message?: string; noCommit?: boolean; autoResolvePaths?: string[] } = {},
): Promise<MergeResult> {
  const mode = options.mode ?? 'squash';
  const status = await gitStatus(dir);
  if (status.dirty) {
    return { ok: false, mode, commit: null, conflicts: [], nothing: false, error: '工作区不干净：合流前必须先提交或清理改动' };
  }
  const before = await gitHead(dir);
  const message = options.message ?? `chore(aihub): merge ${branch}`;
  const args =
    mode === 'ff'
      ? ['-C', dir, 'merge', '--ff-only', branch]
      : mode === 'no-ff'
        ? ['-C', dir, 'merge', '--no-ff', '-m', message, branch]
        : ['-C', dir, 'merge', '--squash', branch];
  const output = await git(args, { timeoutMs: 60_000 });

  if (!output.ok) {
    const conflicts = await conflictedFiles(dir);
    const autoResolve = options.autoResolvePaths ?? [];
    const unresolved = conflicts.filter((file) => !autoResolve.includes(file));
    if (conflicts.length > 0 && unresolved.length === 0 && mode !== 'ff') {
      for (const file of conflicts) {
        await git(['-C', dir, 'checkout', '--ours', '--', file], { timeoutMs: 10_000 });
        await git(['-C', dir, 'add', '--', file], { timeoutMs: 10_000 });
      }
      const remaining = await conflictedFiles(dir);
      if (remaining.length === 0) {
        if (options.noCommit === true) {
          return { ok: true, mode, commit: null, conflicts: [], nothing: false, error: null };
        }
        const commit = await git(
          ['-C', dir, 'commit', ...(mode === 'no-ff' ? ['--no-edit'] : ['-m', message])],
          { timeoutMs: 30_000 },
        );
        if (commit.ok) {
          return { ok: true, mode, commit: await gitHead(dir), conflicts, nothing: false, error: null };
        }
      }
    }
    if (mode === 'squash') {
      await git(['-C', dir, 'merge', '--abort'], { timeoutMs: 10_000 });
      // squash 冲突时 merge --abort 可能无效，回退到合并前提交
      await git(['-C', dir, 'reset', '--hard', before ?? 'HEAD'], { timeoutMs: 10_000 });
    } else {
      await git(['-C', dir, 'merge', '--abort'], { timeoutMs: 10_000 });
    }
    return {
      ok: false,
      mode,
      commit: null,
      conflicts: conflicts.length > 0 ? conflicts : ['(git 未列出冲突文件，可能为无关历史)'],
      nothing: false,
      error: `${output.stdout}\n${output.stderr}`.trim().slice(0, 1200),
    };
  }

  if (mode === 'squash') {
    const staged = await git(['-C', dir, 'diff', '--cached', '--name-only'], { timeoutMs: 10_000 });
    if (staged.ok && staged.stdout.trim().length === 0) {
      return { ok: true, mode, commit: before, conflicts: [], nothing: true, error: null };
    }
    if (options.noCommit === true) {
      return { ok: true, mode, commit: null, conflicts: [], nothing: false, error: null };
    }
    const commit = await git(['-C', dir, 'commit', '-m', message], { timeoutMs: 30_000 });
    if (!commit.ok) {
      await git(['-C', dir, 'reset', '--hard', before ?? 'HEAD'], { timeoutMs: 10_000 });
      return { ok: false, mode, commit: null, conflicts: [], nothing: false, error: `squash 后提交失败：${commit.stderr.slice(0, 500)}` };
    }
  }

  const head = await gitHead(dir);
  return { ok: true, mode, commit: head, conflicts: [], nothing: head === before, error: null };
}

/* ---------------- 历史 / 差异 / 标签 ---------------- */

export async function tag(dir: string, name: string, message?: string): Promise<{ ok: boolean; error?: string }> {
  const args = ['-C', dir, 'tag', ...(message !== undefined ? ['-a', name, '-m', message] : [name])];
  const output = await git(args, { timeoutMs: 10_000 });
  return output.ok ? { ok: true } : { ok: false, error: `${output.stdout}\n${output.stderr}`.trim() };
}

export async function aheadBehind(dir: string, left: string, right: string): Promise<{ ahead: number; behind: number } | null> {
  const output = await git(['-C', dir, 'rev-list', '--left-right', '--count', `${left}...${right}`], { timeoutMs: 10_000 });
  if (!output.ok) return null;
  const [behindRaw = '0', aheadRaw = '0'] = output.stdout.trim().split(/\s+/);
  const behind = Number(behindRaw);
  const ahead = Number(aheadRaw);
  return Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead, behind } : null;
}

export interface DiffEntry {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

export interface DiffStats {
  files: number;
  added: number;
  deleted: number;
  entries: DiffEntry[];
}

export async function diffStats(dir: string, base: string, head = 'HEAD'): Promise<DiffStats> {
  const output = await git(['-C', dir, 'diff', '--numstat', `${base}..${head}`], { timeoutMs: 20_000, maxBuffer: 8 * 1024 * 1024 });
  if (!output.ok) return { files: 0, added: 0, deleted: 0, entries: [] };
  const entries: DiffEntry[] = [];
  let added = 0;
  let deleted = 0;
  for (const line of output.stdout.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const [addedRaw = '0', deletedRaw = '0', ...rest] = line.split('\t');
    const filePath = rest.join('\t');
    const binary = addedRaw === '-' || deletedRaw === '-';
    const fileAdded = binary ? 0 : Number(addedRaw);
    const fileDeleted = binary ? 0 : Number(deletedRaw);
    added += Number.isFinite(fileAdded) ? fileAdded : 0;
    deleted += Number.isFinite(fileDeleted) ? fileDeleted : 0;
    entries.push({ path: filePath, added: fileAdded, deleted: fileDeleted, binary });
  }
  return { files: entries.length, added, deleted, entries };
}

export interface ChangedFile {
  status: string;
  path: string;
}

export async function changedFiles(dir: string, base: string, head = 'HEAD'): Promise<ChangedFile[]> {
  const output = await git(['-C', dir, 'diff', '--name-status', `${base}..${head}`], { timeoutMs: 20_000, maxBuffer: 8 * 1024 * 1024 });
  if (!output.ok) return [];
  return output.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [status = '', ...rest] = line.split('\t');
      return { status: status.trim(), path: rest.join('\t') };
    });
}

export async function trackedFiles(dir: string): Promise<string[]> {
  const output = await git(['-C', dir, 'ls-files', '-z'], { timeoutMs: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (!output.ok) return [];
  return output.stdout.split('\u0000').filter((file) => file.length > 0);
}

export interface TrackedFileSize {
  path: string;
  size: number;
}

export async function trackedFileSizes(dir: string): Promise<TrackedFileSize[]> {
  const output = await git(['-C', dir, 'ls-tree', '-r', '-l', 'HEAD'], { timeoutMs: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (!output.ok) return [];
  const result: TrackedFileSize[] = [];
  for (const line of output.stdout.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const match = /^\d+ blob [0-9a-f]+\s+(\d+)\t(.+)$/.exec(line);
    if (match) result.push({ size: Number(match[1]), path: match[2] as string });
  }
  return result;
}

/* ---------------- 远端 ---------------- */

export async function remoteUrl(dir: string, remote = 'origin'): Promise<string | null> {
  const output = await git(['-C', dir, 'config', '--get', `remote.${remote}.url`], { timeoutMs: 5000 });
  return output.ok ? output.stdout.trim() || null : null;
}

export async function setRemote(dir: string, url: string, remote = 'origin'): Promise<{ ok: boolean; error?: string }> {
  const existing = await remoteUrl(dir, remote);
  const args = existing === null ? ['-C', dir, 'remote', 'add', remote, url] : ['-C', dir, 'remote', 'set-url', remote, url];
  const output = await git(args, { timeoutMs: 10_000 });
  return output.ok ? { ok: true } : { ok: false, error: `${output.stdout}\n${output.stderr}`.trim() };
}

export async function fetchRemote(dir: string, remote = 'origin', options: { prune?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  const output = await git(['-C', dir, 'fetch', remote, ...(options.prune === true ? ['--prune'] : [])], { timeoutMs: 120_000 });
  return output.ok ? { ok: true } : { ok: false, error: `${output.stdout}\n${output.stderr}`.trim().slice(0, 1200) };
}

export async function push(
  dir: string,
  options: { remote?: string; branches: string[]; setUpstream?: boolean; token?: string },
): Promise<{ ok: boolean; error?: string; stdout: string }> {
  const args = ['-C', dir, 'push', options.remote ?? 'origin'];
  if (options.setUpstream === true) args.push('-u');
  args.push(...options.branches);
  // 用 GIT_CONFIG_* 环境变量注入认证头：token 不出现在命令行参数里，也不写入 .git/config。
  const authEnv: NodeJS.ProcessEnv | undefined =
    options.token !== undefined && options.token.length > 0
      ? {
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${options.token}`, 'utf8').toString('base64')}`,
        }
      : undefined;
  const output = await git(args, {
    timeoutMs: 180_000,
    maxBuffer: 16 * 1024 * 1024,
    ...(authEnv !== undefined ? { env: authEnv } : {}),
  });
  return output.ok
    ? { ok: true, stdout: output.stdout }
    : { ok: false, error: `${output.stdout}\n${output.stderr}`.trim().slice(0, 2000), stdout: output.stdout };
}

export async function pull(dir: string, options: { remote?: string; branch?: string } = {}): Promise<{ ok: boolean; error?: string }> {
  const args = ['-C', dir, 'pull', options.remote ?? 'origin', ...(options.branch !== undefined ? [options.branch] : [])];
  const output = await git(args, { timeoutMs: 180_000 });
  return output.ok ? { ok: true } : { ok: false, error: `${output.stdout}\n${output.stderr}`.trim().slice(0, 1200) };
}

/* ---------------- 初始化 / 基线 ---------------- */

export async function ensureRepo(
  dir: string,
  options: { defaultBranch?: string; commitMessage?: string } = {},
): Promise<{ created: boolean; branch: string }> {
  const branch = options.defaultBranch ?? 'main';
  if (await isGitRepo(dir)) {
    return { created: false, branch: (await currentBranch(dir)) ?? branch };
  }
  await git(['init', '-b', branch], { cwd: dir, timeoutMs: 20_000 });
  await git(['-C', dir, 'add', '-A'], { timeoutMs: 30_000 });
  await git(
    ['-C', dir, 'commit', '-m', options.commitMessage ?? 'chore(aihub): 初始化版本库', '-m', 'AIHUB-Phase: init'],
    { timeoutMs: 30_000 },
  );
  return { created: true, branch };
}

/** 保证 `.aihub`（护照）已提交，否则 worktree 里读不到 */
export async function ensureAihubCommitted(dir: string): Promise<{ commit: string | null; committed: boolean }> {
  const status = await gitStatus(dir);
  const aihubDirty = status.changed.some((file) => file === '.aihub' || file.startsWith('.aihub/') || file.startsWith('.aihub\\'));
  if (!aihubDirty) return { commit: null, committed: false };
  await git(['-C', dir, 'add', '.aihub'], { timeoutMs: 20_000 });
  const output = await git(
    ['-C', dir, 'commit', '-m', 'chore(aihub): 提交护照基线', '-m', 'AIHUB-Phase: baseline', '-m', 'AIHUB-Agent: aihub'],
    { timeoutMs: 30_000 },
  );
  if (!output.ok) return { commit: null, committed: false };
  return { commit: await gitHead(dir), committed: true };
}

/** 会话起点 → 当前工作区（含未提交改动）的差异统计 */
export async function diffStatsFrom(dir: string, base: string): Promise<DiffStats> {
  const output = await git(['-C', dir, 'diff', '--numstat', base], { timeoutMs: 20_000, maxBuffer: 8 * 1024 * 1024 });
  if (!output.ok) return { files: 0, added: 0, deleted: 0, entries: [] };
  const entries: DiffEntry[] = [];
  let added = 0;
  let deleted = 0;
  for (const line of output.stdout.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const [addedRaw = '0', deletedRaw = '0', ...rest] = line.split('\t');
    const filePath = rest.join('\t');
    const binary = addedRaw === '-' || deletedRaw === '-';
    const fileAdded = binary ? 0 : Number(addedRaw);
    const fileDeleted = binary ? 0 : Number(deletedRaw);
    added += Number.isFinite(fileAdded) ? fileAdded : 0;
    deleted += Number.isFinite(fileDeleted) ? fileDeleted : 0;
    entries.push({ path: filePath, added: fileAdded, deleted: fileDeleted, binary });
  }
  return { files: entries.length, added, deleted, entries };
}

/** 会话起点 → 当前工作区的变更文件（含未提交改动） */
export async function changedFilesFrom(dir: string, base: string): Promise<ChangedFile[]> {
  const output = await git(['-C', dir, 'diff', '--name-status', base], { timeoutMs: 20_000, maxBuffer: 8 * 1024 * 1024 });
  if (!output.ok) return [];
  return output.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [status = '', ...rest] = line.split('\t');
      return { status: status.trim(), path: rest.join('\t') };
    });
}