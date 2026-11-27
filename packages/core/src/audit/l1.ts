import fsp from 'node:fs/promises';
import path from 'node:path';
import { estimateTokens } from '../passport/state.js';
import type { SqliteDatabase } from '../store/sqlite.js';
import { listProjectFiles, modulePathOf } from './fingerprint.js';
import { planIncrementalAudit, type IncrementalAuditPlan } from './incremental.js';
import { runCompiledRules, type CompiledRule } from './rules.js';
import type { FindingSeverity } from './lifecycle.js';

export interface L1PackOptions {
  projectDir: string;
  budget?: number;
  task?: string;
  plan?: IncrementalAuditPlan;
  db?: SqliteDatabase;
  projectId?: string;
  rules?: readonly CompiledRule[];
  maxFileChars?: number;
  now?: Date;
}

export interface L1PrecheckFinding {
  ruleId: string;
  severity: FindingSeverity;
  file: string;
  line: number | null;
  message: string;
  evidence: string | null;
}

export interface L1AuditPack {
  schema: 1;
  generatedAt: string;
  markdown: string;
  prompt: string;
  tokens: number;
  budget: number;
  plan: IncrementalAuditPlan;
  auditedModules: string[];
  includedModules: string[];
  skippedModules: string[];
  precheckFindings: L1PrecheckFinding[];
  openFindings: number;
}

interface OpenFindingRow {
  rule_id: string;
  severity: FindingSeverity;
  file: string | null;
  message: string | null;
  module_path: string | null;
}

/**
 * L1 审计包（默认 8k token 预算）：只装"变更模块 + 依赖方"的代码与上下文，
 * 附带确定性规则预检结果（LLM 不重复判断），要求智能体输出结构化 JSON findings。
 * 不调用 LLM；真正的审计由智能体执行后回填。
 */
export async function buildL1AuditPack(options: L1PackOptions): Promise<L1AuditPack> {
  const projectDir = path.resolve(options.projectDir);
  const budget = options.budget ?? 8000;
  const maxFileChars = options.maxFileChars ?? 4000;
  const now = options.now ?? new Date();
  const plan =
    options.plan ??
    (await planIncrementalAudit({
      projectDir,
      ...(options.db !== undefined ? { db: options.db } : {}),
      ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
      persist: false,
      now,
    }));

  const allFiles = await listProjectFiles(projectDir);
  const modules = new Map<string, Array<{ rel: string; size: number }>>();
  for (const file of allFiles) {
    const module = modulePathOf(file.rel);
    const group = modules.get(module) ?? [];
    group.push(file);
    modules.set(module, group);
  }

  const openFindings =
    options.db !== undefined && options.projectId !== undefined
      ? options.db.all<OpenFindingRow>(
          `SELECT rule_id, severity, file, message, module_path FROM findings WHERE project_id = ? AND status = 'open' ORDER BY severity ASC LIMIT 50`,
          [options.projectId],
        )
      : [];
  const relevantOpen = openFindings.filter((finding) => finding.module_path === null || plan.auditedModules.includes(finding.module_path));

  const precheck: L1PrecheckFinding[] = [];
  if (options.rules !== undefined && options.rules.length > 0 && plan.changedFiles.length + plan.addedFiles.length > 0) {
    const raw = await runCompiledRules(projectDir, options.rules, { files: [...plan.changedFiles, ...plan.addedFiles] });
    for (const finding of raw) {
      precheck.push({
        ruleId: finding.ruleId,
        severity: finding.severity,
        file: finding.file ?? '',
        line: finding.line ?? null,
        message: finding.message,
        evidence: finding.evidence ?? null,
      });
    }
  }

  const header = [
    '# AIHUB L1 增量审计包',
    '',
    `> budget=${budget} · 变更模块 ${plan.auditedModules.length} · 跳过 ${plan.skippedModules.length} · 规则预检 ${precheck.length} 条`,
    `> 任务：审计下面模块的变更与依赖影响。只输出 JSON findings（不要重复报告"规则预检"里已列出的命中）。`,
    '',
    '## 输出格式（严格 JSON 数组，无其它文字）',
    '```json',
    '[{"ruleId":"custom/xxx","severity":"P1","file":"src/a.ts","line":12,"message":"问题描述","patternSuggestion":"可用于复检的正则"}]',
    '```',
    '',
    '## 审计范围',
    `- 变更文件：${[...plan.changedFiles, ...plan.addedFiles].slice(0, 30).join('、') || '无'}`,
    `- 需审计模块：${plan.auditedModules.join('、') || '无'}`,
    `- 跳过模块（指纹未变）：${plan.skippedModules.slice(0, 30).join('、') || '无'}`,
    '',
  ].join('\n');

  const precheckSection =
    precheck.length === 0
      ? ''
      : [
          '## 确定性规则预检（已确认，LLM 不要重复报）',
          '',
          ...precheck.map((hit) => `- [${hit.severity}] \`${hit.ruleId}\` ${hit.file}${hit.line !== null ? `:${hit.line}` : ''} — ${hit.message}${hit.evidence !== null ? `（${hit.evidence}）` : ''}`),
          '',
        ].join('\n');

  const openSection =
    relevantOpen.length === 0
      ? ''
      : [
          '## 现有未决发现（不要重复报，除非你确认已变化）',
          '',
          ...relevantOpen.slice(0, 20).map((finding) => `- [${finding.severity}] \`${finding.rule_id}\` ${finding.file ?? '—'} — ${finding.message ?? ''}`),
          '',
        ].join('\n');

  const orderedModules = [
    ...plan.decisions.filter((decision) => decision.reason === 'changed').map((decision) => decision.module),
    ...plan.decisions.filter((decision) => decision.reason === 'dependent').map((decision) => decision.module),
    ...plan.decisions.filter((decision) => decision.reason === 'new').map((decision) => decision.module),
  ];

  let markdown = `${header}${precheckSection}${openSection}`;
  let used = estimateTokens(markdown);
  const includedModules: string[] = [];
  const skippedModules: string[] = [];

  const changedFiles = new Set([...plan.changedFiles, ...plan.addedFiles]);
  for (const module of orderedModules) {
    const moduleFiles = modules.get(module) ?? [];
    if (moduleFiles.length === 0) continue;
    const sorted = [...moduleFiles].sort((a, b) => {
      const left = changedFiles.has(a.rel) ? 0 : 1;
      const right = changedFiles.has(b.rel) ? 0 : 1;
      return left - right || a.rel.localeCompare(b.rel);
    });
    const sectionHeader = `\n## 模块 \`${module}\`（${sorted.length} 个文件）\n\n`;
    if (used + estimateTokens(sectionHeader) > budget) {
      skippedModules.push(module);
      continue;
    }
    markdown += sectionHeader;
    used += estimateTokens(sectionHeader);
    let includedAny = false;
    for (const file of sorted) {
      const content = await fsp.readFile(path.join(projectDir, file.rel), 'utf8').catch(() => null);
      if (content === null) continue;
      const truncated = content.length > maxFileChars ? `${content.slice(0, maxFileChars)}\n…（已截断）` : content;
      const block = `### \`${file.rel}\`\n\n\`\`\`\n${truncated}\n\`\`\`\n\n`;
      const cost = estimateTokens(block);
      if (used + cost > budget) {
        const remaining = budget - used;
        if (remaining > 120) {
          const head = content.slice(0, Math.max(80, Math.floor(maxFileChars * (remaining / Math.max(cost, 200)))));
          const compact = `### \`${file.rel}\`（截断）\n\n\`\`\`\n${head}\n…\n\`\`\`\n\n`;
          markdown += compact;
          used += estimateTokens(compact);
          includedAny = true;
        }
        break;
      }
      markdown += block;
      used += cost;
      includedAny = true;
    }
    if (includedAny) includedModules.push(module);
    else skippedModules.push(module);
  }

  markdown += `\n---\n\n> 只审计以上内容；未列出的模块指纹未变，已跳过。缺少上下文时用 project.context 补充，不要整仓扫描。\n`;

  return {
    schema: 1,
    generatedAt: now.toISOString(),
    markdown,
    prompt: markdown,
    tokens: estimateTokens(markdown),
    budget,
    plan,
    auditedModules: plan.auditedModules,
    includedModules,
    skippedModules,
    precheckFindings: precheck,
    openFindings: relevantOpen.length,
  };
}
