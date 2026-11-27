import fsp from 'node:fs/promises';
import path from 'node:path';
import { HubError } from '../errors.js';
import { readJsonFile } from '../fs-utils.js';
import { sha256Hex } from '../hash.js';
import { guessResponsibility } from '../passport/render.js';
import { estimateTokens, listLogEntries, passportPaths, readPassportState, type LogEntry, type PassportState } from '../passport/state.js';
import type { L0Baseline } from '../audit/l0.js';
import { gitChangedFiles } from '../session/git.js';

export type ContextLevel = 0 | 1 | 2 | 3;

export interface ContextOptions {
  projectDir: string;
  level?: ContextLevel;
  /** token 预算（估算），默认 L0=600 / L1=2600 / L2=6000 / L3=12000 */
  budget?: number;
  task?: string;
  now?: Date;
}

export interface ContextSection {
  id: string;
  title: string;
  body: string;
  priority: number;
  tokens: number;
}

export interface ContextPack {
  markdown: string;
  tokens: number;
  budget: number;
  level: ContextLevel;
  hash: string;
  included: string[];
  omitted: string[];
  project: { slug: string; displayName: string; rev: number };
}

const DEFAULT_BUDGETS: Record<ContextLevel, number> = { 0: 600, 1: 2600, 2: 6000, 3: 12000 };

const RED_LINES = [
  '手改生成物：PROJECT.md / state.json / log/INDEX.md / audit/baseline.json',
  '改写既有日志（日志只追加，一会话一文件）',
  '提交 .env、密钥、凭据、构建产物、node_modules',
  '改动 .aihub/ 以外的项目文件前，先用 aihub session begin 拿租约',
];

function keywordsOf(task: string | undefined): string[] {
  if (!task) return [];
  return [...new Set(task.toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/).filter((word) => word.length >= 2))].slice(0, 12);
}

async function topDirs(projectDir: string): Promise<string[]> {
  const ignored = new Set(['node_modules', '.git', '.aihub', 'dist', 'build', 'out', '.venv', 'venv', 'target', '.next']);
  try {
    const entries = await fsp.readdir(projectDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !ignored.has(entry.name) && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function boardExcerpt(text: string, maxChars = 1600): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n…（看板已截断，完整内容见 .aihub/handoff/BOARD.md）`;
}

function readLogLines(logs: LogEntry[]): string {
  return logs
    .slice(-3)
    .reverse()
    .map((log) => `- #${log.id} ${log.startedAt?.slice(0, 16).replace('T', ' ') ?? ''} · ${log.agent} · ${log.type} · ${log.intent}（${log.status}）`)
    .join('\n');
}

function findingLines(baseline: L0Baseline | null, full: boolean): string {
  if (baseline === null || baseline.findings.length === 0) return 'L0 基线未记录问题。';
  const order = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
  const sorted = [...baseline.findings].sort((a, b) => order[a.severity] - order[b.severity]);
  const limit = full ? 12 : 8;
  return sorted
    .slice(0, limit)
    .map((finding) => `- [${finding.severity}] \`${finding.ruleId}\` ${finding.message}${finding.file ? `（${finding.file}）` : ''}`)
    .join('\n');
}

/**
 * 上下文编译器 v1：按等级 + 预算裁剪出"本次开发最小必要信息"。
 * 排序 = 固定优先级 + 任务关键词/变更文件相关性；预算内装箱，超出的章节记录在 omitted。
 */
export async function buildContextPack(options: ContextOptions): Promise<ContextPack> {
  const projectDir = path.resolve(options.projectDir);
  const state = await readPassportState(projectDir);
  if (state === null) {
    throw new HubError('E_ENV', `该项目尚未建立护照：${projectDir}`, { hint: '先运行 aihub import（M2 扫描导入）' });
  }
  const level = options.level ?? 1;
  const budget = options.budget ?? DEFAULT_BUDGETS[level];
  const paths = passportPaths(projectDir);
  const task = options.task?.trim() ?? '';
  const keywords = keywordsOf(task);

  const baseline = await readJsonFile<L0Baseline>(paths.baselineFile);
  const boardText = await fsp.readFile(paths.boardFile, 'utf8').catch(() => '');
  const logs = await listLogEntries(projectDir);
  const changed = await gitChangedFiles(projectDir).catch(() => [] as string[]);
  const dirs = await topDirs(projectDir);
  const scoredDirs = dirs
    .map((dir) => {
      const lower = dir.toLowerCase();
      let score = 0;
      for (const keyword of keywords) if (lower.includes(keyword)) score += 3;
      for (const file of changed) if (file.toLowerCase().startsWith(`${lower}/`)) score += 2;
      return { dir, score };
    })
    .sort((a, b) => b.score - a.score || a.dir.localeCompare(b.dir));

  const conventions = await fsp.readFile(path.join(paths.contextDir, 'conventions.md'), 'utf8').catch(() => '');
  const architecture = await fsp.readFile(path.join(paths.contextDir, 'architecture.md'), 'utf8').catch(() => '');
  const contracts = await fsp.readFile(path.join(paths.contextDir, 'contracts.md'), 'utf8').catch(() => '');

  const sections: ContextSection[] = [];
  const push = (id: string, title: string, body: string, priority: number): void => {
    const trimmed = body.trim();
    if (trimmed.length === 0) return;
    sections.push({ id, title, body: trimmed, priority, tokens: estimateTokens(trimmed) + 8 });
  };

  push(
    'identity',
    '身份与坐标',
    [
      `- 项目：${state.project.displayName}（slug=${state.project.slug}）`,
      `- 路径：${projectDir}`,
      `- 护照 rev：${state.rev} · 分支：${state.repo.branch ?? '—'} · HEAD：${state.repo.head?.slice(0, 8) ?? '—'}`,
      `- 仓库：${state.repo.remote ?? '尚未绑定 GitHub（M4）'}`,
      `- 最近审计：${state.audit.lastRunId ?? '—'} · 未决 P0×${state.audit.openBySeverity.P0} P1×${state.audit.openBySeverity.P1} P2×${state.audit.openBySeverity.P2}`,
    ].join('\n'),
    100,
  );

  const commandLines = Object.entries(state.commands).map(([key, command]) => `- ${key}: \`${command}\``);
  push('commands', '验证命令（结束前必须跑）', commandLines.join('\n') || '- （未登记任何命令）', 98);

  push('redlines', '红线', RED_LINES.map((line) => `- ${line}`).join('\n'), 96);

  if (boardText.trim().length > 0) push('board', '交接看板', boardExcerpt(boardText), 90);

  push('audit', 'L0 未决发现', findingLines(baseline, level >= 2), 85);

  if (changed.length > 0) {
    push('changes', '当前未提交变更', changed.slice(0, 40).map((file) => `- ${file}`).join('\n'), 88);
  }

  if (logs.length > 0) push('logs', '最近会话', readLogLines(logs), 80);

  const moduleLines = scoredDirs.slice(0, 24).map(({ dir }) => `- \`${dir}/\` · ${guessResponsibility(dir)}`);
  push('modules', '模块地图（目录级）', moduleLines.join('\n') || '- （暂未识别）', 70);

  if (level >= 1) {
    push(
      'taskFocus',
      '任务相关目录',
      scoredDirs
        .filter((entry) => entry.score > 0)
        .slice(0, 8)
        .map(({ dir, score }) => `- \`${dir}/\`（相关度 ${score}）`)
        .join('\n') || '（未从任务描述中识别出相关目录）',
      86,
    );
    const conventionsBody = conventions.replace(/^#.*$/gm, '').trim().slice(0, 1200);
    push('conventions', '项目约定（节选）', conventionsBody, 60);
  }

  if (level >= 2) {
    push('contracts', '契约（节选）', contracts.replace(/^#.*$/gm, '').trim().slice(0, 1500), 50);
    push('architecture', '架构说明（节选）', architecture.replace(/^#.*$/gm, '').trim().slice(0, 1500), 45);
  }

  if (level >= 3) {
    for (const log of logs.slice(-2)) {
      const text = await fsp.readFile(log.file, 'utf8').catch(() => '');
      push(`log-${log.id}`, `完整日志 #${log.id}`, text.replace(/^---[\s\S]*?---\n/, '').trim().slice(0, 3000), 30);
    }
  }

  sections.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  const headerLines = [
    `# AIHUB 上下文包 · ${state.project.displayName}`,
    '',
    `> level=${level} · budget=${budget} · rev=${state.rev} · ${task.length > 0 ? `task="${task}"` : 'task 未提供'}`,
    '> 这是 aihub 编译出的最小上下文。需要更多细节时再按需读文件，不要整仓扫描。',
    '',
  ];
  let markdown = headerLines.join('\n');
  let used = estimateTokens(markdown);
  const included: string[] = [];
  const omitted: string[] = [];

  for (const section of sections) {
    const block = `## ${section.title}\n\n${section.body}\n\n`;
    const cost = section.tokens;
    if (used + cost <= budget) {
      markdown += block;
      used += cost;
      included.push(section.id);
      continue;
    }
    // 高优先级章节按剩余预算截断（保留开头）
    if (section.priority >= 85 && budget - used > 200) {
      const room = budget - used;
      const ratio = Math.max(0.2, room / cost);
      const cut = Math.floor(section.body.length * ratio);
      markdown += `## ${section.title}（截断）\n\n${section.body.slice(0, cut)}\n…（已按预算截断，完整内容见对应文件）\n\n`;
      used = estimateTokens(markdown);
      included.push(section.id);
      continue;
    }
    omitted.push(section.id);
  }

  markdown += `---\n\n> 已省略：${omitted.length > 0 ? omitted.join(', ') : '无'}。按需用 aihub context --level ${Math.min(3, level + 1)} 获取更多。\n`;

  return {
    markdown,
    tokens: estimateTokens(markdown),
    budget,
    level,
    hash: sha256Hex(markdown).slice(0, 16),
    included,
    omitted,
    project: { slug: state.project.slug, displayName: state.project.displayName, rev: state.rev },
  };
}

export type { PassportState };
