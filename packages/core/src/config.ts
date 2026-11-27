import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_HUB_DIR_NAME, LOCATOR_FILE } from '@aihub/shared';
import { HubError } from './errors.js';
import { ensureDir, isDirectory, readJsonFile, writeJsonAtomic } from './fs-utils.js';

/* ---------------- 机器级定位文件：%APPDATA%\aihub\locator.json ---------------- */

const locatorSchema = z.object({
  schema: z.literal(1),
  hubRoot: z.string().min(1),
  updatedAt: z.string(),
});
export type Locator = z.infer<typeof locatorSchema>;

export function configHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    const appData = env.APPDATA;
    if (appData && appData.trim().length > 0) return path.join(appData, 'aihub');
  }
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && xdg.trim().length > 0) return path.join(xdg, 'aihub');
  return path.join(os.homedir(), '.config', 'aihub');
}

export function locatorPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(configHomeDir(env), LOCATOR_FILE);
}

export async function readLocator(env: NodeJS.ProcessEnv = process.env): Promise<Locator | null> {
  const raw = await readJsonFile<unknown>(locatorPath(env));
  if (raw === null) return null;
  const parsed = locatorSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function writeLocator(hubRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const file = locatorPath(env);
  await ensureDir(path.dirname(file));
  await writeJsonAtomic(file, {
    schema: 1,
    hubRoot: path.resolve(hubRoot),
    updatedAt: new Date().toISOString(),
  } satisfies Locator);
  return file;
}

/* ---------------- 默认中枢根 ---------------- */

export function defaultHubRoot(): string {
  if (process.platform === 'win32') {
    // 优先 D 盘（设计决策 D2），没有 D 盘再退回用户目录
    if (fs.existsSync('D:\\')) return `D:\\${DEFAULT_HUB_DIR_NAME}`;
  }
  return path.join(os.homedir(), DEFAULT_HUB_DIR_NAME);
}

export interface ResolvedHubRoot {
  root: string;
  source: 'cli' | 'env' | 'locator' | 'default';
}

/** 解析顺序：--root 参数 > AIHUB_HOME 环境变量 > 机器定位文件 > 默认值 */
export async function resolveHubRoot(options: { cliRoot?: string; env?: NodeJS.ProcessEnv } = {}): Promise<ResolvedHubRoot> {
  const env = options.env ?? process.env;
  const cliRoot = options.cliRoot?.trim();
  if (cliRoot) return { root: path.resolve(cliRoot), source: 'cli' };

  const envRoot = env.AIHUB_HOME?.trim();
  if (envRoot) return { root: path.resolve(envRoot), source: 'env' };

  const locator = await readLocator(env);
  if (locator) return { root: path.resolve(locator.hubRoot), source: 'locator' };

  return { root: defaultHubRoot(), source: 'default' };
}

/* ---------------- 中枢自身配置：<hub>/config.json ---------------- */

const hubConfigSchema = z.object({
  schema: z.literal(1),
  name: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  defaults: z.object({
    defaultBranch: z.string().min(1),
    devBranch: z.string().min(1),
    visibility: z.enum(['private', 'public']),
    auditBudget: z.number().int().positive(),
    locale: z.enum(['zh-CN', 'en-US']),
  }),
});
export type HubConfig = z.infer<typeof hubConfigSchema>;

export function createDefaultHubConfig(name = 'AI-Pro Hub'): HubConfig {
  const now = new Date().toISOString();
  return {
    schema: 1,
    name,
    createdAt: now,
    updatedAt: now,
    defaults: {
      defaultBranch: 'main',
      devBranch: 'dev',
      visibility: 'private',
      auditBudget: 8000,
      locale: 'zh-CN',
    },
  };
}

export async function readHubConfig(hubRoot: string): Promise<HubConfig | null> {
  const raw = await readJsonFile<unknown>(path.join(path.resolve(hubRoot), 'config.json'));
  if (raw === null) return null;
  const parsed = hubConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HubError('E_VALIDATION', `中枢配置格式不正确：${path.join(hubRoot, 'config.json')}`, {
      hint: '备份后删除该文件，再运行 aihub init 重建',
      details: { issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
    });
  }
  return parsed.data;
}

export async function writeHubConfig(hubRoot: string, config: HubConfig): Promise<string> {
  const file = path.join(path.resolve(hubRoot), 'config.json');
  await writeJsonAtomic(file, config);
  return file;
}

/** 判断某个路径看起来是否像一个已初始化的中枢 */
export async function looksLikeHub(hubRoot: string): Promise<boolean> {
  const root = path.resolve(hubRoot);
  if (!(await isDirectory(root))) return false;
  return (await readJsonFile<unknown>(path.join(root, '.aihub-hub.json'))) !== null;
}
