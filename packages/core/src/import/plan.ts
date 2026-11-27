import path from 'node:path';
import {
  importPlanSchema,
  type ImportMode,
  type ImportPlan,
  type ImportPlanItem,
  type Project,
  type ScanCandidate,
  type ScanReport,
} from '@aihub/shared';
import { isSameOrInside, pathKey } from '../scan/utils.js';

export interface BuildImportPlanOptions {
  report: ScanReport;
  hubRoot: string;
  hubProjectsDir: string;
  existingProjects: readonly Project[];
  /** 只处理这些候选 id；不传=全部 */
  selectedIds?: readonly string[];
  /** 覆盖推荐模式：candidateId -> mode */
  modeOverrides?: Readonly<Record<string, ImportMode>>;
}

function willCreateFor(mode: ImportMode, candidate: ScanCandidate, hubProjectsDir: string, slug: string): string[] {
  if (mode === 'in-place') {
    return [`${candidate.path}\\.aihub\\PROJECT.md`, `${candidate.path}\\.aihub\\state.json`, `${candidate.path}\\.aihub\\log\\`];
  }
  if (mode === 'moved') {
    return [`${path.join(hubProjectsDir, slug)}\\`, `${path.join(hubProjectsDir, slug)}\\.aihub\\`];
  }
  return [`${path.join(hubProjectsDir, slug)}（junction → ${candidate.path}）`, `${candidate.path}\\.aihub\\`];
}

function uniqueSlug(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let index = 2; index < 100; index++) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * 生成导入计划（干跑）：不写任何文件，只决定"哪些导入、用什么模式、最终 slug、会创建什么"。
 * 安全默认：冲突/已登记/已在中心 → 不动；其余默认原地登记。
 */
export function buildImportPlan(options: BuildImportPlanOptions): ImportPlan {
  const takenSlugs = new Set<string>(options.existingProjects.map((project) => project.slug));
  const existingPaths = new Set(options.existingProjects.map((project) => pathKey(project.path)));
  const selected = options.selectedIds ? new Set(options.selectedIds) : null;

  const items: ImportPlanItem[] = [];
  for (const candidate of options.report.candidates) {
    const chosen = selected === null || selected.has(candidate.id);
    const mode = options.modeOverrides?.[candidate.id] ?? (candidate.recommendedMode === 'ignore' ? 'in-place' : candidate.recommendedMode);

    if (!chosen) {
      items.push({ candidateId: candidate.id, path: candidate.path, displayName: candidate.displayName, slug: candidate.suggestedSlug, mode, action: 'skip', reason: '未选择', willCreate: [], warnings: [] });
      continue;
    }
    if (candidate.existingProjectSlug !== null || existingPaths.has(pathKey(candidate.path))) {
      items.push({ candidateId: candidate.id, path: candidate.path, displayName: candidate.displayName, slug: candidate.existingProjectSlug ?? candidate.suggestedSlug, mode, action: 'skip', reason: '已登记为项目', willCreate: [], warnings: [] });
      continue;
    }
    if (candidate.alreadyInHub) {
      items.push({ candidateId: candidate.id, path: candidate.path, displayName: candidate.displayName, slug: candidate.suggestedSlug, mode, action: 'skip', reason: '已在中心项目目录内', willCreate: [], warnings: [] });
      continue;
    }
    if (candidate.conflicts.length > 0 && options.modeOverrides?.[candidate.id] === undefined) {
      items.push({ candidateId: candidate.id, path: candidate.path, displayName: candidate.displayName, slug: candidate.suggestedSlug, mode, action: 'conflict', reason: `存在同名冲突（${candidate.conflicts.length} 个），需要 --mode 或先处理重名`, willCreate: [], warnings: [] });
      continue;
    }

    const slug = uniqueSlug(candidate.suggestedSlug, takenSlugs);
    takenSlugs.add(slug);
    const warnings: string[] = [];
    if (candidate.sessionCount === 0) warnings.push('没有会话证据，仅由目录特征发现');
    if (candidate.sensitive.length > 0) warnings.push(`包含 ${candidate.sensitive.length} 个敏感文件（导入不会读取内容）`);
    if (mode === 'moved' && candidate.sizeBytes > 500 * 1024 * 1024) warnings.push('项目较大，移入将创建完整备份，耗时较久');
    items.push({
      candidateId: candidate.id,
      path: candidate.path,
      displayName: candidate.displayName,
      slug,
      mode,
      action: 'import',
      reason: candidate.reasons[0] ?? '',
      willCreate: willCreateFor(mode, candidate, options.hubProjectsDir, slug),
      warnings,
    });
  }

  const byMode = { 'in-place': 0, moved: 0, linked: 0, ignore: 0 };
  for (const item of items) {
    if (item.action === 'import') byMode[item.mode as ImportMode] += 1;
  }
  return importPlanSchema.parse({
    generatedAt: new Date().toISOString(),
    hubRoot: options.hubRoot,
    items,
    summary: {
      total: items.length,
      import: items.filter((item) => item.action === 'import').length,
      skip: items.filter((item) => item.action === 'skip').length,
      conflict: items.filter((item) => item.action === 'conflict').length,
      byMode,
    },
  });
}

/** 供 UI/CLI 展示候选与导入目标的映射 */
export function describePlanItem(item: ImportPlanItem): string {
  const prefix = item.action === 'import' ? '导入' : item.action === 'conflict' ? '冲突' : '跳过';
  return `[${prefix}] ${item.displayName} → ${item.slug}（${item.mode}）· ${item.path}`;
}

/** 渲染计划时用：判断项目是否已经在某个项目目录内部 */
export function candidateInside(candidatePath: string, projectPaths: readonly string[]): boolean {
  return projectPaths.some((projectPath) => isSameOrInside(candidatePath, projectPath));
}
