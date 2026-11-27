import fs from 'node:fs';
import path from 'node:path';
import { type HubSnapshot } from '@aihub/shared';
import {
  createDefaultHubConfig,
  locatorPath,
  looksLikeHub,
  readHubConfig,
  resolveHubRoot,
  writeHubConfig,
  writeLocator,
  type HubConfig,
} from './config.js';
import { HubError } from './errors.js';
import { ensureDir, isDirectory, pathExists, readJsonFile, writeJsonAtomic } from './fs-utils.js';
import { createLogger, type Logger } from './logger.js';
import { HUB_LAYOUT, hubPaths, type HubPaths } from './paths.js';
import { currentSchemaVersion, runMigrations } from './store/migrations.js';
import { AgentsRepo, ProjectsRepo, SettingsRepo } from './store/repositories.js';
import { SqliteDatabase } from './store/sqlite.js';

export interface HubMarker {
  app: 'aihub';
  schema: 1;
  createdAt: string;
  updatedAt: string;
}

export async function ensureHubDirs(paths: HubPaths): Promise<void> {
  for (const dir of [paths.root, paths.projectsDir, paths.worktreesDir, paths.backupsDir, paths.cacheDir, paths.logsDir]) {
    await ensureDir(dir);
  }
}

export interface InitHubOptions {
  root: string;
  force?: boolean;
  logger?: Logger;
  /** 覆盖机器级配置目录（测试用，避免写用户 %APPDATA%） */
  env?: NodeJS.ProcessEnv;
}

export interface InitHubResult {
  created: boolean;
  root: string;
  configPath: string;
  dbPath: string;
  locatorPath: string;
  schemaVersion: number;
  paths: HubPaths;
}

/**
 * 初始化中枢：建目录、写配置/标记、注册机器级定位、建库并迁移。
 * 安全性：如果目标目录非空且不像中枢，默认拒绝（除非 --force），避免写进用户项目目录。
 */
export async function initHub(options: InitHubOptions): Promise<InitHubResult> {
  const root = path.resolve(options.root);
  const paths = hubPaths(root);
  const logger = options.logger ?? createLogger({ filePath: paths.logFile });
  const initialized = await looksLikeHub(root);

  if (!initialized && (await isDirectory(root))) {
    const entries = await fs.promises.readdir(root);
    const allowed = new Set<string>([
      HUB_LAYOUT.db,
      `${HUB_LAYOUT.db}-wal`,
      `${HUB_LAYOUT.db}-shm`,
      HUB_LAYOUT.config,
      HUB_LAYOUT.marker,
      HUB_LAYOUT.cache,
      HUB_LAYOUT.projects,
      HUB_LAYOUT.worktrees,
      HUB_LAYOUT.backups,
    ]);
    const foreign = entries.filter((entry) => !allowed.has(entry));
    if (foreign.length > 0 && options.force !== true) {
      throw new HubError('E_CONFLICT', `目标目录已存在且不像中枢目录：${root}`, {
        hint: `目录内有 ${foreign.length} 个其它条目。确认这是中枢要用的空目录，或加 --force 强制初始化`,
        details: { entries: foreign.slice(0, 10) },
      });
    }
  }

  await ensureHubDirs(paths);

  const now = new Date().toISOString();
  const existingConfig = await readHubConfig(root).catch((error: unknown) => {
    if (options.force === true) {
      logger.warn('忽略损坏的中枢配置并重建', { error: String(error) });
      return null;
    }
    throw error;
  });
  const config = existingConfig ?? createDefaultHubConfig();
  config.updatedAt = now;
  await writeHubConfig(root, config);

  if ((await readJsonFile<HubMarker>(paths.markerFile)) === null) {
    const marker: HubMarker = { app: 'aihub', schema: 1, createdAt: now, updatedAt: now };
    await writeJsonAtomic(paths.markerFile, marker);
  }

  const locatorFile = await writeLocator(root, options.env ?? process.env);

  const db = new SqliteDatabase(paths.dbFile);
  let schemaVersion: number;
  try {
    const migration = runMigrations(db, logger);
    schemaVersion = migration.currentVersion;
  } finally {
    db.close();
  }

  return {
    created: !initialized,
    root: paths.root,
    configPath: paths.configFile,
    dbPath: paths.dbFile,
    locatorPath: locatorFile,
    schemaVersion,
    paths,
  };
}

export interface OpenHubOptions {
  root?: string;
  readOnly?: boolean;
  logger?: Logger;
}

export interface HubContext {
  root: string;
  paths: HubPaths;
  config: HubConfig;
  db: SqliteDatabase;
  logger: Logger;
  projects: ProjectsRepo;
  agents: AgentsRepo;
  settings: SettingsRepo;
  schemaVersion: number;
  source: 'cli' | 'env' | 'locator' | 'default';
  close(): void;
}

/** 打开已初始化的中枢（必要时补齐迁移） */
export async function openHub(options: OpenHubOptions = {}): Promise<HubContext> {
  const resolved = await resolveHubRoot({ ...(options.root !== undefined ? { cliRoot: options.root } : {}) });
  const paths = hubPaths(resolved.root);

  if (!(await looksLikeHub(paths.root))) {
    throw new HubError('E_ENV', `中枢尚未初始化：${paths.root}`, {
      hint: `先运行：aihub init --root "${paths.root}"`,
      details: { source: resolved.source },
    });
  }

  await ensureDir(paths.logsDir);
  const logger = options.logger ?? createLogger({ filePath: paths.logFile });
  const config = (await readHubConfig(paths.root)) ?? createDefaultHubConfig();
  const db = new SqliteDatabase(paths.dbFile, { readOnly: options.readOnly ?? false });

  let schemaVersion = 0;
  if (options.readOnly === true) {
    try {
      schemaVersion = currentSchemaVersion(db);
    } catch {
      schemaVersion = 0;
    }
  } else {
    const migration = runMigrations(db, logger);
    schemaVersion = migration.currentVersion;
    if (migration.applied.length > 0) {
      logger.info('数据库已迁移', { applied: migration.applied, version: schemaVersion });
    }
  }

  return {
    root: paths.root,
    paths,
    config,
    db,
    logger,
    projects: new ProjectsRepo(db),
    agents: new AgentsRepo(db),
    settings: new SettingsRepo(db),
    schemaVersion,
    source: resolved.source,
    close: () => db.close(),
  };
}

export interface SnapshotOptions {
  root?: string;
  env?: NodeJS.ProcessEnv;
}

/** 只读、容错地取中枢快照：DB 损坏/被占用时返回 null 而不是抛错（供 UI 与自检使用） */
export async function getHubSnapshot(options: SnapshotOptions = {}): Promise<HubSnapshot> {
  const resolved = await resolveHubRoot({
    ...(options.root !== undefined ? { cliRoot: options.root } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  const paths = hubPaths(resolved.root);
  const initialized = await looksLikeHub(paths.root);
  const dbExists = await pathExists(paths.dbFile);

  let dbSchemaVersion: number | null = null;
  let projects = 0;
  let agents = 0;
  if (dbExists) {
    try {
      const db = new SqliteDatabase(paths.dbFile, { readOnly: true });
      try {
        dbSchemaVersion = currentSchemaVersion(db);
        projects = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM projects')?.c ?? 0;
        agents = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM agents')?.c ?? 0;
      } finally {
        db.close();
      }
    } catch {
      dbSchemaVersion = null;
    }
  }

  return {
    root: paths.root,
    initialized,
    configPath: paths.configFile,
    locatorPath: locatorPath(options.env ?? process.env),
    dbPath: paths.dbFile,
    dbExists,
    dbSchemaVersion,
    projects,
    agents,
  };
}
