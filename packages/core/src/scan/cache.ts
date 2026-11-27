import { sha256Hex } from '../hash.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import type { ScanCacheLike } from './types.js';

/**
 * 扫描解析缓存：key 由（适配器+文件路径+大小+mtime）决定，文件没变就不重复解压。
 * 只缓存非敏感元数据（cwd/时间/sessionId/版本），绝不缓存会话内容。
 */
export class ScanCache implements ScanCacheLike {
  constructor(private readonly db: SqliteDatabase) {}

  static key(adapterId: string, filePath: string, size: number, mtimeMs: number): string {
    return sha256Hex(`${adapterId}|${filePath}|${size}|${Math.round(mtimeMs)}`);
  }

  get<T>(key: string): T | null {
    const row = this.db.get<{ value: string }>(
      'SELECT value FROM cache_entries WHERE key = ? AND invalidated_at IS NULL',
      [key],
    );
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as T;
      this.db.run('UPDATE cache_entries SET hits = hits + 1 WHERE key = ?', [key]);
      return parsed;
    } catch {
      return null;
    }
  }

  set(key: string, value: unknown): void {
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO cache_entries (key, kind, value, hits, created_at)
       VALUES (?, 'scan', ?, 0, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, created_at = excluded.created_at, invalidated_at = NULL`,
      [key, JSON.stringify(value), now],
    );
  }

  /** 清理过期扫描缓存（默认保留 30 天） */
  gc(olderThanDays = 30): number {
    const cutoff = new Date(Date.now() - olderThanDays * 86400_000).toISOString();
    const result = this.db.run("DELETE FROM cache_entries WHERE kind = 'scan' AND created_at < ?", [cutoff]);
    return result.changes;
  }
}
