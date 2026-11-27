import { runCommand } from '../process.js';
import { HubError } from '../errors.js';
import { GitHubClient } from './client.js';

export interface GitHubAuth {
  token: string;
  source: 'env' | 'gh';
}

/**
 * 解析 GitHub 凭据：优先环境变量（GITHUB_TOKEN / GH_TOKEN），其次复用 `gh auth token`。
 * 只返回内存态 token，不落盘、不打印。注意：不要把 token 放进错误信息。
 */
export async function resolveGitHubAuth(env: NodeJS.ProcessEnv = process.env): Promise<GitHubAuth | null> {
  const fromEnv = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  if (fromEnv && fromEnv.length > 0) return { token: fromEnv, source: 'env' };

  const result = await runCommand('gh', ['auth', 'token'], { timeoutMs: 15_000 });
  if (result.ok) {
    const token = result.stdout.trim();
    if (token.length > 0) return { token, source: 'gh' };
  }
  return null;
}

export interface GitHubAuthStatus {
  available: boolean;
  source: 'env' | 'gh' | null;
  login: string | null;
  hint: string;
}

/** 只读探测（不返回 token），用于 CLI 展示与 doctor */
export async function githubAuthStatus(env: NodeJS.ProcessEnv = process.env): Promise<GitHubAuthStatus> {
  const auth = await resolveGitHubAuth(env);
  if (auth === null) {
    return {
      available: false,
      source: null,
      login: null,
      hint: '未检测到 GitHub 凭据：先运行 gh auth login，或设置 GITHUB_TOKEN（仅本次进程）',
    };
  }
  const userResult = await new GitHubClient(auth.token).getUser();
  const login = userResult.ok ? userResult.data.login : null;
  return {
    available: true,
    source: auth.source,
    login,
    hint: login === null ? '凭据可用，但读取账号失败（检查网络/代理）' : `已登录：${login}`,
  };
}

export function requireGitHubAuth(auth: GitHubAuth | null): GitHubAuth {
  if (auth === null) {
    throw new HubError('E_ENV', '缺少 GitHub 凭据', {
      hint: '先运行 gh auth login（推荐），或设置 GITHUB_TOKEN 环境变量后重试',
    });
  }
  return auth;
}
