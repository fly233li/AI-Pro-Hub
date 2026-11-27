import os from 'node:os';
import path from 'node:path';
import { ScanCache } from './cache.js';
import type { AdapterContext, AdapterResult, CachedEvidence, SessionEvidence } from './types.js';
import { mapLimit, parseFirstJsonObject, readPlainPrefix, walkFiles, zstdPrefix, type WalkedFile } from './utils.js';

/* ---------------- 通用 ---------------- */

interface AdapterSpec {
  id: SessionEvidence['adapterId'];
  name: string;
  /** 默认根目录 */
  defaultRoot: (env: NodeJS.ProcessEnv) => string;
  dir: string;
  filePattern: RegExp;
  maxDepth: number;
  /** 每个文件最多解出多少字节 */
  prefixBytes: number;
  parse: (file: WalkedFile, text: string, ctx: AdapterContext) => CachedEvidence | null;
}

function envRoot(env: NodeJS.ProcessEnv, envVar: string, fallback: string): string {
  const value = env[envVar]?.trim();
  return value && value.length > 0 ? path.resolve(value) : fallback;
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  if (!record) return null;
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

async function runAdapter(spec: AdapterSpec, ctx: AdapterContext): Promise<AdapterResult> {
  const started = Date.now();
  const root = spec.defaultRoot(ctx.env);
  const dir = path.join(root, spec.dir);
  const warnings: string[] = [];
  const result: AdapterResult = {
    id: spec.id,
    name: spec.name,
    filesFound: 0,
    filesParsed: 0,
    filesCached: 0,
    filesSkipped: 0,
    durationMs: 0,
    warnings,
    evidence: [],
  };

  const walked = await walkFiles(dir, {
    maxDepth: spec.maxDepth,
    maxFiles: 8000,
    maxMs: 2000,
    filterFile: (name) => spec.filePattern.test(name),
  });
  result.filesFound = walked.files.length;
  if (walked.truncated) warnings.push('文件枚举达到上限，结果可能不完整');

  const selected = walked.files
    .filter((file) => file.mtimeMs >= ctx.sinceMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, ctx.limit);
  result.filesSkipped = walked.files.length - selected.length;

  const outcomes = await mapLimit(selected, ctx.concurrency, async (file) => {
    const cacheKey = ScanCache.key(spec.id, file.fullPath, file.size, file.mtimeMs);
    const cached = ctx.cache && ctx.cache.get<CachedEvidence & { __v?: number }>(cacheKey);
    if (cached) {
      return {
        cached: true as const,
        evidence: {
          adapterId: spec.id,
          sessionId: cached.sessionId,
          cwd: cached.cwd,
          startedAt: cached.startedAt,
          endedAt: cached.endedAt,
          filePath: file.fullPath,
          fileMtime: new Date(file.mtimeMs).toISOString(),
          fileSize: file.size,
          ...(cached.extra !== undefined ? { extra: cached.extra } : {}),
        } satisfies SessionEvidence,
      };
    }

    let text: string;
    if (/\.(zst|zstd)$/i.test(file.name)) {
      const prefix = await zstdPrefix(file.fullPath, spec.prefixBytes);
      if (prefix.error) return { error: `${path.basename(file.fullPath)}: ${prefix.error}` };
      text = prefix.text;
    } else {
      const prefix = await readPlainPrefix(file.fullPath, spec.prefixBytes);
      if (prefix.error) return { error: `${path.basename(file.fullPath)}: ${prefix.error}` };
      text = prefix.text;
    }

    const parsed = spec.parse(file, text, ctx);
    if (!parsed) return { error: `${path.basename(file.fullPath)}: 未找到工作目录` };

    ctx.cache?.set(cacheKey, { ...parsed, __v: 1 });
    return {
      cached: false as const,
      evidence: {
        adapterId: spec.id,
        sessionId: parsed.sessionId,
        cwd: parsed.cwd,
        startedAt: parsed.startedAt,
        endedAt: parsed.endedAt,
        filePath: file.fullPath,
        fileMtime: new Date(file.mtimeMs).toISOString(),
        fileSize: file.size,
        ...(parsed.extra !== undefined ? { extra: parsed.extra } : {}),
      } satisfies SessionEvidence,
    };
  });

  let errorCount = 0;
  for (const outcome of outcomes) {
    if ('error' in outcome) {
      errorCount++;
      if (warnings.length < 8) warnings.push(outcome.error);
      continue;
    }
    result.evidence.push(outcome.evidence);
    if (outcome.cached) result.filesCached++;
    else result.filesParsed++;
  }
  if (errorCount > warnings.length) warnings.push(`另有 ${errorCount - warnings.length} 个文件解析失败`);

  result.durationMs = Date.now() - started;
  return result;
}

/* ---------------- Codex ---------------- */

function codexMeta(text: string): Record<string, unknown> | null {
  const lines = text.split('\n');
  for (const line of lines.slice(0, 40)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      const payload = record.payload as Record<string, unknown> | undefined;
      if (record.type === 'session_meta' || (payload && typeof payload.cwd === 'string')) return record;
    } catch {
      // 截断的最后一行会解析失败
    }
  }
  const match = text.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (match?.[1]) {
    try {
      return { payload: { cwd: JSON.parse(`"${match[1]}"`) as string } };
    } catch {
      return { payload: { cwd: match[1] } };
    }
  }
  return null;
}

export function scanCodex(ctx: AdapterContext): Promise<AdapterResult> {
  const spec: AdapterSpec = {
    id: 'codex',
    name: 'Codex',
    defaultRoot: (env) => envRoot(env, 'CODEX_HOME', path.join(os.homedir(), '.codex')),
    dir: 'sessions',
    filePattern: /^rollout-.*\.jsonl(\.zst|\.zstd)?$/,
    maxDepth: 6,
    prefixBytes: 262144,
    parse: (file, text) => {
      const meta = codexMeta(text);
      if (!meta) return null;
      const payload = (meta.payload ?? meta) as Record<string, unknown>;
      const roots = Array.isArray(payload.runtime_workspace_roots)
        ? payload.runtime_workspace_roots.filter((item): item is string => typeof item === 'string')
        : [];
      const cwd = stringField(payload, 'cwd') ?? roots[0] ?? null;
      if (!cwd) return null;
      const sessionId = stringField(payload, 'session_id') ?? stringField(payload, 'id') ?? path.basename(file.fullPath);
      const extra: Record<string, string> = {};
      const cli = stringField(payload, 'cli_version');
      const originator = stringField(payload, 'originator');
      if (cli) extra.cliVersion = cli;
      if (originator) extra.originator = originator;
      return {
        cwd,
        startedAt: stringField(payload, 'timestamp') ?? stringField(meta, 'timestamp'),
        endedAt: null,
        sessionId,
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
      };
    },
  };
  return runAdapter(spec, ctx);
}

/* ---------------- DeepSeek Harness ---------------- */

export function scanDsh(ctx: AdapterContext): Promise<AdapterResult> {
  const spec: AdapterSpec = {
    id: 'dsh',
    name: 'DeepSeek Harness',
    defaultRoot: (env) => envRoot(env, 'DSH_HOME', path.join(os.homedir(), '.dsh')),
    dir: 'sessions',
    filePattern: /^session.*\.jsonl(\.zst|\.zstd)$/,
    maxDepth: 4,
    prefixBytes: 131072,
    parse: (file, text) => {
      const header = parseFirstJsonObject(text) ?? (() => {
        const match = text.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        return match?.[1] ? { cwd: match[1] } : null;
      })();
      if (!header) return null;
      const cwd = stringField(header, 'cwd');
      if (!cwd) return null;
      const extra: Record<string, string> = {};
      const version = stringField(header, 'version');
      const preset = stringField(header, 'agentPreset');
      if (version) extra.version = version;
      if (preset) extra.agentPreset = preset;
      return {
        cwd,
        startedAt: stringField(header, 'createdAt'),
        endedAt: null,
        sessionId: stringField(header, 'id') ?? path.basename(path.dirname(file.fullPath)),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
      };
    },
  };
  return runAdapter(spec, ctx);
}

/* ---------------- Claude Code ---------------- */

export function scanClaude(ctx: AdapterContext): Promise<AdapterResult> {
  const spec: AdapterSpec = {
    id: 'claude',
    name: 'Claude Code',
    defaultRoot: (env) => envRoot(env, 'CLAUDE_CONFIG_DIR', path.join(os.homedir(), '.claude')),
    dir: 'projects',
    filePattern: /\.jsonl$/,
    maxDepth: 5,
    prefixBytes: 65536,
    parse: (file, text) => {
      let cwd: string | null = null;
      let startedAt: string | null = null;
      let sessionId: string | null = null;
      const lines = text.split('\n');
      for (const line of lines.slice(0, 60)) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as Record<string, unknown>;
          if (!cwd && typeof record.cwd === 'string') cwd = record.cwd;
          if (!startedAt && typeof record.timestamp === 'string') startedAt = record.timestamp;
          if (!sessionId && typeof record.sessionId === 'string') sessionId = record.sessionId;
        } catch {
          // 截断行忽略
        }
        if (cwd) break;
      }
      if (!cwd) return null;
      return {
        cwd,
        startedAt,
        endedAt: null,
        sessionId: sessionId ?? path.basename(file.fullPath, '.jsonl'),
      };
    },
  };
  return runAdapter(spec, ctx);
}

export const SESSION_ADAPTERS = [
  { id: 'codex' as const, name: 'Codex', run: scanCodex },
  { id: 'dsh' as const, name: 'DeepSeek Harness', run: scanDsh },
  { id: 'claude' as const, name: 'Claude Code', run: scanClaude },
];
