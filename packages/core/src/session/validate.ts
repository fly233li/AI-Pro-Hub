import { runShell } from '../process.js';
import type { ValidationRecord } from './types.js';

export interface ValidateOptions {
  /** 只跑这些 key（默认 test → lint → build → typecheck） */
  keys?: string[];
  timeoutMs?: number;
  now?: Date;
}

const DEFAULT_ORDER = ['test', 'lint', 'build', 'typecheck'] as const;

function tail(text: string, max = 4000): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

/**
 * 运行护照里登记的验证命令（state.commands）。命令来自项目配置、只读执行；
 * 超时 3 分钟/条，输出保留尾部 4000 字符。
 */
export async function runValidations(
  projectDir: string,
  commands: Record<string, string>,
  options: ValidateOptions = {},
): Promise<{ ok: boolean; records: ValidationRecord[]; skipped: string[] }> {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const order = options.keys && options.keys.length > 0 ? options.keys : [...DEFAULT_ORDER];
  const seen = new Set<string>();
  const records: ValidationRecord[] = [];
  const skipped: string[] = [];

  for (const key of order) {
    const command = commands[key];
    if (typeof command !== 'string' || command.trim().length === 0) {
      skipped.push(key);
      continue;
    }
    if (seen.has(command)) continue;
    seen.add(command);
    const now = options.now ?? new Date();
    const result = await runShell(command, { cwd: projectDir, timeoutMs });
    records.push({
      at: now.toISOString(),
      command,
      ok: result.ok,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      outputTail: tail(`${result.stdout}\n${result.stderr}`),
    });
    if (!result.ok) break; // 失败即停，避免在坏代码上继续跑
  }

  return { ok: records.every((record) => record.ok), records, skipped };
}
