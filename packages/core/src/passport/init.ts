import fsp from 'node:fs/promises';
import path from 'node:path';
import { type PassportVerifyReport } from '@aihub/shared';
import { runL0Baseline, type L0Baseline } from '../audit/l0.js';
import { saveBaselineToDb } from '../audit/store.js';
import { ensureDir, isDirectory, readJsonFile, writeJsonAtomic } from '../fs-utils.js';
import { runCommand } from '../process.js';
import { detectLanguages, inspectDirectory } from '../scan/inspect.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import { renderContextTemplates, renderPassport, summarizeTopLevel, type GitInfo, type ModuleRow } from './render.js';
import {
  appendLog,
  listLogEntries,
  passportPaths,
  readPassportState,
  writeLogIndex,
  writePassportState,
  type PassportState,
} from './state.js';
import { verifyPassport } from './verify.js';

export interface InitPassportOptions {
  projectDir: string;
  slug: string;
  displayName: string;
  agents: string[];
  createdAt?: string;
  db?: SqliteDatabase;
  projectId?: string;
  now?: Date;
}

export interface InitPassportResult {
  created: boolean;
  state: PassportState;
  baseline: L0Baseline;
  verify: PassportVerifyReport;
  passportPath: string;
}

export async function detectGitInfo(dir: string): Promise<GitInfo> {
  const isGit = await isDirectory(path.join(dir, '.git'));
  if (!isGit) {
    return { isGitRepo: false, branch: null, head: null, lastCommitAt: null, remote: null };
  }
  const branchResult = await runCommand('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 4000 });
  const headResult = await runCommand('git', ['-C', dir, 'rev-parse', 'HEAD'], { timeoutMs: 4000 });
  const dateResult = await runCommand('git', ['-C', dir, 'log', '-1', '--format=%cI'], { timeoutMs: 4000 });
  const remoteResult = await runCommand('git', ['-C', dir, 'config', '--get', 'remote.origin.url'], { timeoutMs: 4000 });
  return {
    isGitRepo: true,
    branch: branchResult.ok ? branchResult.stdout.trim() || null : null,
    head: headResult.ok ? headResult.stdout.trim() || null : null,
    lastCommitAt: dateResult.ok ? dateResult.stdout.trim() || null : null,
    remote: remoteResult.ok ? remoteResult.stdout.trim().replace(/\/\/[^/@]+@/, '//') || null : null,
  };
}

const SCRIPT_COMMANDS = ['dev', 'start', 'build', 'test', 'lint', 'typecheck', 'format'] as const;

export async function detectCommands(projectDir: string, topEntries: readonly string[]): Promise<Record<string, string>> {
  const top = new Set(topEntries);
  const commands: Record<string, string> = {};

  if (top.has('package.json')) {
    const pkg = await readJsonFile<{ scripts?: Record<string, string> }>(path.join(projectDir, 'package.json'));
    const scripts = pkg?.scripts ?? {};
    const packageManager = top.has('pnpm-lock.yaml')
      ? 'pnpm'
      : top.has('yarn.lock')
        ? 'yarn'
        : top.has('bun.lockb')
          ? 'bun'
          : 'npm';
    commands.install = packageManager === 'npm' ? 'npm install' : `${packageManager} install`;
    for (const name of SCRIPT_COMMANDS) {
      if (typeof scripts[name] === 'string') commands[name] = packageManager === 'npm' ? `npm run ${name}` : `${packageManager} run ${name}`;
    }
  }

  const hasPython = top.has('pyproject.toml') || top.has('requirements.txt') || top.has('setup.py');
  if (hasPython) {
    if (top.has('uv.lock')) commands.install = 'uv sync';
    else if (top.has('requirements.txt')) commands.install = 'pip install -r requirements.txt';
    commands.test = commands.test ?? 'pytest -q';
    let pyproject = '';
    try {
      pyproject = await fsp.readFile(path.join(projectDir, 'pyproject.toml'), 'utf8');
    } catch {
      pyproject = '';
    }
    if (/\[tool\.ruff/.test(pyproject) || top.has('ruff.toml') || top.has('.ruff.toml')) commands.lint = commands.lint ?? 'ruff check .';
  }

  if (top.has('Cargo.toml')) {
    commands.build = commands.build ?? 'cargo build';
    commands.test = commands.test ?? 'cargo test';
    commands.lint = commands.lint ?? 'cargo clippy';
  }
  if (top.has('go.mod')) {
    commands.build = commands.build ?? 'go build ./...';
    commands.test = commands.test ?? 'go test ./...';
  }
  if (top.has('Makefile') && Object.keys(commands).length === 0) {
    commands.build = 'make';
  }
  return commands;
}

function buildModules(topDirs: Array<{ path: string; files: number; note: string }>): ModuleRow[] {
  return topDirs.map((dir) => ({ path: dir.path, responsibility: dir.note, files: dir.files, status: '—' }));
}

/** 首次导入：建立 .aihub/ 信息层（不改项目自身文件），渲染护照并跑 L0 基线 */
export async function initProjectPassport(options: InitPassportOptions): Promise<InitPassportResult> {
  const projectDir = path.resolve(options.projectDir);
  if (!(await isDirectory(projectDir))) {
    throw new Error(`项目目录不存在：${projectDir}`);
  }
  const paths = passportPaths(projectDir);
  const now = options.now ?? new Date();
  const existingState = await readPassportState(projectDir);
  if (existingState !== null) {
    const baselineFile = await readJsonFile<L0Baseline>(paths.baselineFile);
    const verify = await verifyPassport(projectDir, { slug: options.slug });
    return {
      created: false,
      state: existingState,
      baseline:
        baselineFile ??
        (await runL0Baseline(projectDir, { slug: options.slug, tree: existingState.repo.head, now })),
      verify,
      passportPath: paths.passportFile,
    };
  }

  const inspection = await inspectDirectory(projectDir, { maxFiles: 5000, maxMs: 800 });
  const topEntries = (await fsp.readdir(projectDir).catch(() => [] as string[]))
    .filter((name) => !['node_modules', '.git', '.aihub', 'dist', 'build', 'out', '.venv', 'venv', '.next', 'target'].includes(name))
    .sort();
  const languages = detectLanguages(inspection);
  const git = await detectGitInfo(projectDir);
  const commands = await detectCommands(projectDir, topEntries);
  const topDirs = await summarizeTopLevel(projectDir, topEntries);
  const modules = buildModules(topDirs);
  const createdAt = options.createdAt ?? now.toISOString();

  const state: PassportState = {
    schema: 1,
    project: {
      slug: options.slug,
      displayName: options.displayName,
      path: projectDir,
      createdAt,
      source: 'import',
      agents: options.agents,
    },
    repo: {
      isGitRepo: git.isGitRepo,
      defaultBranch: 'main',
      devBranch: 'dev',
      branch: git.branch,
      remote: git.remote,
      head: git.head,
      lastCommitAt: git.lastCommitAt,
    },
    rev: 1,
    passport: { path: '.aihub/PROJECT.md', bodySha: '', renderedAt: now.toISOString(), lines: 0, tokens: 0 },
    modules: { count: modules.length, generatedAt: now.toISOString(), analyzer: 'm2-dirwalk' },
    commands,
    audit: {
      lastRunId: null,
      lastAt: null,
      mode: null,
      findings: 0,
      openBySeverity: { P0: 0, P1: 0, P2: 0, P3: 0 },
    },
    log: { seq: 0, lastHash: null },
    migrations: { applied: ['m2-init'] },
  };

  // 1) 目录骨架 + 可写模板（存在则不覆盖）
  for (const dir of [paths.aihubDir, paths.contextDir, paths.logDir, paths.auditDir, path.dirname(paths.boardFile), path.dirname(paths.tasksFile)]) {
    await ensureDir(dir);
  }
  for (const [relativePath, content] of Object.entries(renderContextTemplates({ displayName: options.displayName, slug: options.slug, languages }))) {
    const target = path.join(paths.aihubDir, relativePath);
    await ensureDir(path.dirname(target));
    try {
      await fsp.access(target);
    } catch {
      await fsp.writeFile(target, content, 'utf8');
    }
  }
  const templates = renderContextTemplates({ displayName: options.displayName, slug: options.slug, languages });
  await fsp.writeFile(paths.ignoreFile, templates['.aihubignore'] as string, 'utf8');
  await fsp.writeFile(path.join(paths.aihubDir, '.gitattributes'), '* -text\n', 'utf8');
  await fsp.writeFile(
    path.join(paths.aihubDir, '.gitignore'),
    ['# aihub 运行时文件（不入库）', 'session.json', 'locks.json', 'sessions/', 'backups/', '_cache/', ''].join('\n'),
    'utf8',
  );

  // 2) L0 基线（在渲染前先跑，报告里会引用）
  const baseline = await runL0Baseline(projectDir, { slug: options.slug, tree: git.head, now });

  // 3) 渲染护照
  const rendered = renderPassport({
    state,
    displayName: options.displayName,
    slug: options.slug,
    projectPath: projectDir,
    createdAt,
    agents: options.agents,
    languages,
    markers: inspection.markers,
    sensitive: inspection.sensitive,
    fileCount: inspection.fileCount,
    sizeBytes: inspection.sizeBytes,
    git,
    commands,
    modules,
    topDirs,
    topEntries,
    audit: baseline,
    logs: [],
    board: {
      claims: [],
      next: ['复核 L0 基线中的 P1 问题并分派', '补充目标与非目标（context/architecture.md）'],
      blocked: [],
      confirm: [],
    },
  });
  await fsp.writeFile(paths.passportFile, rendered.markdown, 'utf8');

  // 4) 第一篇日志（导入事件）
  const log = await appendLog(projectDir, {
    slug: options.slug,
    type: 'dev',
    agent: 'aihub',
    intent: '首次导入：建立护照与 L0 基线',
    status: 'done',
    startedAt: now.toISOString(),
    endedAt: now.toISOString(),
    body: [
      '## 意图',
      '把项目接入 AI-Pro Hub：建立 `.aihub/` 信息层、渲染 PROJECT.md、跑首轮 L0 基线。',
      '',
      '## 变更摘要',
      '| 文件 | 动作 | 说明 |',
      '|---|---|---|',
      '| `.aihub/PROJECT.md` | 新建 | 项目护照（人机共读） |',
      '| `.aihub/state.json` | 新建 | 机器真相（rev=1） |',
      '| `.aihub/log/0001-*.md` | 新建 | 本日志 |',
      '| `.aihub/audit/baseline.json` | 新建 | L0 基线 |',
      '',
      '## 验证结果',
      `| 命令 | 结果 |`,
      '|---|---|',
      `| L0 基线 | ${baseline.summary.total} 条发现（P0 ${baseline.summary.P0} / P1 ${baseline.summary.P1} / P2 ${baseline.summary.P2} / P3 ${baseline.summary.P3}） |`,
      '',
      '## 未完成 / 风险 / 下一步',
      `- 风险：${baseline.summary.P0 > 0 ? '存在 P0 问题，开工前先处理' : '无 P0 阻断项'}`,
      '- 下一步：补齐目标/非目标，然后开始第一个开发会话（M3）。',
      '',
      '## 给下一个智能体的提示',
      '- 先读 `.aihub/PROJECT.md`，确认 `rev` 后再动手；不要手改生成物。',
    ].join('\n'),
  });

  // 5) 索引 + 基线落盘
  await writeLogIndex(projectDir);
  await fsp.writeFile(paths.baselineFile, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');

  // 6) 回填 state
  const finalState: PassportState = {
    ...state,
    passport: {
      path: paths.passportFile.replace(projectDir, '').replace(/^[\\/]/, '').replaceAll('\\', '/'),
      bodySha: rendered.bodySha,
      renderedAt: now.toISOString(),
      lines: rendered.lines,
      tokens: rendered.tokens,
    },
    audit: {
      lastRunId: baseline.runId,
      lastAt: baseline.generatedAt,
      mode: 'L0',
      findings: baseline.summary.total,
      openBySeverity: {
        P0: baseline.summary.P0,
        P1: baseline.summary.P1,
        P2: baseline.summary.P2,
        P3: baseline.summary.P3,
      },
    },
    log: { seq: log.entry.id, lastHash: log.entry.sha },
  };
  await writePassportState(projectDir, finalState);

  if (options.db && options.projectId) {
    saveBaselineToDb(options.db, options.projectId, baseline);
  }

  const verify = await verifyPassport(projectDir, { slug: options.slug });
  return { created: true, state: finalState, baseline, verify, passportPath: paths.passportFile };
}

/** 从 BOARD.md 读取看板摘要，供重渲染时嵌入护照第 8 节 */
async function readBoardSummary(projectDir: string): Promise<{
  claims: string[];
  next: string[];
  blocked: string[];
  confirm: string[];
}> {
  const text = await fsp.readFile(passportPaths(projectDir).boardFile, 'utf8').catch(() => '');
  const lines = text.split(/\r?\n/);
  const section = (heading: string): string[] => {
    const start = lines.findIndex((line) => line.trim() === heading);
    if (start < 0) return [];
    const result: string[] = [];
    for (let index = start + 1; index < lines.length; index++) {
      const line = lines[index] as string;
      if (line.startsWith('## ')) break;
      result.push(line);
    }
    return result;
  };
  const claims = section('## 当前认领')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|') && !/^\|[\s|:-]+\|$/.test(line) && !line.includes('作用域'))
    .map((line) => {
      const cells = line.split('|').map((cell) => cell.trim());
      return cells[1] && cells[1] !== '—' && cells[1] !== '无' ? cells[1] : '';
    })
    .filter((cell) => cell.length > 0)
    .slice(0, 6);
  const listOf = (heading: string): string[] =>
    section(heading)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('-'))
      .map((line) => line.replace(/^-\s*(\[[ x]\]\s*)?/, '').trim())
      .filter((line) => line.length > 0 && line !== '无' && line !== '待补充：下一轮目标')
      .slice(0, 8);
  return {
    claims,
    next: listOf('## 下一步（按优先级）'),
    blocked: listOf('## 阻塞'),
    confirm: listOf('## 待确认（需人拍板）'),
  };
}

/** 仅重新渲染 PROJECT.md（读取现有 state/日志/看板，rev+1，不重跑基线） */
export async function renderProjectPassport(projectDir: string): Promise<{ lines: number; tokens: number; bodySha: string }> {
  const state = await readPassportState(projectDir);
  if (state === null) throw new Error(`尚未建立护照：${projectDir}`);
  const nextState: PassportState = { ...state, rev: state.rev + 1 };
  const paths = passportPaths(projectDir);
  const inspection = await inspectDirectory(projectDir, { maxFiles: 5000, maxMs: 800 });
  const topEntries = (await fsp.readdir(projectDir).catch(() => [] as string[]))
    .filter((name) => !['node_modules', '.git', '.aihub', 'dist', 'build', 'out', '.venv', 'venv', '.next', 'target'].includes(name))
    .sort();
  const topDirs = await summarizeTopLevel(projectDir, topEntries);
  const baseline = await readJsonFile<L0Baseline>(paths.baselineFile);
  if (baseline === null) throw new Error('缺少 L0 基线，无法渲染');
  const git = await detectGitInfo(projectDir);
  const logs = await listLogEntries(projectDir);
  const board = await readBoardSummary(projectDir);
  const rendered = renderPassport({
    state: nextState,
    displayName: state.project.displayName,
    slug: state.project.slug,
    projectPath: path.resolve(projectDir),
    createdAt: state.project.createdAt,
    agents: state.project.agents,
    languages: detectLanguages(inspection),
    markers: inspection.markers,
    sensitive: inspection.sensitive,
    fileCount: inspection.fileCount,
    sizeBytes: inspection.sizeBytes,
    git,
    commands: state.commands,
    modules: buildModules(topDirs),
    topDirs,
    topEntries,
    audit: baseline,
    logs,
    board,
  });
  await fsp.writeFile(paths.passportFile, rendered.markdown, 'utf8');
  await writeJsonAtomic(paths.stateFile, {
    ...nextState,
    passport: {
      path: '.aihub/PROJECT.md',
      bodySha: rendered.bodySha,
      renderedAt: new Date().toISOString(),
      lines: rendered.lines,
      tokens: rendered.tokens,
    },
  });
  return { lines: rendered.lines, tokens: rendered.tokens, bodySha: rendered.bodySha };
}
