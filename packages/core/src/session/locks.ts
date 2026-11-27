import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from '../fs-utils.js';
import { HubError } from '../errors.js';
import { createId } from '../ids.js';
import { lockFileSchema, sessionPaths, type Lease, type LockFile } from './types.js';

export const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;

export interface AcquireOptions {
  projectDir: string;
  sessionId: string;
  agent: string;
  scopes: string[];
  ttlMs?: number;
  now?: Date;
}

export interface LeaseConflict {
  scope: string;
  sessionId: string;
  agent: string;
  expiresAt: string;
}

export interface AcquireResult {
  ok: boolean;
  leases: Lease[];
  conflicts: LeaseConflict[];
}

/** scope 归一化：统一分隔符、去掉尾部斜杠；`**` 表示整个项目 */
export function normalizeScope(scope: string): string {
  const trimmed = scope.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '**' || trimmed === '*') return '**';
  return trimmed.replace(/\/+$/, '');
}

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function scopeToRegex(scope: string): RegExp {
  // 支持 `*`（单段）与 `**`（任意段）
  let pattern = '';
  for (let index = 0; index < scope.length; index++) {
    const char = scope[index];
    if (char === '*' && scope[index + 1] === '*') {
      pattern += '.*';
      index++;
    } else if (char === '*') {
      pattern += '[^/]*';
    } else {
      pattern += escapeRegex(char as string);
    }
  }
  return new RegExp(`^${pattern}$`);
}

/** 两个 scope 是否相交：相等 / 一方是 `**` / 前缀目录关系 / 通配匹配 */
export function scopesIntersect(a: string, b: string): boolean {
  const left = normalizeScope(a);
  const right = normalizeScope(b);
  if (left === right) return true;
  if (left === '**' || right === '**') return true;
  if (left.startsWith(`${right}/`) || right.startsWith(`${left}/`)) return true;
  if (/[*?]/.test(left) && scopeToRegex(left).test(right)) return true;
  if (/[*?]/.test(right) && scopeToRegex(right).test(left)) return true;
  // 通配 scope 与普通目录 scope 的前缀相交（如 `src/**` 与 `src/core/x.ts`）
  if (/[*?]/.test(left) || /[*?]/.test(right)) {
    const literal = (value: string): string => value.split('*')[0] ?? '';
    const leftPrefix = literal(left).replace(/\/$/, '');
    const rightPrefix = literal(right).replace(/\/$/, '');
    if (leftPrefix.length > 0 && right.startsWith(leftPrefix)) return true;
    if (rightPrefix.length > 0 && left.startsWith(rightPrefix)) return true;
  }
  return false;
}

export async function readLockFile(projectDir: string): Promise<LockFile> {
  const file = sessionPaths(projectDir).locks;
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const parsed = lockFileSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { version: 1, leases: [] };
  } catch {
    return { version: 1, leases: [] };
  }
}

export async function writeLockFile(projectDir: string, locks: LockFile): Promise<void> {
  const file = sessionPaths(projectDir).locks;
  await ensureDir(path.dirname(file));
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(lockFileSchema.parse(locks), null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, file);
}

export function pruneExpired(locks: LockFile, now: Date = new Date()): LockFile {
  const nowMs = now.getTime();
  return { version: 1, leases: locks.leases.filter((lease) => new Date(lease.expiresAt).getTime() > nowMs) };
}

async function withMutex<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
  const file = sessionPaths(projectDir).lockMutex;
  await ensureDir(path.dirname(file));
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const handle = await fsp.open(file, 'wx');
      await handle.writeFile(`${process.pid}`);
      await handle.close();
      try {
        return await fn();
      } finally {
        await fsp.rm(file, { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // 抢占遗留锁（>5s）或退避重试
      try {
        const stat = await fsp.stat(file);
        if (Date.now() - stat.mtimeMs > 5000) {
          await fsp.rm(file, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 30 + attempt * 20));
    }
  }
  throw new HubError('E_CONFLICT', '无法获取租约文件锁（其它会话正在写入）', { hint: '稍后重试；必要时删除 .aihub/.locks.lock' });
}

/** 申请一组 scope 的租约；与现有未过期租约相交则失败并返回冲突 */
export async function acquireLeases(options: AcquireOptions): Promise<AcquireResult> {
  const ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
  const now = options.now ?? new Date();
  const scopes = [...new Set(options.scopes.map(normalizeScope))];
  return withMutex(options.projectDir, async () => {
    const current = pruneExpired(await readLockFile(options.projectDir), now);
    const conflicts: LeaseConflict[] = [];
    for (const scope of scopes) {
      for (const lease of current.leases) {
        if (lease.sessionId === options.sessionId) continue;
        const hit = lease.scopes.find((existing) => scopesIntersect(scope, existing));
        if (hit !== undefined) conflicts.push({ scope, sessionId: lease.sessionId, agent: lease.agent, expiresAt: lease.expiresAt });
      }
    }
    if (conflicts.length > 0) {
      await writeLockFile(options.projectDir, current);
      return { ok: false, leases: [], conflicts };
    }
    const nowIso = now.toISOString();
    const leases: Lease[] = scopes.map((scope) => ({
      id: createId('lease'),
      sessionId: options.sessionId,
      agent: options.agent,
      scopes: [scope],
      acquiredAt: nowIso,
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
      heartbeatAt: nowIso,
    }));
    current.leases.push(...leases);
    await writeLockFile(options.projectDir, current);
    return { ok: true, leases, conflicts: [] };
  });
}

export async function releaseLeases(projectDir: string, leaseIds?: readonly string[], sessionId?: string): Promise<number> {
  return withMutex(projectDir, async () => {
    const current = await readLockFile(projectDir);
    const before = current.leases.length;
    const ids = leaseIds ? new Set(leaseIds) : null;
    current.leases = current.leases.filter((lease) => {
      if (sessionId !== undefined && lease.sessionId === sessionId) return false;
      if (ids !== null && ids.has(lease.id)) return false;
      return true;
    });
    await writeLockFile(projectDir, current);
    return before - current.leases.length;
  });
}

export async function heartbeatLeases(projectDir: string, sessionId: string, ttlMs = DEFAULT_LEASE_TTL_MS, now = new Date()): Promise<number> {
  return withMutex(projectDir, async () => {
    const current = await readLockFile(projectDir);
    let updated = 0;
    for (const lease of current.leases) {
      if (lease.sessionId !== sessionId) continue;
      lease.heartbeatAt = now.toISOString();
      lease.expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      updated++;
    }
    await writeLockFile(projectDir, current);
    return updated;
  });
}

export async function listLeases(projectDir: string): Promise<Lease[]> {
  return pruneExpired(await readLockFile(projectDir)).leases;
}
