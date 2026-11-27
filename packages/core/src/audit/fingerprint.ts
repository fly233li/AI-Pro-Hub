import fsp from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { sha256Hex } from '../hash.js';
import type { SqliteDatabase } from '../store/sqlite.js';

export const IGNORED_DIRS = new Set([
  '.aihub',
  'node_modules',
  '.git',
  '.venv',
  'venv',
  'dist',
  'build',
  'out',
  'coverage',
  '__pycache__',
  'target',
  '.next',
  'vendor',
  '.idea',
  '.vscode',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

const SCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const RESOLVE_EXTENSIONS = [...SCRIPT_EXTENSIONS, '.json'];

/** 统一换行，避免 Windows checkout 的 CRLF 造成"伪变更" */
export function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

export interface FileFingerprint {
  path: string;
  rawSha: string;
  astSha: string | null;
  size: number;
  module: string;
  /** 仅保留内部相对路径（已解析到项目内文件） */
  imports: string[];
}

export interface ModuleFingerprint {
  path: string;
  moduleSha: string;
  fileCount: number;
}

export interface FingerprintSnapshot {
  rootHash: string;
  files: Record<string, FileFingerprint>;
  modules: Record<string, ModuleFingerprint>;
  totalBytes: number;
}

export interface FingerprintOptions {
  projectDir: string;
  maxFiles?: number;
  maxFileBytes?: number;
  moduleDepth?: number;
}

async function walkFiles(projectDir: string, maxFiles: number): Promise<Array<{ rel: string; size: number }>> {
  const result: Array<{ rel: string; size: number }> = [];
  const walk = async (dir: string): Promise<void> => {
    if (result.length >= maxFiles) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (result.length >= maxFiles) return;
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = await fsp.stat(absolute).catch(() => null);
      if (stat === null) continue;
      result.push({ rel: path.relative(projectDir, absolute).replaceAll('\\', '/'), size: stat.size });
    }
  };
  await walk(projectDir);
  return result.sort((a, b) => a.rel.localeCompare(b.rel));
}

export async function listProjectFiles(projectDir: string, maxFiles = 5000): Promise<Array<{ rel: string; size: number }>> {
  return walkFiles(path.resolve(projectDir), maxFiles);
}

export function modulePathOf(filePath: string, depth = 1): string {
  const parts = filePath.split('/').filter((part) => part.length > 0);
  if (parts.length <= 1) return '(root)';
  return parts.slice(0, Math.max(1, depth)).join('/');
}

function scriptKindOf(filePath: string): ts.ScriptKind | null {
  const extension = path.extname(filePath).toLowerCase();
  switch (extension) {
    case '.ts':
    case '.mts':
    case '.cts':
      return ts.ScriptKind.TS;
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    case '.jsx':
      return ts.ScriptKind.JSX;
    default:
      return null;
  }
}

function canonicalAst(sourceFile: ts.SourceFile): string {
  const parts: string[] = [];
  const visit = (node: ts.Node): void => {
    switch (node.kind) {
      case ts.SyntaxKind.Identifier:
        parts.push(`I:${(node as ts.Identifier).text}`);
        break;
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
        parts.push(`S:${(node as ts.StringLiteral).text}`);
        break;
      case ts.SyntaxKind.NumericLiteral:
        parts.push(`N:${(node as ts.NumericLiteral).text}`);
        break;
      default:
        parts.push(`K:${node.kind}`);
        break;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return parts.join('|');
}

export function extractImportSpecifiers(sourceFile: ts.SourceFile): string[] {
  const specifiers = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const argument = node.arguments[0];
      if (argument !== undefined && ts.isStringLiteral(argument)) {
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
        if (isRequire || node.expression.kind === ts.SyntaxKind.ImportKeyword) specifiers.add(argument.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...specifiers];
}

export interface ParsedSource {
  astSha: string | null;
  imports: string[];
}

/** 解析源码：AST 指纹（忽略注释/空白/格式，保留标识符与字面量）+ import 说明符 */
export function parseSource(filePath: string, content: string): ParsedSource {
  const kind = scriptKindOf(filePath);
  if (kind === null) return { astSha: null, imports: [] };
  try {
    const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);
    return {
      astSha: sha256Hex(canonicalAst(sourceFile)),
      imports: extractImportSpecifiers(sourceFile),
    };
  } catch {
    return { astSha: null, imports: [] };
  }
}

function resolveSpecifier(fromFile: string, specifier: string, known: ReadonlySet<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  const candidates = [base, ...RESOLVE_EXTENSIONS.map((extension) => `${base}${extension}`), ...RESOLVE_EXTENSIONS.map((extension) => `${base}/index${extension}`)];
  for (const candidate of candidates) {
    if (known.has(candidate)) return candidate;
  }
  return null;
}

/** 计算项目三层指纹：文件 raw/AST + 模块 Merkle + 根 Merkle */
export async function fingerprintProject(options: FingerprintOptions): Promise<FingerprintSnapshot> {
  const projectDir = path.resolve(options.projectDir);
  const maxFiles = options.maxFiles ?? 5000;
  const maxFileBytes = options.maxFileBytes ?? 4 * 1024 * 1024;
  const moduleDepth = options.moduleDepth ?? 1;
  const entries = await walkFiles(projectDir, maxFiles);
  const known = new Set(entries.map((entry) => entry.rel));
  const rawFiles: Array<{ rel: string; size: number; content: string | null }> = [];

  for (const entry of entries) {
    let content: string | null = null;
    if (entry.size <= maxFileBytes) content = await fsp.readFile(path.join(projectDir, entry.rel), 'utf8').catch(() => null);
    rawFiles.push({ rel: entry.rel, size: entry.size, content });
  }

  const files: Record<string, FileFingerprint> = {};
  for (const item of rawFiles) {
    const content = item.content;
    const rawSha = content !== null ? sha256Hex(normalizeText(content)) : sha256Hex(`big:${item.rel}:${item.size}`);
    const parsed = content !== null ? parseSource(item.rel, normalizeText(content)) : { astSha: null, imports: [] };
    const imports = parsed.imports
      .map((specifier) => resolveSpecifier(item.rel, specifier, known))
      .filter((resolved): resolved is string => resolved !== null);
    files[item.rel] = {
      path: item.rel,
      rawSha,
      astSha: parsed.astSha,
      size: item.size,
      module: modulePathOf(item.rel, moduleDepth),
      imports,
    };
  }

  const moduleGroups = new Map<string, string[]>();
  for (const file of Object.values(files)) {
    const group = moduleGroups.get(file.module) ?? [];
    group.push(file.path);
    moduleGroups.set(file.module, group);
  }
  const modules: Record<string, ModuleFingerprint> = {};
  for (const [module, moduleFiles] of moduleGroups) {
    const hashes = moduleFiles
      .map((filePath) => `${filePath}:${files[filePath]?.rawSha ?? ''}`)
      .sort()
      .join('\n');
    modules[module] = { path: module, moduleSha: sha256Hex(hashes), fileCount: moduleFiles.length };
  }

  const rootHash = sha256Hex(Object.values(modules).map((module) => `${module.path}:${module.moduleSha}`).sort().join('\n'));
  const totalBytes = Object.values(files).reduce((sum, file) => sum + file.size, 0);
  return { rootHash, files, modules, totalBytes };
}

/* ---------------- SQLite 持久化 ---------------- */

export function saveFingerprints(db: SqliteDatabase, projectId: string, snapshot: FingerprintSnapshot, now = new Date()): void {
  const stamp = now.toISOString();
  db.transaction(() => {
    db.run('DELETE FROM file_fingerprints WHERE project_id = ?', [projectId]);
    db.run('DELETE FROM module_fingerprints WHERE project_id = ?', [projectId]);
    for (const file of Object.values(snapshot.files)) {
      db.run(
        `INSERT INTO file_fingerprints (project_id, path, raw_sha, ast_sha, size, module_path, imports_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [projectId, file.path, file.rawSha, file.astSha, file.size, file.module, JSON.stringify(file.imports), stamp],
      );
    }
    for (const module of Object.values(snapshot.modules)) {
      db.run(
        `INSERT INTO module_fingerprints (project_id, path, module_sha, file_count, updated_at) VALUES (?, ?, ?, ?, ?)`,
        [projectId, module.path, module.moduleSha, module.fileCount, stamp],
      );
    }
  });
}

export function loadFingerprints(db: SqliteDatabase, projectId: string): FingerprintSnapshot | null {
  const moduleRows = db.all<{ path: string; module_sha: string; file_count: number }>(
    'SELECT path, module_sha, file_count FROM module_fingerprints WHERE project_id = ?',
    [projectId],
  );
  if (moduleRows.length === 0) return null;
  const fileRows = db.all<{
    path: string;
    raw_sha: string;
    ast_sha: string | null;
    size: number;
    module_path: string;
    imports_json: string | null;
  }>('SELECT path, raw_sha, ast_sha, size, module_path, imports_json FROM file_fingerprints WHERE project_id = ?', [projectId]);
  const files: Record<string, FileFingerprint> = {};
  for (const row of fileRows) {
    let imports: string[] = [];
    try {
      imports = row.imports_json !== null ? (JSON.parse(row.imports_json) as string[]) : [];
    } catch {
      imports = [];
    }
    files[row.path] = {
      path: row.path,
      rawSha: row.raw_sha,
      astSha: row.ast_sha,
      size: row.size,
      module: row.module_path,
      imports,
    };
  }
  const modules: Record<string, ModuleFingerprint> = {};
  for (const row of moduleRows) modules[row.path] = { path: row.path, moduleSha: row.module_sha, fileCount: row.file_count };
  const rootHash = sha256Hex(Object.values(modules).map((module) => `${module.path}:${module.moduleSha}`).sort().join('\n'));
  return { rootHash, files, modules, totalBytes: Object.values(files).reduce((sum, file) => sum + file.size, 0) };
}
