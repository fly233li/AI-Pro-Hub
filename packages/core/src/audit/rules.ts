import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from '../fs-utils.js';
import { sha256Hex } from '../hash.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import { estimateTokens } from '../passport/state.js';
import { listProjectFiles, modulePathOf } from './fingerprint.js';
import type { FindingInput, FindingSeverity } from './lifecycle.js';

export type RuleLanguage = 'ts' | 'js' | 'python' | 'any';

export interface CompiledRule {
  schema: 1;
  id: string;
  name: string;
  ruleId: string;
  severity: FindingSeverity;
  message: string;
  fileGlob: string;
  pattern: string;
  flags: string;
  language: RuleLanguage;
  sourceFingerprint: string | null;
  createdAt: string;
  hits: number;
  enabled: boolean;
  validated: boolean;
}

export interface CompileRuleInput {
  ruleId: string;
  severity: FindingSeverity;
  message: string;
  file?: string | null;
  pattern?: string | null;
  fileGlob?: string | null;
  language?: RuleLanguage | null;
  sourceFingerprint?: string | null;
  now?: Date;
}

const BUILTIN_PATTERNS: Array<{ test: RegExp; pattern: string; glob?: string; language?: RuleLanguage }> = [
  {
    test: /todo|fixme|hack/i,
    pattern: '\\b(TODO|FIXME|HACK|XXX)\\b',
    glob: '**/*.{ts,tsx,js,jsx,mjs,cjs,py,md}',
  },
  {
    test: /console|调试日志/i,
    pattern: 'console\\.(log|debug|info)\\(',
    glob: '**/*.{ts,tsx,js,jsx,mjs,cjs}',
    language: 'js',
  },
  {
    test: /secret|密钥|token|apikey|api[_-]?key/i,
    pattern: '(AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)',
    glob: '**/*',
  },
  {
    test: /eval|动态执行/i,
    pattern: '\\beval\\s*\\(',
    glob: '**/*.{ts,tsx,js,jsx,mjs,cjs,py}',
  },
];

/** 从发现派生可复检规则；没有显式 pattern 时按规则名/消息匹配内置模式 */
export function compileRuleFromFinding(input: CompileRuleInput): { ok: true; rule: CompiledRule } | { ok: false; error: string } {
  let pattern = input.pattern?.trim() ?? '';
  let fileGlob = input.fileGlob?.trim() ?? '';
  let language: RuleLanguage = input.language ?? 'any';
  if (pattern.length === 0) {
    const builtin = BUILTIN_PATTERNS.find((candidate) => candidate.test.test(`${input.ruleId} ${input.message}`));
    if (builtin === undefined) {
      return { ok: false, error: '无法从该发现自动生成确定性规则：请提供 --pattern（正则）与 --file-glob' };
    }
    pattern = builtin.pattern;
    fileGlob = fileGlob.length > 0 ? fileGlob : (builtin.glob ?? '**/*');
    if (builtin.language !== undefined) language = builtin.language;
  }
  if (fileGlob.length === 0) fileGlob = '**/*';
  try {
    new RegExp(pattern, 'gm');
  } catch (error) {
    return { ok: false, error: `正则非法：${error instanceof Error ? error.message : String(error)}` };
  }
  const now = input.now ?? new Date();
  const id = `R-${sha256Hex(`${input.ruleId}|${pattern}|${fileGlob}`).slice(0, 10)}`;
  return {
    ok: true,
    rule: {
      schema: 1,
      id,
      name: input.ruleId,
      ruleId: input.ruleId,
      severity: input.severity,
      message: input.message,
      fileGlob,
      pattern,
      flags: 'gm',
      language,
      sourceFingerprint: input.sourceFingerprint ?? null,
      createdAt: now.toISOString(),
      hits: 0,
      enabled: true,
      validated: false,
    },
  };
}

function globToRegex(glob: string): RegExp {
  let regex = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index] as string;
    if (char === '*' && glob[index + 1] === '*') {
      regex += '.*';
      index++;
    } else if (char === '*') {
      regex += '[^/]*';
    } else if (char === '?') {
      regex += '[^/]';
    } else if (char === '{') {
      const close = glob.indexOf('}', index);
      if (close > index) {
        const options = glob
          .slice(index + 1, close)
          .split(',')
          .map((option) => option.replace(/[.+^${}()|[\]\\]/g, '\\$&'));
        regex += `(${options.join('|')})`;
        index = close;
      } else {
        regex += '\\{';
      }
    } else {
      regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${regex}$`, 'i');
}

const LANGUAGE_EXTENSIONS: Record<Exclude<RuleLanguage, 'any'>, string[]> = {
  ts: ['.ts', '.tsx', '.mts', '.cts'],
  js: ['.js', '.jsx', '.mjs', '.cjs'],
  python: ['.py'],
};

export async function runCompiledRules(
  projectDir: string,
  rules: readonly CompiledRule[],
  options: { files?: readonly string[]; maxFileBytes?: number } = {},
): Promise<FindingInput[]> {
  const root = path.resolve(projectDir);
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024;
  let files: Array<{ rel: string; size: number }>;
  if (options.files !== undefined) {
    files = options.files.map((rel) => ({ rel: rel.replaceAll('\\', '/'), size: 0 }));
  } else {
    files = await listProjectFiles(root);
  }
  const findings: FindingInput[] = [];
  for (const file of files) {
    const normalized = file.rel.replaceAll('\\', '/');
    const extension = path.extname(normalized).toLowerCase();
    const content =
      file.size > maxFileBytes
        ? null
        : await fsp.readFile(path.join(root, normalized), 'utf8').catch(() => null);
    if (content === null) continue;
    for (const rule of rules) {
      if (!rule.enabled) continue;
      if (rule.language !== 'any' && !LANGUAGE_EXTENSIONS[rule.language].includes(extension)) continue;
      if (!globToRegex(rule.fileGlob).test(normalized)) continue;
      let regex: RegExp;
      try {
        regex = new RegExp(rule.pattern, rule.flags.includes('g') ? rule.flags : `${rule.flags}g`);
      } catch {
        continue;
      }
      for (const match of content.matchAll(regex)) {
        const index = match.index ?? 0;
        const line = content.slice(0, index).split('\n').length;
        findings.push({
          ruleId: `rule/${rule.id}`,
          severity: rule.severity,
          file: normalized,
          line,
          message: rule.message,
          evidence: match[0].slice(0, 120),
          modulePath: modulePathOf(normalized),
        });
      }
    }
  }
  return findings;
}

/* ---------------- 持久化 ---------------- */

export function rulesDir(projectDir: string): string {
  return path.join(path.resolve(projectDir), '.aihub', 'rules');
}

export async function persistRule(
  projectDir: string,
  db: SqliteDatabase,
  projectId: string,
  rule: CompiledRule,
  now: Date = new Date(),
): Promise<string> {
  const dir = rulesDir(projectDir);
  await ensureDir(dir);
  const relative = `.aihub/rules/${rule.id}.json`;
  await fsp.writeFile(path.join(dir, `${rule.id}.json`), `${JSON.stringify(rule, null, 2)}\n`, 'utf8');
  db.run(
    `INSERT INTO rules (id, project_id, source, language, body_path, precision, hits, enabled, created_at, name, updated_at)
     VALUES (?, ?, 'generated', ?, ?, NULL, ?, 1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       language = excluded.language,
       body_path = excluded.body_path,
       enabled = excluded.enabled,
       name = excluded.name,
       updated_at = excluded.updated_at`,
    [rule.id, projectId, rule.language, relative, rule.hits, rule.createdAt, rule.name, now.toISOString()],
  );
  return relative;
}

export interface RuleRow {
  id: string;
  name: string | null;
  language: string;
  bodyPath: string;
  enabled: number;
  hits: number;
  createdAt: string;
  updatedAt: string | null;
}

export function listRuleRows(db: SqliteDatabase, projectId: string): RuleRow[] {
  return db
    .all<{ id: string; name: string | null; language: string; body_path: string; enabled: number; hits: number; created_at: string; updated_at: string | null }>(
      'SELECT id, name, language, body_path, enabled, hits, created_at, updated_at FROM rules WHERE project_id = ? ORDER BY created_at DESC',
      [projectId],
    )
    .map((row) => ({
      id: row.id,
      name: row.name,
      language: row.language,
      bodyPath: row.body_path,
      enabled: row.enabled,
      hits: row.hits,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
}

export async function loadCompiledRules(projectDir: string, db: SqliteDatabase, projectId: string): Promise<CompiledRule[]> {
  const rules: CompiledRule[] = [];
  for (const row of listRuleRows(db, projectId)) {
    if (row.enabled !== 1) continue;
    const file = path.join(path.resolve(projectDir), row.bodyPath);
    const raw = await fsp.readFile(file, 'utf8').catch(() => null);
    if (raw === null) continue;
    try {
      const parsed = JSON.parse(raw) as CompiledRule;
      if (parsed.schema === 1 && typeof parsed.pattern === 'string') rules.push(parsed);
    } catch {
      // 忽略损坏规则
    }
  }
  return rules;
}

export function setRuleEnabled(db: SqliteDatabase, ruleId: string, enabled: boolean, now = new Date()): boolean {
  const result = db.run('UPDATE rules SET enabled = ?, updated_at = ? WHERE id = ?', [enabled ? 1 : 0, now.toISOString(), ruleId]);
  return result.changes > 0;
}

/* ---------------- 导出为外部规则引擎 ---------------- */

export function exportRuleToEslint(rule: CompiledRule): string {
  return `// 由 aihub 从发现编译生成（${rule.id}）：可用 scripts 跑
const pattern = new RegExp(${JSON.stringify(rule.pattern)}, ${JSON.stringify(rule.flags)});
module.exports = {
  rules: {
    'aihub/${rule.id}': {
      meta: {
        type: 'problem',
        docs: { description: ${JSON.stringify(rule.message)} },
        schema: [],
        messages: { hit: ${JSON.stringify(rule.message)} },
      },
      create(context) {
        return {
          Program(node) {
            const text = context.getSourceCode().getText();
            let match;
            pattern.lastIndex = 0;
            while ((match = pattern.exec(text)) !== null) {
              context.report({ node, messageId: 'hit', loc: { line: text.slice(0, match.index).split('\\n').length } });
            }
          },
        };
      },
    },
  },
};
`;
}

export function exportRuleToSemgrep(rule: CompiledRule): string {
  const severityMap: Record<FindingSeverity, string> = { P0: 'ERROR', P1: 'ERROR', P2: 'WARNING', P3: 'INFO' };
  return `rules:
  - id: aihub-${rule.id.toLowerCase()}
    languages: [generic]
    severity: ${severityMap[rule.severity]}
    message: ${JSON.stringify(rule.message)}
    pattern-regex: ${JSON.stringify(rule.pattern)}
    paths:
      include:
        - ${JSON.stringify(rule.fileGlob)}
`;
}

/** Ruff 没有自定义正则规则扩展点：导出独立 Python 检查脚本（用 python 跑），而不是伪配置 */
export function exportRuleToRuff(rule: CompiledRule): string {
  return `#!/usr/bin/env python3
"""由 aihub 从发现编译生成（${rule.id}）。Ruff 不支持自定义正则规则，这里导出等价 Python 检查脚本。

用法：python ${rule.id}.py <项目目录或文件...>
"""
import re
import sys
from pathlib import Path

RULE_ID = ${JSON.stringify(rule.id)}
MESSAGE = ${JSON.stringify(rule.message)}
PATTERN = re.compile(${JSON.stringify(rule.pattern)})

def main() -> int:
    paths = [Path(p) for p in sys.argv[1:]]
    files = [p for p in (path for root in paths for path in ([root] if root.is_file() else root.rglob("*"))) if p.is_file()]
    hits = 0
    for file in files:
        try:
            text = file.read_text(encoding="utf-8")
        except Exception:
            continue
        for match in PATTERN.finditer(text):
            line = text.count("\\n", 0, match.start()) + 1
            print(f"{file}:{line}: {RULE_ID} {MESSAGE} :: {match.group(0)[:80]}")
            hits += 1
    return 1 if hits else 0

if __name__ == "__main__":
    raise SystemExit(main())
`;
}

export function exportRule(rule: CompiledRule, format: 'eslint' | 'semgrep' | 'ruff'): string {
  if (format === 'eslint') return exportRuleToEslint(rule);
  if (format === 'semgrep') return exportRuleToSemgrep(rule);
  return exportRuleToRuff(rule);
}

export function ruleTokenEstimate(rule: CompiledRule): number {
  return estimateTokens(JSON.stringify(rule));
}
