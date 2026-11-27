import type {
  DoctorCheck,
  DoctorReport,
  HubSnapshot,
  ImportPlan,
  ImportResult,
  PassportVerifyReport,
  Project,
  ScanReport,
} from '@aihub/shared';
import { formatTokens, relativeTime, truncateMiddle } from '@aihub/shared';

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  blue: '\u001b[34m',
  cyan: '\u001b[36m',
  gray: '\u001b[90m',
} as const;

export interface Theme {
  color: boolean;
  paint(code: keyof typeof ANSI, text: string): string;
}

export function createTheme(color: boolean): Theme {
  return {
    color,
    paint(code, text) {
      return color ? `${ANSI[code]}${text}${ANSI.reset}` : text;
    },
  };
}

/** 中文按 2 列宽计算，保证表格对齐 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    const wide =
      (codePoint >= 0x1100 && codePoint <= 0x115f) ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}

export function padDisplay(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

const STATUS_GLYPH: Record<DoctorCheck['status'], { glyph: string; label: string; tone: keyof typeof ANSI }> = {
  ok: { glyph: '●', label: 'ok', tone: 'green' },
  warn: { glyph: '▲', label: 'warn', tone: 'yellow' },
  fail: { glyph: '✖', label: 'fail', tone: 'red' },
  skip: { glyph: '–', label: 'skip', tone: 'gray' },
};

function statusText(check: DoctorCheck, theme: Theme): string {
  const meta = STATUS_GLYPH[check.status];
  return theme.paint(meta.tone, `${meta.glyph} ${padDisplay(meta.label, 4)}`);
}

export function printDoctorReport(report: DoctorReport, theme: Theme): void {
  const lines: string[] = [];
  lines.push('');
  lines.push(
    `${theme.paint('bold', 'AI-Pro Hub 环境自检')} ${theme.paint('dim', `v${report.appVersion} · ${report.durationMs}ms`)}`,
  );
  lines.push(theme.paint('dim', `中枢：${report.hub.root}`));
  lines.push('');

  const titleWidth = Math.min(
    24,
    Math.max(...report.checks.map((check) => displayWidth(check.title))) + 2,
  );

  for (const check of report.checks) {
    lines.push(`  ${statusText(check, theme)} ${padDisplay(check.title, titleWidth)} ${check.detail}`);
    if (check.hint) {
      lines.push(`      ${theme.paint('dim', `↳ ${check.hint}`)}`);
    }
  }

  lines.push('');
  const { ok, warn, fail, skip } = report.summary;
  const summaryText = `${theme.paint('green', `${ok} ok`)} · ${theme.paint('yellow', `${warn} warn`)} · ${theme.paint(
    fail > 0 ? 'red' : 'dim',
    `${fail} fail`,
  )} · ${theme.paint('dim', `${skip} skip`)}`;
  const verdict = report.healthy
    ? theme.paint('green', '环境正常')
    : theme.paint('red', '存在阻塞问题，请按提示修复');
  lines.push(`${theme.paint('bold', '结果')}：${summaryText}  →  ${verdict}`);
  if (!report.hub.initialized) {
    lines.push(theme.paint('dim', '提示：中枢尚未初始化，运行 aihub init 完成初始化。'));
  }
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function printHubSnapshot(snapshot: HubSnapshot, theme: Theme): void {
  const lines = [
    '',
    `${theme.paint('bold', '中枢')}：${snapshot.root}`,
    `  已初始化 ${snapshot.initialized ? theme.paint('green', '是') : theme.paint('yellow', '否')} · 数据库 ${
      snapshot.dbExists ? theme.paint('green', '存在') : theme.paint('yellow', '缺失')
    } · schema ${snapshot.dbSchemaVersion === null ? '—' : `v${snapshot.dbSchemaVersion}`}`,
    `  项目 ${snapshot.projects} · 智能体 ${snapshot.agents}`,
    '',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

export interface InitSummary {
  created: boolean;
  root: string;
  configPath: string;
  dbPath: string;
  locatorPath: string;
  schemaVersion: number;
}

export function printInitSummary(result: InitSummary, theme: Theme): void {
  const pathWidth = 10;
  const lines = [
    '',
    result.created
      ? theme.paint('green', '✔ 中枢初始化完成（新建）')
      : theme.paint('green', '✔ 中枢已存在，已校验并补齐迁移'),
    '',
    `  ${padDisplay('根目录', pathWidth)}${result.root}`,
    `  ${padDisplay('数据库', pathWidth)}${result.dbPath} ${theme.paint('dim', `(schema v${result.schemaVersion})`)}`,
    `  ${padDisplay('配置', pathWidth)}${result.configPath}`,
    `  ${padDisplay('定位文件', pathWidth)}${result.locatorPath}`,
    '',
    theme.paint('bold', '下一步'),
    '  1) 启动桌面端：pnpm desktop',
    '  2) 查看环境自检：aihub doctor',
    '  3) 扫描并导入本机项目（M2 提供）',
    '',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function printProjects(projects: readonly Project[], theme: Theme): void {
  if (projects.length === 0) {
    process.stdout.write(
      `\n${theme.paint('dim', '暂无项目。M2 版本将提供“扫描本机智能体项目 → 干跑迁移 → 导入”。')}\n\n`,
    );
    return;
  }
  const rows = projects.map((project) => ({
    slug: project.slug,
    name: project.displayName,
    status: project.status,
    health: project.healthScore === null ? '—' : String(project.healthScore),
    activity: project.lastActivityAt ? relativeTime(project.lastActivityAt) : '—',
  }));
  const slugWidth = Math.max(6, ...rows.map((row) => displayWidth(row.slug)));
  const nameWidth = Math.min(30, Math.max(8, ...rows.map((row) => displayWidth(row.name))));
  const lines = ['', theme.paint('bold', `项目（${projects.length}）`)];
  lines.push(
    `  ${padDisplay('slug', slugWidth)}  ${padDisplay('名称', nameWidth)}  ${padDisplay('状态', 8)}${padDisplay('健康', 6)}最后活动`,
  );
  for (const row of rows) {
    lines.push(
      `  ${padDisplay(truncateMiddle(row.slug, slugWidth), slugWidth)}  ${padDisplay(truncateMiddle(row.name, nameWidth), nameWidth)}  ${padDisplay(
        row.status,
        8,
      )}${padDisplay(row.health, 6)}${row.activity}`,
    );
  }
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function printHelp(theme: Theme): void {
  const lines = [
    '',
    `${theme.paint('bold', 'aihub')} — AI-Pro Hub 命令行`,
    '',
    `${theme.paint('bold', '用法')}`,
    '  aihub <command> [options]',
    '',
    `${theme.paint('bold', '命令')}`,
    '  doctor              环境自检（--json 输出机器可读报告）',
    '  scan                扫描本机智能体项目（--json / --days / --limit / --no-dirs / --roots）',
    '  import              导入计划（默认干跑；--yes 执行；--undo <token>；--select id1,id2；--mode in-place|moved|linked）',
    '  passport            护照：show <slug> / verify <slug> / render <slug>',
    '  context             编译上下文包（--level 0-3 / --budget / --task / --slug）',
    '  session             会话：begin|checkpoint|validate|finish|abort|list',
    '  log                 日志：list / show <id>',
    '  agent               智能体：inject / status / install-mcp --for codex|claude|dsh',
    '  git                 版本库：status|branches|worktrees|tag|merge|diff',
    '  repo                建仓/推送：init|plan|create --yes|push --yes|sync|guard',
    '  github status       GitHub 认证（gh/PAT）',
    '  ticket list/show    合流冲突等工单',
    '  audit               plan|explain|run|findings|rules|modules（增量审计）',
    '  init                初始化中枢（--root <path> / --force）',
    '  project list        列出已导入项目',
    '  version             显示版本',
    '  help                显示本帮助',
    '',
    `${theme.paint('bold', '全局参数')}`,
    '  --root <path>       指定中枢目录（覆盖 AIHUB_HOME 与环境记录）',
    '  --json              输出 JSON（适合智能体/脚本）',
    '  --no-color          关闭颜色',
    '  --verbose           输出调试日志',
    '  -h, --help          帮助',
    '  -v, --version       版本',
    '',
    `${theme.paint('bold', '退出码')}`,
    '  0 成功 · 2 用法错误 · 3 校验失败 · 4 冲突 · 5 权限 · 6 环境问题',
    '',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function printError(error: unknown, theme: Theme, json: boolean): void {
  const err = error as { code?: string; message?: string; hint?: string };
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { code: err.code ?? 'E_UNKNOWN', message: err.message ?? String(error), hint: err.hint } }, null, 2)}\n`,
    );
    return;
  }
  const message = theme.paint('red', `✖ ${err.code ?? 'E_UNKNOWN'}: ${err.message ?? String(error)}`);
  const hint = err.hint ? `\n  ${theme.paint('dim', `↳ ${err.hint}`)}` : '';
  process.stderr.write(`\n${message}${hint}\n\n`);
}

export function printTokenUsage(used: number, saved: number, theme: Theme): void {
  process.stdout.write(
    `${theme.paint('dim', `tokens used ${formatTokens(used)} · saved ${formatTokens(saved)}`)}\n`,
  );
}

const SCAN_MODE_LABEL = {
  'in-place': '原地登记',
  moved: '移入中枢',
  linked: '链接',
  ignore: '忽略',
} as const;

export function printScanReport(report: ScanReport, theme: Theme): void {
  const lines: string[] = [];
  lines.push('');
  lines.push(
    `${theme.paint('bold', '扫描完成')} ${theme.paint('dim', `· ${(report.durationMs / 1000).toFixed(1)}s · ${report.stats.projects} 个候选项目 · ${report.stats.sessions} 条会话证据`)}`,
  );
  lines.push(theme.paint('dim', `中枢：${report.hubRoot}`));
  lines.push(
    `适配器：${report.adapters
      .map(
        (adapter) =>
          `${adapter.name} ${adapter.filesFound} 文件（解析 ${adapter.filesParsed} / 缓存 ${adapter.filesCached} / 跳过 ${adapter.filesSkipped}）`,
      )
      .join('  ·  ')}`,
  );
  if (report.stats.fromDirectories > 0) {
    lines.push(theme.paint('dim', `仅目录特征发现：${report.stats.fromDirectories} 个项目（会话记录里没有痕迹）`));
  }
  lines.push('');

  if (report.candidates.length === 0) {
    lines.push(theme.paint('dim', '未发现候选项目。可用 --roots 指定扫描目录。'));
  } else {
    const rows = report.candidates.map((candidate) => ({
      name: candidate.displayName,
      path: candidate.path,
      agents: candidate.agentIds.length > 0 ? candidate.agentIds.join('/') : '—',
      languages: candidate.languages.length > 0 ? candidate.languages.slice(0, 2).join('/') : '—',
      sessions: candidate.sessionCount > 0 ? String(candidate.sessionCount) : '—',
      activity: candidate.lastActivityAt ? relativeTime(candidate.lastActivityAt) : '—',
      mode: SCAN_MODE_LABEL[candidate.recommendedMode],
    }));
    const nameWidth = Math.min(20, Math.max(8, ...rows.map((row) => displayWidth(row.name))));
    const agentsWidth = Math.max(6, ...rows.map((row) => displayWidth(row.agents)));
    const langWidth = Math.min(16, Math.max(6, ...rows.map((row) => displayWidth(row.languages))));
    const activityWidth = Math.max(8, ...rows.map((row) => displayWidth(row.activity)));
    lines.push(theme.paint('bold', `候选项目（${rows.length}）`));
    lines.push(
      `  ${padDisplay('项目', nameWidth)}  ${padDisplay('路径', 44)}  ${padDisplay('智能体', agentsWidth)}  ${padDisplay('语言', langWidth)}  ${padDisplay('会话', 4)}  ${padDisplay('最后活动', activityWidth)}  ${padDisplay('建议', 8)}`,
    );
    for (const row of rows) {
      lines.push(
        `  ${padDisplay(truncateMiddle(row.name, nameWidth), nameWidth)}  ${padDisplay(truncateMiddle(row.path, 44), 44)}  ${padDisplay(row.agents, agentsWidth)}  ${padDisplay(row.languages, langWidth)}  ${padDisplay(row.sessions, 4)}  ${padDisplay(row.activity, activityWidth)}  ${row.mode}`,
      );
    }
    const conflicts = report.candidates.filter((candidate) => candidate.conflicts.length > 0).length;
    const already = report.candidates.filter((candidate) => candidate.alreadyInHub || candidate.existingProjectSlug !== null).length;
    lines.push('');
    lines.push(
      theme.paint(
        'dim',
        `汇总：${report.candidates.length} 个候选 · ${already} 个已登记/已在中心 · ${conflicts} 个同名冲突 · ${report.stats.alreadyInHub} 个位于中心目录`,
      ),
    );
  }

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push(theme.paint('bold', `警告（${report.warnings.length}）`));
    for (const warning of report.warnings.slice(0, 10)) lines.push(`  ${theme.paint('yellow', '▲')} ${warning}`);
    if (report.warnings.length > 10) lines.push(theme.paint('dim', `  … 另有 ${report.warnings.length - 10} 条`));
  }

  lines.push('');
  lines.push(theme.paint('dim', '下一步：aihub import --dry-run（M2 提供）生成迁移计划，确认后再执行导入。'));
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
}
const IMPORT_ACTION_LABEL: Record<string, string> = {
  import: '导入',
  skip: '跳过',
  conflict: '冲突',
};

const IMPORT_MODE_LABEL: Record<string, string> = {
  'in-place': '原地登记',
  moved: '移入中枢',
  linked: '链接',
  ignore: '忽略',
};

export function printImportPlan(plan: ImportPlan, theme: Theme): void {
  const lines: string[] = [];
  lines.push('');
  lines.push(
    `${theme.paint('bold', '导入计划（干跑，未写入任何文件）')} ${theme.paint('dim', `· ${plan.summary.import} 个待导入 / ${plan.summary.skip} 跳过 / ${plan.summary.conflict} 冲突`)}`,
  );
  lines.push(theme.paint('dim', `中枢：${plan.hubRoot}`));
  lines.push('');

  if (plan.items.length === 0) {
    lines.push(theme.paint('dim', '没有候选项目；先运行 aihub scan。'));
  } else {
    const actionable = plan.items.filter((item) => item.action !== 'skip' || (item.reason !== '未选择'));
    const rows = actionable.length > 0 ? actionable : plan.items;
    const nameWidth = Math.min(22, Math.max(8, ...rows.map((item) => displayWidth(item.displayName))));
    const slugWidth = Math.min(28, Math.max(8, ...rows.map((item) => displayWidth(item.slug))));
    lines.push(theme.paint('bold', `候选（${rows.length}）`));
    lines.push(`  ${padDisplay('动作', 6)}  ${padDisplay('项目', nameWidth)}  ${padDisplay('slug', slugWidth)}  ${padDisplay('模式', 8)}  路径`);
    for (const item of rows) {
      const action = item.action === 'import' ? theme.paint('green', '导入') : item.action === 'conflict' ? theme.paint('yellow', '冲突') : theme.paint('dim', '跳过');
      lines.push(
        `  ${padDisplay(action, 6)}  ${padDisplay(truncateMiddle(item.displayName, nameWidth), nameWidth)}  ${padDisplay(item.slug, slugWidth)}  ${padDisplay(IMPORT_MODE_LABEL[item.mode] ?? item.mode, 8)}  ${truncateMiddle(item.path, 56)}`,
      );
      if (item.action !== 'import' && item.reason) lines.push(theme.paint('dim', `        ↳ ${item.reason}`));
      for (const warning of item.warnings.slice(0, 2)) lines.push(theme.paint('yellow', `        ▲ ${warning}`));
    }
    const conflicts = plan.items.filter((item) => item.action === 'conflict');
    if (conflicts.length > 0) {
      lines.push('');
      lines.push(theme.paint('yellow', `有 ${conflicts.length} 个同名冲突：用 --mode 指定模式，或用 --select 只选要导入的项。`));
    }
  }

  lines.push('');
  lines.push(theme.paint('bold', '下一步'));
  lines.push('  1) 确认无误后执行：aihub import --yes');
  lines.push('  2) 只导入部分：aihub import --yes --select <id1,id2>');
  lines.push('  3) 指定模式：aihub import --yes --mode in-place|moved|linked');
  lines.push('  4) 撤销：aihub import --undo <token>');
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function printImportResult(result: ImportResult, theme: Theme): void {
  const lines: string[] = [];
  const imported = result.items.filter((item) => item.status === 'imported');
  const failed = result.items.filter((item) => item.status === 'failed');
  lines.push('');
  lines.push(
    `${theme.paint('bold', '导入完成')} ${theme.paint('dim', `· 成功 ${imported.length} / 失败 ${failed.length}`)}`,
  );
  lines.push('');
  const nameWidth = Math.max(8, ...result.items.map((item) => displayWidth(item.slug)));
  for (const item of result.items) {
    const status =
      item.status === 'imported' ? theme.paint('green', '✔') : item.status === 'failed' ? theme.paint('red', '✖') : theme.paint('dim', '–');
    lines.push(`  ${status} ${padDisplay(item.slug, nameWidth)}  ${IMPORT_MODE_LABEL[item.mode] ?? item.mode}  ${item.projectPath ?? ''}`);
    if (item.undoToken) lines.push(theme.paint('dim', `      undo: aihub import --undo ${item.undoToken}`));
    if (item.error) lines.push(theme.paint('red', `      ${item.error}`));
  }
  lines.push('');
  if (imported.length > 0) {
    lines.push(theme.paint('dim', '下一步：aihub project list 查看项目；aihub passport verify <slug> 校验护照。'));
    lines.push('');
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function printImportUndo(result: { ok: boolean; slug: string; mode: string | null; message: string }, theme: Theme): void {
  process.stdout.write(`\n${result.ok ? theme.paint('green', '✔ 撤销完成') : theme.paint('yellow', '▲ 未撤销')} · ${result.slug}（${result.mode ?? '—'}）\n  ${result.message}\n\n`);
}

export function printPassportVerify(report: PassportVerifyReport, theme: Theme): void {
  const lines: string[] = [];
  lines.push('');
  lines.push(`${theme.paint('bold', `护照校验 · ${report.slug}`)} ${theme.paint('dim', `· rev=${report.rev ?? '—'} · ${report.path}`)}`);
  lines.push('');
  const titleWidth = Math.min(20, Math.max(...report.checks.map((check) => displayWidth(check.title))) + 2);
  for (const check of report.checks) {
    const meta = STATUS_GLYPH[check.status];
    lines.push(`  ${theme.paint(meta.tone, `${meta.glyph} ${padDisplay(meta.label, 4)}`)} ${padDisplay(check.title, titleWidth)} ${check.detail}`);
  }
  lines.push('');
  lines.push(
    `${theme.paint('bold', '结果')}：${report.summary.ok} ok · ${report.summary.warn} warn · ${report.summary.fail} fail → ${
      report.ok ? theme.paint('green', '护照有效') : theme.paint('red', '护照损坏或需重建')
    }`,
  );
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
}