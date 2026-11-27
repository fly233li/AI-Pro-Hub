import { EXIT_CODE, type ExitCode } from '@aihub/shared';

/** 统一错误码：CLI 退出码、UI 提示、日志都用同一套语义 */
export type HubErrorCode =
  | 'E_USAGE'
  | 'E_ENV'
  | 'E_FS'
  | 'E_DB'
  | 'E_VALIDATION'
  | 'E_PERMISSION'
  | 'E_CONFLICT'
  | 'E_UNKNOWN';

const EXIT_BY_CODE: Record<HubErrorCode, ExitCode> = {
  E_USAGE: EXIT_CODE.usage,
  E_ENV: EXIT_CODE.environment,
  E_FS: EXIT_CODE.general,
  E_DB: EXIT_CODE.general,
  E_VALIDATION: EXIT_CODE.validation,
  E_PERMISSION: EXIT_CODE.permission,
  E_CONFLICT: EXIT_CODE.conflict,
  E_UNKNOWN: EXIT_CODE.general,
};

export interface HubErrorOptions {
  hint?: string;
  cause?: unknown;
  details?: Record<string, unknown>;
}

/** 所有"可预期错误"都用它：带错误码、退出码、给用户的下一步提示 */
export class HubError extends Error {
  readonly code: HubErrorCode;
  readonly hint: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: HubErrorCode, message: string, options: HubErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'HubError';
    this.code = code;
    this.hint = options.hint;
    this.details = options.details;
  }

  get exitCode(): ExitCode {
    return EXIT_BY_CODE[this.code];
  }

  toJSON(): { name: string; code: HubErrorCode; message: string; hint?: string } {
    return this.hint === undefined
      ? { name: this.name, code: this.code, message: this.message }
      : { name: this.name, code: this.code, message: this.message, hint: this.hint };
  }
}

export function isHubError(error: unknown): error is HubError {
  return error instanceof HubError;
}

export function toHubError(error: unknown, fallback: HubErrorCode = 'E_UNKNOWN'): HubError {
  if (error instanceof HubError) return error;
  if (error instanceof Error) {
    return new HubError(fallback, error.message, { cause: error });
  }
  return new HubError(fallback, String(error));
}

export function getExitCode(error: unknown): number {
  return error instanceof HubError ? error.exitCode : EXIT_CODE.general;
}
