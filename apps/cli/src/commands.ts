import fsp from 'node:fs/promises';
import { APP_NAME, APP_VERSION, EXIT_CODE, type ImportMode } from '@aihub/shared';
import {
  HubError,
  ProjectsRepo,
  buildImportPlan,
  executeImportPlan,
  initHub,
  loadLastScan,
  openHub,
  passportPaths,
  readPassportState,
  renderProjectPassport,
  resolveProjectByCwd,
  resolveHubRoot,
  runDoctor,
  scanProjects,
  undoImport,
  verifyPassport,
} from '@aihub/core';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';
import { agentCommand, contextCommand, logCommand, sessionCommand } from './commands-m3.js';
import { gitCommand, githubCommand, repoCommand, ticketCommand } from './commands-m4.js';
import { auditCommand } from './commands-m5.js';
import {
  printDoctorReport,
  printHelp,
  printInitSummary,
  printJson,
  printProjects,
  printImportPlan,
  printImportResult,
  printImportUndo,
  printPassportVerify,
  printScanReport,
  type Theme,
} from './render.js';

export interface CliContext {
  json: boolean;
  theme: Theme;
  verbose: boolean;
  root: string | undefined;
}

async function doctorCommand(_parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const report = await runDoctor({ ...(ctx.root !== undefined ? { hubRoot: ctx.root } : {}) });
  if (ctx.json) {
    printJson(report);
  } else {
    printDoctorReport(report, ctx.theme);
  }
  return report.healthy ? EXIT_CODE.ok : EXIT_CODE.environment;
}

async function initCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const root = ctx.root ?? (await resolveHubRoot()).root;
  const result = await initHub({
    root,
    ...(boolFlag(parsed, 'force') ? { force: true } : {}),
  });
  if (ctx.json) {
    printJson({ ok: true, ...result });
  } else {
    printInitSummary(result, ctx.theme);
  }
  return EXIT_CODE.ok;
}


/** 严格取值：flag 出现却没有值时报用法错误（避免 --select 缺值被当成"全选"） */
function strictStringFlag(parsed: ParsedArgs, name: string, example: string): string | undefined {
  const raw = parsed.flags[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new HubError('E_USAGE', `参数 --${name} 需要值`, { hint: `示例：${example}` });
  }
  return raw.trim();
}

function strictPositiveInt(parsed: ParsedArgs, name: string, example: string): number | undefined {
  const raw = strictStringFlag(parsed, name, example);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new HubError('E_USAGE', `参数 --${name} 需要正整数`, { hint: `示例：${example}` });
  }
  return Math.floor(value);
}

async function scanCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const hub = await openHub({ ...(ctx.root !== undefined ? { root: ctx.root } : {}) });
  try {
    const rootsRaw = strictStringFlag(parsed, 'roots', '--roots "D:\\projects"');
    const roots = rootsRaw
      ? rootsRaw
          .split(/[;,]/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : undefined;
    const days = strictPositiveInt(parsed, 'days', '--days 180');
    const limit = strictPositiveInt(parsed, 'limit', '--limit 400');
    const report = await scanProjects({
      db: hub.db,
      hubRoot: hub.root,
      hubProjectsDir: hub.paths.projectsDir,
      ...(roots !== undefined ? { roots } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(limit !== undefined ? { limitPerAdapter: limit } : {}),
      includeDirectories: !boolFlag(parsed, 'no-dirs'),
      detectRemotes: !boolFlag(parsed, 'no-remotes'),
      useCache: !boolFlag(parsed, 'no-cache'),
    });
    if (ctx.json) printJson(report);
    else printScanReport(report, ctx.theme);
    return EXIT_CODE.ok;
  } finally {
    hub.close();
  }
}

async function importCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  // 先校验参数：即使没有扫描结果，也要优先报用法错误（避免缺值被当成"全选"）
  const undoToken = strictStringFlag(parsed, 'undo', '--undo <token>');
  const selectRaw = strictStringFlag(parsed, 'select', '--select sc_xxx,sc_yyy');
  const modeRaw = strictStringFlag(parsed, 'mode', '--mode in-place|moved|linked');
  if (modeRaw !== undefined && modeRaw !== 'in-place' && modeRaw !== 'moved' && modeRaw !== 'linked') {
    throw new HubError('E_USAGE', `非法导入模式：${modeRaw}`, { hint: '--mode in-place|moved|linked' });
  }
  const selectedIds = selectRaw
    ? selectRaw
        .split(/[,;]/)
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
    : undefined;

  const hub = await openHub({ ...(ctx.root !== undefined ? { root: ctx.root } : {}) });
  try {
    if (undoToken !== undefined) {
      const result = await undoImport({ token: undoToken, paths: hub.paths, hubRoot: hub.root, db: hub.db });
      if (ctx.json) printJson(result);
      else printImportUndo(result, ctx.theme);
      return result.ok ? EXIT_CODE.ok : EXIT_CODE.validation;
    }

    const report = await loadLastScan(hub.root);
    if (report === null) {
      throw new HubError('E_VALIDATION', '没有可用的扫描结果', { hint: '先运行：aihub scan' });
    }

    if (selectedIds !== undefined) {
      const known = new Set(report.candidates.map((candidate) => candidate.id));
      const unknown = selectedIds.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new HubError('E_VALIDATION', `未知候选 id：${unknown.join(', ')}`, { hint: 'aihub scan --json 查看候选 id' });
      }
    }

    const modeOverrides: Record<string, ImportMode> = {};
    if (modeRaw !== undefined) {
      for (const candidate of report.candidates) modeOverrides[candidate.id] = modeRaw;
    }

    const plan = buildImportPlan({
      report,
      hubRoot: hub.root,
      hubProjectsDir: hub.paths.projectsDir,
      existingProjects: new ProjectsRepo(hub.db).list(),
      ...(selectedIds !== undefined ? { selectedIds } : {}),
      ...(Object.keys(modeOverrides).length > 0 ? { modeOverrides } : {}),
    });

    if (!boolFlag(parsed, 'yes')) {
      if (ctx.json) printJson(plan);
      else printImportPlan(plan, ctx.theme);
      return EXIT_CODE.ok;
    }

    const result = await executeImportPlan({
      plan,
      report,
      hubRoot: hub.root,
      paths: hub.paths,
      db: hub.db,
      confirm: true,
      ...(selectedIds !== undefined ? { selectedIds } : {}),
    });
    if (ctx.json) printJson(result);
    else printImportResult(result, ctx.theme);
    return result.items.some((item) => item.status === 'failed') ? EXIT_CODE.general : EXIT_CODE.ok;
  } finally {
    hub.close();
  }
}

async function passportCommand(parsed: ParsedArgs, ctx: CliContext, subcommand: string | undefined): Promise<number> {
  const action = subcommand ?? 'show';
  if (action !== 'show' && action !== 'verify' && action !== 'render') {
    throw new HubError('E_USAGE', `未知子命令：passport ${action}`, { hint: '可用：passport show|verify|render <slug>' });
  }
  let slug = parsed.positionals[2] ?? strictStringFlag(parsed, 'slug', '--slug demo-app');
  if (slug === undefined) {
    const byCwd = await resolveProjectByCwd(process.cwd());
    if (byCwd !== null) slug = byCwd.state.project.slug;
  }
  if (slug === undefined) {
    throw new HubError('E_USAGE', '缺少项目 slug', { hint: '在项目目录内运行，或用：aihub passport show <slug>' });
  }
  const hub = await openHub({ ...(ctx.root !== undefined ? { root: ctx.root } : {}) });
  try {
    const project = hub.projects.getBySlug(slug);
    if (project === null) {
      throw new HubError('E_VALIDATION', `找不到项目：${slug}`, { hint: 'aihub project list 查看已导入项目' });
    }
    const paths = passportPaths(project.path);

    if (action === 'verify') {
      const report = await verifyPassport(project.path, { slug });
      if (ctx.json) printJson(report);
      else printPassportVerify(report, ctx.theme);
      return report.ok ? EXIT_CODE.ok : EXIT_CODE.validation;
    }

    if (action === 'render') {
      const rendered = await renderProjectPassport(project.path);
      if (ctx.json) printJson(rendered);
      else process.stdout.write(`\n✔ 已重新渲染 ${project.slug}：${rendered.lines} 行 / ~${rendered.tokens} tokens\n\n`);
      return EXIT_CODE.ok;
    }

    const passportText = await fsp.readFile(paths.passportFile, 'utf8').catch(() => null);
    if (passportText === null) {
      throw new HubError('E_FS', `护照文件不存在：${paths.passportFile}`, { hint: 'aihub passport render ' + project.slug });
    }
    if (ctx.json) {
      const state = await readPassportState(project.path);
      printJson({ project, state, passport: passportText });
      return EXIT_CODE.ok;
    }
    process.stdout.write(passportText);
    return EXIT_CODE.ok;
  } finally {
    hub.close();
  }
}

async function projectCommand(parsed: ParsedArgs, ctx: CliContext, subcommand: string | undefined): Promise<number> {
  const action = subcommand ?? 'list';
  if (action !== 'list' && action !== 'show') {
    throw new HubError('E_USAGE', `未知子命令：project ${action}`, { hint: '可用：aihub project list | aihub project show <slug>' });
  }

  const hub = await openHub({ ...(ctx.root !== undefined ? { root: ctx.root } : {}) });
  try {
    if (action === 'list') {
      const projects = hub.projects.list();
      if (ctx.json) printJson({ ok: true, projects });
      else printProjects(projects, ctx.theme);
      return EXIT_CODE.ok;
    }

    const slug = parsed.positionals[2];
    if (!slug) throw new HubError('E_USAGE', '缺少项目 slug', { hint: '用法：aihub project show <slug>' });
    const project = hub.projects.getBySlug(slug);
    if (!project) {
      throw new HubError('E_VALIDATION', `找不到项目：${slug}`, { hint: 'aihub project list 查看已导入项目' });
    }
    if (ctx.json) printJson({ ok: true, project });
    else {
      process.stdout.write(`\n${project.displayName}（${project.slug}）\n`);
      process.stdout.write(`  路径：${project.path}\n`);
      process.stdout.write(`  状态：${project.status} · 健康分：${project.healthScore ?? '—'}\n`);
      process.stdout.write(`  仓库：${project.repoUrl ?? '尚未绑定 GitHub'}\n\n`);
    }
    return EXIT_CODE.ok;
  } finally {
    hub.close();
  }
}

export async function dispatch(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const [command, subcommand] = parsed.positionals;

  if (!command || boolFlag(parsed, 'help') || command === 'help') {
    printHelp(ctx.theme);
    return EXIT_CODE.ok;
  }

  if (boolFlag(parsed, 'version') || command === 'version') {
    if (ctx.json) printJson({ app: APP_NAME, version: APP_VERSION, schemaVersion: 1 });
    else process.stdout.write(`${APP_NAME} v${APP_VERSION}\n`);
    return EXIT_CODE.ok;
  }

  switch (command) {
    case 'doctor':
      return doctorCommand(parsed, ctx);
    case 'scan':
      return scanCommand(parsed, ctx);
    case 'import':
      return importCommand(parsed, ctx);
    case 'passport':
      return passportCommand(parsed, ctx, subcommand);
    case 'context':
      return contextCommand(parsed, ctx);
    case 'session':
      return sessionCommand(parsed, ctx);
    case 'log':
      return logCommand(parsed, ctx);
    case 'agent':
      return agentCommand(parsed, ctx);
    case 'git':
      return gitCommand(parsed, ctx);
    case 'repo':
      return repoCommand(parsed, ctx);
    case 'github':
      return githubCommand(parsed, ctx);
    case 'ticket':
      return ticketCommand(parsed, ctx);
    case 'audit':
      return auditCommand(parsed, ctx);
    case 'init':
      return initCommand(parsed, ctx);
    case 'project':
      return projectCommand(parsed, ctx, subcommand);
    default:
      throw new HubError('E_USAGE', `未知命令：${command}`, { hint: '运行 aihub help 查看命令列表' });
  }
}
