import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from '../fs-utils.js';
import { HubError } from '../errors.js';

export type McpTarget = 'codex' | 'claude' | 'dsh';

export interface McpServerSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface InstallMcpOptions {
  target: McpTarget;
  server: McpServerSpec;
  env?: NodeJS.ProcessEnv;
  dryRun?: boolean;
  /** 测试/特殊环境覆盖配置文件路径 */
  configPath?: string;
  now?: Date;
}

export interface InstallMcpResult {
  target: McpTarget;
  configPath: string | null;
  action: 'created' | 'updated' | 'unchanged' | 'manual';
  backupPath: string | null;
  verified: boolean;
  snippet: string;
  notes: string[];
}

const CODEX_SERVER_NAME = 'aihub';

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || process.env.USERPROFILE || process.env.HOME || '';
}

export function codexConfigPath(env: NodeJS.ProcessEnv): string {
  const codexHome = env.CODEX_HOME?.trim();
  return path.join(codexHome && codexHome.length > 0 ? codexHome : path.join(homeDir(env), '.codex'), 'config.toml');
}

export function claudeConfigPath(env: NodeJS.ProcessEnv): string {
  const explicit = env.AIHUB_CLAUDE_CONFIG?.trim();
  if (explicit && explicit.length > 0) return path.resolve(explicit);
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir && configDir.length > 0) return path.join(path.dirname(configDir), '.claude.json');
  return path.join(homeDir(env), '.claude.json');
}

function tomlString(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function codexBlock(server: McpServerSpec): string {
  const args = server.args.map((arg) => tomlString(arg)).join(', ');
  const lines = [
    `[mcp_servers.${CODEX_SERVER_NAME}]`,
    `command = ${tomlString(server.command)}`,
    `args = [${args}]`,
    'startup_timeout_sec = 30',
  ];
  return lines.join('\n');
}

function replaceCodexBlock(existing: string, block: string): string {
  const heading = `[mcp_servers.${CODEX_SERVER_NAME}]`;
  const start = existing.indexOf(heading);
  if (start < 0) {
    const prefix = existing.trim().length > 0 ? `${existing.replace(/\s+$/, '')}\n\n` : '';
    return `${prefix}${block}\n`;
  }
  const afterHeading = existing.indexOf('\n', start);
  let end = existing.length;
  if (afterHeading >= 0) {
    const rest = existing.slice(afterHeading + 1);
    const nextSection = rest.search(/^\[/m);
    if (nextSection >= 0) end = afterHeading + 1 + nextSection;
  }
  const before = existing.slice(0, start).replace(/\s+$/, '');
  const after = existing.slice(end).replace(/\s+$/, '');
  return `${before}${before.length > 0 ? '\n\n' : ''}${block}${after.length > 0 ? `\n\n${after}` : ''}\n`;
}

function jsonServerEntry(server: McpServerSpec): Record<string, unknown> {
  return {
    command: server.command,
    args: server.args,
    ...(server.env !== undefined ? { env: server.env } : {}),
  };
}

async function backupFile(file: string, now: Date): Promise<string | null> {
  try {
    const existing = await fsp.readFile(file, 'utf8');
    const backup = `${file}.aihub-backup-${now.toISOString().replace(/[:.]/g, '-')}.bak`;
    await fsp.writeFile(backup, existing, 'utf8');
    return backup;
  } catch {
    return null;
  }
}

function snippetFor(target: McpTarget, server: McpServerSpec): string {
  if (target === 'codex') return `# 追加到 ~/.codex/config.toml\n${codexBlock(server)}`;
  return JSON.stringify({ mcpServers: { [CODEX_SERVER_NAME]: jsonServerEntry(server) } }, null, 2);
}

/**
 * 把 aihub-mcp 注册到指定智能体的 MCP 配置。
 * 规则：先备份原文件 → 只改 aihub 这一段 → 回读验证；DSH 配置位置不稳定，只给手动片段。
 */
export async function installMcpServer(options: InstallMcpOptions): Promise<InstallMcpResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const snippet = snippetFor(options.target, options.server);

  if (options.target === 'dsh') {
    return {
      target: 'dsh',
      configPath: null,
      action: 'manual',
      backupPath: null,
      verified: false,
      snippet,
      notes: [
        'DSH 的 MCP 配置位置随版本变化（settings/profile），为避免写坏你的配置，M3 只输出手动片段。',
        '把上面的 JSON 片段合入 DSH 的 MCP 配置后重启 DSH 即可。',
      ],
    };
  }

  const configPath = options.configPath ?? (options.target === 'codex' ? codexConfigPath(env) : claudeConfigPath(env));
  const existing = await fsp.readFile(configPath, 'utf8').catch(() => null);
  const existed = existing !== null;

  let next: string;
  if (options.target === 'codex') {
    next = replaceCodexBlock(existing ?? '', codexBlock(options.server));
  } else {
    let parsed: Record<string, unknown> = {};
    if (existing !== null && existing.trim().length > 0) {
      try {
        parsed = JSON.parse(existing.charCodeAt(0) === 0xfeff ? existing.slice(1) : existing) as Record<string, unknown>;
      } catch (error) {
        throw new HubError('E_VALIDATION', `现有 MCP 配置不是合法 JSON：${configPath}`, { cause: error, hint: '请先修复该文件后重试' });
      }
    }
    const mcpServers = { ...((parsed.mcpServers as Record<string, unknown> | undefined) ?? {}), aihub: jsonServerEntry(options.server) };
    next = `${JSON.stringify({ ...parsed, mcpServers }, null, 2)}\n`;
  }

  if (existing === next) {
    return { target: options.target, configPath, action: 'unchanged', backupPath: null, verified: true, snippet, notes: ['配置已是最新，无需修改'] };
  }
  if (options.dryRun === true) {
    return { target: options.target, configPath, action: existed ? 'updated' : 'created', backupPath: null, verified: false, snippet, notes: ['dry-run：未写入文件'] };
  }

  await ensureDir(path.dirname(configPath));
  const backupPath = existed ? await backupFile(configPath, now) : null;
  await fsp.writeFile(configPath, next, 'utf8');

  const readBack = await fsp.readFile(configPath, 'utf8').catch(() => '');
  const verified = options.target === 'codex' ? readBack.includes('[mcp_servers.aihub]') : (() => {
    try {
      const parsed = JSON.parse(readBack) as { mcpServers?: Record<string, unknown> };
      return parsed.mcpServers?.aihub !== undefined;
    } catch {
      return false;
    }
  })();

  return {
    target: options.target,
    configPath,
    action: existed ? 'updated' : 'created',
    backupPath,
    verified,
    snippet,
    notes: verified ? [] : ['回读验证失败：请手工检查配置'],
  };
}

/** 检查项目里受管指令块是否已就绪 */
export async function agentInstructionStatus(projectDir: string): Promise<Array<{ file: string; present: boolean }>> {
  const files = ['AGENTS.md', 'CLAUDE.md'];
  const result: Array<{ file: string; present: boolean }> = [];
  for (const file of files) {
    const text = await fsp.readFile(path.join(projectDir, file), 'utf8').catch(() => null);
    result.push({ file, present: text !== null && text.includes('AIHUB:BEGIN') });
  }
  return result;
}

