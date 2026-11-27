import path from 'node:path';
import { AGENT_CATALOG, resolveAgentHome } from '@aihub/shared';
import { countTree, isDirectory } from './fs-utils.js';

export interface DetectedAgent {
  id: string;
  name: string;
  vendor: string;
  note: string | null;
  homePath: string;
  homeExists: boolean;
  probePath: string | null;
  probeExists: boolean;
  sessionFiles: number;
  sessionDirs: number;
  truncated: boolean;
  lastActivityAt: string | null;
}

export interface DetectAgentsOptions {
  env?: NodeJS.ProcessEnv;
  maxFiles?: number;
  maxMs?: number;
}

/**
 * 只探测目录与文件数量/时间，不读取任何会话内容。
 * M2 的扫描器会在此基础上解析 cwd，这里先给自检与 UI 用。
 */
export async function detectAgents(options: DetectAgentsOptions = {}): Promise<DetectedAgent[]> {
  const env = options.env ?? process.env;
  const maxFiles = options.maxFiles ?? 1500;
  const maxMs = options.maxMs ?? 200;

  const results: DetectedAgent[] = [];
  for (const entry of AGENT_CATALOG) {
    const homePath = resolveAgentHome(entry, env);
    const homeExists = await isDirectory(homePath);
    const probePath = entry.probeSubdir ? path.join(homePath, entry.probeSubdir) : null;
    const probeExists = probePath ? await isDirectory(probePath) : false;

    let sessionFiles = 0;
    let sessionDirs = 0;
    let truncated = false;
    let lastActivityAt: string | null = null;
    if (probeExists && probePath) {
      const counted = await countTree(probePath, { maxFiles, maxMs });
      sessionFiles = counted.files;
      sessionDirs = counted.dirs;
      truncated = counted.truncated;
      lastActivityAt = counted.lastModifiedAt;
    }

    results.push({
      id: entry.id,
      name: entry.name,
      vendor: entry.vendor,
      note: entry.note ?? null,
      homePath,
      homeExists,
      probePath,
      probeExists,
      sessionFiles,
      sessionDirs,
      truncated,
      lastActivityAt,
    });
  }
  return results;
}

export function summarizeDetection(agents: readonly DetectedAgent[]): {
  installed: number;
  withSessions: number;
  totalSessionFiles: number;
} {
  let installed = 0;
  let withSessions = 0;
  let totalSessionFiles = 0;
  for (const agent of agents) {
    if (agent.homeExists) installed++;
    if (agent.probeExists && agent.sessionFiles > 0) withSessions++;
    totalSessionFiles += agent.sessionFiles;
  }
  return { installed, withSessions, totalSessionFiles };
}
