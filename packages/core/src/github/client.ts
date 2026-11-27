export interface GitHubUser {
  login: string;
  name: string | null;
  htmlUrl: string;
}

export interface GitHubRepoInfo {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  cloneUrl: string;
  topics: string[];
  exists: boolean;
}

export type GitHubResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; message: string };

export interface CreateRepoInput {
  name: string;
  private: boolean;
  description: string;
  topics: string[];
  autoInit: boolean;
}

const API_BASE = 'https://api.github.com';

function timeoutSignal(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}

/**
 * 极简 GitHub REST 客户端（只做 M4 需要的仓库/用户/PR/主题）。
 * token 只放在请求头里；错误信息会剔除 token。
 */
export class GitHubClient {
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;

  constructor(token: string, options: { fetchImpl?: typeof fetch; apiBase?: string } = {}) {
    this.token = token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBase = options.apiBase ?? API_BASE;
  }

  private sanitize(message: string): string {
    return this.token.length > 0 ? message.replaceAll(this.token, '***') : message;
  }

  async request<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<GitHubResult<T>> {
    const url = path.startsWith('http') ? path : `${this.apiBase}${path}`;
    try {
      const response = await this.fetchImpl(url, {
        method: options.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'aihub',
          ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: timeoutSignal(30_000),
      });
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!response.ok) {
        const message =
          parsed !== null && typeof parsed === 'object' && 'message' in parsed && typeof (parsed as { message?: unknown }).message === 'string'
            ? (parsed as { message: string }).message
            : text.slice(0, 300);
        return { ok: false, status: response.status, message: this.sanitize(message) };
      }
      return { ok: true, data: parsed as T };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        message: this.sanitize(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async getUser(): Promise<GitHubResult<GitHubUser>> {
    const result = await this.request<{ login: string; name: string | null; html_url: string }>('/user');
    if (!result.ok) return result;
    return { ok: true, data: { login: result.data.login, name: result.data.name, htmlUrl: result.data.html_url } };
  }

  async getRepo(owner: string, name: string): Promise<GitHubResult<GitHubRepoInfo>> {
    const result = await this.request<{
      full_name: string;
      name: string;
      owner: { login: string };
      private: boolean;
      default_branch: string;
      html_url: string;
      clone_url: string;
      topics?: string[];
    }>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`);
    if (!result.ok) return result;
    const data = result.data;
    return {
      ok: true,
      data: {
        fullName: data.full_name,
        name: data.name,
        owner: data.owner.login,
        private: data.private,
        defaultBranch: data.default_branch,
        htmlUrl: data.html_url,
        cloneUrl: data.clone_url,
        topics: data.topics ?? [],
        exists: true,
      },
    };
  }

  async repoExists(owner: string, name: string): Promise<boolean> {
    const result = await this.request(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`);
    return result.ok;
  }

  async listRepoNames(owner: string): Promise<string[]> {
    const names: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const result = await this.request<Array<{ name: string }>>(
        `/users/${encodeURIComponent(owner)}/repos?per_page=100&page=${page}&type=owner`,
      );
      if (!result.ok) break;
      names.push(...result.data.map((repo) => repo.name));
      if (result.data.length < 100) break;
    }
    return names;
  }

  async createRepo(input: CreateRepoInput): Promise<GitHubResult<GitHubRepoInfo>> {
    const result = await this.request<{
      full_name: string;
      name: string;
      owner: { login: string };
      private: boolean;
      default_branch: string;
      html_url: string;
      clone_url: string;
    }>('/user/repos', {
      method: 'POST',
      body: { name: input.name, private: input.private, description: input.description, auto_init: input.autoInit, has_issues: true },
    });
    if (!result.ok) return result;
    const data = result.data;
    if (input.topics.length > 0) {
      await this.setTopics(input.name.split('/').pop() ?? input.name, input.topics);
    }
    return {
      ok: true,
      data: {
        fullName: data.full_name,
        name: data.name,
        owner: data.owner.login,
        private: data.private,
        defaultBranch: data.default_branch,
        htmlUrl: data.html_url,
        cloneUrl: data.clone_url,
        topics: input.topics,
        exists: true,
      },
    };
  }

  async setTopics(repoName: string, topics: string[]): Promise<GitHubResult<{ topics: string[] }>> {
    return this.request(`/repos/${encodeURIComponent(repoName)}/topics`, {
      method: 'PUT',
      body: { names: topics.map((topic) => topic.toLowerCase().replace(/[^a-z0-9-]/g, '-')).slice(0, 20) },
    });
  }

  async createPullRequest(input: {
    owner: string;
    repo: string;
    title: string;
    head: string;
    base: string;
    body?: string;
  }): Promise<GitHubResult<{ number: number; htmlUrl: string }>> {
    const result = await this.request<{ number: number; html_url: string }>(`/repos/${input.owner}/${input.repo}/pulls`, {
      method: 'POST',
      body: { title: input.title, head: input.head, base: input.base, ...(input.body !== undefined ? { body: input.body } : {}) },
    });
    if (!result.ok) return result;
    return { ok: true, data: { number: result.data.number, htmlUrl: result.data.html_url } };
  }
}
