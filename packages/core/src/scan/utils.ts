import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

/* ---------------- 并发 ---------------- */

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = cursor++;
        if (index >= items.length) return;
        results[index] = await fn(items[index] as T, index);
      }
    }),
  );
  return results;
}

/* ---------------- 文件枚举 ---------------- */

export interface WalkedFile {
  fullPath: string;
  name: string;
  mtimeMs: number;
  size: number;
}

export interface WalkOptions {
  maxDepth?: number;
  maxFiles?: number;
  maxMs?: number;
  filterFile?: (name: string) => boolean;
  skipDir?: (name: string) => boolean;
}

export const IGNORED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  '.next',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  '.aihub',
  '.cache',
  '.idea',
  '.vscode',
  '.dsh',
  '.codex',
  '.claude',
]);

export async function walkFiles(root: string, options: WalkOptions = {}): Promise<{ files: WalkedFile[]; truncated: boolean }> {
  const maxDepth = options.maxDepth ?? 6;
  const maxFiles = options.maxFiles ?? 5000;
  const maxMs = options.maxMs ?? 2000;
  const skipDir = options.skipDir ?? ((name: string) => IGNORED_DIR_NAMES.has(name));
  const deadline = Date.now() + maxMs;
  const files: WalkedFile[] = [];
  let truncated = false;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (queue.length > 0) {
    if (files.length >= maxFiles || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const current = queue.shift() as { dir: string; depth: number };
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && !skipDir(entry.name)) queue.push({ dir: fullPath, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      if (options.filterFile && !options.filterFile(entry.name)) continue;
      try {
        const stat = await fsp.stat(fullPath);
        files.push({ fullPath, name: entry.name, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // 读取失败的文件忽略
      }
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
    }
  }
  return { files, truncated };
}

/* ---------------- 读取前缀（绝不整文件读） ---------------- */

export interface PrefixResult {
  text: string;
  bytes: number;
  error: string | null;
}

/** 流式解 zstd，只取解压后的前 maxBytes；用于 Codex/DSH 会话头部 */
export async function zstdPrefix(filePath: string, maxBytes = 262144, timeoutMs = 8000): Promise<PrefixResult> {
  const createZstdDecompress = (zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream }).createZstdDecompress;
  if (typeof createZstdDecompress !== 'function') {
    return { text: '', bytes: 0, error: '当前运行时缺少 zstd 流式解压（需要 Node >= 22.15 / Electron >= 37）' };
  }
  const src = fs.createReadStream(filePath);
  const decoder = createZstdDecompress() as unknown as NodeJS.ReadWriteStream & { destroy(): void };
  src.pipe(decoder);
  const chunks: Buffer[] = [];
  let total = 0;
  const timer = setTimeout(() => {
    src.destroy();
    decoder.destroy();
  }, timeoutMs);
  try {
    for await (const chunk of decoder as unknown as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= maxBytes) break;
    }
  } catch (error) {
    return { text: Buffer.concat(chunks).subarray(0, total).toString('utf8'), bytes: total, error: (error as Error).message };
  } finally {
    clearTimeout(timer);
    decoder.destroy();
    src.destroy();
  }
  return { text: Buffer.concat(chunks).subarray(0, total).toString('utf8'), bytes: total, error: null };
}

export async function readPlainPrefix(filePath: string, maxBytes = 65536): Promise<PrefixResult> {
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(filePath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), bytes: bytesRead, error: null };
  } catch (error) {
    return { text: '', bytes: 0, error: (error as Error).message };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** 从截断文本里解析第一个完整 JSON 对象（括号计数，考虑字符串转义） */
export function parseFirstJsonObject(text: string): Record<string, unknown> | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index] as string;
    if (start === -1) {
      if (char === '{') {
        start = index;
        depth = 1;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth++;
    } else if (char === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1)) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/* ---------------- 名称与路径 ---------------- */

/** 去掉 AI-project- 前缀，把连字符转成人读名字 */
export function humanizeName(baseName: string): string {
  let name = baseName.trim();
  name = name.replace(/^ai-project[-_ ]+/i, '');
  name = name.replace(/[-_]+/g, ' ').trim();
  if (name.length === 0) return baseName;
  const words = name.split(/\s+/).map((word) => {
    if (/^[a-z][a-z0-9]*$/.test(word) && word.length > 1) return `${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`;
    return word;
  });
  return words.join(' ');
}

const RESERVED_SLUGS = new Set(['con', 'prn', 'aux', 'nul', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9']);

/** 生成 GitHub 兼容 slug；中文名返回 null（M4 再用拼音转写，M2 用 hash 兜底） */
export function slugify(baseName: string): string | null {
  let name = baseName.trim().toLowerCase();
  name = name.replace(/^ai-project[-_ ]+/, '');
  name = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  name = name.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (name.length === 0) return null;
  name = name.slice(0, 60).replace(/-+$/g, '');
  if (RESERVED_SLUGS.has(name)) return `p-${name}`;
  return name;
}

export function pathKey(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSameOrInside(child: string, parent: string): boolean {
  const c = pathKey(child);
  const p = pathKey(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : `${p}${path.sep}`);
}

export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir();
}

/** 明确不该当作项目的路径（临时目录/系统目录/中枢内部缓存） */
export function isSystemOrTempPath(target: string, hubRoot?: string): boolean {
  const key = pathKey(target);
  const banned = ['\\appdata\\local\\temp\\', '\\windows\\', '\\program files\\', '\\program files (x86)\\\\', '\\programdata\\'];
  if (banned.some((fragment) => key.includes(fragment))) return true;
  if (key.includes('\\node_modules\\') || key.endsWith('\\node_modules')) return true;
  if (hubRoot) {
    const hub = pathKey(hubRoot);
    if (key === hub) return true;
    for (const part of ['\\_worktrees\\', '\\_backups\\', '\\_cache\\']) {
      if (key.startsWith(hub + part)) return true;
    }
  }
  return false;
}

export function listFixedDrives(): string[] {
  if (process.platform !== 'win32') return [];
  const drives: string[] = [];
  for (let code = 68; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(drive)) drives.push(drive);
    } catch {
      // ignore
    }
  }
  return drives;
}

/** 默认目录扫描根：用户常用目录 + 非系统盘顶层（有限深度） */
export function defaultScanRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homeDir(env);
  const roots = ['Desktop', 'Documents', 'source', 'repos', 'projects', 'dev', 'code', 'workspace', 'git']
    .map((name) => path.join(home, name))
    .filter((candidate) => fs.existsSync(candidate));
  for (const drive of listFixedDrives()) roots.push(drive);
  return roots;
}

export function maxMtime(files: readonly WalkedFile[]): string | null {
  let latest = 0;
  for (const file of files) if (file.mtimeMs > latest) latest = file.mtimeMs;
  return latest > 0 ? new Date(latest).toISOString() : null;
}
