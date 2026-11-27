import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ensureDir, readJsonFile, writeJsonAtomic } from '../fs-utils.js';
import { sha256Hex } from '../hash.js';
import { passportPaths } from '../passport/state.js';

export const SESSION_FILE = 'session.json';
export const JOURNAL_FILE = 'sessions/journal.jsonl';
export const LOCKS_FILE = 'locks.json';

export const validationRecordSchema = z.object({
  at: z.string(),
  command: z.string(),
  ok: z.boolean(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative(),
  outputTail: z.string(),
});
export type ValidationRecord = z.infer<typeof validationRecordSchema>;

export const checkpointRecordSchema = z.object({
  at: z.string(),
  commit: z.string().nullable(),
  summary: z.string(),
});
export type CheckpointRecord = z.infer<typeof checkpointRecordSchema>;

export const sessionStatusSchema = z.enum(['working', 'checkpointed', 'validated', 'finishing']);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const activeSessionSchema = z.object({
  schema: z.literal(1),
  id: z.string().min(1),
  agent: z.string().min(1),
  model: z.string().nullable(),
  intent: z.string().min(1),
  scopes: z.array(z.string()).min(1),
  branch: z.string().nullable(),
  status: sessionStatusSchema,
  startedAt: z.string(),
  lastHeartbeatAt: z.string(),
  checkpointCount: z.number().int().nonnegative(),
  checkpoints: z.array(checkpointRecordSchema),
  validations: z.array(validationRecordSchema),
  leaseIds: z.array(z.string()),
  mode: z.enum(['shared', 'worktree']).optional(),
  worktree: z.string().nullable().optional(),
  baseCommit: z.string().nullable().optional(),
  mergeTarget: z.string().nullable().optional(),
  allowDestructive: z.boolean().optional(),
});
export type ActiveSession = z.infer<typeof activeSessionSchema>;

export const leaseSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  agent: z.string(),
  scopes: z.array(z.string()),
  acquiredAt: z.string(),
  expiresAt: z.string(),
  heartbeatAt: z.string(),
});
export type Lease = z.infer<typeof leaseSchema>;

export const lockFileSchema = z.object({
  version: z.literal(1),
  leases: z.array(leaseSchema),
});
export type LockFile = z.infer<typeof lockFileSchema>;

export const journalEventSchema = z.object({
  ts: z.string(),
  sessionId: z.string(),
  event: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export type JournalEvent = z.infer<typeof journalEventSchema>;

export function sessionPaths(projectDir: string): {
  file: string;
  journal: string;
  locks: string;
  sessionsDir: string;
  lockMutex: string;
} {
  const paths = passportPaths(projectDir);
  return {
    file: path.join(paths.aihubDir, SESSION_FILE),
    journal: path.join(paths.aihubDir, JOURNAL_FILE),
    locks: path.join(paths.aihubDir, LOCKS_FILE),
    sessionsDir: path.join(paths.aihubDir, 'sessions'),
    lockMutex: path.join(paths.aihubDir, '.locks.lock'),
  };
}

export function activeSessionsDir(projectDir: string): string {
  return path.join(sessionPaths(projectDir).sessionsDir, 'active');
}

/** 读取全部活动会话（shared 模式存 session.json；worktree 并行会话存 sessions/active/*.json） */
export async function listActiveSessions(projectDir: string): Promise<ActiveSession[]> {
  const sessions: ActiveSession[] = [];
  const legacy = await readJsonFile<unknown>(sessionPaths(projectDir).file);
  if (legacy !== null) {
    const parsed = activeSessionSchema.safeParse(legacy);
    if (!parsed.success) throw new Error(`会话状态文件损坏：${sessionPaths(projectDir).file}（可运行 aihub session abort 清理）`);
    sessions.push(parsed.data);
  }
  const dir = activeSessionsDir(projectDir);
  const files = await fsp.readdir(dir).catch(() => [] as string[]);
  for (const file of files.filter((name) => name.endsWith('.json'))) {
    const item = await readJsonFile<unknown>(path.join(dir, file));
    if (item === null) continue;
    const parsed = activeSessionSchema.safeParse(item);
    if (parsed.success && !sessions.some((session) => session.id === parsed.data.id)) sessions.push(parsed.data);
  }
  return sessions;
}

export async function readActiveSession(projectDir: string): Promise<ActiveSession | null> {
  return (await listActiveSessions(projectDir))[0] ?? null;
}

export async function writeActiveSession(projectDir: string, session: ActiveSession): Promise<void> {
  const parsed = activeSessionSchema.parse(session);
  if (session.mode === 'worktree') {
    const dir = activeSessionsDir(projectDir);
    await ensureDir(dir);
    await writeJsonAtomic(path.join(dir, `${session.id}.json`), parsed);
    return;
  }
  await ensureDir(path.dirname(sessionPaths(projectDir).file));
  await writeJsonAtomic(sessionPaths(projectDir).file, parsed);
}

export async function clearActiveSession(projectDir: string, session?: ActiveSession | string): Promise<void> {
  const id = typeof session === 'string' ? session : session?.id;
  const legacy = await readJsonFile<{ id?: string }>(sessionPaths(projectDir).file);
  if (id === undefined || legacy?.id === id) {
    await fsp.rm(sessionPaths(projectDir).file, { force: true });
  }
  if (id !== undefined) await fsp.rm(path.join(activeSessionsDir(projectDir), `${id}.json`), { force: true });
}

export async function archiveSession(projectDir: string, session: ActiveSession, outcome: string): Promise<string> {
  const dir = sessionPaths(projectDir).sessionsDir;
  await ensureDir(dir);
  const file = path.join(dir, `${session.id}.json`);
  await writeJsonAtomic(file, { ...session, outcome, archivedAt: new Date().toISOString() });
  return file;
}

export async function appendJournal(projectDir: string, entry: Omit<JournalEvent, 'ts'> & { ts?: string }): Promise<void> {
  const paths = sessionPaths(projectDir);
  await ensureDir(path.dirname(paths.journal));
  const event: JournalEvent = {
    ts: entry.ts ?? new Date().toISOString(),
    sessionId: entry.sessionId,
    event: entry.event,
    data: entry.data,
  };
  await fsp.appendFile(paths.journal, `${JSON.stringify(journalEventSchema.parse(event))}\n`, 'utf8');
}

export function newSessionId(agent: string, now: Date = new Date()): string {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  const safeAgent = agent.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'agent';
  return `${stamp}-${safeAgent}-${sha256Hex(`${now.getTime()}|${Math.random()}`).slice(0, 4)}`;
}
