import { HubError } from '../errors.js';
import { readPassportState, type PassportState } from '../passport/state.js';
import {
  aheadBehind,
  branchExists,
  createBranch,
  currentBranch,
  ensureRepo,
  fetchRemote,
  isGitRepo,
  push,
  remoteUrl,
  setRemote,
} from '../git/index.js';
import { commitAll, gitStatus } from '../session/git.js';
import type { GitHubClient, GitHubRepoInfo } from './client.js';
import { planRepoName, uniqueRepoName } from './naming.js';
import { scanForPush, type PushGuardResult } from './push-guard.js';

export interface RepoPlan {
  projectDir: string;
  displayName: string;
  slug: string;
  owner: string | null;
  repoName: string;
  remoteUrl: string | null;
  private: boolean;
  description: string;
  topics: string[];
  action: 'create' | 'adopt' | 'need-auth';
  existingRemote: string | null;
  notes: string[];
}

function descriptionFor(state: PassportState): string {
  const text = `AI 项目：${state.project.displayName}（由 AI-Pro Hub 管理，含机器可读护照）`;
  return text.slice(0, 350);
}

function topicsFor(state: PassportState): string[] {
  const topics = ['ai-project', 'aihub'];
  if (state.project.displayName.length > 0) topics.push('ai-managed');
  return [...new Set(topics)];
}

function repoNameFromRemote(remote: string): string | null {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote.trim());
  return match?.[2] ?? null;
}

/** 生成建仓计划（不写文件、不调 GitHub 写接口） */
export async function planProjectRepo(options: {
  projectDir: string;
  owner?: string | null;
  private?: boolean;
  takenNames?: string[];
  existingRemote?: string | null;
}): Promise<RepoPlan> {
  const state = await readPassportState(options.projectDir);
  if (state === null) throw new HubError('E_ENV', '项目缺少护照，无法建仓', { hint: '先运行 aihub import' });
  const existingRemote = options.existingRemote !== undefined ? options.existingRemote : await remoteUrl(options.projectDir);
  const owner = options.owner ?? null;
  const notes: string[] = [];

  if (existingRemote !== null && existingRemote.length > 0) {
    const existingName = repoNameFromRemote(existingRemote);
    if (existingName !== null) {
      return {
        projectDir: options.projectDir,
        displayName: state.project.displayName,
        slug: state.project.slug,
        owner: /github\.com[/:]([^/]+)\//.exec(existingRemote)?.[1] ?? owner,
        repoName: existingName,
        remoteUrl: existingRemote,
        private: options.private ?? true,
        description: descriptionFor(state),
        topics: topicsFor(state),
        action: 'adopt',
        existingRemote,
        notes: ['项目已绑定 GitHub 远端，将复用该仓库'],
      };
    }
    notes.push(`现有 origin 不是 GitHub 仓库（${existingRemote}），建仓后会被替换`);
  }

  const namePlan = planRepoName(state.project.displayName, { seed: state.project.slug });
  const taken = new Set((options.takenNames ?? []).map((name) => name.toLowerCase()));
  const repoName = uniqueRepoName(namePlan.repoName, taken);
  if (repoName !== namePlan.repoName) notes.push(`仓库名冲突，已避让为 ${repoName}`);
  if (namePlan.transliterated) notes.push(`中文项目名已转写为拼音：${namePlan.slug}`);
  if (namePlan.fallback) notes.push('项目名无法转写，使用哈希兜底名');

  return {
    projectDir: options.projectDir,
    displayName: state.project.displayName,
    slug: state.project.slug,
    owner,
    repoName,
    remoteUrl: owner !== null ? `https://github.com/${owner}/${repoName}.git` : null,
    private: options.private ?? true,
    description: descriptionFor(state),
    topics: topicsFor(state),
    action: owner === null ? 'need-auth' : 'create',
    existingRemote,
    notes,
  };
}

export interface PrepareRepoResult {
  created: boolean;
  committed: boolean;
  defaultBranch: string;
  devBranch: string;
  commit: string | null;
}

/** 建仓/推送前准备：确保 git 仓库、提交基线、创建 dev 分支 */
export async function prepareProjectRepo(
  projectDir: string,
  options: { defaultBranch?: string; devBranch?: string } = {},
): Promise<PrepareRepoResult> {
  const defaultBranch = options.defaultBranch ?? 'main';
  const devBranch = options.devBranch ?? 'dev';
  let created = false;
  if (!(await isGitRepo(projectDir))) {
    await ensureRepo(projectDir, { defaultBranch, commitMessage: 'chore(aihub): 初始化版本库基线' });
    created = true;
  }
  let committed = false;
  let commit: string | null = null;
  const status = await gitStatus(projectDir);
  if (status.dirty) {
    const result = await commitAll(projectDir, {
      message: 'chore(aihub): 建立版本库基线',
      sessionId: 'repo-init',
      agent: 'aihub',
      phase: 'finish',
    });
    if (!result.ok) throw new HubError('E_FS', result.error, { ...(result.hint !== undefined ? { hint: result.hint } : {}) });
    committed = true;
    commit = result.commit;
  }
  const current = (await currentBranch(projectDir)) ?? defaultBranch;
  if (!(await branchExists(projectDir, devBranch))) {
    const createdBranch = await createBranch(projectDir, devBranch, current);
    if (!createdBranch.ok) throw new HubError('E_FS', createdBranch.error);
  }
  return { created, committed, defaultBranch: current, devBranch, commit };
}

export interface PushResult {
  ok: boolean;
  guard: PushGuardResult;
  pushedBranches: string[];
  remoteUrl: string | null;
  error: string | null;
}

/** 推送前跑安全扫描，然后 push 指定分支 */
export async function pushProject(
  projectDir: string,
  options: { branches?: string[]; remote?: string; dryRun?: boolean; token?: string } = {},
): Promise<PushResult> {
  const guard = await scanForPush(projectDir);
  const remote = await remoteUrl(projectDir);
  if (!guard.ok) {
    return { ok: false, guard, pushedBranches: [], remoteUrl: remote, error: '推送前安全检查未通过' };
  }
  if (remote === null) {
    return { ok: false, guard, pushedBranches: [], remoteUrl: null, error: '项目还没有配置 origin 远端' };
  }
  const branches = options.branches ?? ['main', 'dev'];
  if (options.dryRun === true) {
    return { ok: true, guard, pushedBranches: branches, remoteUrl: remote, error: null };
  }
  const result = await push(projectDir, {
    remote: options.remote ?? 'origin',
    branches,
    setUpstream: true,
    ...(options.token !== undefined ? { token: options.token } : {}),
  });
  return {
    ok: result.ok,
    guard,
    pushedBranches: result.ok ? branches : [],
    remoteUrl: remote,
    error: result.ok ? null : (result.error ?? '推送失败'),
  };
}

export interface CreateRepoResult {
  ok: boolean;
  plan: RepoPlan;
  repo: GitHubRepoInfo | null;
  guard: PushGuardResult | null;
  pushed: boolean;
  error: string | null;
}

/**
 * 建私有仓 + 推送（真实外部写操作）。dryRun 只返回计划，不创建。
 * 调用方（CLI）必须显式 --yes 才会走到这里。
 */
export async function createRepoAndPush(options: {
  projectDir: string;
  client: GitHubClient;
  owner: string;
  private?: boolean;
  dryRun?: boolean;
  defaultBranch?: string;
  devBranch?: string;
  token?: string;
}): Promise<CreateRepoResult> {
  const takenNames = await options.client.listRepoNames(options.owner);
  let plan = await planProjectRepo({
    projectDir: options.projectDir,
    owner: options.owner,
    ...(options.private !== undefined ? { private: options.private } : {}),
    takenNames,
  });

  const prepared = await prepareProjectRepo(options.projectDir, {
    ...(options.defaultBranch !== undefined ? { defaultBranch: options.defaultBranch } : {}),
    ...(options.devBranch !== undefined ? { devBranch: options.devBranch } : {}),
  });
  const branches = [prepared.defaultBranch, prepared.devBranch];
  const guard = await scanForPush(options.projectDir);
  if (!guard.ok) return { ok: false, plan, repo: null, guard, pushed: false, error: '推送前安全检查未通过' };
  if (options.dryRun === true) {
    return { ok: true, plan, repo: null, guard, pushed: false, error: null };
  }
  if (plan.action === 'need-auth') {
    return { ok: false, plan, repo: null, guard, pushed: false, error: '缺少 GitHub 账号信息' };
  }

  let repo: GitHubRepoInfo | null = null;
  if (plan.action === 'create') {
    const created = await options.client.createRepo({
      name: plan.repoName,
      private: plan.private,
      description: plan.description,
      topics: plan.topics,
      autoInit: false,
    });
    if (!created.ok) {
      return { ok: false, plan, repo: null, guard, pushed: false, error: `建仓失败（${created.status}）：${created.message}` };
    }
    repo = created.data;
  } else {
    const adopted = await options.client.getRepo(plan.owner ?? options.owner, plan.repoName);
    if (!adopted.ok) {
      return { ok: false, plan, repo: null, guard, pushed: false, error: `读取现有仓库失败（${adopted.status}）：${adopted.message}` };
    }
    repo = adopted.data;
  }

  const set = await setRemote(options.projectDir, repo.cloneUrl);
  if (!set.ok) return { ok: false, plan, repo, guard, pushed: false, error: set.error ?? '设置 origin 失败' };

  // 空仓库首次推送必须先推默认分支；分支可能与远端已存在内容冲突时给出明确错误
  const pushResult = await push(options.projectDir, {
    branches,
    setUpstream: true,
    ...(options.token !== undefined ? { token: options.token } : {}),
  });
  if (!pushResult.ok) {
    return { ok: false, plan, repo, guard, pushed: false, error: `建仓成功但推送失败：${pushResult.error ?? ''}` };
  }
  await options.client.setTopics(`${repo.owner}/${repo.name}`, plan.topics);

  plan = { ...plan, action: 'adopt', remoteUrl: repo.cloneUrl };
  return { ok: true, plan, repo, guard, pushed: true, error: null };
}

export interface SyncStatus {
  fetched: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  devAhead: number;
  devBehind: number;
  remoteUrl: string | null;
  error: string | null;
}

/** 拉取远端并报告当前分支/dev 的领先落后情况 */
export async function syncProjectStatus(projectDir: string, options: { fetch?: boolean } = {}): Promise<SyncStatus> {
  const remote = await remoteUrl(projectDir);
  if (remote === null) {
    return { fetched: false, branch: null, ahead: 0, behind: 0, devAhead: 0, devBehind: 0, remoteUrl: null, error: '项目还没有配置 origin' };
  }
  const fetched = options.fetch === true ? await fetchRemote(projectDir, 'origin', { prune: true }) : { ok: true };
  const branch = await currentBranch(projectDir);
  const currentStatus = branch !== null ? await aheadBehind(projectDir, `origin/${branch}`, branch) : null;
  const devStatus = (await branchExists(projectDir, 'dev')) ? await aheadBehind(projectDir, 'origin/dev', 'dev') : null;
  return {
    fetched: fetched.ok,
    branch,
    ahead: currentStatus?.ahead ?? 0,
    behind: currentStatus?.behind ?? 0,
    devAhead: devStatus?.ahead ?? 0,
    devBehind: devStatus?.behind ?? 0,
    remoteUrl: remote,
    error: fetched.ok ? null : (fetched.error ?? 'fetch 失败'),
  };
}
