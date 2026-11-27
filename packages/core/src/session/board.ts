import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from '../fs-utils.js';
import { passportPaths } from '../passport/state.js';

export interface BoardUpdate {
  nextSteps?: readonly string[];
  risks?: readonly string[];
  handoff?: string;
  clearClaims?: boolean;
  now?: Date;
}

const CLAIMS_HEADING = '## 当前认领';
const NEXT_HEADING = '## 下一步（按优先级）';
const BLOCKED_HEADING = '## 阻塞';
const HANDOFF_HEADING = '## 最近交接';

function sectionBounds(lines: string[], heading: string): { start: number; end: number } | null {
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if ((lines[index] as string).startsWith('## ')) {
      end = index;
      break;
    }
  }
  return { start, end };
}

function replaceSection(lines: string[], heading: string, content: string[]): string[] {
  const bounds = sectionBounds(lines, heading);
  if (bounds === null) {
    return [...lines, '', heading, ...content, ''];
  }
  const before = lines.slice(0, bounds.start + 1);
  const after = lines.slice(bounds.end);
  return [...before, '', ...content, '', ...after];
}

function appendToSection(lines: string[], heading: string, content: string[]): string[] {
  const bounds = sectionBounds(lines, heading);
  if (bounds === null) return [...lines, '', heading, ...content, ''];
  const before = lines.slice(0, bounds.end);
  const after = lines.slice(bounds.end);
  return [...before, ...content, '', ...after];
}

/** 更新交接看板：清理认领、写下一步/阻塞、追加最近交接（保留用户其它内容） */
export async function updateBoard(projectDir: string, update: BoardUpdate): Promise<void> {
  const file = passportPaths(projectDir).boardFile;
  await ensureDir(path.dirname(file));
  let text = '';
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch {
    text = '# 交接看板\n';
  }
  let lines = text.replace(/\r\n/g, '\n').split('\n');

  if (update.clearClaims === true) {
    lines = replaceSection(lines, CLAIMS_HEADING, ['| 作用域 | 智能体 | 会话 | 到期 |', '|---|---|---|---|', '| — | 无 | — | — |']);
  }
  if (update.nextSteps !== undefined) {
    lines = replaceSection(
      lines,
      NEXT_HEADING,
      update.nextSteps.length > 0 ? update.nextSteps.map((step) => `- [ ] ${step}`) : ['- 无（待补充）'],
    );
  }
  if (update.risks !== undefined) {
    lines = replaceSection(lines, BLOCKED_HEADING, update.risks.length > 0 ? update.risks.map((risk) => `- ${risk}`) : ['- 无']);
  }
  if (update.handoff !== undefined && update.handoff.trim().length > 0) {
    const stamp = (update.now ?? new Date()).toISOString().slice(0, 16).replace('T', ' ');
    lines = appendToSection(lines, HANDOFF_HEADING, [`- ${stamp} ${update.handoff.trim()}`]);
  }

  const output = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
  await fsp.writeFile(file, output, 'utf8');
}
