import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HubError, toHubError } from './errors.js';

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(target: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export async function isFile(target: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(target);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function ensureDir(dir: string): Promise<void> {
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch (error) {
    throw new HubError('E_FS', `无法创建目录：${dir}`, {
      cause: error,
      hint: '检查路径所在磁盘是否存在、是否有写权限',
    });
  }
}

export async function isWritable(target: string): Promise<boolean> {
  try {
    await fsp.access(target, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 读 JSON：文件不存在返回 null；内容损坏抛 E_VALIDATION（带文件路径） */
export async function readJsonFile<T = unknown>(file: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new HubError('E_FS', `无法读取文件：${file}`, { cause: error });
  }
  try {
    // Windows 编辑器/PowerShell 常写 UTF-8 BOM；JSON.parse 不接受 BOM，这里统一剥掉
    const normalized = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return JSON.parse(normalized) as T;
  } catch (error) {
    throw new HubError('E_VALIDATION', `文件不是合法 JSON：${file}`, {
      cause: error,
      hint: '删除或修复该文件后重试（可先备份）',
      details: { file },
    });
  }
}

/** 原子写 JSON：先写临时文件再替换，避免半截文件 */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    try {
      await fsp.rename(tmp, file);
    } catch {
      // Windows 下覆盖已存在文件可能失败，退化为"删除 + 重命名"
      await fsp.rm(file, { force: true });
      await fsp.rename(tmp, file);
    }
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw toHubError(error, 'E_FS');
  }
}

export interface CountTreeOptions {
  maxFiles?: number;
  maxMs?: number;
}

export interface CountTreeResult {
  files: number;
  dirs: number;
  truncated: boolean;
  lastModifiedAt: string | null;
}

/**
 * 有上限地统计目录：用于环境自检/扫描预热，绝不遍历整个大目录。
 * 达到文件数或时间上限即停止，并标记 truncated。
 */
export async function countTree(root: string, options: CountTreeOptions = {}): Promise<CountTreeResult> {
  const maxFiles = options.maxFiles ?? 1500;
  const maxMs = options.maxMs ?? 200;
  const deadline = Date.now() + maxMs;
  let files = 0;
  let dirs = 0;
  let truncated = false;
  let latestMtime = 0;
  const queue: string[] = [root];

  while (queue.length > 0) {
    if (files >= maxFiles || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const dir = queue.shift() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const filePaths: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs++;
        queue.push(full);
      } else if (entry.isFile()) {
        files++;
        filePaths.push(full);
        if (files >= maxFiles) {
          truncated = true;
          break;
        }
      }
    }
    if (filePaths.length > 0) {
      const stats = await Promise.allSettled(filePaths.map((p) => fsp.stat(p)));
      for (const item of stats) {
        if (item.status === 'fulfilled' && item.value.mtimeMs > latestMtime) {
          latestMtime = item.value.mtimeMs;
        }
      }
    }
  }

  return {
    files,
    dirs,
    truncated,
    lastModifiedAt: latestMtime > 0 ? new Date(latestMtime).toISOString() : null,
  };
}

/** 磁盘剩余字节数；不支持时返回 null */
export async function getFreeBytes(target: string): Promise<number | null> {
  try {
    const stat = await fsp.statfs(target);
    return Number(stat.bsize) * Number(stat.bavail);
  } catch {
    return null;
  }
}
