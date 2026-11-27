import fsp from 'node:fs/promises';
import path from 'node:path';
import { APP_VERSION } from '@aihub/shared';
import { sha256Hex } from '../hash.js';
import { estimateTokens, type LogEntry, type PassportState } from './state.js';
import { walkFiles } from '../scan/utils.js';
import type { L0Baseline } from '../audit/l0.js';

export interface GitInfo {
  isGitRepo: boolean;
  branch: string | null;
  head: string | null;
  lastCommitAt: string | null;
  remote: string | null;
}

export interface ModuleRow {
  path: string;
  responsibility: string;
  files: number;
  status: string;
}

export interface TopDirRow {
  path: string;
  files: number;
  note: string;
}

export interface BoardSummary {
  claims: string[];
  next: string[];
  blocked: string[];
  confirm: string[];
}

export interface PassportRenderInput {
  state: PassportState;
  displayName: string;
  slug: string;
  projectPath: string;
  createdAt: string;
  agents: string[];
  languages: string[];
  markers: string[];
  sensitive: string[];
  fileCount: number;
  sizeBytes: number;
  git: GitInfo;
  commands: Record<string, string>;
  modules: ModuleRow[];
  topDirs: TopDirRow[];
  topEntries: string[];
  audit: L0Baseline;
  logs: LogEntry[];
  board: BoardSummary;
}

export interface RenderResult {
  markdown: string;
  body: string;
  bodySha: string;
  lines: number;
  tokens: number;
}

const COMMAND_LABELS: Record<string, string> = {
  install: '安装依赖',
  dev: '开发运行',
  start: '启动',
  build: '构建',
  test: '测试',
  lint: '静态检查',
  typecheck: '类型检查',
  format: '格式化',
};

const RESPONSIBILITY_HINTS: Array<[RegExp, string]> = [
  [/^(src|source|lib|app)$/i, '源码'],
  [/^(test|tests|spec|__tests__)$/i, '测试'],
  [/^(docs?|doc)$/i, '文档'],
  [/^(scripts?|tools?|bin)$/i, '脚本/工具'],
  [/^(apps?|packages?|modules?|services?|components?)$/i, '应用/包'],
  [/^(config|configs|conf|settings)$/i, '配置'],
  [/^(public|static|assets|resources|images|media)$/i, '静态资源'],
  [/^(migrations?|db|database|prisma)$/i, '数据库/迁移'],
  [/^(api|server|backend|routes?|handlers?)$/i, '服务端/接口'],
  [/^(ui|views?|pages?|screens?|widgets?)$/i, '界面'],
  [/^(core|domain|models?|logic)$/i, '领域逻辑'],
  [/^(infra|infrastructure|deploy|deployment|docker)$/i, '部署/基础设施'],
];

export function guessResponsibility(name: string): string {
  for (const [pattern, label] of RESPONSIBILITY_HINTS) if (pattern.test(name)) return label;
  return '待补充';
}

export function formatBytesLocal(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** 顶层目录 + 各自文件数（有上限，避免导入时卡住） */
export async function summarizeTopLevel(projectDir: string, topEntries: readonly string[]): Promise<TopDirRow[]> {
  const rows: TopDirRow[] = [];
  const ignored = new Set(['node_modules', '.git', '.aihub', 'dist', 'build', 'out', 'coverage', '__pycache__', '.venv', 'venv', 'target', '.next']);
  for (const name of topEntries.slice(0, 24)) {
    if (ignored.has(name) || name.startsWith('.')) continue;
    const full = path.join(projectDir, name);
    try {
      const info = await fsp.stat(full);
      if (!info.isDirectory()) continue;
      const counted = await walkFiles(full, { maxDepth: 6, maxFiles: 600, maxMs: 120 });
      rows.push({ path: `${name}/`, files: counted.files.length, note: guessResponsibility(name) });
    } catch {
      continue;
    }
  }
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

function inferPackageManager(markers: readonly string[]): string | null {
  if (markers.some((marker) => marker.endsWith('pnpm-lock.yaml'))) return 'pnpm';
  if (markers.some((marker) => marker.endsWith('yarn.lock'))) return 'yarn';
  if (markers.some((marker) => marker.endsWith('bun.lockb'))) return 'bun';
  if (markers.some((marker) => marker.endsWith('package-lock.json'))) return 'npm';
  return null;
}

function auditVerdict(audit: L0Baseline): string {
  const { summary } = audit;
  if (summary.P0 > 0) return `存在 ${summary.P0} 个 P0 阻断项，开工前必须先处理`;
  if (summary.P1 > 0) return `存在 ${summary.P1} 个 P1 问题，建议下一轮优先处理`;
  if (summary.P2 > 0) return `存在 ${summary.P2} 个 P2 问题，可排期处理`;
  return 'L0 基线未发现阻断问题';
}

export function renderPassport(input: PassportRenderInput): RenderResult {
  const {
    state,
    displayName,
    slug,
    projectPath,
    createdAt,
    agents,
    languages,
    markers,
    sensitive,
    fileCount,
    sizeBytes,
    git,
    commands,
    modules,
    topDirs,
    topEntries,
    audit,
    logs,
    board,
  } = input;

  const lines: string[] = [];
  lines.push(`# ${displayName} · PROJECT.md`);
  lines.push('');
  lines.push('> 本文件由 `aihub` 生成，**请勿手改**（下次渲染会覆盖）。');
  lines.push('> 要补充历史 → 写日志（`aihub log append`）；要改说明 → 改 `.aihub/context/*.md`；要写下一步 → 改 `.aihub/handoff/BOARD.md`。');
  lines.push(`> 读取后请回报 \`rev=${state.rev}\`；写操作必须带 rev。`);
  lines.push('');
  lines.push('<!-- aihub:section id=s0 -->');
  lines.push('## 0. 一句话');
  lines.push('');
  lines.push(
    `\`${displayName}\` 是一个 ${languages.length > 0 ? languages.join(' / ') : '语言待识别'} 项目，位于 \`${projectPath}\`，${fileCount} 个文件、${formatBytesLocal(sizeBytes)}。`,
  );
  lines.push('> 待补充：请用一句话说明"这个项目为什么存在、给谁用"（编辑 `.aihub/context/architecture.md` 后重新渲染）。');
  lines.push('');

  lines.push('<!-- aihub:section id=s1 -->');
  lines.push('## 1. 身份与坐标');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('|---|---|');
  lines.push(`| 项目 slug | \`${slug}\` |`);
  lines.push(`| 本地路径 | \`${projectPath}\` |`);
  lines.push(`| GitHub 仓库 | ${git.remote ? `\`${git.remote}\`` : '尚未绑定（M4 建仓）'} |`);
  lines.push(`| Git 分支 | ${git.isGitRepo ? `\`${git.branch ?? '—'}\` · HEAD \`${git.head?.slice(0, 8) ?? '—'}\`` : '非 Git 仓库'} |`);
  lines.push(`| 技术栈 | ${languages.length > 0 ? languages.join(' · ') : '待识别'} |`);
  lines.push(`| 包管理器 | ${inferPackageManager(markers) ?? '—'} |`);
  lines.push(`| 创建 / 最近提交 | ${createdAt.slice(0, 10)} / ${git.lastCommitAt ? git.lastCommitAt.slice(0, 19).replace('T', ' ') : '—'} |`);
  lines.push(`| 参与智能体 | ${agents.length > 0 ? agents.join(' · ') : '—'} |`);
  lines.push(`| 导入方式 | ${state.project.source === 'import' ? '导入（原地登记）' : '手工创建'} |`);
  lines.push('');

  lines.push('<!-- aihub:section id=s2 -->');
  lines.push('## 2. 目标与非目标');
  lines.push('');
  lines.push('- **目标**：待补充（写进 `.aihub/context/architecture.md` 的「目标」小节）。');
  lines.push('- **非目标**：待补充。');
  lines.push('- **验收标准**：待补充（建议写成可执行的命令或可观察的行为）。');
  lines.push('');

  lines.push('<!-- aihub:section id=s3 -->');
  lines.push('## 3. 运行手册');
  lines.push('');
  const commandEntries = Object.entries(commands).sort((a, b) => {
    const order = ['install', 'dev', 'start', 'build', 'test', 'lint', 'typecheck', 'format'];
    const ai = order.indexOf(a[0]);
    const bi = order.indexOf(b[0]);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
  });
  if (commandEntries.length === 0) {
    lines.push('| 目的 | 命令 | 目录 | 预期 |');
    lines.push('|---|---|---|---|');
    lines.push('| — | 待补充 | 项目根 | — |');
  } else {
    lines.push('| 目的 | 命令 | 目录 | 预期 |');
    lines.push('|---|---|---|---|');
    for (const [key, command] of commandEntries) {
      lines.push(`| ${COMMAND_LABELS[key] ?? key} | \`${command}\` | 项目根 | — |`);
    }
  }
  lines.push('');
  lines.push('> 智能体结束前必须运行 `test`（和 `lint`，若存在），失败不得合流。');
  lines.push('');

  lines.push('<!-- aihub:section id=s4 -->');
  lines.push('## 4. 结构与模块地图');
  lines.push('');
  lines.push('```text');
  lines.push(`${slug}/`);
  for (const entry of topEntries.slice(0, 20)) {
    lines.push(`├─ ${entry}`);
  }
  lines.push('```');
  lines.push('');
  if (modules.length === 0) {
    lines.push('| 模块 | 路径 | 职责 | 对外接口 | 状态 | 依赖 | 最近变更 |');
    lines.push('|---|---|---|---|---|---|---|');
    lines.push('| — | — | 暂未识别出模块 | — | — | — | — |');
  } else {
    lines.push('| 模块 | 路径 | 职责 | 对外接口 | 状态 | 依赖 | 最近变更 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const moduleRow of modules) {
      lines.push(
        `| ${path.basename(moduleRow.path.replace(/\/$/, ''))} | \`${moduleRow.path}\` | ${moduleRow.responsibility} | — | ${moduleRow.status} | — | ${moduleRow.files} 文件 |`,
      );
    }
    lines.push('');
    lines.push('> 「对外接口 / 依赖 / 最近变更」由 M5 符号分析补齐；当前为目录级地图。');
  }
  lines.push('');

  lines.push('<!-- aihub:section id=s5 -->');
  lines.push('## 5. 技术栈与契约');
  lines.push('');
  lines.push(`- 语言：${languages.length > 0 ? languages.join('、') : '待识别'}`);
  lines.push(`- 关键文件特征：${markers.slice(0, 12).join('、') || '—'}`);
  lines.push('- API / 数据结构：见 [`context/contracts.md`](context/contracts.md)（导入时为空模板）');
  lines.push(`- 环境变量（仅列名，不含值）：${sensitive.length > 0 ? sensitive.map((item) => item.split('（')[0]).join('、') : '未发现 .env 类文件'}`);
  lines.push('');

  lines.push('<!-- aihub:section id=s6 -->');
  lines.push('## 6. 约定与红线');
  lines.push('');
  lines.push('**必须**');
  lines.push('- 改动前先读本文件，并从 `state.rev` 校验信息是否过期。');
  lines.push('- 结束前运行第 3 节的验证命令，并把结果写进日志。');
  lines.push('- 新增/重命名模块后同步更新 `.aihub/context/architecture.md`。');
  lines.push('');
  lines.push('**禁止**');
  lines.push('- 手改生成物：`PROJECT.md`、`state.json`、`log/INDEX.md`、`audit/baseline.json`。');
  lines.push('- 改写既有日志（日志只追加；一会话一文件）。');
  lines.push('- 提交 `.env`、密钥、凭据、构建产物、`node_modules`。');
  lines.push('');
  lines.push('**受保护路径**：`.env*`、`.git/`、`migrations/`、lockfile、`*.pem`、`*.key`。');
  lines.push('');
  if (sensitive.length > 0) {
    lines.push(`**注意**：检测到 ${sensitive.length} 个敏感文件（${sensitive.slice(0, 5).join('、')}），导入与审计均不会读取其内容。`);
    lines.push('');
  }

  lines.push('<!-- aihub:section id=s7 -->');
  lines.push('## 7. 当前状态');
  lines.push('');
  lines.push(`- ✅ 已完成：导入并建立护照（rev=${state.rev}，L0 基线审计已完成）`);
  lines.push('- 🚧 进行中：待补充（下一轮开始前更新）');
  const topIssues = [...audit.findings]
    .filter((finding) => finding.severity === 'P0' || finding.severity === 'P1')
    .slice(0, 5)
    .map((finding) => `\`${finding.ruleId}\`：${finding.message}${finding.file ? `（${finding.file}）` : ''}`);
  if (topIssues.length > 0) {
    lines.push('- ⚠️ 已知问题：');
    for (const issue of topIssues) lines.push(`  - ${issue}`);
  } else {
    lines.push('- ⚠️ 已知问题：L0 基线未发现 P0/P1 问题');
  }
  lines.push(`- 📉 技术债：${audit.summary.total} 条基线发现（P0 ${audit.summary.P0} / P1 ${audit.summary.P1} / P2 ${audit.summary.P2} / P3 ${audit.summary.P3}）`);
  lines.push('');

  lines.push('<!-- aihub:section id=s8 -->');
  lines.push('## 8. 交接看板');
  lines.push('');
  lines.push('| 作用域 | 认领智能体 | 会话 | 到期 |');
  lines.push('|---|---|---|---|');
  if (board.claims.length === 0) lines.push('| — | 无 | — | — |');
  else for (const claim of board.claims) lines.push(`| ${claim} | — | — | — |`);
  lines.push('');
  lines.push('- 下一步：');
  if (board.next.length === 0) lines.push('  - [ ] 待补充');
  else for (const item of board.next) lines.push(`  - [ ] ${item}`);
  lines.push(`- 阻塞：${board.blocked.length > 0 ? board.blocked.join('；') : '无'}`);
  lines.push(`- 待确认：${board.confirm.length > 0 ? board.confirm.join('；') : '无'}`);
  lines.push('');

  lines.push('<!-- aihub:section id=s9 -->');
  lines.push('## 9. 审计摘要');
  lines.push('');
  lines.push(`最近审计：\`${audit.runId}\` · ${auditVerdict(audit)}`);
  lines.push('');
  lines.push(`- 未决发现：P0 ×${audit.summary.P0} · P1 ×${audit.summary.P1} · P2 ×${audit.summary.P2} · P3 ×${audit.summary.P3}`);
  lines.push(`- 受检文件：${audit.stats.filesScanned}（${formatBytesLocal(audit.stats.bytes)}）`);
  lines.push(`- 基线文件：[audit/baseline.json](audit/baseline.json)`);
  lines.push('');

  lines.push('<!-- aihub:section id=appA -->');
  lines.push('## 附录 A · 最近会话');
  lines.push('');
  lines.push('| # | 时间 | 智能体 | 类型 | 意图 | 状态 |');
  lines.push('|---|---|---|---|---|---|');
  const recent = [...logs].sort((a, b) => b.id - a.id).slice(0, 5);
  if (recent.length === 0) lines.push('| — | — | — | — | — | — |');
  for (const log of recent) {
    const time = log.startedAt ? log.startedAt.replace('T', ' ').slice(0, 16) : '—';
    lines.push(`| ${log.id} | ${time} | ${log.agent} | ${log.type} | ${log.intent.replaceAll('|', '\\|')} | ${log.status} |`);
  }
  lines.push('');

  lines.push('<!-- aihub:section id=appB -->');
  lines.push('## 附录 B · 目录清单');
  lines.push('');
  lines.push('| 目录 | 文件数 | 说明 |');
  lines.push('|---|---|---|');
  for (const dir of topDirs) lines.push(`| \`${dir.path}\` | ${dir.files} | ${dir.note} |`);
  if (topDirs.length === 0) lines.push('| — | — | — |');
  lines.push('');

  const body = `${lines.join('\n')}`;
  const bodySha = sha256Hex(body);
  const meta = [
    '<!-- aihub:meta',
    'schema=1',
    `slug=${slug}`,
    `rev=${state.rev}`,
    `tree=${state.repo.head ?? '-'}`,
    `bodySha=${bodySha}`,
    `generatedAt=${new Date().toISOString()}`,
    `generator=aihub/${APP_VERSION}-m2`,
    '-->',
    '',
    '',
  ].join('\n');
  const markdown = `${meta}${body}`;
  return {
    markdown,
    body,
    bodySha,
    lines: markdown.split('\n').length,
    tokens: estimateTokens(markdown),
  };
}

/** 默认的上下文/看板/任务模板（只在首次导入时写入） */
export function renderContextTemplates(input: { displayName: string; slug: string; languages: string[] }): Record<string, string> {
  return {
    'context/architecture.md': `# 架构说明 · ${input.displayName}\n\n> 可写文档。分段编辑，改动后运行 \`aihub passport render ${input.slug}\`。\n\n## 目标\n- 待补充：这个项目为什么存在、给谁用。\n\n## 非目标\n- 待补充。\n\n## 分层与模块\n- 待补充（M5 符号分析会给出建议）。\n\n## 数据流\n- 待补充。\n\n## 关键决策\n- 待补充（重大决策请另建 \`context/decisions/ADR-0001-*.md\`）。\n`,
    'context/contracts.md': `# 契约 · ${input.displayName}\n\n> 可写文档：API、数据结构、事件、错误码。接口变更必须在这里同步。\n\n## HTTP API\n- 待补充。\n\n## 数据结构\n- 待补充。\n\n## 事件 / 消息\n- 待补充。\n\n## 错误码\n- 待补充。\n`,
    'context/conventions.md': `# 约定 · ${input.displayName}\n\n> 可写文档：代码规范、目录约定、依赖策略。一句一条。\n\n## 命名\n- 待补充。\n\n## 目录\n- 待补充。\n\n## 依赖\n- 待补充。\n\n## 测试\n- 新增逻辑必须有测试；提交前运行第 3 节的验证命令。\n\n## 禁止\n- 提交密钥/凭据/构建产物；手改 \`.aihub/\` 生成物。\n`,
    'handoff/BOARD.md': `# 交接看板 · ${input.displayName}\n\n> 可写文档（≤80 行）。合流时自动清理过期认领。\n\n## 当前认领\n| 作用域 | 智能体 | 会话 | 到期 |\n|---|---|---|---|\n| — | 无 | — | — |\n\n## 下一步（按优先级）\n- [ ] 待补充：下一轮要做什么\n\n## 阻塞\n- 无\n\n## 待确认（需人拍板）\n- 无\n\n## 最近交接\n- ${new Date().toISOString().slice(0, 10)} 首次导入：已建立护照与 L0 基线，待第一个开发会话。\n`,
    'tasks/TASKS.md': `# 工单 · ${input.displayName}\n\n> 可写文档。格式：\`- [ ] P1 · 一句话 · 涉及路径\`\n\n## 待处理\n- [ ] 复核 L0 基线中的 P1 问题（见 \`audit/baseline.json\`）\n\n## 进行中\n\n## 已完成\n`,
    '.aihubignore': `# aihub 审计/扫描忽略清单（一行一个 glob）\nnode_modules/\n.venv/\nvenv/\ndist/\nbuild/\nout/\ncoverage/\n.next/\ntarget/\nvendor/\n__pycache__/\n*.min.js\n*.map\n`,
  };
}
