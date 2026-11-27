import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from '../fs-utils.js';
import { passportPaths } from '../passport/state.js';

export const MANAGED_BEGIN = '<!-- AIHUB:BEGIN managed by AI-Pro Hub — 不要手改本块 -->';
export const MANAGED_END = '<!-- AIHUB:END -->';

export function managedBlock(slug: string): string {
  return [
    MANAGED_BEGIN,
    '## 本项目由 AI-Pro Hub 管理',
    '',
    `项目 slug：\`${slug}\`。开工前先读 \`.aihub/PROJECT.md\`，不要整仓乱翻。`,
    '',
    '```bash',
    '# 1) 拿上下文（L1 默认，含命令/红线/看板/相关模块）',
    'aihub context --level 1',
    '# 2) 开始会话（拿到租约与上下文包）',
    'aihub session begin --agent <codex|dsh|claude> --intent "本轮要做什么" --scope "src/**"',
    '# 3) 开发中提交检查点（自动 git commit + trailers）',
    'aihub session checkpoint --summary "..."',
    '# 4) 结束前验证（跑护照里的 test/lint/build）',
    'aihub session validate',
    '# 5) 收尾（写日志 + 更新护照/看板 + 释放租约）',
    'aihub session finish --status done --summary "..." --next "下一步 1|下一步 2"',
    '```',
    '',
    '规则：不要手改 `.aihub/` 下生成物；日志只追加；受保护路径见护照第 6 节；结束前必须通过验证。',
    MANAGED_END,
  ].join('\n');
}

export interface InjectOptions {
  projectDir: string;
  slug: string;
  files?: string[];
  now?: Date;
}

export interface InjectResult {
  updated: string[];
  unchanged: string[];
  backups: string[];
}

function replaceBlock(existing: string, block: string): string {
  const begin = existing.indexOf(MANAGED_BEGIN);
  const end = existing.indexOf(MANAGED_END);
  if (begin >= 0 && end > begin) {
    const before = existing.slice(0, begin).replace(/\s+$/, '');
    const after = existing.slice(end + MANAGED_END.length).trim();
    return `${before}${before.length > 0 ? '\n\n' : ''}${block}${after.length > 0 ? `\n\n${after}` : ''}\n`;
  }
  if (existing.trim().length === 0) return `${block}\n`;
  return `${existing.replace(/\s+$/, '')}\n\n${block}\n`;
}

/**
 * 把受管块注入 AGENTS.md / CLAUDE.md。已有内容保留；同内容不重写；
 * 修改前把原文件备份到 `.aihub/backups/inject/`。
 */
export async function injectManagedBlocks(options: InjectOptions): Promise<InjectResult> {
  const projectDir = path.resolve(options.projectDir);
  const block = managedBlock(options.slug);
  const targets = options.files ?? ['AGENTS.md', 'CLAUDE.md'];
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(passportPaths(projectDir).aihubDir, 'backups', 'inject');
  const result: InjectResult = { updated: [], unchanged: [], backups: [] };

  for (const target of targets) {
    const file = path.join(projectDir, target);
    let existing = '';
    try {
      existing = await fsp.readFile(file, 'utf8');
    } catch {
      existing = '';
    }
    const next = replaceBlock(existing, block);
    if (existing === next) {
      result.unchanged.push(target);
      continue;
    }
    if (existing.trim().length > 0) {
      await ensureDir(backupDir);
      const backup = path.join(backupDir, `${target.replaceAll('\\', '_')}.${stamp}.bak`);
      await fsp.writeFile(backup, existing, 'utf8');
      result.backups.push(backup);
    }
    await fsp.writeFile(file, next, 'utf8');
    result.updated.push(target);
  }

  return result;
}

/** 检查受管块是否已存在且为最新内容 */
export async function isManagedBlockCurrent(projectDir: string, slug: string, target = 'AGENTS.md'): Promise<boolean> {
  try {
    const text = await fsp.readFile(path.join(path.resolve(projectDir), target), 'utf8');
    return text.includes(managedBlock(slug));
  } catch {
    return false;
  }
}
