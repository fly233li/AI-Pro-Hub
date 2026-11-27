import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogMeta = Record<string, unknown>;

export interface LogRecord {
  ts: string;
  level: LogLevel;
  scope?: string;
  msg: string;
  meta?: LogMeta;
}

export interface Logger {
  readonly level: LogLevel;
  debug(msg: string, meta?: LogMeta): void;
  info(msg: string, meta?: LogMeta): void;
  warn(msg: string, meta?: LogMeta): void;
  error(msg: string, meta?: LogMeta): void;
  child(scope: string): Logger;
  /** 仅内存记录（测试与诊断用） */
  records(): readonly LogRecord[];
}

export interface LoggerOptions {
  level?: LogLevel;
  /** JSONL 落盘路径；写失败静默降级为仅内存 */
  filePath?: string;
  scope?: string;
  now?: () => Date;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_MEMORY_RECORDS = 500;

const SECRET_KEY_PATTERN = /(token|secret|password|passwd|api[_-]?key|authorization|cookie)/i;

export function redactMeta(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[deep]';
  if (Array.isArray(value)) return value.map((item) => redactMeta(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SECRET_KEY_PATTERN.test(key) ? '***' : redactMeta(val, depth + 1);
    }
    return out;
  }
  return value;
}

interface LoggerState {
  level: LogLevel;
  filePath: string | undefined;
  scope: string | undefined;
  now: () => Date;
  records: LogRecord[];
}

function writeRecord(state: LoggerState, level: LogLevel, msg: string, meta?: LogMeta): void {
  const record: LogRecord = {
    ts: state.now().toISOString(),
    level,
    msg,
    ...(state.scope !== undefined ? { scope: state.scope } : {}),
    ...(meta !== undefined ? { meta: redactMeta(meta) as LogMeta } : {}),
  };
  state.records.push(record);
  if (state.records.length > MAX_MEMORY_RECORDS) state.records.shift();

  if (state.filePath) {
    try {
      mkdirSync(path.dirname(state.filePath), { recursive: true });
      appendFileSync(state.filePath, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      // 日志失败不能影响主流程
    }
  }
}

function makeLogger(state: LoggerState): Logger {
  const enabled = (level: LogLevel): boolean => LEVEL_WEIGHT[level] >= LEVEL_WEIGHT[state.level];
  return {
    level: state.level,
    debug: (msg, meta) => {
      if (enabled('debug')) writeRecord(state, 'debug', msg, meta);
    },
    info: (msg, meta) => {
      if (enabled('info')) writeRecord(state, 'info', msg, meta);
    },
    warn: (msg, meta) => {
      if (enabled('warn')) writeRecord(state, 'warn', msg, meta);
    },
    error: (msg, meta) => {
      if (enabled('error')) writeRecord(state, 'error', msg, meta);
    },
    child: (scope) =>
      makeLogger({
        ...state,
        scope: state.scope ? `${state.scope}.${scope}` : scope,
        records: state.records,
      }),
    records: () => state.records,
  };
}

export function createLogger(options: LoggerOptions = {}): Logger {
  return makeLogger({
    level: options.level ?? 'info',
    filePath: options.filePath,
    scope: options.scope,
    now: options.now ?? (() => new Date()),
    records: [],
  });
}

/** 测试用：不落盘、固定时间 */
export function createTestLogger(level: LogLevel = 'debug'): Logger {
  return createLogger({ level, now: () => new Date('2026-01-01T00:00:00.000Z') });
}
