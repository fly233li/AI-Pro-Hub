import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  importResultSchema,
  type ImportMode,
  type ImportPlan,
  type ImportResult,
  type ImportResultItem,
  type ScanCandidate,
  type ScanReport,
} from '@aihub/shared';
import { HubError } from '../errors.js';
import { ensureDir, isDirectory, readJsonFile, writeJsonAtomic } from '../fs-utils.js';
import type { HubPaths } from '../paths.js';
import { initProjectPassport } from '../passport/init.js';
import { loadLastScan } from '../scan/index.js';
import { pathKey } from '../scan/utils.js';
import { ProjectsRepo } from '../store/repositories.js';
import type { SqliteDatabase } from '../store/sqlite.js';

export interface ImportManifest {
  schema: 1;
  token: string;
  slug: string;
  projectId: string;
  displayName: string;
  mode: ImportMode;
  originalPath: string;
  projectPath: string;
  linkPath: string | null;
  backupPath: string | null;
  aihubCreated: boolean;
  createdAt: string;
  undoneAt: string | null;
}

export interface ExecuteImportOptions {
  plan: ImportPlan;
  report?: ScanReport;
  hubRoot: string;
  paths: HubPaths;
  db: SqliteDatabase;
  confirm: boolean;
  selectedIds?: readonly string[];
}

const COPY_EXCLUDE = new Set(['node_modules', '.venv', 'venv', 'dist', 'build', 'out', 'coverage', '.next', 'target', 'vendor', '__pycache__', '.aihub', '.pytest_cache', '.mypy_cache']);

function makeToken(slug: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${slug}@${stamp}`;
}

export function manifestDir(paths: HubPaths, token: string): string {
  return path.join(paths.backupsDir, 'imports', token.replace(/[^a-zA-Z0-9@._-]/g, '_'));
}

export function manifestFile(paths: HubPaths, token: string): string {
  return path.join(manifestDir(paths, token), 'manifest.json');
}

async function copyProject(from: string, to: string): Promise<void> {
  await ensureDir(path.dirname(to));
  await fsp.cp(from, to, {
    recursive: true,
    force: true,
    filter: (source) => {
      const name = path.basename(source);
      return !COPY_EXCLUDE.has(name);
    },
  });
}

async function moveDirectory(from: string, to: string): Promise<void> {
  await ensureDir(path.dirname(to));
  try {
    await fsp.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await copyProject(from, to);
    await fsp.rm(from, { recursive: true, force: true });
  }
}

async function removeJunctionOrLink(linkPath: string): Promise<void> {
  try {
    await fsp.rmdir(linkPath);
    return;
  } catch {
    // 非目录链接继续尝试 unlink
  }
  try {
    await fsp.unlink(linkPath);
  } catch (error) {
    throw new HubError('E_FS', `无法删除链接：${linkPath}`, { cause: error });
  }
}

function candidateMap(report: ScanReport): Map<string, ScanCandidate> {
  return new Map(report.candidates.map((candidate) => [candidate.id, candidate]));
}

/**
 * 执行导入计划（需要显式 confirm=true）。三种模式：
 * - in-place：只新增 `.aihub/`，不动项目文件；
 * - linked：在中枢建 junction 指向原目录，项目文件不动；
 * - moved：先完整备份，再把项目移动进中枢，然后建护照（可撤销）。
 * 每个成功项都会写 manifest 到 `_backups/imports/<token>/manifest.json` 以支持 undo。
 */
export async function executeImportPlan(options: ExecuteImportOptions): Promise<ImportResult> {
  if (options.confirm !== true) {
    throw new HubError('E_PERMISSION', '导入会写入项目目录与中枢数据库，需要显式确认', {
      hint: 'CLI 请加 --yes；桌面端请在确认弹窗中确认',
    });
  }

  const report = options.report ?? (await loadLastScan(options.hubRoot));
  if (report === null) {
    throw new HubError('E_VALIDATION', '找不到最近的扫描结果，无法执行导入', { hint: '先运行 aihub scan' });
  }
  const candidates = candidateMap(report);
  const projects = new ProjectsRepo(options.db);
  const selected = options.selectedIds ? new Set(options.selectedIds) : null;
  const items = options.plan.items.filter((item) => item.action === 'import' && (selected === null || selected.has(item.candidateId)));

  const results: ImportResultItem[] = [];
  for (const item of items) {
    const candidate = candidates.get(item.candidateId);
    if (!candidate) {
      results.push({
        candidateId: item.candidateId,
        slug: item.slug,
        mode: item.mode as ImportMode,
        status: 'failed',
        projectPath: null,
        backupPath: null,
        undoToken: null,
        error: '扫描结果中找不到该候选项目（可能已过期，请重新扫描）',
      });
      continue;
    }

    const now = new Date();
    const token = makeToken(item.slug, now);
    const dir = manifestDir(options.paths, token);
    let projectPath = path.resolve(candidate.path);
    let linkPath: string | null = null;
    let backupPath: string | null = null;
    let aihubCreated = false;
    let projectId: string | null = null;
    let passportDir = projectPath;
    let initStarted = false;

    try {
      if (item.mode === 'in-place') {
        if (await isDirectory(path.join(projectPath, '.aihub'))) {
          throw new HubError('E_CONFLICT', '该项目已存在 .aihub 护照', { hint: '可能已通过其它方式导入，请先检查' });
        }
        const project = projects.insert({
          slug: item.slug,
          displayName: item.displayName,
          path: projectPath,
          repoUrl: candidate.gitRemote,
          importMode: 'in-place',
          lastActivityAt: candidate.lastActivityAt,
        });
        projectId = project.id;
        passportDir = projectPath;
        initStarted = true;
        try {
          const initialized = await initProjectPassport({
            projectDir: projectPath,
            slug: item.slug,
            displayName: item.displayName,
            agents: candidate.agentIds,
            db: options.db,
            projectId: project.id,
          });
          aihubCreated = initialized.created;
        } catch (error) {
          projects.deleteBySlug(item.slug);
          throw error;
        }
      } else if (item.mode === 'linked') {
        const linkTarget = path.join(options.paths.projectsDir, item.slug);
        if (await isDirectory(linkTarget)) {
          throw new HubError('E_CONFLICT', `中枢中已存在同名链接：${linkTarget}`, { hint: '换一个 slug 或先清理' });
        }
        await ensureDir(options.paths.projectsDir);
        const project = projects.insert({
          slug: item.slug,
          displayName: item.displayName,
          path: projectPath,
          linkPath: linkTarget,
          repoUrl: candidate.gitRemote,
          importMode: 'linked',
          lastActivityAt: candidate.lastActivityAt,
        });
        projectId = project.id;
        initStarted = true;
        passportDir = projectPath;
        try {
          await fsp.symlink(projectPath, linkTarget, 'junction');
          const initialized = await initProjectPassport({
            projectDir: projectPath,
            slug: item.slug,
            displayName: item.displayName,
            agents: candidate.agentIds,
            db: options.db,
            projectId: project.id,
          });
          aihubCreated = initialized.created;
          linkPath = linkTarget;
        } catch (error) {
          projects.deleteBySlug(item.slug);
          if (await isDirectory(linkTarget)) await removeJunctionOrLink(linkTarget).catch(() => undefined);
          throw error;
        }
      } else {
        // moved
        const destDir = path.join(options.paths.projectsDir, item.slug);
        if (await isDirectory(destDir)) {
          throw new HubError('E_CONFLICT', `中枢中已存在项目目录：${destDir}`, { hint: '换一个 slug 或先清理' });
        }
        backupPath = path.join(dir, 'pre-move-backup');
        await copyProject(projectPath, backupPath);
        await ensureDir(options.paths.projectsDir);
        await moveDirectory(projectPath, destDir);
        const project = projects.insert({
          slug: item.slug,
          displayName: item.displayName,
          path: destDir,
          repoUrl: candidate.gitRemote,
          importMode: 'moved',
          lastActivityAt: candidate.lastActivityAt,
        });
        projectId = project.id;
        passportDir = destDir;
        initStarted = true;
        try {
          const initialized = await initProjectPassport({
            projectDir: destDir,
            slug: item.slug,
            displayName: item.displayName,
            agents: candidate.agentIds,
            db: options.db,
            projectId: project.id,
          });
          aihubCreated = initialized.created;
          projectPath = destDir;
        } catch (error) {
          projects.deleteBySlug(item.slug);
          if (await isDirectory(destDir)) await moveDirectory(destDir, path.resolve(candidate.path)).catch(() => undefined);
          throw error;
        }
      }

      const manifest: ImportManifest = {
        schema: 1,
        token,
        slug: item.slug,
        projectId: projectId ?? '',
        displayName: item.displayName,
        mode: item.mode as ImportMode,
        originalPath: path.resolve(candidate.path),
        projectPath,
        linkPath,
        backupPath,
        aihubCreated,
        createdAt: now.toISOString(),
        undoneAt: null,
      };
      await writeJsonAtomic(manifestFile(options.paths, token), manifest);
      results.push({
        candidateId: item.candidateId,
        slug: item.slug,
        mode: item.mode as ImportMode,
        status: 'imported',
        projectPath,
        backupPath,
        undoToken: token,
        error: null,
      });
    } catch (error) {
      // 失败时清理本次可能已生成的半成品护照，避免污染项目目录
      if (initStarted) {
        await fsp.rm(path.join(passportDir, '.aihub'), { recursive: true, force: true }).catch(() => undefined);
      }
      results.push({
        candidateId: item.candidateId,
        slug: item.slug,
        mode: item.mode as ImportMode,
        status: 'failed',
        projectPath: projectPath,
        backupPath,
        undoToken: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return importResultSchema.parse({ generatedAt: new Date().toISOString(), hubRoot: options.hubRoot, items: results });
}

export interface UndoImportOptions {
  token: string;
  paths: HubPaths;
  hubRoot: string;
  db: SqliteDatabase;
}

/** 撤销一次导入：恢复原路径/删除链接/移除护照目录 + 删除 DB 记录（备份保留） */
export async function undoImport(options: UndoImportOptions): Promise<{ ok: boolean; slug: string; mode: ImportMode | null; message: string }> {
  const file = manifestFile(options.paths, options.token);
  let manifest = await readJsonFile<ImportManifest>(file);
  if (manifest === null) {
    // 容错：扫描所有 manifest，按 token 匹配
    const base = path.join(options.paths.backupsDir, 'imports');
    const dirs = await fsp.readdir(base).catch(() => [] as string[]);
    for (const entry of dirs) {
      const candidateFile = path.join(base, entry, 'manifest.json');
      const candidateManifest = await readJsonFile<ImportManifest>(candidateFile);
      if (candidateManifest && candidateManifest.token === options.token) {
        manifest = candidateManifest;
        break;
      }
    }
  }
  if (manifest === null) {
    throw new HubError('E_VALIDATION', `找不到撤销记录：${options.token}`, { hint: 'aihub import --list 可查看可撤销记录（M3）' });
  }
  if (manifest.undoneAt !== null) {
    return { ok: false, slug: manifest.slug, mode: manifest.mode, message: '该导入已经撤销过' };
  }
  const projects = new ProjectsRepo(options.db);

  if (manifest.mode === 'moved') {
    if (!(await isDirectory(manifest.projectPath))) {
      throw new HubError('E_FS', '中枢中的项目目录不存在，无法撤销', { hint: `手工检查：${manifest.projectPath}` });
    }
    if ((await isDirectory(manifest.originalPath)) || pathKey(manifest.originalPath) === pathKey(manifest.projectPath)) {
      throw new HubError('E_CONFLICT', `原路径已被占用，无法自动撤销：${manifest.originalPath}`, { hint: '先移走占用目录再重试' });
    }
    await moveDirectory(manifest.projectPath, manifest.originalPath);
  } else if (manifest.mode === 'linked') {
    if (manifest.linkPath && (await isDirectory(manifest.linkPath))) {
      await removeJunctionOrLink(manifest.linkPath);
    }
  }

  if (manifest.aihubCreated) {
    await fsp.rm(path.join(manifest.originalPath, '.aihub'), { recursive: true, force: true });
  }
  projects.deleteBySlug(manifest.slug);
  const updated: ImportManifest = { ...manifest, undoneAt: new Date().toISOString() };
  await writeJsonAtomic(file, updated);
  return { ok: true, slug: manifest.slug, mode: manifest.mode, message: `已撤销导入并恢复：${manifest.originalPath}` };
}

/** 列出最近可撤销的导入记录 */
export async function listImportManifests(paths: HubPaths, limit = 50): Promise<ImportManifest[]> {
  const base = path.join(paths.backupsDir, 'imports');
  const dirs = await fsp.readdir(base).catch(() => [] as string[]);
  const manifests: ImportManifest[] = [];
  for (const entry of dirs.slice(0, limit)) {
    const manifest = await readJsonFile<ImportManifest>(path.join(base, entry, 'manifest.json'));
    if (manifest) manifests.push(manifest);
  }
  return manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

