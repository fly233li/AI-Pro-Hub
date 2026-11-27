import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { HubError } from '../errors.js';

export type SqlValue = string | number | bigint | null | Uint8Array;

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface OpenSqliteOptions {
  readOnly?: boolean;
}

/**
 * 对 node:sqlite 的薄封装：语句缓存、事务、统一错误。
 * 之所以不用 better-sqlite3：Electron 45 内置 Node 24 自带 node:sqlite，零原生编译。
 */
export class SqliteDatabase {
  readonly filePath: string;
  readonly readOnly: boolean;
  #db: DatabaseSync;
  #statements = new Map<string, StatementSync>();
  #txDepth = 0;

  constructor(filePath: string, options: OpenSqliteOptions = {}) {
    this.filePath = filePath;
    this.readOnly = options.readOnly ?? false;
    try {
      this.#db = new DatabaseSync(filePath, { open: true, readOnly: this.readOnly });
    } catch (error) {
      throw new HubError('E_DB', `无法打开数据库：${filePath}`, {
        cause: error,
        hint: '确认文件未被其它进程占用、磁盘可写；必要时删除 hub.sqlite 后重新 init',
      });
    }
    try {
      this.#db.exec('PRAGMA foreign_keys = ON');
      this.#db.exec('PRAGMA busy_timeout = 5000');
      if (!this.readOnly) this.#db.exec('PRAGMA journal_mode = WAL');
    } catch {
      // readonly/in-memory 下某些 pragma 会失败，不影响使用
    }
  }

  #prepare(sql: string): StatementSync {
    const cached = this.#statements.get(sql);
    if (cached) return cached;
    const statement = this.#db.prepare(sql);
    this.#statements.set(sql, statement);
    return statement;
  }

  exec(sql: string): void {
    try {
      this.#db.exec(sql);
    } catch (error) {
      throw new HubError('E_DB', `SQL 执行失败：${firstLineOf(sql)}`, { cause: error });
    }
  }

  get<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): T | undefined {
    try {
      return this.#prepare(sql).get(...params) as T | undefined;
    } catch (error) {
      throw new HubError('E_DB', `查询失败：${firstLineOf(sql)}`, { cause: error });
    }
  }

  all<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): T[] {
    try {
      return this.#prepare(sql).all(...params) as T[];
    } catch (error) {
      throw new HubError('E_DB', `查询失败：${firstLineOf(sql)}`, { cause: error });
    }
  }

  run(sql: string, params: readonly SqlValue[] = []): RunResult {
    try {
      const result = this.#prepare(sql).run(...params);
      return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
    } catch (error) {
      throw new HubError('E_DB', `写入失败：${firstLineOf(sql)}`, { cause: error });
    }
  }

  /** 简单事务（M1 不支持嵌套事务，嵌套时直接执行） */
  transaction<T>(fn: () => T): T {
    if (this.#txDepth > 0) return fn();
    this.exec('BEGIN');
    this.#txDepth++;
    try {
      const result = fn();
      this.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    } finally {
      this.#txDepth--;
    }
  }

  getUserVersion(): number {
    const row = this.get<{ user_version: number }>('PRAGMA user_version');
    return row?.user_version ?? 0;
  }

  setUserVersion(version: number): void {
    if (!Number.isInteger(version) || version < 0) throw new HubError('E_DB', `非法 schema 版本：${version}`);
    this.exec(`PRAGMA user_version = ${version}`);
  }

  close(): void {
    this.#statements.clear();
    try {
      this.#db.close();
    } catch {
      // ignore
    }
  }
}

function firstLineOf(sql: string): string {
  return sql.trim().split(/\r?\n/, 1)[0] ?? '';
}
