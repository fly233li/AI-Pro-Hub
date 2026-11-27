import path from 'node:path';
import { EXIT_CODE } from '@aihub/shared';
import {
  GitHubClient,
  HubError,
  ProjectsRepo,
  TicketsRepo,
  aheadBehind,
  createRepoAndPush,
  currentBranch,
  diffStats,
  githubAuthStatus,
  gitHead,
  gitStatus,
  listWorktrees,
  localBranches,
  mergeBranch,
  planProjectRepo,
  prepareProjectRepo,
  pushProject,
  readConflictTicket,
  remoteUrl,
  resolveGitHubAuth,
  scanForPush,
  syncProjectStatus,
  tag as gitTag,
} from '@aihub/core';
import { boolFlag, type ParsedArgs } from './args.js';
import type { CliContext } from './commands.js';
import { openHubOrNull, resolveProjectDir } from './commands-m3.js';
import { printJson } from './render.js';

function strict(parsed: ParsedArgs, name: string, example: string): string | undefined {
  const raw = parsed.flags[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new HubError('E_USAGE', `参数 --${name} 需要值`, { hint: `示例：${example}` });
  }
  return raw.trim();
}

/* ---------------- git ---------------- */

export async function gitCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const sub = parsed.positionals[1] ?? 'status';
  const projectDir = await resolveProjectDir(parsed, ctx);

  if (sub === 'status') {
    const status = await gitStatus(projectDir);
    const branch = await currentBranch(projectDir);
    const head = await gitHead(projectDir);
    const remote = await remoteUrl(projectDir);
    const worktrees = await listWorktrees(projectDir);
    const tracking = remote !== null && branch !== null ? await aheadBehind(projectDir, `origin/${branch}`, branch) : null;
    const payload = { branch, head, dirty: status.dirty, changed: status.changed, remote, ahead: tracking?.ahead ?? 0, behind: tracking?.behind ?? 0, worktrees };
    if (ctx.json) printJson(payload);
    else {
      process.stdout.write(`\n${ctx.theme.paint('bold', 'Git 状态')}\n`);
      process.stdout.write(`  分支：${branch ?? '—'} · HEAD：${head?.slice(0, 8) ?? '—'} · ${status.dirty ? ctx.theme.paint('yellow', `未提交 ${status.changed.length} 个文件`) : ctx.theme.paint('green', '工作区干净')}\n`);
      process.stdout.write(`  远端：${remote ?? '（未配置）'}${tracking !== null ? ` · ahead ${tracking.ahead} / behind ${tracking.behind}` : ''}\n`);
      if (worktrees.length > 0) process.stdout.write(`  worktree：${worktrees.map((item) => `${item.path}（${item.branch ?? '—'}）`).join('；')}\n`);
      process.stdout.write('\n');
    }
    return EXIT_CODE.ok;
  }

  if (sub === 'branches') {
    const branches = await localBranches(projectDir);
    if (ctx.json) printJson(branches);
    else {
      process.stdout.write(`\n${ctx.theme.paint('bold', `本地分支（${branches.length}）`)}\n`);
      for (const branch of branches) process.stdout.write(`  ${branch.current ? '*' : ' '} ${branch.name}  ${branch.head}\n`);
      process.stdout.write('\n');
    }
    return EXIT_CODE.ok;
  }

  if (sub === 'worktrees') {
    const worktrees = await listWorktrees(projectDir);
    if (ctx.json) printJson(worktrees);
    else {
      process.stdout.write(`\n${ctx.theme.paint('bold', `worktree（${worktrees.length}）`)}\n`);
      for (const item of worktrees) process.stdout.write(`  ${item.path}  ${item.branch ?? '—'}  ${item.head?.slice(0, 8) ?? '—'}\n`);
      process.stdout.write('\n');
    }
    return EXIT_CODE.ok;
  }

  if (sub === 'tag') {
    const name = parsed.positionals[2] ?? strict(parsed, 'tag', '--tag v0.1.0');
    if (name === undefined) throw new HubError('E_USAGE', '缺少 tag 名称', { hint: 'aihub git tag v0.1.0 --message "首个版本"' });
    const message = strict(parsed, 'message', '--message "首个版本"');
    const result = await gitTag(projectDir, name, message);
    if (!result.ok) throw new HubError('E_FS', result.error ?? '打 tag 失败');
    if (ctx.json) printJson({ ok: true, tag: name });
    else process.stdout.write(`\n${ctx.theme.paint('green', '✔ 已创建 tag')} ${name}\n\n`);
    return EXIT_CODE.ok;
  }

  if (sub === 'merge') {
    const branch = parsed.positionals[2];
    if (branch === undefined) throw new HubError('E_USAGE', '缺少要合入的分支', { hint: 'aihub git merge <branch> --mode squash' });
    const modeRaw = strict(parsed, 'mode', '--mode squash') ?? 'squash';
    if (modeRaw !== 'ff' && modeRaw !== 'squash' && modeRaw !== 'no-ff') throw new HubError('E_USAGE', '--mode 需要 ff|squash|no-ff');
    const result = await mergeBranch(projectDir, branch, { mode: modeRaw, message: strict(parsed, 'message', '--message "..."') ?? `chore(aihub): merge ${branch}` });
    if (ctx.json) printJson(result);
    else if (result.ok) process.stdout.write(`\n${ctx.theme.paint('green', '✔ 已合流')} ${branch}（${result.mode}）→ ${result.commit?.slice(0, 8) ?? '—'}\n\n`);
    else {
      process.stdout.write(`\n${ctx.theme.paint('red', '✖ 合流失败')} ${result.error ?? ''}\n`);
      if (result.conflicts.length > 0) process.stdout.write(`  冲突：${result.conflicts.join('、')}\n`);
      process.stdout.write('\n');
    }
    return result.ok ? EXIT_CODE.ok : EXIT_CODE.validation;
  }

  if (sub === 'diff') {
    const base = strict(parsed, 'base', '--base HEAD~1') ?? 'HEAD~1';
    const stats = await diffStats(projectDir, base);
    if (ctx.json) printJson(stats);
    else {
      process.stdout.write(`\n${ctx.theme.paint('bold', `差异 ${base}..HEAD`)}：${stats.files} 个文件 · +${stats.added} / -${stats.deleted}\n`);
      for (const entry of stats.entries.slice(0, 30)) process.stdout.write(`  ${entry.binary ? 'BIN' : `+${entry.added}/-${entry.deleted}`}  ${entry.path}\n`);
      process.stdout.write('\n');
    }
    return EXIT_CODE.ok;
  }

  throw new HubError('E_USAGE', `未知 git 子命令：${sub}`, { hint: '可用：status | branches | worktrees | tag | merge | diff' });
}

/* ---------------- repo ---------------- */

async function resolveOwner(parsed: ParsedArgs): Promise<string | undefined> {
  const explicit = strict(parsed, 'owner', '--owner fly233li');
  if (explicit !== undefined) return explicit;
  const status = await githubAuthStatus();
  return status.login ?? undefined;
}

export async function repoCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const sub = parsed.positionals[1] ?? 'plan';
  const projectDir = await resolveProjectDir(parsed, ctx);

  if (sub === 'init') {
    const result = await prepareProjectRepo(projectDir);
    if (ctx.json) printJson(result);
    else {
      process.stdout.write(`\n${ctx.theme.paint('green', '✔ 版本库已就绪')}\n`);
      process.stdout.write(`  ${result.created ? '已初始化 git 仓库' : '已有 git 仓库'}${result.committed ? ' · 已提交基线' : ''}\n`);
      process.stdout.write(`  分支：${result.defaultBranch}（默认）· ${result.devBranch}（集成分支）\n\n`);
    }
    return EXIT_CODE.ok;
  }

  if (sub === 'plan') {
    const owner = await resolveOwner(parsed);
    const auth = await githubAuthStatus();
    let takenNames: string[] = [];
    if (owner !== undefined && strict(parsed, 'owner', '--owner x') === undefined && auth.available && process.env.AIHUB_OFFLINE !== '1') {
      const token = (await resolveGitHubAuth())?.token;
      if (token !== undefined) takenNames = await new GitHubClient(token).listRepoNames(owner);
    }
    const plan = await planProjectRepo({
      projectDir,
      ...(owner !== undefined ? { owner } : {}),
      private: !boolFlag(parsed, 'public'),
      takenNames,
    });
    if (ctx.json) printJson(plan);
    else {
      process.stdout.write(`\n${ctx.theme.paint('bold', 'GitHub 建仓计划')}\n`);
      process.stdout.write(`  仓库：${plan.owner ?? '<未登录>'}/${plan.repoName}（${plan.private ? '私有' : '公开'}）\n`);
      process.stdout.write(`  远端：${plan.remoteUrl ?? '—'}\n`);
      process.stdout.write(`  动作：${plan.action} · topics=${plan.topics.join(', ')}\n`);
      for (const note of plan.notes) process.stdout.write(`  ${ctx.theme.paint('dim', note)}\n`);
      process.stdout.write(ctx.theme.paint('dim', '\n真实建仓/推送需要：aihub repo create --yes\n\n'));
    }
    return EXIT_CODE.ok;
  }

  if (sub === 'create') {
    const owner = await resolveOwner(parsed);
    const auth = await githubAuthStatus();
    if (!auth.available) {
      throw new HubError('E_ENV', '缺少 GitHub 凭据', { hint: '先运行 gh auth login，或设置 GITHUB_TOKEN' });
    }
    if (owner === undefined) throw new HubError('E_ENV', '无法确定 GitHub 账号', { hint: '用 --owner <login> 指定' });
    const yes = boolFlag(parsed, 'yes');
    const resolved = await resolveGitHubAuth();
    if (resolved === null) throw new HubError('E_ENV', '无法获取 GitHub token');
    const result = await createRepoAndPush({
      projectDir,
      client: new GitHubClient(resolved.token),
      owner,
      private: !boolFlag(parsed, 'public'),
      dryRun: !yes,
    });
    if (ctx.json) printJson(result);
    else if (result.ok && !yes) {
      process.stdout.write(`\n${ctx.theme.paint('yellow', '▲ 建仓 dry-run（未写 GitHub）')}\n`);
      process.stdout.write(`  计划：${result.plan.owner}/${result.plan.repoName}（${result.plan.private ? '私有' : '公开'}）\n`);
      process.stdout.write(`  推送前扫描：${result.guard?.checkedFiles ?? 0} 文件 · ${((result.guard?.totalBytes ?? 0) / 1024 / 1024).toFixed(2)} MB · ${result.guard?.ok ? '通过' : '未通过'}\n`);
      process.stdout.write(ctx.theme.paint('dim', '\n确认无误后加 --yes 真正建仓并推送。\n\n'));
    } else if (result.ok) {
      process.stdout.write(`\n${ctx.theme.paint('green', '✔ 仓库已创建并推送')}\n`);
      process.stdout.write(`  ${result.repo?.htmlUrl ?? ''}\n`);
      process.stdout.write(`  推送分支：${result.plan.repoName} 的 main/dev\n\n`);
    } else {
      process.stdout.write(`\n${ctx.theme.paint('red', '✖ 建仓失败')}：${result.error ?? ''}\n`);
      if (result.guard !== null && !result.guard.ok) {
        for (const issue of result.guard.issues) process.stdout.write(`  [${issue.severity}] ${issue.detail}\n`);
      }
      process.stdout.write('\n');
    }
    return result.ok ? EXIT_CODE.ok : EXIT_CODE.validation;
  }

  if (sub === 'push') {
    const yes = boolFlag(parsed, 'yes');
    const result = await pushProject(projectDir, { dryRun: !yes, branches: ['main', 'dev'] });
    if (ctx.json) printJson(result);
    else if (!result.guard.ok) {
      process.stdout.write(`\n${ctx.theme.paint('red', '✖ 推送前扫描未通过')}\n`);
      for (const issue of result.guard.issues) process.stdout.write(`  [${issue.severity}] ${issue.detail}\n`);
      process.stdout.write('\n');
    } else if (result.ok && !yes) {
      process.stdout.write(`\n${ctx.theme.paint('yellow', '▲ 推送 dry-run')}：${result.remoteUrl ?? ''}\n`);
      process.stdout.write(`  扫描 ${result.guard.checkedFiles} 文件 · ${(result.guard.totalBytes / 1024 / 1024).toFixed(2)} MB · 待推分支 ${result.pushedBranches.join(', ')}\n`);
      process.stdout.write(ctx.theme.paint('dim', '\n确认后加 --yes 真正推送。\n\n'));
    } else if (result.ok) {
      process.stdout.write(`\n${ctx.theme.paint('green', '✔ 已推送')} ${result.pushedBranches.join(', ')} → ${result.remoteUrl ?? ''}\n\n`);
    } else {
      process.stdout.write(`\n${ctx.theme.paint('red', '✖ 推送失败')}：${result.error ?? ''}\n\n`);
    }
    return result.ok ? EXIT_CODE.ok : EXIT_CODE.validation;
  }

  if (sub === 'sync') {
    const result = await syncProjectStatus(projectDir, { fetch: true });
    if (ctx.json) printJson(result);
    else {
      process.stdout.write(`\n${ctx.theme.paint('bold', '远端同步')}\n`);
      process.stdout.write(`  远端：${result.remoteUrl ?? '（未配置）'}\n`);
      process.stdout.write(`  当前分支：${result.branch ?? '—'}（ahead ${result.ahead} / behind ${result.behind}）\n`);
      process.stdout.write(`  dev：ahead ${result.devAhead} / behind ${result.devBehind}\n`);
      if (result.error !== null) process.stdout.write(`  ${ctx.theme.paint('yellow', result.error)}\n`);
      process.stdout.write('\n');
    }
    return result.error === null ? EXIT_CODE.ok : EXIT_CODE.validation;
  }

  if (sub === 'guard') {
    const scan = await scanForPush(projectDir);
    if (ctx.json) printJson(scan);
    else {
      process.stdout.write(`\n${ctx.theme.paint('bold', '推送前安全检查')}\n`);
      process.stdout.write(`  ${scan.ok ? ctx.theme.paint('green', '通过') : ctx.theme.paint('red', '未通过')} · ${scan.checkedFiles} 文件 · ${(scan.totalBytes / 1024 / 1024).toFixed(2)} MB\n`);
      for (const issue of scan.issues) process.stdout.write(`  [${issue.severity}] ${issue.detail}\n`);
      process.stdout.write('\n');
    }
    return scan.ok ? EXIT_CODE.ok : EXIT_CODE.validation;
  }

  throw new HubError('E_USAGE', `未知 repo 子命令：${sub}`, { hint: '可用：init | plan | create --yes | push --yes | sync | guard' });
}

/* ---------------- github ---------------- */

export async function githubCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const sub = parsed.positionals[1] ?? 'status';
  if (sub !== 'status' && sub !== 'auth') throw new HubError('E_USAGE', `未知 github 子命令：${sub}`, { hint: '可用：github status' });
  const status = await githubAuthStatus();
  if (ctx.json) printJson(status);
  else {
    process.stdout.write(`\n${ctx.theme.paint('bold', 'GitHub 认证')}\n`);
    process.stdout.write(`  ${status.available ? ctx.theme.paint('green', '● 已认证') : ctx.theme.paint('yellow', '○ 未认证')} · 来源：${status.source ?? '—'}\n`);
    process.stdout.write(`  ${status.login !== null ? `账号：${status.login}` : status.hint}\n\n`);
  }
  return EXIT_CODE.ok;
}

/* ---------------- ticket ---------------- */

export async function ticketCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const sub = parsed.positionals[1] ?? 'list';
  const hub = await openHubOrNull(ctx);
  if (hub === null) throw new HubError('E_ENV', '中枢尚未初始化', { hint: '先运行 aihub init' });
  try {
    const tickets = new TicketsRepo(hub.db);
    if (sub === 'list') {
      const projectSlug = strict(parsed, 'slug', '--slug demo-app');
      const statusFilter = strict(parsed, 'status', '--status open');
      const projectId = projectSlug !== undefined ? (new ProjectsRepo(hub.db).getBySlug(projectSlug)?.id ?? null) : undefined;
      const list = tickets.list({
        ...(statusFilter !== undefined ? { status: statusFilter } : {}),
        ...(projectId !== undefined && projectId !== null ? { projectId } : {}),
      });
      if (ctx.json) printJson(list);
      else {
        process.stdout.write(`\n${ctx.theme.paint('bold', `工单（${list.length}）`)}\n`);
        for (const ticket of list) {
          process.stdout.write(`  ${ticket.id}  [${ticket.severity}] ${ticket.kind} · ${ticket.status} · ${ticket.createdAt.slice(0, 16).replace('T', ' ')}\n`);
        }
        process.stdout.write('\n');
      }
      return EXIT_CODE.ok;
    }
    if (sub === 'show') {
      const id = parsed.positionals[2];
      if (id === undefined) throw new HubError('E_USAGE', '缺少工单 id', { hint: 'aihub ticket list' });
      const ticket = await readConflictTicket({ db: hub.db, hubPaths: hub.paths, ticketId: id });
      if (ticket === null) throw new HubError('E_VALIDATION', `找不到工单：${id}`);
      if (ctx.json) printJson(ticket);
      else process.stdout.write(`\n${JSON.stringify(ticket, null, 2)}\n\n`);
      return EXIT_CODE.ok;
    }
    throw new HubError('E_USAGE', `未知 ticket 子命令：${sub}`, { hint: '可用：ticket list | ticket show <id>' });
  } finally {
    hub.close();
  }
}

export function m4HelpLines(): string[] {
  return [
    '  git                 版本库：status|branches|worktrees|tag|merge|diff',
    '  repo                建仓/推送：init|plan|create --yes|push --yes|sync|guard',
    '  github status       查看 GitHub 认证（gh/PAT）',
    '  ticket list/show    合流冲突等工单',
  ];
}

void path;
