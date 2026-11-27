/** 常见 AI 编程智能体的本机痕迹目录（只用于探测，不读取内容） */
import os from 'node:os';
import path from 'node:path';

export interface AgentCatalogEntry {
  /** 稳定 id，用于 DB 与日志 */
  readonly id: string;
  /** 展示名 */
  readonly name: string;
  /** 厂商/来源，用于 UI 分组 */
  readonly vendor: string;
  /** 相对用户主目录的配置目录（默认） */
  readonly homeSubdir: string;
  /** 会话/项目痕迹子目录（相对 homeSubdir），用于自检与 M2 扫描 */
  readonly probeSubdir?: string;
  /** 可覆盖 homeSubdir 的环境变量 */
  readonly envVar?: string;
  /** 接入模式说明 */
  readonly note?: string;
}

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = [
  {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    homeSubdir: '.codex',
    probeSubdir: 'sessions',
    envVar: 'CODEX_HOME',
    note: '会话为 zstd 压缩 jsonl，含 cwd',
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    vendor: 'DeepSeek',
    homeSubdir: '.dsh',
    probeSubdir: 'sessions',
    envVar: 'DSH_HOME',
    note: 'session.v4.jsonl.zstd 首行含 cwd',
  },
  {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    homeSubdir: '.claude',
    probeSubdir: 'projects',
    envVar: 'CLAUDE_CONFIG_DIR',
    note: 'projects/<编码路径>/*.jsonl 记录含 cwd',
  },
  {
    id: 'cursor',
    name: 'Cursor',
    vendor: 'Anysphere',
    homeSubdir: '.cursor',
  },
  {
    id: 'cline',
    name: 'Cline',
    vendor: 'Cline',
    homeSubdir: '.cline',
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    vendor: 'Codeium',
    homeSubdir: '.codeium',
  },
  {
    id: 'aider',
    name: 'Aider',
    vendor: 'Aider',
    homeSubdir: '.aider',
  },
];

/** 解析智能体配置根目录：环境变量优先，否则 ~/<subdir> */
export function resolveAgentHome(entry: AgentCatalogEntry, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = entry.envVar ? env[entry.envVar] : undefined;
  if (fromEnv && fromEnv.trim().length > 0) return path.resolve(fromEnv);
  return path.join(os.homedir(), entry.homeSubdir);
}
