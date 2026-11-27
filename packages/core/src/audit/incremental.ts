import path from 'node:path';
import { fingerprintProject, loadFingerprints, saveFingerprints, type FingerprintSnapshot } from './fingerprint.js';
import type { SqliteDatabase } from '../store/sqlite.js';

export type AuditModuleReason = 'changed' | 'dependent' | 'new' | 'cached' | 'deleted';

export interface AuditModuleDecision {
  module: string;
  reason: AuditModuleReason;
  estimatedTokens: number;
  changedFiles: string[];
}

export interface AuditClosureEdge {
  module: string;
  via: string[];
  depth: number;
}

export interface IncrementalAuditPlan {
  schema: 1;
  generatedAt: string;
  projectDir: string;
  rootHash: string;
  previousRootHash: string | null;
  fileCount: number;
  changedFiles: string[];
  addedFiles: string[];
  deletedFiles: string[];
  decisions: AuditModuleDecision[];
  auditedModules: string[];
  skippedModules: string[];
  closure: AuditClosureEdge[];
  cacheHitRate: number;
  estimatedFullTokens: number;
  estimatedIncrementalTokens: number;
  savedPercent: number;
  persisted: boolean;
}

export interface PlanOptions {
  projectDir: string;
  db?: SqliteDatabase;
  projectId?: string;
  closureDepth?: number;
  moduleDepth?: number;
  maxFiles?: number;
  persist?: boolean;
  now?: Date;
}

function moduleTokens(snapshot: FingerprintSnapshot, module: string): number {
  let bytes = 0;
  for (const file of Object.values(snapshot.files)) {
    if (file.module === module) bytes += file.size;
  }
  return Math.max(40, Math.ceil(bytes / 4));
}

function allModuleTokens(snapshot: FingerprintSnapshot): Record<string, number> {
  const tokens: Record<string, number> = {};
  for (const module of Object.keys(snapshot.modules)) tokens[module] = moduleTokens(snapshot, module);
  return tokens;
}

function buildReverseGraph(imports: Record<string, string[]>): Map<string, string[]> {
  const reverse = new Map<string, string[]>();
  for (const [file, targets] of Object.entries(imports)) {
    for (const target of targets) {
      const importers = reverse.get(target) ?? [];
      importers.push(file);
      reverse.set(target, importers);
    }
  }
  return reverse;
}

/**
 * 增量审计计划：三层指纹对比 → 变更文件/模块 → import 反向依赖闭包 → token 预算。
 * 只读检查项目 + 可选写入指纹缓存；不调用 LLM。
 */
export async function planIncrementalAudit(options: PlanOptions): Promise<IncrementalAuditPlan> {
  const projectDir = path.resolve(options.projectDir);
  const now = options.now ?? new Date();
  const snapshot = await fingerprintProject({
    projectDir,
    ...(options.moduleDepth !== undefined ? { moduleDepth: options.moduleDepth } : {}),
    ...(options.maxFiles !== undefined ? { maxFiles: options.maxFiles } : {}),
  });
  const previous =
    options.db !== undefined && options.projectId !== undefined ? loadFingerprints(options.db, options.projectId) : null;

  const changedFiles: string[] = [];
  const addedFiles: string[] = [];
  for (const [filePath, file] of Object.entries(snapshot.files)) {
    const before = previous?.files[filePath];
    if (before === undefined) addedFiles.push(filePath);
    else if (before.rawSha !== file.rawSha || before.astSha !== file.astSha) changedFiles.push(filePath);
  }
  const deletedFiles = previous === null ? [] : Object.keys(previous.files).filter((filePath) => snapshot.files[filePath] === undefined);

  const moduleTokensMap = allModuleTokens(snapshot);
  const estimatedFullTokens = Object.values(moduleTokensMap).reduce((sum, tokens) => sum + tokens, 0) + 150;
  const decisions: AuditModuleDecision[] = [];
  let closure: AuditClosureEdge[] = [];
  let auditedModules: string[] = [];
  let skippedModules: string[] = [];

  if (previous === null || Object.keys(previous.modules).length === 0) {
    for (const module of Object.keys(snapshot.modules)) {
      decisions.push({ module, reason: 'new', estimatedTokens: moduleTokensMap[module] ?? 0, changedFiles: [] });
    }
    auditedModules = Object.keys(snapshot.modules);
    const incremental = estimatedFullTokens;
    if (options.db !== undefined && options.projectId !== undefined && options.persist !== false) {
      saveFingerprints(options.db, options.projectId, snapshot, now);
    }
    return {
      schema: 1,
      generatedAt: now.toISOString(),
      projectDir,
      rootHash: snapshot.rootHash,
      previousRootHash: null,
      fileCount: Object.keys(snapshot.files).length,
      changedFiles,
      addedFiles,
      deletedFiles,
      decisions,
      auditedModules,
      skippedModules,
      closure: [],
      cacheHitRate: 0,
      estimatedFullTokens,
      estimatedIncrementalTokens: incremental,
      savedPercent: 0,
      persisted: options.db !== undefined && options.projectId !== undefined && options.persist !== false,
    };
  }

  const changedModuleSet = new Set<string>();
  for (const filePath of [...changedFiles, ...addedFiles]) {
    const file = snapshot.files[filePath];
    if (file !== undefined) changedModuleSet.add(file.module);
  }
  for (const filePath of deletedFiles) {
    const before = previous.files[filePath];
    if (before !== undefined) changedModuleSet.add(before.module);
  }

  // import 反向图（用当前快照的解析结果；未变文件 import 已随快照解析）
  const imports: Record<string, string[]> = {};
  for (const [filePath, file] of Object.entries(snapshot.files)) imports[filePath] = file.imports;
  const reverse = buildReverseGraph(imports);
  const closureDepth = options.closureDepth ?? 1;
  const closureModules = new Map<string, AuditClosureEdge>();
  const queue: Array<{ file: string; depth: number; via: string[] }> = [
    ...[...changedFiles, ...addedFiles].map((file) => ({ file, depth: 0, via: [file] })),
  ];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    if (visited.has(current.file)) continue;
    visited.add(current.file);
    for (const importer of reverse.get(current.file) ?? []) {
      const importerFile = snapshot.files[importer];
      if (importerFile === undefined) continue;
      const module = importerFile.module;
      if (!changedModuleSet.has(module)) {
        const existing = closureModules.get(module);
        const edge: AuditClosureEdge = existing ?? { module, via: [], depth: current.depth + 1 };
        edge.via = [...new Set([...edge.via, importer])];
        edge.depth = Math.min(edge.depth, current.depth + 1);
        closureModules.set(module, edge);
      }
      if (current.depth + 1 < closureDepth) queue.push({ file: importer, depth: current.depth + 1, via: [...current.via, importer] });
    }
  }
  closure = [...closureModules.values()];

  const auditedSet = new Set<string>([...changedModuleSet, ...closureModules.keys()]);
  for (const module of Object.keys(snapshot.modules)) {
    const estimatedTokens = moduleTokensMap[module] ?? 0;
    if (changedModuleSet.has(module)) {
      const files = [...changedFiles, ...addedFiles].filter((file) => snapshot.files[file]?.module === module);
      decisions.push({ module, reason: 'changed', estimatedTokens, changedFiles: files });
    } else if (closureModules.has(module)) {
      const edge = closureModules.get(module) as AuditClosureEdge;
      decisions.push({ module, reason: 'dependent', estimatedTokens, changedFiles: edge.via });
    } else {
      decisions.push({ module, reason: 'cached', estimatedTokens, changedFiles: [] });
    }
  }
  auditedModules = [...auditedSet].filter((module) => snapshot.modules[module] !== undefined).sort();
  skippedModules = Object.keys(snapshot.modules)
    .filter((module) => !auditedSet.has(module))
    .sort();

  const estimatedIncrementalTokens = auditedModules.reduce((sum, module) => sum + (moduleTokensMap[module] ?? 0), 0) + 150;
  const savedPercent = estimatedFullTokens > 0 ? Math.max(0, (1 - estimatedIncrementalTokens / estimatedFullTokens) * 100) : 0;
  const persisted = options.db !== undefined && options.projectId !== undefined && options.persist !== false;
  if (persisted && options.db !== undefined && options.projectId !== undefined) {
    saveFingerprints(options.db, options.projectId, snapshot, now);
  }

  return {
    schema: 1,
    generatedAt: now.toISOString(),
    projectDir,
    rootHash: snapshot.rootHash,
    previousRootHash: previous.rootHash,
    fileCount: Object.keys(snapshot.files).length,
    changedFiles,
    addedFiles,
    deletedFiles,
    decisions,
    auditedModules,
    skippedModules,
    closure,
    cacheHitRate: Object.keys(snapshot.modules).length > 0 ? skippedModules.length / Object.keys(snapshot.modules).length : 0,
    estimatedFullTokens,
    estimatedIncrementalTokens,
    savedPercent,
    persisted,
  };
}

/** 人类可读的审计计划说明（CLI --explain / MCP 返回） */
export function explainAuditPlan(plan: IncrementalAuditPlan): string {
  const lines = [
    '# 增量审计计划',
    '',
    `- 根指纹：\`${plan.rootHash.slice(0, 16)}…\`${plan.previousRootHash !== null ? `（上次 ${plan.previousRootHash.slice(0, 16)}…）` : '（首次）'}`,
    `- 文件：${plan.fileCount} · 变更 ${plan.changedFiles.length} · 新增 ${plan.addedFiles.length} · 删除 ${plan.deletedFiles.length}`,
    `- 模块：需审计 ${plan.auditedModules.length} / 跳过 ${plan.skippedModules.length}（缓存命中 ${(plan.cacheHitRate * 100).toFixed(1)}%）`,
    `- token 估算：全量 ${plan.estimatedFullTokens} → 增量 ${plan.estimatedIncrementalTokens}（省 ${plan.savedPercent.toFixed(1)}%）`,
    '',
  ];
  if (plan.changedFiles.length > 0) {
    lines.push('## 变更文件', '');
    for (const file of plan.changedFiles.slice(0, 30)) lines.push(`- ${file}`);
    lines.push('');
  }
  if (plan.addedFiles.length > 0) {
    lines.push('## 新增文件', '');
    for (const file of plan.addedFiles.slice(0, 20)) lines.push(`- ${file}`);
    lines.push('');
  }
  lines.push('## 模块决策', '', '| 模块 | 原因 | 估算 tokens | 依据 |', '|---|---|---|---|');
  const reasonLabels: Record<AuditModuleReason, string> = {
    changed: '变更',
    dependent: '依赖方（闭包）',
    new: '首次全量',
    cached: '跳过（缓存）',
    deleted: '仅删除',
  };
  for (const decision of [...plan.decisions].sort((a, b) => a.module.localeCompare(b.module))) {
    lines.push(`| \`${decision.module}\` | ${reasonLabels[decision.reason]} | ${decision.estimatedTokens} | ${decision.changedFiles.slice(0, 3).join('、') || '—'} |`);
  }
  lines.push('');
  if (plan.closure.length > 0) {
    lines.push('## 依赖闭包', '');
    for (const edge of plan.closure) lines.push(`- \`${edge.module}\` ← ${edge.via.slice(0, 5).join('、')}`);
    lines.push('');
  }
  lines.push(`> 说明：只对"变更 + 依赖方"模块做 L1 审计；未变模块用指纹缓存跳过，确定性 L0/规则仍可全量复检。`);
  return lines.join('\n');
}
