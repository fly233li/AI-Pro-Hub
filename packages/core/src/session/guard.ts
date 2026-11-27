import path from 'node:path';
import fsp from 'node:fs/promises';
import { changedFilesFrom, diffStatsFrom, trackedFiles, type DiffEntry, type DiffStats } from '../git/index.js';
import type { GitStatusInfo } from '../session/git.js';

export interface GuardConfig {
  /** 删除已跟踪文件阈值（个） */
  maxDeletedFiles: number;
  /** 删除文件占比阈值（0–1） */
  maxDeletedRatio: number;
  /** 删除代码行阈值 */
  maxDeletedLines: number;
  /** 删除行占比阈值（0–1） */
  maxDeletedLineRatio: number;
  /** 单文件超过该大小视为大文件 */
  largeFileBytes: number;
  /** 变更文件数告警阈值 */
  warnChangedFiles: number;
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
  maxDeletedFiles: 5,
  maxDeletedRatio: 0.1,
  maxDeletedLines: 2000,
  maxDeletedLineRatio: 0.4,
  largeFileBytes: 50 * 1024 * 1024,
  warnChangedFiles: 200,
};

export type GuardSignalId =
  | 'deleted-files'
  | 'deleted-lines'
  | 'protected-path'
  | 'large-file-added'
  | 'gitignore-loosened'
  | 'binary-added'
  | 'many-files-changed'
  | 'generated-file-edited';

export interface GuardSignal {
  id: GuardSignalId;
  severity: 'block' | 'warn';
  detail: string;
  files: string[];
}

export interface GuardResult {
  blocked: boolean;
  signals: GuardSignal[];
  stats: DiffStats;
  protectedPaths: string[];
}

export const DEFAULT_PROTECTED_PATHS = [
  '.env',
  '.env.*',
  'migrations/**',
  '**/*.pem',
  '**/*.key',
  '**/*.pfx',
  '.github/**',
  '**/package-lock.json',
  '**/uv.lock',
  '**/pnpm-lock.yaml',
];

const GENERATED_PATHS = ['.aihub/PROJECT.md', '.aihub/state.json', '.aihub/log/INDEX.md', '.aihub/audit/baseline.json'];

function globToRegex(pattern: string): RegExp {
  let regex = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') {
      regex += '.*';
      index++;
    } else if (char === '*') {
      regex += '[^/]*';
    } else if (char === '?') {
      regex += '[^/]';
    } else {
      regex += (char as string).replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${regex}$`, 'i');
}

export function pathMatchesPatterns(filePath: string, patterns: readonly string[]): string | null {
  const normalized = filePath.replaceAll('\\', '/');
  for (const pattern of patterns) {
    if (globToRegex(pattern.replaceAll('\\', '/')).test(normalized)) return pattern;
  }
  return null;
}

const BINARY_EXTENSIONS = new Set(['.exe', '.dll', '.so', '.dylib', '.pdb', '.zip', '.7z', '.rar', '.iso', '.dmg', '.msi']);

export interface GuardOptions {
  baseRef: string;
  headRef?: string;
  config?: Partial<GuardConfig>;
  protectedPaths?: string[];
}

/**
 * 破坏性变更守卫：对比会话起点与当前 HEAD，命中阈值即阻断（可由调用方显式放行）。
 * 只读检查，不改工作区。
 */
export async function runDestructiveGuard(projectDir: string, status: GitStatusInfo, options: GuardOptions): Promise<GuardResult> {
  const config = { ...DEFAULT_GUARD_CONFIG, ...(options.config ?? {}) };
  const protectedPaths = [...DEFAULT_PROTECTED_PATHS, ...(options.protectedPaths ?? [])];
  const stats = await diffStatsFrom(projectDir, options.baseRef);
  const changed = await changedFilesFrom(projectDir, options.baseRef);
  const tracked = await trackedFiles(projectDir);
  const signals: GuardSignal[] = [];

  const deleted = changed.filter((entry) => entry.status.startsWith('D'));
  const deletedRatio = tracked.length > 0 ? deleted.length / tracked.length : 0;
  if (deleted.length > config.maxDeletedFiles || deletedRatio > config.maxDeletedRatio) {
    signals.push({
      id: 'deleted-files',
      severity: 'block',
      detail: `删除已跟踪文件 ${deleted.length} 个（占 ${(deletedRatio * 100).toFixed(1)}%），超过阈值 ${config.maxDeletedFiles} 个 / ${(config.maxDeletedRatio * 100).toFixed(0)}%`,
      files: deleted.map((entry) => entry.path).slice(0, 20),
    });
  }

  const lineRatio = stats.added + stats.deleted > 0 ? stats.deleted / (stats.added + stats.deleted) : 0;
  if (stats.deleted > config.maxDeletedLines || (stats.deleted > 200 && lineRatio > config.maxDeletedLineRatio)) {
    signals.push({
      id: 'deleted-lines',
      severity: 'block',
      detail: `删除 ${stats.deleted} 行（占变更行 ${(lineRatio * 100).toFixed(1)}%），超过阈值 ${config.maxDeletedLines} 行 / ${(config.maxDeletedLineRatio * 100).toFixed(0)}%`,
      files: [],
    });
  }

  const protectedHits: string[] = [];
  for (const entry of changed) {
    if (entry.status.startsWith('D') && entry.status.length === 1) continue;
    const hit = pathMatchesPatterns(entry.path, protectedPaths);
    if (hit) protectedHits.push(`${entry.path}（匹配 ${hit}）`);
  }
  if (protectedHits.length > 0) {
    signals.push({ id: 'protected-path', severity: 'block', detail: `修改了受保护路径 ${protectedHits.length} 个`, files: protectedHits.slice(0, 10) });
  }

  const generatedHits = changed
    .filter((entry) => GENERATED_PATHS.includes(entry.path.replaceAll('\\', '/')))
    .map((entry) => entry.path);
  if (generatedHits.length > 0) {
    signals.push({ id: 'generated-file-edited', severity: 'warn', detail: `手改了 .aihub 生成物（应由工具渲染）：${generatedHits.join('、')}`, files: generatedHits });
  }

  const added = changed.filter((entry) => entry.status.startsWith('A'));
  const largeAdded: string[] = [];
  for (const entry of added) {
    if (pathMatchesPatterns(entry.path, ['.aihub/**'])) continue;
    try {
      const stat = await fsp.stat(path.join(projectDir, entry.path));
      if (stat.size > config.largeFileBytes) largeAdded.push(`${entry.path}（${(stat.size / 1024 / 1024).toFixed(1)} MB）`);
    } catch {
      // 忽略无法读取的文件
    }
  }
  if (largeAdded.length > 0) {
    signals.push({ id: 'large-file-added', severity: 'block', detail: `新增了超过 50MB 的文件`, files: largeAdded.slice(0, 5) });
  }

  const gitignoreChange = changed.find((entry) => entry.path === '.gitignore');
  if (gitignoreChange) {
    const entry = stats.entries.find((item: DiffEntry) => item.path === '.gitignore');
    if (entry && entry.deleted > entry.added) {
      signals.push({ id: 'gitignore-loosened', severity: 'warn', detail: `.gitignore 删除了 ${entry.deleted} 行、新增 ${entry.added} 行，可能放开了忽略规则`, files: ['.gitignore'] });
    }
  }

  const binaryAdded = added.filter((entry) => BINARY_EXTENSIONS.has(path.extname(entry.path).toLowerCase())).map((entry) => entry.path);
  if (binaryAdded.length > 0) {
    signals.push({ id: 'binary-added', severity: 'warn', detail: `新增二进制/产物文件 ${binaryAdded.length} 个`, files: binaryAdded.slice(0, 10) });
  }

  if (changed.length > config.warnChangedFiles) {
    signals.push({ id: 'many-files-changed', severity: 'warn', detail: `本次变更 ${changed.length} 个文件，建议拆分提交`, files: [] });
  }

  return { blocked: signals.some((signal) => signal.severity === 'block'), signals, stats, protectedPaths: [] };
}
