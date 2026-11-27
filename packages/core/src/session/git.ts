import fsp from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from '../process.js';

export interface GitStatusInfo {
  isRepo: boolean;
  dirty: boolean;
  changed: string[];
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(path.join(dir, '.git'));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

export async function gitStatus(dir: string): Promise<GitStatusInfo> {
  if (!(await isGitRepo(dir))) return { isRepo: false, dirty: false, changed: [] };
  const result = await runCommand('git', ['-C', dir, 'status', '--porcelain'], { timeoutMs: 5000 });
  if (!result.ok) return { isRepo: true, dirty: false, changed: [] };
  const changed = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => line.slice(3).trim());
  return { isRepo: true, dirty: changed.length > 0, changed };
}

export async function gitHead(dir: string): Promise<string | null> {
  if (!(await isGitRepo(dir))) return null;
  const result = await runCommand('git', ['-C', dir, 'rev-parse', 'HEAD'], { timeoutMs: 4000 });
  return result.ok ? result.stdout.trim() || null : null;
}

export interface CommitOptions {
  message: string;
  sessionId: string;
  agent: string;
  phase: 'checkpoint' | 'finish';
}

export type CommitResult =
  | { ok: true; commit: string | null; nothing: boolean }
  | { ok: false; error: string; hint?: string };

function sanitizeTrailerValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * 提交当前所有改动，并写入 AIHUB-Session/AIHUB-Agent/AIHUB-Phase trailers。
 * 没有改动时返回 nothing=true（不算失败）。
 */
export async function commitAll(dir: string, options: CommitOptions): Promise<CommitResult> {
  if (!(await isGitRepo(dir))) return { ok: false, error: '项目不是 Git 仓库，无法 checkpoint', hint: 'M4 会提供自动 git init' };
  const status = await gitStatus(dir);
  if (!status.dirty) return { ok: true, commit: await gitHead(dir), nothing: true };

  const add = await runCommand('git', ['-C', dir, 'add', '-A'], { timeoutMs: 10_000 });
  if (!add.ok) return { ok: false, error: `git add 失败：${add.stderr || add.error || ''}`.slice(0, 500) };

  const trailer = [
    `AIHUB-Session: ${sanitizeTrailerValue(options.sessionId)}`,
    `AIHUB-Agent: ${sanitizeTrailerValue(options.agent)}`,
    `AIHUB-Phase: ${options.phase}`,
  ].join('\n');
  const message = options.message.trim().length > 0 ? options.message.trim() : `chore(aihub): ${options.phase}`;
  const commit = await runCommand('git', ['-C', dir, 'commit', '-m', message, '-m', trailer], { timeoutMs: 30_000 });
  if (!commit.ok) {
    const detail = `${commit.stdout}\n${commit.stderr}`.trim();
    const identityMissing = /Please tell me who you are|unable to auto-detect email address|user\.email/.test(detail);
    return {
      ok: false,
      error: `git commit 失败：${detail.slice(0, 800)}`,
      ...(identityMissing
        ? { hint: '先配置 Git 身份：git config --global user.name "名字"；git config --global user.email "邮箱"' }
        : {}),
    };
  }
  return { ok: true, commit: await gitHead(dir), nothing: false };
}

/** 当前变更文件名（用于上下文编译） */
export async function gitChangedFiles(dir: string): Promise<string[]> {
  const status = await gitStatus(dir);
  return status.changed;
}
