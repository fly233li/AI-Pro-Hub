/** 中枢的目录布局：所有路径只在这里定义，别处不许拼字符串 */
import path from 'node:path';

export interface HubPaths {
  root: string;
  configFile: string;
  dbFile: string;
  projectsDir: string;
  worktreesDir: string;
  backupsDir: string;
  cacheDir: string;
  logsDir: string;
  logFile: string;
  /** 中枢标记文件（存在即视为已初始化） */
  markerFile: string;
}

export const HUB_LAYOUT = {
  db: 'hub.sqlite',
  config: 'config.json',
  marker: '.aihub-hub.json',
  projects: 'projects',
  worktrees: '_worktrees',
  backups: '_backups',
  cache: '_cache',
  logs: '_cache/logs',
  logFile: 'aihub.log.jsonl',
} as const;

export function hubPaths(root: string): HubPaths {
  const resolved = path.resolve(root);
  const cacheDir = path.join(resolved, HUB_LAYOUT.cache);
  const logsDir = path.join(resolved, HUB_LAYOUT.logs);
  return {
    root: resolved,
    configFile: path.join(resolved, HUB_LAYOUT.config),
    dbFile: path.join(resolved, HUB_LAYOUT.db),
    projectsDir: path.join(resolved, HUB_LAYOUT.projects),
    worktreesDir: path.join(resolved, HUB_LAYOUT.worktrees),
    backupsDir: path.join(resolved, HUB_LAYOUT.backups),
    cacheDir,
    logsDir,
    logFile: path.join(logsDir, HUB_LAYOUT.logFile),
    markerFile: path.join(resolved, HUB_LAYOUT.marker),
  };
}
