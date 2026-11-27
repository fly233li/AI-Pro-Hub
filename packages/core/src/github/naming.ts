import { pinyin } from 'pinyin-pro';
import { sha256Hex } from '../hash.js';

export const REPO_PREFIX = 'AI-project-';

/** GitHub 仓库名只允许 ASCII；中文先转拼音，再按 slug 规则清洗 */
export function transliterateToSlug(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) return '';
  let romanized = trimmed;
  try {
    romanized = pinyin(trimmed, { toneType: 'none', type: 'array', nonZh: 'consecutive' }).join(' ');
  } catch {
    romanized = trimmed;
  }
  const slug = romanized
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug;
}

export interface RepoNamePlan {
  repoName: string;
  slug: string;
  transliterated: boolean;
  fallback: boolean;
}

/**
 * 生成 GitHub 仓库名：`AI-project-<slug>`。
 * 中文 → 拼音；无法转写（全符号等）→ `proj-<hash6>` 兜底；冲突由调用方加 `-2`。
 */
export function planRepoName(displayName: string, options: { seed?: string } = {}): RepoNamePlan {
  const slug = transliterateToSlug(displayName);
  if (slug.length > 0) {
    return {
      repoName: `${REPO_PREFIX}${slug}`,
      slug,
      transliterated: /[^\x00-\x7F]/.test(displayName),
      fallback: false,
    };
  }
  const seed = options.seed ?? displayName;
  const fallbackSlug = `proj-${sha256Hex(seed).slice(0, 6)}`;
  return { repoName: `${REPO_PREFIX}${fallbackSlug}`, slug: fallbackSlug, transliterated: false, fallback: true };
}

/** 在已有仓库名集合里做冲突避让：foo、foo-2、foo-3… */
export function uniqueRepoName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base.toLowerCase())) return base;
  for (let index = 2; index < 100; index++) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/** 把仓库名反查回项目 slug（AI-project-foo → foo） */
export function slugFromRepoName(repoName: string): string {
  const trimmed = repoName.trim();
  return trimmed.toLowerCase().startsWith(REPO_PREFIX.toLowerCase()) ? trimmed.slice(REPO_PREFIX.length) : trimmed;
}
