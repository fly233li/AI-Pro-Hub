import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  passportVerifyReportSchema,
  type PassportCheck,
  type PassportVerifyReport,
} from '@aihub/shared';
import { sha256Hex } from '../hash.js';
import { isFile } from '../fs-utils.js';
import { listLogEntries, passportPaths, readPassportState, type PassportState } from './state.js';

const REQUIRED_SECTIONS = ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 'appA', 'appB'] as const;
const SECTION_TITLES: Record<string, string> = {
  s0: '一句话',
  s1: '身份与坐标',
  s2: '目标与非目标',
  s3: '运行手册',
  s4: '结构与模块地图',
  s5: '技术栈与契约',
  s6: '约定与红线',
  s7: '当前状态',
  s8: '交接看板',
  s9: '审计摘要',
  appA: '附录 A 最近会话',
  appB: '附录 B 目录清单',
};

const SECRET_PATTERNS = [
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

interface ParsedPassport {
  data: Record<string, string>;
  body: string;
}

function parseMeta(text: string): ParsedPassport | null {
  const normalized = text.replace(/\r\n/g, '\n');
  const match = /^<!-- aihub:meta\n([\s\S]*?)\n-->\n*/.exec(normalized);
  if (!match) return null;
  const data: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    data[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return { data, body: normalized.slice(match[0].length) };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count++;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

export interface VerifyOptions {
  slug?: string;
}

/**
 * 护照校验：不修改任何文件，只读检查 schema/章节/正文哈希/rev/日志哈希链/必需文档/敏感信息。
 * ok=false 只代表"结构性损坏"，警告项不阻塞。
 */
export async function verifyPassport(projectDir: string, options: VerifyOptions = {}): Promise<PassportVerifyReport> {
  const root = path.resolve(projectDir);
  const paths = passportPaths(root);
  const checks: PassportCheck[] = [];
  const add = (id: string, title: string, status: PassportCheck['status'], detail: string): void => {
    checks.push({ id, title, status, detail });
  };

  let state: PassportState | null = null;
  try {
    state = await readPassportState(root);
    add(
      'state',
      'state.json',
      state ? 'ok' : 'fail',
      state ? `rev=${state.rev} · log.seq=${state.log.seq} · audit=${state.audit.lastRunId ?? '—'}` : 'state.json 缺失或损坏',
    );
  } catch (error) {
    add('state', 'state.json', 'fail', (error as Error).message);
  }

  const passportText = await fsp.readFile(paths.passportFile, 'utf8').catch(() => null);
  if (passportText === null) {
    add('passport', 'PROJECT.md', 'fail', '护照文件不存在');
    return finish(checks, root, options.slug ?? null, null);
  }
  const meta = parseMeta(passportText);
  if (meta === null) {
    add('passport', 'PROJECT.md', 'fail', '缺少 aihub:meta 元数据块（可能被手工覆盖）');
    return finish(checks, root, options.slug ?? null, null);
  }
  add('passport', 'PROJECT.md', 'ok', `meta schema=${meta.data.schema ?? '?'} · rev=${meta.data.rev ?? '?'} · generator=${meta.data.generator ?? '?'}`);

  const expectedSlug = options.slug ?? state?.project.slug ?? null;
  const metaSlug = meta.data.slug ?? null;
  add(
    'meta-identity',
    '元数据一致性',
    expectedSlug !== null && metaSlug === expectedSlug ? 'ok' : 'warn',
    `meta.slug=${metaSlug ?? '—'} · 期望=${expectedSlug ?? '—'}`,
  );

  const bodySha = sha256Hex(meta.body);
  const metaSha = meta.data.bodySha ?? '';
  const stateSha = state?.passport.bodySha ?? '';
  if (metaSha !== bodySha) {
    add('body-sha', '正文哈希', 'fail', `meta.bodySha 与正文不一致（可能被手改）`);
  } else if (stateSha !== metaSha) {
    add('body-sha', '正文哈希', 'warn', `state.passport.bodySha 与 PROJECT.md 不一致（需要重新渲染）`);
  } else {
    add('body-sha', '正文哈希', 'ok', `sha256 匹配（${bodySha.slice(0, 12)}…）`);
  }

  const sectionIssues: string[] = [];
  for (const id of REQUIRED_SECTIONS) {
    const count = countOccurrences(passportText, `<!-- aihub:section id=${id} -->`);
    if (count !== 1) sectionIssues.push(`${id}(${count})`);
  }
  add(
    'sections',
    '章节结构',
    sectionIssues.length === 0 ? 'ok' : 'fail',
    sectionIssues.length === 0 ? `10 个主章节 + 2 个附录齐全（${REQUIRED_SECTIONS.length} 个锚点）` : `章节异常：${sectionIssues.join('、')}`,
  );

  const lineCount = passportText.split('\n').length;
  const stateLines = state?.passport.lines ?? 0;
  const linesOk = lineCount <= 420;
  add(
    'budget',
    '体积预算',
    linesOk ? 'ok' : 'warn',
    `${lineCount} 行（上限 400，state 记录 ${stateLines} 行）${linesOk ? '' : ' · 超限，建议把细节移到 context/'}`,
  );

  const expectedRev = meta.data.rev ?? '';
  add(
    'rev',
    'rev 单调性',
    state !== null && String(state.rev) === expectedRev ? 'ok' : 'warn',
    `meta.rev=${expectedRev || '—'} · state.rev=${state?.rev ?? '—'}`,
  );

  // 日志哈希链
  try {
    const entries = await listLogEntries(root);
    if (entries.length === 0) {
      add('log-chain', '日志哈希链', 'fail', '没有任何日志文件');
    } else {
      const issues: string[] = [];
      let previousHash: string | null = null;
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry) continue;
        if (entry.id !== index + 1) issues.push(`第 ${index + 1} 篇 id=${entry.id}`);
        if (index === 0 && entry.prev !== null) issues.push('首篇 prev 应为 null');
        if (index > 0 && entry.prev !== previousHash) issues.push(`#${entry.id} prev 断链`);
        previousHash = entry.sha;
      }
      add(
        'log-chain',
        '日志哈希链',
        issues.length === 0 ? 'ok' : 'fail',
        issues.length === 0 ? `${entries.length} 篇日志，序号连续、哈希链完整` : `日志链异常：${issues.join('；')}`,
      );
      const indexExists = await isFile(paths.logIndexFile);
      add('log-index', '日志索引', indexExists ? 'ok' : 'warn', indexExists ? 'INDEX.md 存在' : '缺少 INDEX.md');
    }
  } catch (error) {
    add('log-chain', '日志哈希链', 'fail', (error as Error).message);
  }

  // 必需文档与基线
  const requiredFiles: Array<[string, string]> = [
    ['context/architecture.md', '架构说明'],
    ['context/contracts.md', '契约'],
    ['context/conventions.md', '约定'],
    ['handoff/BOARD.md', '看板'],
    ['tasks/TASKS.md', '工单'],
    ['audit/baseline.json', 'L0 基线'],
  ];
  const missing: string[] = [];
  for (const [relativePath, label] of requiredFiles) {
    if (!(await isFile(path.join(paths.aihubDir, relativePath)))) missing.push(label);
  }
  add('required-docs', '配套文档', missing.length === 0 ? 'ok' : 'warn', missing.length === 0 ? '6 个配套文件齐全' : `缺少：${missing.join('、')}`);

  if (state !== null && Object.keys(state.commands).length === 0) {
    add('commands', '验证命令', 'warn', '未识别到任何验证命令，智能体无法自证改动可运行');
  } else if (state !== null) {
    add('commands', '验证命令', 'ok', `已登记 ${Object.keys(state.commands).length} 条命令`);
  }

  // 敏感信息（应只出现在被屏蔽的审计证据里）
  const haystack = [passportText];
  for (const entry of await listLogEntries(root)) {
    haystack.push(await fsp.readFile(entry.file, 'utf8').catch(() => ''));
  }
  const secretHit = haystack.find((text) => SECRET_PATTERNS.some((pattern) => pattern.test(text)));
  add('secrets', '敏感信息', secretHit ? 'warn' : 'ok', secretHit ? '护照/日志中疑似出现明文密钥，请立即清理' : '未在护照与日志中发现明文密钥');

  return finish(checks, root, expectedSlug, state);
}

function finish(checks: PassportCheck[], root: string, slug: string | null, state: PassportState | null): PassportVerifyReport {
  const summary = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status] += 1;
  return passportVerifyReportSchema.parse({
    slug: slug ?? state?.project.slug ?? path.basename(root),
    path: root,
    ok: summary.fail === 0,
    rev: state?.rev ?? null,
    checks,
    summary,
  });
}
