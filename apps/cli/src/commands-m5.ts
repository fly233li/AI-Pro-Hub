import { EXIT_CODE } from '@aihub/shared';
import {
  HubError,
  buildL1AuditPack,
  compileRuleFromFinding,
  exportRule,
  listAuditModuleStates,
  listRuleRows,
  loadCompiledRules,
  openHub,
  planIncrementalAudit,
  ProjectsRepo,
  readPassportState,
  recordAuditModules,
  runCompiledRules,
  runL0Baseline,
  saveBaselineToDb,
  setRuleEnabled,
  syncFindingsToDb,
  type CompiledRule,
  type FindingSeverity,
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

function splitList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(/[,;|]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function severityOf(raw: string | undefined): FindingSeverity {
  if (raw === undefined) return 'P2';
  if (raw !== 'P0' && raw !== 'P1' && raw !== 'P2' && raw !== 'P3') {
    throw new HubError('E_USAGE', `非法 --severity：${raw}`, { hint: 'P0|P1|P2|P3' });
  }
  return raw;
}

interface AuditContext {
  projectDir: string;
  projectId: string;
  db: Awaited<ReturnType<typeof openHub>>['db'];
  slug: string;
  close: () => void;
}

async function openAuditContext(parsed: ParsedArgs, ctx: CliContext): Promise<AuditContext> {
  const projectDir = await resolveProjectDir(parsed, ctx);
  const hub = await openHubOrNull(ctx);
  if (hub === null) throw new HubError('E_ENV', '中枢尚未初始化', { hint: '先运行 aihub init' });
  const state = await readPassportState(projectDir);
  if (state === null) throw new HubError('E_ENV', '项目缺少护照');
  const project = new ProjectsRepo(hub.db).getBySlug(state.project.slug);
  if (project === null) throw new HubError('E_VALIDATION', `中枢里找不到项目：${state.project.slug}`, { hint: 'aihub import 先导入' });
  return { projectDir, projectId: project.id, db: hub.db, slug: state.project.slug, close: () => hub.close() };
}

async function planFor(parsed: ParsedArgs, context: AuditContext, persist = true) {
  const closureDepth = strict(parsed, 'closure-depth', '--closure-depth 2');
  return planIncrementalAudit({
    projectDir: context.projectDir,
    db: context.db,
    projectId: context.projectId,
    persist,
    ...(closureDepth !== undefined ? { closureDepth: Number(closureDepth) } : {}),
  });
}

function printPlanSummary(plan: Awaited<ReturnType<typeof planIncrementalAudit>>, theme: CliContext['theme']): void {
  process.stdout.write(`\n${theme.paint('bold', '增量审计计划')}\n`);
  process.stdout.write(`  文件 ${plan.fileCount} · 变更 ${plan.changedFiles.length} · 新增 ${plan.addedFiles.length} · 删除 ${plan.deletedFiles.length}\n`);
  process.stdout.write(`  需审计模块：${plan.auditedModules.join('、') || '无'}\n`);
  process.stdout.write(`  跳过模块：${plan.skippedModules.length} 个（缓存命中 ${(plan.cacheHitRate * 100).toFixed(1)}%）\n`);
  process.stdout.write(`  token：全量 ${plan.estimatedFullTokens} → 增量 ${plan.estimatedIncrementalTokens}（省 ${plan.savedPercent.toFixed(1)}%）\n\n`);
}

export async function auditCommand(parsed: ParsedArgs, ctx: CliContext): Promise<number> {
  const sub = parsed.positionals[1] ?? 'plan';
  const context = await openAuditContext(parsed, ctx);
  try {
    if (sub === 'plan' || sub === 'explain') {
      const plan = await planFor(parsed, context);
      if (ctx.json) {
        printJson(plan);
        return EXIT_CODE.ok;
      }
      if (sub === 'explain' || boolFlag(parsed, 'explain')) {
        const { explainAuditPlan } = await import('@aihub/core');
        process.stdout.write(`${explainAuditPlan(plan)}\n`);
      } else {
        printPlanSummary(plan, ctx.theme);
      }
      return EXIT_CODE.ok;
    }

    if (sub === 'run') {
      const levelRaw = strict(parsed, 'level', '--level L0') ?? 'L0';
      if (levelRaw !== 'L0' && levelRaw !== 'L1' && levelRaw !== 'rules') {
        throw new HubError('E_USAGE', '--level 需要 L0|L1|rules', { hint: '--level L1' });
      }
      const plan = await planFor(parsed, context);
      const state = await readPassportState(context.projectDir);
      if (state === null) throw new HubError('E_ENV', '项目缺少护照');

      if (levelRaw === 'L0') {
        const baseline = await runL0Baseline(context.projectDir, { slug: context.slug });
        const saved = saveBaselineToDb(context.db, context.projectId, baseline);
        recordAuditModules(context.db, context.projectId, plan, saved.runId, 'L0');
        const payload = {
          ok: true,
          level: 'L0',
          runId: saved.runId,
          findings: baseline.summary,
          lifecycle: saved.lifecycle,
          plan: {
            auditedModules: plan.auditedModules,
            skippedModules: plan.skippedModules.length,
            cacheHitRate: plan.cacheHitRate,
            savedPercent: plan.savedPercent,
          },
        };
        if (ctx.json) printJson(payload);
        else {
          process.stdout.write(`\n${ctx.theme.paint('green', '✔ L0 审计完成')} ${baseline.runId}\n`);
          process.stdout.write(`  发现：P0×${baseline.summary.P0} P1×${baseline.summary.P1} P2×${baseline.summary.P2} P3×${baseline.summary.P3}\n`);
          process.stdout.write(`  生命周期：新增 ${saved.lifecycle.newCount} · 解决 ${saved.lifecycle.resolvedCount} · 回归 ${saved.lifecycle.reopenedCount}\n`);
          printPlanSummary(plan, ctx.theme);
        }
        return EXIT_CODE.ok;
      }

      if (levelRaw === 'L1') {
        const budgetRaw = strict(parsed, 'budget', '--budget 8000');
        const task = strict(parsed, 'task', '--task "审计登录模块"');
        const rules = await loadCompiledRules(context.projectDir, context.db, context.projectId);
        const pack = await buildL1AuditPack({
          projectDir: context.projectDir,
          db: context.db,
          projectId: context.projectId,
          plan,
          ...(budgetRaw !== undefined ? { budget: Number(budgetRaw) } : {}),
          rules,
          ...(task !== undefined ? { task } : {}),
        });
        if (ctx.json) {
          printJson({
            ok: true,
            level: 'L1',
            tokens: pack.tokens,
            budget: pack.budget,
            auditedModules: pack.auditedModules,
            includedModules: pack.includedModules,
            skippedModules: pack.skippedModules,
            precheckFindings: pack.precheckFindings,
            openFindings: pack.openFindings,
            markdown: pack.markdown,
          });
        } else {
          process.stdout.write(pack.markdown);
        }
        return EXIT_CODE.ok;
      }

      // rules 增量复检
      const rules = await loadCompiledRules(context.projectDir, context.db, context.projectId);
      const changed = [...plan.changedFiles, ...plan.addedFiles];
      const findings = await runCompiledRules(context.projectDir, rules, changed.length > 0 ? { files: changed } : {});
      const runId = `rules-${Date.now().toString(36)}`;
      const lifecycle = syncFindingsToDb(context.db, context.projectId, runId, findings);
      recordAuditModules(context.db, context.projectId, plan, runId, 'L1');
      const payload = { ok: true, level: 'rules', rules: rules.length, checkedFiles: changed.length, findings, lifecycle };
      if (ctx.json) printJson(payload);
      else {
        process.stdout.write(`\n${ctx.theme.paint('green', '✔ 规则复检完成')}：${rules.length} 条规则 · ${changed.length} 个变更文件 · 命中 ${findings.length}\n`);
        for (const finding of findings.slice(0, 20)) process.stdout.write(`  [${finding.severity}] ${finding.file}:${finding.line ?? '—'} — ${finding.message}\n`);
        process.stdout.write(`  生命周期：新增 ${lifecycle.newCount} · 解决 ${lifecycle.resolvedCount} · 回归 ${lifecycle.reopenedCount}\n\n`);
      }
      return EXIT_CODE.ok;
    }

    if (sub === 'modules') {
      const states = listAuditModuleStates(context.db, context.projectId);
      if (ctx.json) printJson(states);
      else {
        process.stdout.write(`\n${ctx.theme.paint('bold', `审计模块（${states.length}）`)}\n`);
        for (const state of states) {
          process.stdout.write(`  ${state.path}  ${state.level}  ${state.lastAuditedAt?.slice(0, 16).replace('T', ' ') ?? '—'}  未决 ${state.findingsOpen}\n`);
        }
        process.stdout.write('\n');
      }
      return EXIT_CODE.ok;
    }

    if (sub === 'findings') {
      const action = parsed.positionals[2] ?? 'list';
      if (action === 'list') {
        const status = strict(parsed, 'status', '--status open');
        const severity = strict(parsed, 'severity', '--severity P1');
        const params: string[] = [context.projectId];
        let sql = 'SELECT id, rule_id, severity, file, line, status, message, occurrences, reopened_count, first_seen_at, last_seen_at FROM findings WHERE project_id = ?';
        if (status !== undefined) {
          sql += ' AND status = ?';
          params.push(status);
        }
        if (severity !== undefined) {
          sql += ' AND severity = ?';
          params.push(severity);
        }
        sql += ' ORDER BY severity ASC, last_seen_at DESC LIMIT 100';
        const rows = context.db.all<Record<string, unknown>>(sql, params);
        if (ctx.json) printJson(rows);
        else {
          process.stdout.write(`\n${ctx.theme.paint('bold', `发现（${rows.length}）`)}\n`);
          for (const row of rows) {
            process.stdout.write(`  [${row.severity}] ${row.status} ${row.rule_id} · ${row.file ?? '—'} · ${row.message ?? ''}\n`);
          }
          process.stdout.write('\n');
        }
        return EXIT_CODE.ok;
      }
      if (action === 'resolve') {
        const id = parsed.positionals[3];
        if (id === undefined) throw new HubError('E_USAGE', '缺少 finding id', { hint: 'aihub audit findings list' });
        const newStatus = strict(parsed, 'status', '--status waived') ?? 'waived';
        if (newStatus !== 'waived' && newStatus !== 'resolved' && newStatus !== 'open' && newStatus !== 'stale') {
          throw new HubError('E_USAGE', `非法状态：${newStatus}`, { hint: 'open|resolved|waived|stale' });
        }
        context.db.run('UPDATE findings SET status = ?, waived_reason = ? WHERE id = ? AND project_id = ?', [
          newStatus,
          strict(parsed, 'note', '--note "误报"') ?? null,
          id,
          context.projectId,
        ]);
        if (ctx.json) printJson({ ok: true, id, status: newStatus });
        else process.stdout.write(`\n${ctx.theme.paint('green', '✔ 已更新')} ${id} → ${newStatus}\n\n`);
        return EXIT_CODE.ok;
      }
      throw new HubError('E_USAGE', `未知 findings 子命令：${action}`, { hint: 'audit findings list | audit findings resolve <id>' });
    }

    if (sub === 'rules') {
      const action = parsed.positionals[2] ?? 'list';
      if (action === 'list') {
        const rows = listRuleRows(context.db, context.projectId);
        if (ctx.json) printJson(rows);
        else {
          process.stdout.write(`\n${ctx.theme.paint('bold', `规则（${rows.length}）`)}\n`);
          for (const row of rows) process.stdout.write(`  ${row.id}  ${row.name ?? '—'}  ${row.language}  ${row.enabled === 1 ? '启用' : '停用'}\n`);
          process.stdout.write('\n');
        }
        return EXIT_CODE.ok;
      }
      if (action === 'compile') {
        const ruleId = strict(parsed, 'rule', '--rule todo-comment') ?? `custom/${Date.now().toString(36)}`;
        const compiled = compileRuleFromFinding({
          ruleId,
          severity: severityOf(strict(parsed, 'severity', '--severity P2')),
          message: strict(parsed, 'message', '--message "TODO 注释"') ?? ruleId,
          pattern: strict(parsed, 'pattern', '--pattern "\\bTODO\\b"') ?? null,
          fileGlob: strict(parsed, 'file-glob', '--file-glob "**/*.ts"') ?? null,
        });
        if (!compiled.ok) throw new HubError('E_VALIDATION', compiled.error, { hint: '提供 --pattern 与 --file-glob' });
        const { persistRule } = await import('@aihub/core');
        const relative = await persistRule(context.projectDir, context.db, context.projectId, compiled.rule);
        if (ctx.json) printJson({ ok: true, rule: compiled.rule, bodyPath: relative });
        else {
          process.stdout.write(`\n${ctx.theme.paint('green', '✔ 规则已生成')} ${compiled.rule.id}\n`);
          process.stdout.write(`  pattern=${compiled.rule.pattern} · glob=${compiled.rule.fileGlob} · ${compiled.rule.severity}\n`);
          process.stdout.write(`  保存：${relative}\n\n`);
        }
        return EXIT_CODE.ok;
      }
      if (action === 'export') {
        const ruleId = parsed.positionals[3];
        if (ruleId === undefined) throw new HubError('E_USAGE', '缺少规则 id', { hint: 'aihub audit rules list' });
        const format = strict(parsed, 'format', '--format eslint') ?? 'eslint';
        if (format !== 'eslint' && format !== 'semgrep' && format !== 'ruff') {
          throw new HubError('E_USAGE', '--format 需要 eslint|semgrep|ruff');
        }
        const rules = await loadRulesIncludingDisabled(context);
        const matched = rules.find((item) => item.id === ruleId);
        if (matched === undefined) throw new HubError('E_VALIDATION', `找不到规则：${ruleId}`);
        const text = exportRule(matched, format);
        if (ctx.json) printJson({ ok: true, ruleId, format, content: text });
        else process.stdout.write(`${text}\n`);
        return EXIT_CODE.ok;
      }
      if (action === 'enable' || action === 'disable') {
        const ruleId = parsed.positionals[3];
        if (ruleId === undefined) throw new HubError('E_USAGE', '缺少规则 id');
        const ok = setRuleEnabled(context.db, ruleId, action === 'enable');
        if (!ok) throw new HubError('E_VALIDATION', `找不到规则：${ruleId}`);
        process.stdout.write(`\n${ctx.theme.paint('green', '✔ 已更新')} ${ruleId} → ${action === 'enable' ? '启用' : '停用'}\n\n`);
        return EXIT_CODE.ok;
      }
      throw new HubError('E_USAGE', `未知 rules 子命令：${action}`, { hint: 'audit rules list|compile|export|enable|disable' });
    }

    throw new HubError('E_USAGE', `未知 audit 子命令：${sub}`, {
      hint: '可用：plan | explain | run | modules | findings | rules',
    });
  } finally {
    context.close();
  }
}

async function loadRulesIncludingDisabled(context: AuditContext): Promise<CompiledRule[]> {
  const { listRuleRows: list } = await import('@aihub/core');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const result: CompiledRule[] = [];
  for (const row of list(context.db, context.projectId)) {
    const raw = await fs.readFile(path.join(context.projectDir, row.bodyPath), 'utf8').catch(() => null);
    if (raw === null) continue;
    try {
      result.push(JSON.parse(raw) as CompiledRule);
    } catch {
      // ignore
    }
  }
  return result;
}

export function m5HelpLines(): string[] {
  return [
    '  audit plan|explain   增量审计计划（指纹/闭包/跳过模块/token 估算）',
    '  audit run           L0 基线 / L1 审计包 / rules 增量复检（--level）',
    '  audit findings      未决发现列表 / resolve <id>',
    '  audit rules         编译/列出/导出（eslint|semgrep|ruff）/启停',
    '  audit modules       模块审计状态',
  ];
}

void splitList;
