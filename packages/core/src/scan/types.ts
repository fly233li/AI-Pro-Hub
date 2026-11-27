/** 扫描器内部类型：对外契约在 @aihub/shared 的 scan-schemas */

export type AdapterId = 'codex' | 'dsh' | 'claude';

/** 从会话记录中提取的最小证据：只有路径与时间，绝不含对话内容 */
export interface SessionEvidence {
  adapterId: AdapterId;
  sessionId: string;
  /** 会话记录里的原始工作目录（之后会归一到项目根） */
  cwd: string;
  startedAt: string | null;
  endedAt: string | null;
  filePath: string;
  fileMtime: string;
  fileSize: number;
  /** 允许的附加元信息（版本/来源），必须是非敏感字段 */
  extra?: Record<string, string>;
}

export interface AdapterContext {
  env: NodeJS.ProcessEnv;
  /** 只处理这个时间之后修改过的文件（毫秒时间戳） */
  sinceMs: number;
  /** 每个适配器最多解析多少个会话文件 */
  limit: number;
  concurrency: number;
  cache: ScanCacheLike | null;
}

export interface ScanCacheLike {
  get<T>(key: string): T | null;
  set(key: string, value: unknown): void;
}

export interface AdapterResult {
  id: AdapterId;
  name: string;
  filesFound: number;
  filesParsed: number;
  filesCached: number;
  filesSkipped: number;
  durationMs: number;
  warnings: string[];
  evidence: SessionEvidence[];
}

export interface CachedEvidence {
  cwd: string;
  startedAt: string | null;
  endedAt: string | null;
  sessionId: string;
  extra?: Record<string, string>;
}

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  /** 只看最近 N 天修改过的会话文件 */
  days?: number;
  /** 每个适配器最多解析的文件数 */
  limitPerAdapter?: number;
  concurrency?: number;
  /** 目录特征扫描的根；不传则用默认根 */
  roots?: string[];
  includeDirectories?: boolean;
  detectRemotes?: boolean;
  /** 关闭缓存（测试/冷启动对比用） */
  useCache?: boolean;
  /** 允许扫描系统/临时目录（仅测试与 CI 沙箱使用） */
  allowTempPaths?: boolean;
  now?: Date;
}
