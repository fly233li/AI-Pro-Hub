import { exec, execFile } from 'node:child_process';

export interface CommandResult {
  /** 进程是否以 0 退出且没有启动错误 */
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** 启动失败（如 ENOENT）时的错误信息 */
  error: string | null;
}

export interface RunCommandOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

/**
 * 以 execFile 方式运行外部命令（不经过 shell，避免注入）。
 * 永不抛异常：失败信息放在返回值里，调用方决定严重级别。
 */
export function runCommand(file: string, args: readonly string[] = [], options: RunCommandOptions = {}): Promise<CommandResult> {
  const startedAt = Date.now();
  return new Promise<CommandResult>((resolve) => {
    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 10_000,
        maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
        env: { ...process.env, ...options.env },
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - startedAt;
        if (error) {
          const err = error as unknown as { code?: string | number; signal?: NodeJS.Signals; message?: string };
          resolve({
            ok: false,
            exitCode: typeof err.code === 'number' ? err.code : null,
            signal: err.signal ?? null,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
            durationMs,
            error: err.message ?? error.message ?? '命令执行失败',
          });
          return;
        }
        resolve({
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          durationMs,
          error: null,
        });
      },
    );
  });
}

/** 取命令输出的第一行非空内容（如版本号） */
export function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

/**
 * 通过系统 shell 执行一条命令字符串（用于护照里登记的 test/lint/build）。
 * 只应传入用户确认过的命令（来自 state.commands），绝不拼接外部输入。
 */
export function runShell(command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const startedAt = Date.now();
  return new Promise<CommandResult>((resolve) => {
    exec(
      command,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 10_000,
        maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
        env: { ...process.env, ...options.env },
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - startedAt;
        if (error) {
          const err = error as unknown as { code?: string | number; signal?: NodeJS.Signals; message?: string };
          resolve({
            ok: false,
            exitCode: typeof err.code === 'number' ? err.code : null,
            signal: err.signal ?? null,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
            durationMs,
            error: err.message ?? error.message ?? '命令执行失败',
          });
          return;
        }
        resolve({
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          durationMs,
          error: null,
        });
      },
    );
  });
}