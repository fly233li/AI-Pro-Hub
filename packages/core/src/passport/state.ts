import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../hash.js';
import { HubError } from '../errors.js';
import { ensureDir, readJsonFile, writeJsonAtomic } from '../fs-utils.js';

/** 项目内的信息层目录名（只新增这一个目录，不改项目自身结构） */
export const AIHUB_DIR = '.aihub';
export const PASSPORT_SCHEMA = 1;

export const severityCountsSchema = z.object({
  P0: z.number().int().nonnegative(),
  P1: z.number().int().nonnegative(),
  P2: z.number().int().nonnegative(),
  P3: z.number().int().nonnegative(),
});
export type SeverityCounts = z.infer<typeof severityCountsSchema>;

export const passportStateSchema = z.object({
  schema: z.literal(1),
  project: z.object({
    slug: z.string().min(1),
    displayName: z.string().min(1),
    path: z.string().min(1),
    createdAt: z.string(),
    source: z.enum(['import', 'manual']),
    agents: z.array(z.string()),
  }),
  repo: z.object({
    isGitRepo: z.boolean(),
    defaultBranch: z.string(),
    devBranch: z.string(),
    branch: z.string().nullable(),
    remote: z.string().nullable(),
    head: z.string().nullable(),
    lastCommitAt: z.string().nullable(),
  }),
  rev: z.number().int().nonnegative(),
  passport: z.object({
    path: z.string(),
    bodySha: z.string(),
    renderedAt: z.string(),
    lines: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative(),
  }),
  modules: z.object({
    count: z.number().int().nonnegative(),
    generatedAt: z.string(),
    analyzer: z.string(),
  }),
  commands: z.record(z.string(), z.string()),
  audit: z.object({
    lastRunId: z.string().nullable(),
    lastAt: z.string().nullable(),
    mode: z.literal('L0').nullable(),
    findings: z.number().int().nonnegative(),
    openBySeverity: severityCountsSchema,
  }),
  log: z.object({
    seq: z.number().int().nonnegative(),
    lastHash: z.string().nullable(),
  }),
  migrations: z.object({
    applied: z.array(z.string()),
  }),
});
export type PassportState = z.infer<typeof passportStateSchema>;

export interface PassportPaths {
  aihubDir: string;
  passportFile: string;
  stateFile: string;
  contextDir: string;
  logDir: string;
  logIndexFile: string;
  auditDir: string;
  baselineFile: string;
  boardFile: string;
  tasksFile: string;
  ignoreFile: string;
}

export function passportPaths(projectDir: string): PassportPaths {
  const root = path.resolve(projectDir);
  const aihubDir = path.join(root, AIHUB_DIR);
  return {
    aihubDir,
    passportFile: path.join(aihubDir, 'PROJECT.md'),
    stateFile: path.join(aihubDir, 'state.json'),
    contextDir: path.join(aihubDir, 'context'),
    logDir: path.join(aihubDir, 'log'),
    logIndexFile: path.join(aihubDir, 'log', 'INDEX.md'),
    auditDir: path.join(aihubDir, 'audit'),
    baselineFile: path.join(aihubDir, 'audit', 'baseline.json'),
    boardFile: path.join(aihubDir, 'handoff', 'BOARD.md'),
    tasksFile: path.join(aihubDir, 'tasks', 'TASKS.md'),
    ignoreFile: path.join(aihubDir, '.aihubignore'),
  };
}

export async function readPassportState(projectDir: string): Promise<PassportState | null> {
  const raw = await readJsonFile<unknown>(passportPaths(projectDir).stateFile);
  if (raw === null) return null;
  const parsed = passportStateSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HubError('E_VALIDATION', `护照状态文件损坏：${passportPaths(projectDir).stateFile}`, {
      hint: '运行 aihub passport rebuild（M2 可先删除 .aihub 后重新导入）',
      details: { issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) },
    });
  }
  return parsed.data;
}

export async function writePassportState(projectDir: string, state: PassportState): Promise<void> {
  const file = passportPaths(projectDir).stateFile;
  await ensureDir(path.dirname(file));
  await writeJsonAtomic(file, passportStateSchema.parse(state));
}

/* ---------------- 极简 frontmatter（只支持本项目自己写的标量） ---------------- */

export interface Frontmatter {
  data: Record<string, string | number | boolean | null>;
  body: string;
}

export function parseFrontmatter(text: string): Frontmatter {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { data: {}, body: normalized };
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return { data: {}, body: normalized };
  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 4).replace(/^\r?\n/, '');
  const data: Record<string, string | number | boolean | null> = {};
  for (const line of header.split(/\r?\n/)) {
    if (line.trim().length === 0 || line.trim().startsWith('#')) continue;
    const index = line.indexOf(':');
    if (index < 0) continue;
    const key = line.slice(0, index).trim();
    let value: string | number | boolean | null = line.slice(index + 1).trim();
    const raw = value;
    if (raw === 'null' || raw === '~' || raw === '') value = null;
    else if (raw === 'true') value = true;
    else if (raw === 'false') value = false;
    else if (/^-?\d+$/.test(raw)) value = Number(raw);
    else if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) value = raw.slice(1, -1);
    data[key] = value;
  }
  return { data, body };
}

export function writeFrontmatter(data: Record<string, string | number | boolean | null>, body: string): string {
  const lines = ['---'];
  for (const [key, value] of Object.entries(data)) {
    if (value === null) lines.push(`${key}: null`);
    else if (typeof value === 'string') lines.push(`${key}: ${value.includes(':') || value === '' ? JSON.stringify(value) : value}`);
    else lines.push(`${key}: ${String(value)}`);
  }
  lines.push('---', '', body.trimEnd(), '');
  return lines.join('\n');
}

/* ---------------- 日志：一会话一文件 + prev 哈希链 ---------------- */

export interface LogEntry {
  id: number;
  type: string;
  agent: string;
  intent: string;
  status: string;
  startedAt: string | null;
  file: string;
  sha: string;
  prev: string | null;
}

export async function listLogEntries(projectDir: string): Promise<LogEntry[]> {
  const dir = passportPaths(projectDir).logDir;
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const entries: LogEntry[] = [];
  for (const name of names.filter((file) => /^\d{4}-.*\.md$/.test(file)).sort()) {
    const file = path.join(dir, name);
    try {
      const text = await fsp.readFile(file, 'utf8');
      const { data } = parseFrontmatter(text);
      const id = typeof data.id === 'number' ? data.id : Number.parseInt(name.slice(0, 4), 10);
      if (!Number.isFinite(id)) continue;
      entries.push({
        id,
        type: typeof data.type === 'string' ? data.type : 'dev',
        agent: typeof data.agent === 'string' ? data.agent : 'unknown',
        intent: typeof data.intent === 'string' ? data.intent : '',
        status: typeof data.status === 'string' ? data.status : '',
        startedAt: typeof data.startedAt === 'string' ? data.startedAt : null,
        file,
        sha: sha256Hex(text.replace(/\\r\\n/g, '\\n')),
        prev: typeof data.prev === 'string' ? data.prev : data.prev === null ? null : null,
      });
    } catch {
      // 损坏文件交给 verify 报告
    }
  }
  return entries.sort((a, b) => a.id - b.id);
}

export interface AppendLogInput {
  slug: string;
  type: string;
  agent: string;
  intent: string;
  status: string;
  body: string;
  startedAt?: string;
  endedAt?: string;
  extra?: Record<string, string | number | null>;
}

export async function appendLog(projectDir: string, input: AppendLogInput): Promise<{ entry: LogEntry; indexPath: string }> {
  const paths = passportPaths(projectDir);
  await ensureDir(paths.logDir);
  const existing = await listLogEntries(projectDir);
  const id = existing.length > 0 ? (existing[existing.length - 1] as LogEntry).id + 1 : 1;
  const prev = existing.length > 0 ? (existing[existing.length - 1] as LogEntry).sha : null;
  const now = input.startedAt ?? new Date().toISOString();
  const stamp = new Date(now);
  const datePart = `${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, '0')}${String(stamp.getDate()).padStart(2, '0')}`;
  const timePart = `${String(stamp.getHours()).padStart(2, '0')}${String(stamp.getMinutes()).padStart(2, '0')}`;
  const safeAgent = input.agent.replace(/[^a-zA-Z0-9_-]/g, '') || 'agent';
  const filename = `${String(id).padStart(4, '0')}-${datePart}-${timePart}-${safeAgent}-${input.type}.md`;
  const file = path.join(paths.logDir, filename);

  const data: Record<string, string | number | boolean | null> = {
    id,
    type: input.type,
    project: input.slug,
    agent: input.agent,
    status: input.status,
    intent: input.intent,
    startedAt: now,
    endedAt: input.endedAt ?? new Date().toISOString(),
    prev,
    ...(input.extra ?? {}),
  };
  const text = writeFrontmatter(data, input.body);
  await fsp.writeFile(file, text, 'utf8');
  const entry: LogEntry = {
    id,
    type: input.type,
    agent: input.agent,
    intent: input.intent,
    status: input.status,
    startedAt: now,
    file,
    sha: sha256Hex(text),
    prev,
  };
  await writeLogIndex(projectDir, [...existing, entry]);
  return { entry, indexPath: paths.logIndexFile };
}

export async function writeLogIndex(projectDir: string, entries?: LogEntry[]): Promise<void> {
  const list = entries ?? (await listLogEntries(projectDir));
  const lines = [
    '# 日志索引',
    '',
    '> 本文件由 aihub 生成，请勿手改。日志一会话一文件、只追加不修改（哈希链校验）。',
    '',
    '| # | 时间 | 智能体 | 类型 | 意图 | 状态 | 文件 |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const entry of [...list].reverse().slice(0, 200)) {
    const time = entry.startedAt ? entry.startedAt.replace('T', ' ').slice(0, 16) : '—';
    lines.push(`| ${entry.id} | ${time} | ${entry.agent} | ${entry.type} | ${entry.intent.replaceAll('|', '\\|')} | ${entry.status} | [${path.basename(entry.file)}](log/${path.basename(entry.file)}) |`);
  }
  lines.push('');
  await fsp.writeFile(passportPaths(projectDir).logIndexFile, lines.join('\n'), 'utf8');
}

/** 简单 token 估算：中文约 1.6 token/字，其它约 3.5 字符/token（保守） */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x2e80 && code <= 0x9fff) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.6 + other / 3.5);
}

/**
 * 并行会话合流后修复日志链：按时间/文件名排序重新编号、重写 prev、重命名文件、
 * 重建 INDEX。只在合流 worktree 里调用（串行队列内）。
 */
export async function repairLogChain(projectDir: string): Promise<{ changed: boolean; entries: LogEntry[] }> {
  const paths = passportPaths(projectDir);
  const raw = await listLogEntries(projectDir);
  if (raw.length === 0) return { changed: false, entries: [] };
  const ordered = [...raw].sort((a, b) => {
    const left = a.startedAt ?? '';
    const right = b.startedAt ?? '';
    if (left !== right) return left.localeCompare(right);
    return path.basename(a.file).localeCompare(path.basename(b.file));
  });

  const entries: LogEntry[] = [];
  let previousSha: string | null = null;
  let changed = false;
  const usedNames = new Set<string>();
  for (let index = 0; index < ordered.length; index++) {
    const entry = ordered[index] as LogEntry;
    const targetId = index + 1;
    const original = await fsp.readFile(entry.file, 'utf8');
    const parsed = parseFrontmatter(original);
    const data = { ...parsed.data, id: targetId, prev: previousSha };
    const nextText = writeFrontmatter(data, parsed.body);
    const baseName = path.basename(entry.file).slice(4);
    let targetName = `${String(targetId).padStart(4, '0')}${baseName}`;
    if (usedNames.has(targetName)) targetName = `${String(targetId).padStart(4, '0')}-${index}${baseName}`;
    usedNames.add(targetName);
    const targetFile = path.join(paths.logDir, targetName);
    const needsRewrite = targetFile !== entry.file || nextText !== original;
    if (needsRewrite) {
      await fsp.writeFile(targetFile, nextText, 'utf8');
      if (targetFile !== entry.file) await fsp.rm(entry.file, { force: true });
      changed = true;
    }
    const sha = sha256Hex(nextText.replace(/\\r\\n/g, '\\n'));
    previousSha = sha;
    entries.push({ ...entry, id: targetId, file: targetFile, sha, prev: data.prev as string | null });
  }

  await writeLogIndex(projectDir, entries);
  const state = await readPassportState(projectDir);
  if (state !== null) {
    const latest = entries[entries.length - 1];
    if (latest !== undefined) {
      await writePassportState(projectDir, { ...state, log: { seq: latest.id, lastHash: latest.sha } });
    }
  }
  return { changed, entries };
}