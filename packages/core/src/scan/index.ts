import path from 'node:path';
import {
  scanReportSchema,
  type ImportMode,
  type RecommendedMode,
  type ScanCandidate,
  type ScanReport,
  type ScanSource,
} from '@aihub/shared';
import { isDirectory, readJsonFile, writeJsonAtomic } from '../fs-utils.js';
import { stablePathId } from '../hash.js';
import { ProjectsRepo } from '../store/repositories.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import { SESSION_ADAPTERS } from './adapters.js';
import { ScanCache } from './cache.js';
import {
  countSubProjects,
  detectGit,
  detectLanguages,
  hasStrongMarker,
  inspectDirectory,
  isBaseWorkspaceDir,
  resolveProjectRoot,
  scanDirectories,
} from './inspect.js';
import type { AdapterContext, ScanOptions, SessionEvidence } from './types.js';
import {
  defaultScanRoots,
  humanizeName,
  isSameOrInside,
  isSystemOrTempPath,
  mapLimit,
  pathKey,
  slugify,
} from './utils.js';

export interface ScanProjectsOptions extends ScanOptions {
  db: SqliteDatabase;
  hubRoot: string;
  hubProjectsDir: string;
}

interface WorkingCandidate {
  path: string;
  source: ScanSource;
  evidence: SessionEvidence[];
}

const AGENT_ORDER = ['codex', 'dsh', 'claude'];

function agentIdsOf(evidence: readonly SessionEvidence[]): string[] {
  const ids = new Set(evidence.map((item) => item.adapterId));
  return [...ids].sort((a, b) => AGENT_ORDER.indexOf(a) - AGENT_ORDER.indexOf(b));
}

function latestIso(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a >= b ? a : b;
}

/**
 * 扫描本机：会话适配器（Codex/DSH/Claude）+ 目录特征扫描，合并去重后产出候选项目。
 * 全程只读：只提取 cwd / 时间 / sessionId，不读取或保存任何对话内容。
 */
export async function scanProjects(options: ScanProjectsOptions): Promise<ScanReport> {
  const started = Date.now();
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const days = options.days ?? 365;
  const limitPerAdapter = options.limitPerAdapter ?? 600;
  const concurrency = options.concurrency ?? 8;
  const cache = options.useCache === false ? null : new ScanCache(options.db);

  const adapterContext: AdapterContext = {
    env,
    sinceMs: now.getTime() - days * 86_400_000,
    limit: limitPerAdapter,
    concurrency,
    cache,
  };

  const adapterResults = await Promise.all(SESSION_ADAPTERS.map((adapter) => adapter.run(adapterContext)));
  const warnings: string[] = [];
  for (const result of adapterResults) {
    for (const warning of result.warnings) warnings.push(`${result.name}: ${warning}`);
  }

  let mergedSessions = 0;
  let skippedSessions = 0;
  const grouped = new Map<string, WorkingCandidate>();
  const rootCache = new Map<string, string | null>();

  for (const result of adapterResults) {
    for (const evidence of result.evidence) {
      const cwdKey = pathKey(evidence.cwd);
      let root: string | null | undefined = rootCache.get(cwdKey);
      if (root === undefined) {
        root = await resolveProjectRoot(evidence.cwd);
        rootCache.set(cwdKey, root);
      }
      if (root === null || !(await isDirectory(root))) {
        skippedSessions++;
        continue;
      }
      if (options.allowTempPaths !== true && isSystemOrTempPath(root, options.hubRoot)) {
        skippedSessions++;
        continue;
      }
      const key = pathKey(root);
      const existing = grouped.get(key);
      if (existing) {
        existing.evidence.push(evidence);
        mergedSessions++;
      } else {
        grouped.set(key, { path: root, source: 'session', evidence: [evidence] });
      }
    }
  }

  let directoryCandidates: string[] = [];
  const scanRoots = options.roots ?? defaultScanRoots(env);
  if (options.includeDirectories !== false) {
    const dirResult = await scanDirectories(scanRoots, { hubRoot: options.hubRoot });
    directoryCandidates = dirResult.dirs;
    for (const warning of dirResult.warnings) warnings.push(warning);
    for (const dir of directoryCandidates) {
      const key = pathKey(dir);
      const existing = grouped.get(key);
      if (existing) existing.source = 'both';
      else grouped.set(key, { path: dir, source: 'directory', evidence: [] });
    }
  }

  const projectsRepo = new ProjectsRepo(options.db);
  const existingProjects = projectsRepo.list();
  const existingByPath = new Map(existingProjects.map((project) => [pathKey(project.path), project]));
  const existingBySlug = new Map(existingProjects.map((project) => [project.slug, project]));

  const working = [...grouped.values()].sort((a, b) => a.path.localeCompare(b.path));
  const enriched = await mapLimit(working, 6, async (item): Promise<{ candidate: ScanCandidate; drop: boolean }> => {
    const inspection = await inspectDirectory(item.path, { maxFiles: 4000, maxMs: 300 });
    const git = await detectGit(item.path, { remote: options.detectRemotes !== false });
    const baseName = path.basename(item.path);
    const displayName = humanizeName(baseName) || baseName;
    const suggestedSlug = slugify(baseName) ?? `proj-${stablePathId(item.path, 6)}`;
    const evidenceActivity = item.evidence
      .map((evidence) => latestIso(evidence.startedAt, evidence.fileMtime))
      .reduce<string | null>((acc, value) => latestIso(acc, value), null);
    const existing = existingByPath.get(pathKey(item.path)) ?? existingBySlug.get(suggestedSlug) ?? null;

    // 工作区容器/基座目录（用户主目录、盘符根、D:\codex 这类装着多个项目的文件夹）不算项目
    // 只看顶层特征：子目录里的 package.json 不能说明"这个目录本身是项目"
    const topMarkers = inspection.markers.filter((marker) => !marker.includes('/'));
    let drop = false;
    if (!git.isGitRepo && !hasStrongMarker(topMarkers)) {
      if (isBaseWorkspaceDir(item.path, env)) drop = true;
      else if (inspection.topDirCount >= 8) drop = true;
      else if ((await countSubProjects(item.path)) >= 2) drop = true;
    }

    return {
      drop,
      candidate: {
        id: `sc_${stablePathId(item.path)}`,
        path: item.path,
        displayName,
        suggestedSlug,
        source: item.source,
        agentIds: agentIdsOf(item.evidence),
        sessionCount: item.evidence.length,
        languages: detectLanguages(inspection),
        markers: inspection.markers.slice(0, 60),
        isGitRepo: git.isGitRepo,
        gitRemote: git.remote,
        fileCount: inspection.fileCount,
        sizeBytes: inspection.sizeBytes,
        lastActivityAt: latestIso(inspection.lastModifiedAt, evidenceActivity),
        sensitive: inspection.sensitive,
        recommendedMode: 'in-place' as ImportMode,
        reasons: [],
        conflicts: [],
        existingProjectSlug: existing?.slug ?? null,
        alreadyInHub: isSameOrInside(item.path, options.hubProjectsDir),
      },
    };
  });
  const droppedContainers = enriched.filter((item) => item.drop).length;
  const discovered = enriched.filter((item) => !item.drop).map((item) => item.candidate);

  // 折叠嵌套：如果父目录本身是项目，就不再单列它的子目录（避免 Codex\2026-07-09\w 这类噪声）
  const byDepth = [...discovered].sort((a, b) => a.path.length - b.path.length);
  const kept: ScanCandidate[] = [];
  let nestedDropped = 0;
  for (const candidate of byDepth) {
    const parent = kept.find(
      (other) =>
        pathKey(other.path) !== pathKey(candidate.path) &&
        isSameOrInside(candidate.path, other.path) &&
        (other.isGitRepo || hasStrongMarker(other.markers.filter((marker) => !marker.includes('/')))),
    );
    if (parent) {
      nestedDropped++;
      continue;
    }
    kept.push(candidate);
  }
  const built = kept;

  const bySlug = new Map<string, ScanCandidate[]>();
  for (const candidate of built) {
    const list = bySlug.get(candidate.suggestedSlug) ?? [];
    list.push(candidate);
    bySlug.set(candidate.suggestedSlug, list);
  }

  const candidates = built.map((candidate): ScanCandidate => {
    const siblings = (bySlug.get(candidate.suggestedSlug) ?? []).filter(
      (other) => other.id !== candidate.id && !isSameOrInside(other.path, candidate.path) && !isSameOrInside(candidate.path, other.path),
    );
    const conflicts = siblings.map((other) => `${other.id} · ${other.path}`);
    const reasons: string[] = [];
    let recommendedMode: RecommendedMode;

    if (candidate.alreadyInHub) {
      recommendedMode = 'ignore';
      reasons.push('已在中心项目目录内，避免重复登记');
    } else if (candidate.existingProjectSlug !== null) {
      recommendedMode = 'ignore';
      reasons.push(`已登记为项目 ${candidate.existingProjectSlug}`);
    } else {
      recommendedMode = 'in-place';
      reasons.push('默认原地登记：不移动、不改名你的现有文件');
    }
    if (conflicts.length > 0) reasons.push('存在同名冲突，需手动选择');
    if (candidate.isGitRepo && candidate.gitRemote === null) reasons.push('有 Git 仓库但未配置远程（M4 可一键建仓）');
    if (candidate.sensitive.length > 0) reasons.push(`检测到 ${candidate.sensitive.length} 个敏感文件，导入时不会读取其内容`);
    if (candidate.sizeBytes > 2 * 1024 ** 3 || candidate.fileCount > 20_000) reasons.push('体积较大，建议原地登记以避免复制');
    if (candidate.languages.length === 0) reasons.push('未能识别主要语言（M2 仍可登记）');

    return { ...candidate, conflicts, recommendedMode, reasons };
  });

  if (skippedSessions > 0) warnings.push(`${skippedSessions} 个会话记录的工作目录已不存在（项目可能被删除或移动）`);
  if (mergedSessions > 0) warnings.push(`${mergedSessions} 条会话记录合并到已发现的同一个项目`);
  if (droppedContainers > 0) warnings.push(`${droppedContainers} 个目录是工作区容器/主目录（装着多个项目），已跳过；其中子项目会在后续扫描中出现`);
  if (nestedDropped > 0) warnings.push(`${nestedDropped} 个子目录因位于已发现项目内部而被折叠`);

  const report: ScanReport = {
    generatedAt: now.toISOString(),
    durationMs: Date.now() - started,
    hubRoot: options.hubRoot,
    roots: scanRoots,
    adapters: adapterResults.map((result) => ({
      id: result.id,
      name: result.name,
      filesFound: result.filesFound,
      filesParsed: result.filesParsed,
      filesCached: result.filesCached,
      filesSkipped: result.filesSkipped,
      durationMs: result.durationMs,
      warnings: result.warnings,
    })),
    candidates: candidates.sort((a, b) => {
      const aActivity = a.lastActivityAt ?? '';
      const bActivity = b.lastActivityAt ?? '';
      if (aActivity !== bActivity) return aActivity < bActivity ? 1 : -1;
      return a.path.localeCompare(b.path);
    }),
    warnings,
    stats: {
      sessions: adapterResults.reduce((sum, result) => sum + result.evidence.length, 0),
      projects: candidates.length,
      fromSessions: candidates.filter((candidate) => candidate.source !== 'directory').length,
      fromDirectories: candidates.filter((candidate) => candidate.source === 'directory').length,
      alreadyInHub: candidates.filter((candidate) => candidate.alreadyInHub).length,
    },
  };

  const parsed = scanReportSchema.parse(report);
  await saveScanReport(options.hubRoot, parsed);
  return parsed;
}

export function scanReportPath(hubRoot: string): string {
  return path.join(hubRoot, '_cache', 'scan', 'last.json');
}

export async function saveScanReport(hubRoot: string, report: ScanReport): Promise<string> {
  const file = scanReportPath(hubRoot);
  await writeJsonAtomic(file, scanReportSchema.parse(report));
  return file;
}

export async function loadLastScan(hubRoot: string): Promise<ScanReport | null> {
  const raw = await readJsonFile<unknown>(scanReportPath(hubRoot));
  if (raw === null) return null;
  const parsed = scanReportSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
