import path from 'node:path';
import zlib from 'node:zlib';
import {
  APP_NAME,
  APP_VERSION,
  DB_SCHEMA_VERSION,
  MIN_NODE_VERSION,
  doctorReportSchema,
  relativeTime,
  type DoctorCheck,
  type DoctorReport,
  type DoctorStatus,
  type HubSnapshot,
} from '@aihub/shared';
import { detectAgents, summarizeDetection } from './agents.js';
import { configHomeDir, locatorPath, resolveHubRoot } from './config.js';
import { toHubError } from './errors.js';
import { getFreeBytes, isDirectory, isWritable } from './fs-utils.js';
import { getHubSnapshot } from './hub.js';
import { hubPaths } from './paths.js';
import { firstLine, runCommand } from './process.js';

export interface DoctorOptions {
  hubRoot?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** 智能体目录探测时间上限（每个） */
  agentMaxMs?: number;
  includeAgents?: boolean;
}

interface CheckBody {
  status: DoctorStatus;
  detail: string;
  hint?: string | undefined;
  data?: Record<string, unknown> | undefined;
}

const SOURCE_LABEL: Record<string, string> = {
  cli: '命令行参数',
  env: 'AIHUB_HOME 环境变量',
  locator: '上次 init 记录',
  default: '默认值',
};

export function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] => value.split(/[^0-9]+/).filter(Boolean).map(Number);
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function guard(id: string, title: string, body: () => Promise<CheckBody>): Promise<DoctorCheck> {
  try {
    return { id, title, ...(await body()) };
  } catch (error) {
    const hubError = toHubError(error);
    return {
      id,
      title,
      status: 'fail',
      detail: hubError.message,
      hint: hubError.hint ?? '运行 aihub doctor --json 查看详情',
    };
  }
}

/**
 * 环境自检：只读、快速（目标 <1s）、永不抛异常。
 * 不做任何迁移或写操作；未初始化是"warn"而不是"fail"（新装环境正常状态）。
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const startedAt = Date.now();
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const resolved = await resolveHubRoot({
    ...(options.hubRoot !== undefined ? { cliRoot: options.hubRoot } : {}),
    env,
  });
  const paths = hubPaths(resolved.root);

  let snapshot: HubSnapshot;
  try {
    snapshot = await getHubSnapshot({ root: resolved.root, env });
  } catch {
    snapshot = {
      root: paths.root,
      initialized: false,
      configPath: paths.configFile,
      locatorPath: locatorPath(env),
      dbPath: paths.dbFile,
      dbExists: false,
      dbSchemaVersion: null,
      projects: 0,
      agents: 0,
    };
  }

  const checks: DoctorCheck[] = [];

  checks.push(
    await guard('runtime-node', '运行时 Node', async () => {
      const electron = process.versions.electron ?? null;
      const ok = compareVersions(process.versions.node, MIN_NODE_VERSION) >= 0;
      return {
        status: ok ? 'ok' : 'fail',
        detail: `Node ${process.versions.node} · ${process.platform}/${process.arch}${electron ? ` · Electron ${electron}` : ''}`,
        hint: ok ? undefined : `需要 Node >= ${MIN_NODE_VERSION}（依赖内置 node:sqlite）`,
        data: { minVersion: MIN_NODE_VERSION, electron },
      };
    }),
  );

  checks.push(
    await guard('runtime-sqlite', '内置 SQLite', async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(':memory:');
      try {
        db.exec('CREATE TABLE probe (value INTEGER)');
        db.prepare('INSERT INTO probe (value) VALUES (?)').run(1);
        const row = db.prepare('SELECT value FROM probe').get() as { value?: number } | undefined;
        return {
          status: row?.value === 1 ? 'ok' : 'warn',
          detail: row?.value === 1 ? 'node:sqlite 读写正常（零原生依赖）' : 'node:sqlite 可打开但读写结果异常',
        };
      } finally {
        db.close();
      }
    }),
  );

  checks.push(
    await guard('runtime-zstd', 'zstd 解压能力', async () => {
      const fn = (zlib as unknown as { zstdDecompressSync?: unknown }).zstdDecompressSync;
      return typeof fn === 'function'
        ? { status: 'ok', detail: 'node:zlib 原生支持 zstd（用于解析 Codex/DSH 会话）' }
        : { status: 'warn', detail: '当前运行时没有原生 zstd，将回退到纯 JS 实现（较慢）', hint: '升级 Node >= 22.15 / Electron >= 37' };
    }),
  );

  checks.push(
    await guard('hub-root', '中枢目录', async () => {
      const exists = await isDirectory(resolved.root);
      const sourceLabel = SOURCE_LABEL[resolved.source] ?? resolved.source;
      if (!exists) {
        return {
          status: 'warn',
          detail: `尚未创建：${resolved.root}（来源：${sourceLabel}）`,
          hint: `运行 aihub init --root "${resolved.root}"`,
          data: { root: resolved.root, source: resolved.source, exists: false },
        };
      }
      const writable = await isWritable(resolved.root);
      return {
        status: writable ? 'ok' : 'fail',
        detail: `${resolved.root}（来源：${sourceLabel}）${writable ? '' : ' · 不可写'}`,
        hint: writable ? undefined : '检查目录权限，或在设置里换一个中枢位置',
        data: { root: resolved.root, source: resolved.source, exists: true, writable },
      };
    }),
  );

  checks.push(
    await guard('hub-database', '数据库与迁移', async () => {
      if (!snapshot.initialized) {
        return {
          status: 'skip',
          detail: '中枢尚未初始化，跳过数据库检查',
          hint: `运行 aihub init --root "${snapshot.root}"`,
        };
      }
      if (!snapshot.dbExists) {
        return { status: 'fail', detail: '中枢已标记初始化，但缺少 hub.sqlite', hint: '运行 aihub init 重建数据库（不会删除项目）' };
      }
      if (snapshot.dbSchemaVersion === null) {
        return {
          status: 'fail',
          detail: '数据库无法读取或尚未迁移（可能被占用/损坏）',
          hint: '关闭占用进程后重试；必要时备份并删除 hub.sqlite 再 init',
        };
      }
      const mismatch = snapshot.dbSchemaVersion !== DB_SCHEMA_VERSION;
      return {
        status: mismatch ? 'warn' : 'ok',
        detail: `schema v${snapshot.dbSchemaVersion} · 项目 ${snapshot.projects} · 智能体 ${snapshot.agents}`,
        hint: mismatch ? `期望 schema v${DB_SCHEMA_VERSION}，运行 aihub init 升级` : undefined,
        data: {
          schemaVersion: snapshot.dbSchemaVersion,
          expected: DB_SCHEMA_VERSION,
          projects: snapshot.projects,
          agents: snapshot.agents,
          dbPath: snapshot.dbPath,
        },
      };
    }),
  );

  checks.push(
    await guard('tools-git', 'Git', async () => {
      const version = await runCommand('git', ['--version']);
      if (!version.ok) {
        return { status: 'fail', detail: '未检测到 git', hint: '安装 Git for Windows 并确保 git 在 PATH 中' };
      }
      const name = await runCommand('git', ['config', '--global', 'user.name']);
      const email = await runCommand('git', ['config', '--global', 'user.email']);
      const hasName = name.ok && name.stdout.trim().length > 0;
      const hasEmail = email.ok && email.stdout.trim().length > 0;
      const identityOk = hasName && hasEmail;
      return {
        status: identityOk ? 'ok' : 'warn',
        detail: `${firstLine(version.stdout)}${identityOk ? ' · 提交身份已配置' : ' · 未配置提交身份'}`,
        hint: identityOk
          ? undefined
          : 'git config --global user.name "你的名字"；git config --global user.email "邮箱"',
        data: { version: firstLine(version.stdout), userName: hasName ? name.stdout.trim() : null, email: hasEmail ? email.stdout.trim() : null },
      };
    }),
  );

  checks.push(
    await guard('tools-gh', 'GitHub CLI', async () => {
      const version = await runCommand('gh', ['--version']);
      return version.ok
        ? { status: 'ok', detail: firstLine(version.stdout), data: { version: firstLine(version.stdout) } }
        : {
            status: 'warn',
            detail: '未检测到 gh（可用 PAT 或 OAuth 替代）',
            hint: '安装 GitHub CLI 后可用 `gh auth login` 一键复用登录态',
          };
    }),
  );

  checks.push(
    await guard('disk-space', '磁盘空间', async () => {
      const target = (await isDirectory(resolved.root)) ? resolved.root : path.dirname(resolved.root);
      const free = await getFreeBytes(target);
      if (free === null) return { status: 'skip', detail: '当前文件系统不支持读取剩余空间' };
      const gb = free / 1024 ** 3;
      return {
        status: gb >= 2 ? 'ok' : 'warn',
        detail: `${gb.toFixed(1)} GB 可用（${target}）`,
        hint: gb >= 2 ? undefined : '剩余空间不足 2GB：备份与 worktree 可能失败',
        data: { freeBytes: free, target },
      };
    }),
  );

  checks.push(
    await guard('config-home', '配置目录', async () => {
      const home = configHomeDir(env);
      const exists = await isDirectory(home);
      if (!exists) {
        return { status: 'ok', detail: `尚未创建（init 时自动创建）：${home}`, data: { path: home, exists: false } };
      }
      const writable = await isWritable(home);
      return {
        status: writable ? 'ok' : 'warn',
        detail: `${home}${writable ? '（可写）' : '（不可写）'}`,
        hint: writable ? undefined : '检查 %APPDATA% 权限，或设置 AIHUB_HOME 指向别处',
        data: { path: home, exists: true, writable },
      };
    }),
  );

  if (options.includeAgents !== false) {
    const agents = await detectAgents({ env, maxMs: options.agentMaxMs ?? 200 });
    const detection = summarizeDetection(agents);
    const installed = agents.filter((agent) => agent.homeExists);
    if (installed.length === 0) {
      checks.push({
        id: 'agents',
        title: '智能体探测',
        status: 'warn',
        detail: '未检测到本机已安装的智能体痕迹',
        hint: '安装 Codex / DeepSeek Harness / Claude Code 后可自动发现它们的项目',
      });
    } else {
      for (const agent of installed) {
        const hasSessions = agent.probeExists && (agent.sessionFiles > 0 || agent.sessionDirs > 0);
        const detailParts = [agent.probePath ?? agent.homePath];
        if (hasSessions) {
          detailParts.push(`${agent.sessionFiles} 文件 / ${agent.sessionDirs} 目录`);
          if (agent.truncated) detailParts.push('已达扫描上限');
          if (agent.lastActivityAt) detailParts.push(`最后活动 ${relativeTime(agent.lastActivityAt, now.getTime())}`);
        } else {
          detailParts.push('未发现会话记录（M2 起用目录特征扫描兜底）');
        }
        checks.push({
          id: `agent-${agent.id}`,
          title: agent.name,
          status: hasSessions ? 'ok' : 'warn',
          detail: detailParts.join(' · '),
          ...(agent.note !== null ? { hint: `${agent.note}${agent.truncated ? '；本次为快速探测，M2 扫描会完整解析' : ''}` } : {}),
          data: {
            homePath: agent.homePath,
            probePath: agent.probePath,
            sessionFiles: agent.sessionFiles,
            sessionDirs: agent.sessionDirs,
            lastActivityAt: agent.lastActivityAt,
          },
        });
      }
      checks.push({
        id: 'agents-summary',
        title: '智能体汇总',
        status: detection.withSessions > 0 ? 'ok' : 'warn',
        detail: `${detection.installed} 个已安装 · ${detection.withSessions} 个有会话记录 · 共探测 ${detection.totalSessionFiles} 个文件`,
        ...(detection.withSessions > 0 ? {} : { hint: '项目可能存在于自定义目录，M2 可手动指定扫描范围' }),
      });
      void detection;
    }
  }

  const summary = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status] += 1;

  const report: DoctorReport = {
    app: APP_NAME,
    appVersion: APP_VERSION,
    schemaVersion: DB_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    durationMs: Date.now() - startedAt,
    runtime: {
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
      electron: process.versions.electron ?? null,
      cwd: process.cwd(),
    },
    hub: snapshot,
    checks,
    summary,
    healthy: summary.fail === 0,
  };

  return doctorReportSchema.parse(report);
}
