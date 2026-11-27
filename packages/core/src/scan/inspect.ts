import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { runCommand } from '../process.js';
import { homeDir, IGNORED_DIR_NAMES, isSameOrInside, pathKey, walkFiles } from './utils.js';

/* ---------------- 项目特征 ---------------- */

const STRONG_MARKERS = new Set([
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'CMakeLists.txt',
  'composer.json',
  'Gemfile',
  'pubspec.yaml',
  'Package.swift',
  'mix.exs',
  'deno.json',
  'Makefile',
  'Dockerfile',
]);

const WEAK_MARKERS = new Set([
  'tsconfig.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'uv.lock',
  'poetry.lock',
  'README.md',
  'LICENSE',
  'LICENSE.md',
  '.gitignore',
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  'docker-compose.yml',
  'index.html',
]);

const SCANNABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.cs',
  '.c',
  '.cpp',
  '.cc',
  '.h',
  '.hpp',
  '.rb',
  '.php',
  '.swift',
  '.dart',
  '.vue',
  '.svelte',
  '.html',
  '.css',
  '.scss',
  '.sql',
  '.sh',
  '.ps1',
  '.md',
]);

const SENSITIVE_PATTERNS: Array<{ reason: string; test: (name: string) => boolean }> = [
  { reason: '.env 文件', test: (name) => /^\.env(\..+)?$/i.test(name) },
  { reason: '凭证文件', test: (name) => /^(credentials|secrets?)\.(json|ya?ml|txt)$/i.test(name) },
  { reason: '私钥/证书', test: (name) => /\.(pem|key|pfx|p12|jks)$/i.test(name) },
  { reason: 'SSH 私钥', test: (name) => /^id_(rsa|ed25519|ecdsa)$/i.test(name) },
  { reason: 'npm/yarn 配置（可能含 token）', test: (name) => /^\.(npmrc|yarnrc)(\.yml)?$/i.test(name) },
  { reason: '认证缓存', test: (name) => /^(auth|token)\.json$/i.test(name) },
];

export async function hasProjectMarker(dir: string): Promise<boolean> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    if (STRONG_MARKERS.has(entry.name)) return true;
    if (/\.(sln|csproj|fsproj)$/i.test(entry.name)) return true;
  }
  return false;
}

export async function existsAny(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

/** 从会话 cwd 归一化到项目根：优先 git 根，其次最近的特征目录，否则就是 cwd 本身 */
export async function resolveProjectRoot(cwd: string): Promise<string | null> {
  let current: string;
  try {
    current = path.resolve(cwd);
    const stat = await fsp.stat(current);
    if (!stat.isDirectory()) current = path.dirname(current);
  } catch {
    return null;
  }
  const original = current;
  let markerRoot: string | null = null;
  for (let depth = 0; depth < 8; depth++) {
    if (await existsAny(path.join(current, '.git'))) return current;
    if (markerRoot === null && (await hasProjectMarker(current))) markerRoot = current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return markerRoot ?? original;
}

/* ---------------- 目录体检 ---------------- */

export interface DirectoryInspection {
  fileCount: number;
  sizeBytes: number;
  lastModifiedAt: string | null;
  markers: string[];
  sensitive: string[];
  hasGit: boolean;
  extensions: Record<string, number>;
  topEntries: string[];
  topDirCount: number;
  topFileCount: number;
  truncated: boolean;
}

export async function inspectDirectory(
  dir: string,
  options: { maxFiles?: number; maxMs?: number } = {},
): Promise<DirectoryInspection> {
  const maxFiles = options.maxFiles ?? 4000;
  const maxMs = options.maxMs ?? 350;
  const deadline = Date.now() + maxMs;
  const markers = new Set<string>();
  const sensitive = new Set<string>();
  const extensions: Record<string, number> = {};
  let fileCount = 0;
  let sizeBytes = 0;
  let latestMtime = 0;
  let truncated = false;

  let hasGit = false;
  let topEntries: string[] = [];
  let topDirCount = 0;
  let topFileCount = 0;
  try {
    hasGit = (await fsp.stat(path.join(dir, '.git'))).isDirectory() || (await existsAny(path.join(dir, '.git')));
  } catch {
    hasGit = false;
  }
  try {
    const top = await fsp.readdir(dir, { withFileTypes: true });
    topDirCount = top.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).length;
    topFileCount = top.filter((entry) => entry.isFile()).length;
    topEntries = top.map((entry) => entry.name).slice(0, 40);
  } catch {
    topEntries = [];
  }

  const queue: Array<{ current: string; depth: number }> = [{ current: dir, depth: 0 }];
  while (queue.length > 0) {
    if (fileCount >= maxFiles || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const item = queue.shift() as { current: string; depth: number };
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(item.current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.git') {
        hasGit = true;
        continue;
      }
      const fullPath = path.join(item.current, entry.name);
      if (entry.isDirectory()) {
        if (item.depth < 6 && !IGNORED_DIR_NAMES.has(entry.name)) {
          queue.push({ current: fullPath, depth: item.depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      fileCount++;
      const relative = path.relative(dir, fullPath).replaceAll('\\', '/');
      if (STRONG_MARKERS.has(entry.name) || WEAK_MARKERS.has(entry.name) || /\.(sln|csproj)$/i.test(entry.name)) {
        if (markers.size < 60) markers.add(relative);
      }
      if (/\.(test|spec)\.(ts|tsx|js|jsx|py|go|rs)$/i.test(entry.name) || /_test\.(go|py|rs)$/i.test(entry.name)) {
        markers.add('tests');
      }
      for (const rule of SENSITIVE_PATTERNS) {
        if (rule.test(entry.name)) {
          if (sensitive.size < 10) sensitive.add(`${relative}（${rule.reason}）`);
          break;
        }
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (SCANNABLE_EXTENSIONS.has(ext)) extensions[ext] = (extensions[ext] ?? 0) + 1;
      try {
        const stat = await fsp.stat(fullPath);
        sizeBytes += stat.size;
        if (stat.mtimeMs > latestMtime) latestMtime = stat.mtimeMs;
      } catch {
        // ignore
      }
      if (fileCount >= maxFiles) {
        truncated = true;
        break;
      }
    }
  }

  return {
    fileCount,
    sizeBytes,
    lastModifiedAt: latestMtime > 0 ? new Date(latestMtime).toISOString() : null,
    markers: [...markers].sort(),
    sensitive: [...sensitive],
    hasGit,
    extensions,
    topEntries,
    topDirCount,
    topFileCount,
    truncated,
  };
}

/* ---------------- 语言识别 ---------------- */

const EXT_LANGUAGE: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.rs': 'Rust',
  '.go': 'Go',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.cs': 'C#',
  '.c': 'C',
  '.cpp': 'C++',
  '.cc': 'C++',
  '.h': 'C/C++',
  '.hpp': 'C++',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.swift': 'Swift',
  '.dart': 'Dart',
  '.vue': 'Vue',
  '.svelte': 'Svelte',
  '.html': 'HTML',
  '.css': 'CSS',
  '.scss': 'CSS',
  '.sql': 'SQL',
  '.sh': 'Shell',
  '.ps1': 'PowerShell',
};

export function detectLanguages(inspection: DirectoryInspection): string[] {
  const languages = new Map<string, number>();
  for (const [ext, count] of Object.entries(inspection.extensions)) {
    const language = EXT_LANGUAGE[ext];
    if (!language) continue;
    languages.set(language, (languages.get(language) ?? 0) + count);
  }

  const markerNames = inspection.markers.map((marker) => marker.split('/').pop() ?? marker);
  const strong: string[] = [];
  if (markerNames.includes('package.json')) {
    if (markerNames.includes('tsconfig.json') || (languages.get('TypeScript') ?? 0) > 0) strong.push('TypeScript');
    else strong.push('JavaScript');
  }
  if (markerNames.includes('pyproject.toml') || markerNames.includes('requirements.txt') || markerNames.includes('setup.py')) strong.push('Python');
  if (markerNames.includes('Cargo.toml')) strong.push('Rust');
  if (markerNames.includes('go.mod')) strong.push('Go');
  if (markerNames.includes('pom.xml') || markerNames.some((name) => name.startsWith('build.gradle'))) strong.push('Java');
  if (markerNames.some((name) => /\.(sln|csproj)$/i.test(name))) strong.push('C#');
  if (markerNames.includes('CMakeLists.txt')) strong.push('C/C++');
  if (markerNames.includes('pubspec.yaml')) strong.push('Dart');
  if (markerNames.includes('composer.json')) strong.push('PHP');
  if (markerNames.includes('Gemfile')) strong.push('Ruby');

  const ordered: string[] = [];
  for (const language of strong) if (!ordered.includes(language)) ordered.push(language);
  const byCount = [...languages.entries()].sort((a, b) => b[1] - a[1]).map(([language]) => language);
  for (const language of byCount) if (!ordered.includes(language)) ordered.push(language);
  return ordered.slice(0, 3);
}

/* ---------------- Git ---------------- */

export async function detectGit(dir: string, options: { remote?: boolean } = {}): Promise<{ isGitRepo: boolean; remote: string | null }> {
  const isGitRepo = await existsAny(path.join(dir, '.git'));
  if (!isGitRepo || options.remote === false) return { isGitRepo, remote: null };
  const result = await runCommand('git', ['-C', dir, 'config', '--get', 'remote.origin.url'], { timeoutMs: 3000 });
  if (!result.ok) return { isGitRepo, remote: null };
  const remote = result.stdout.trim();
  if (remote.length === 0) return { isGitRepo, remote: null };
  // 去掉 URL 里的账号密码，避免把凭据写进报告
  return { isGitRepo, remote: remote.replace(/\/\/[^/@]+@/, '//') };
}

/* ---------------- 目录特征扫描（无会话证据的项目兜底） ---------------- */

/** 目录发现时跳过的子目录名：这些通常是产物/备份，不是项目本体 */
const DISCOVERY_SKIP_DIRS = new Set([
  'release',
  'output',
  'outputs',
  'tmp',
  'temp',
  'logs',
  'log',
  'cache',
  'caches',
  'backup',
  'backups',
  'archive',
  'archives',
  'old',
  'bak',
  'dist',
  'build',
  'out',
  'coverage',
  'vendor',
  'docs',
  'doc',
  'images',
  'assets',
  'media',
  'test-results',
  '.tmp',
]);

const DISCOVERY_SKIP_PATTERN = /(^|[-_. ])(backup|bak|archive|snapshot|old|copy|temp|tmp|release|output)([-_. ]|$)/i;

export interface DirectoryScanOptions {
  hubRoot: string;
  maxDirs?: number;
  maxMs?: number;
}

export async function scanDirectories(roots: readonly string[], options: DirectoryScanOptions): Promise<{ dirs: string[]; warnings: string[] }> {
  const hubRoot = options.hubRoot;
  const maxDirs = options.maxDirs ?? 2500;
  const maxMs = options.maxMs ?? 2500;
  const deadline = Date.now() + maxMs;
  const found = new Set<string>();
  const warnings: string[] = [];
  let visited = 0;

  for (const root of roots) {
    if (Date.now() > deadline || visited >= maxDirs) {
      warnings.push('目录扫描达到时间/数量上限，可能漏掉部分项目');
      break;
    }
    let rootStat: fs.Stats;
    try {
      rootStat = await fsp.stat(root);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory()) continue;

    const isDriveRoot = /^[A-Za-z]:\\$/.test(root);
    const maxDepth = isDriveRoot ? 2 : 3;
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

    while (queue.length > 0) {
      if (Date.now() > deadline || visited >= maxDirs) break;
      const item = queue.shift() as { dir: string; depth: number };
      if (item.depth > 0 && isSameOrInside(item.dir, hubRoot)) continue;
      if (item.depth > 0 && IGNORED_DIR_NAMES.has(path.basename(item.dir))) continue;
      visited++;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(item.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      let isProject = false;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (STRONG_MARKERS.has(entry.name) || /\.(sln|csproj)$/i.test(entry.name)) {
          isProject = true;
          break;
        }
      }
      const hasGit = entries.some((entry) => entry.name === '.git');
      const folderName = path.basename(item.dir);
      const isNoiseFolder = DISCOVERY_SKIP_DIRS.has(folderName.toLowerCase()) || DISCOVERY_SKIP_PATTERN.test(folderName);
      const rootIsProject = item.depth === 0 && (isProject || hasGit || (await hasProjectMarker(item.dir)));
      if (!isNoiseFolder && (isProject || hasGit || rootIsProject)) {
        if (item.depth > 0 || !isBaseWorkspaceDir(item.dir)) found.add(path.resolve(item.dir));
        continue;
      }
      if (item.depth >= maxDepth) continue;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (IGNORED_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) continue;
        if (DISCOVERY_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
        if (DISCOVERY_SKIP_PATTERN.test(entry.name)) continue;
        queue.push({ dir: path.join(item.dir, entry.name), depth: item.depth + 1 });
      }
    }
  }
  return { dirs: [...found].map((dir) => path.resolve(dir)), warnings };
}

/** 生成候选的稳定 id（路径哈希，跨扫描不变） */
export function candidatePathKey(target: string): string {
  return pathKey(target);
}

/** 目录里是否有强项目特征（package.json / pyproject / .git 等） */
export function hasStrongMarker(markers: readonly string[]): boolean {
  return markers.some((marker) => {
    const name = marker.split('/').pop() ?? marker;
    if (STRONG_MARKERS.has(name)) return true;
    return /\.(sln|csproj|fsproj)$/i.test(name);
  });
}

/** 数一数直接子目录里有多少是真正的项目（用于识别"工作区容器"） */
export async function countSubProjects(dir: string, limit = 12): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let checked = 0;
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED_DIR_NAMES.has(entry.name)) continue;
    if (checked >= limit) break;
    checked++;
    if (await hasProjectMarker(path.join(dir, entry.name))) count++;
  }
  return count;
}

/** 用户主目录/桌面/文档/盘符根这类"容器基座"，本身不该被登记为项目 */
export function isBaseWorkspaceDir(target: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const home = homeDir(env);
  const bases = [
    home,
    path.join(home, 'Desktop'),
    path.join(home, 'Documents'),
    path.join(home, 'Downloads'),
    path.join(home, 'AppData'),
  ];
  const key = pathKey(target);
  if (bases.some((base) => pathKey(base) === key)) return true;
  return /^[a-z]:[\\/]?$/i.test(target.trim());
}