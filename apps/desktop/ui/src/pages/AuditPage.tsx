import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, errorText, formatTime, type AuditPlanData, type FindingRow, type L1PackData, type ProjectRow, type RuleRow } from '../api';
import { Badge, Button, Card, Empty, ErrorBanner, Icon, Loading, Modal, PageHeader, SeverityBadge, StatCard } from '../components';
import type { Notify } from './types';

const REASON_LABEL: Record<string, string> = {
  changed: '变更',
  dependent: '依赖方',
  new: '首次全量',
  cached: '跳过（缓存）',
  deleted: '仅删除',
};

const REASON_TONE: Record<string, 'blue' | 'violet' | 'amber' | 'gray' | 'green'> = {
  changed: 'blue',
  dependent: 'violet',
  new: 'amber',
  cached: 'gray',
  deleted: 'gray',
};

export function AuditPage({ notify, initialSlug }: { notify: Notify; initialSlug: string | null }): ReactNode {
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [slug, setSlug] = useState<string | null>(initialSlug);
  const [plan, setPlan] = useState<AuditPlanData | null>(null);
  const [findings, setFindings] = useState<FindingRow[]>([]);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [statusFilter, setStatusFilter] = useState<'open' | 'resolved' | 'waived'>('open');
  const [severityFilter, setSeverityFilter] = useState<'' | 'P0' | 'P1' | 'P2' | 'P3'>('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [modal, setModal] = useState<{ title: string; body: ReactNode } | null>(null);
  const [l1, setL1] = useState<L1PackData | null>(null);
  const [l1Busy, setL1Busy] = useState(false);

  useEffect(() => {
    api
      .overview()
      .then((overview) => {
        setProjects(overview.projects);
        setSlug((current) => current ?? overview.projects[0]?.slug ?? null);
      })
      .catch((err: unknown) => setError(errorText(err)));
  }, []);

  const load = useCallback(
    (target = slug) => {
      if (target === null) return;
      setLoading(true);
      setError(null);
      Promise.all([
        api.auditPlan(target),
        api.auditFindings({ slug: target, status: statusFilter, ...(severityFilter !== '' ? { severity: severityFilter } : {}) }),
        api.auditRules(target),
      ])
        .then(([nextPlan, nextFindings, nextRules]) => {
          setPlan(nextPlan);
          setFindings(nextFindings);
          setRules(nextRules);
        })
        .catch((err: unknown) => setError(errorText(err)))
        .finally(() => setLoading(false));
    },
    [slug, statusFilter, severityFilter],
  );

  useEffect(() => {
    load();
  }, [load]);

  const runL0 = (): void => {
    if (slug === null) return;
    setLoading(true);
    api
      .auditRun(slug)
      .then((result) => {
        notify('L0 审计完成');
        setModal({ title: 'L0 审计结果', body: <pre className="pre">{JSON.stringify(result, null, 2)}</pre> });
        load();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setLoading(false));
  };

  const buildL1 = (): void => {
    if (slug === null) return;
    setL1Busy(true);
    api
      .l1Pack({ slug, budget: 8000 })
      .then((pack) => {
        setL1(pack);
        setModal({ title: `L1 审计包（~${pack.tokens} tokens / 预算 ${pack.budget}）`, body: <pre className="pre">{pack.markdown}</pre> });
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setL1Busy(false));
  };

  const resolve = (finding: FindingRow, status: 'resolved' | 'waived'): void => {
    if (slug === null) return;
    api
      .resolveFinding({ slug, findingId: finding.id, status, note: status === 'waived' ? '桌面端豁免' : '已修复' })
      .then(() => {
        notify(`发现 ${finding.id} 已更新`);
        load();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  if (error !== null) return <ErrorBanner message={error} onRetry={() => load()} />;
  if (projects.length === 0) {
    return (
      <div className="page">
        <PageHeader title="增量审计" desc="三层指纹 + 变更闭包 + 规则复检" />
        <Card><Empty text="还没有项目。先到「扫描导入」页导入一个项目，再回来审计。" /></Card>
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        title="增量审计"
        desc="只审计变更模块与依赖方；未变模块用指纹缓存跳过。"
        actions={
          <>
            <select
              className="select"
              value={slug ?? ''}
              onChange={(event) => {
                setSlug(event.target.value);
                setPlan(null);
              }}
            >
              {projects.map((project) => (
                <option key={project.slug} value={project.slug}>
                  {project.displayName}（{project.slug}）
                </option>
              ))}
            </select>
            <Button small onClick={() => load()} disabled={loading}>
              <Icon name="refresh" size={12} /> 刷新
            </Button>
            <Button small onClick={runL0} disabled={loading}>跑 L0</Button>
            <Button small variant="primary" onClick={buildL1} disabled={l1Busy}>{l1Busy ? '生成中…' : '生成 L1 包'}</Button>
          </>
        }
      />

      {loading && plan === null ? <Loading text="正在计算增量计划…" /> : null}

      {plan !== null ? (
        <>
          <div className="grid-4">
            <StatCard label="变更文件" value={`${plan.changedFiles.length} / ${plan.fileCount}`} hint={`新增 ${plan.addedFiles.length} · 删除 ${plan.deletedFiles.length}`} />
            <StatCard label="需审计模块" value={plan.auditedModules.length} hint={`跳过 ${plan.skippedModules.length}（缓存命中 ${(plan.cacheHitRate * 100).toFixed(0)}%）`} />
            <StatCard label="Token 全量" value={plan.estimatedFullTokens} hint="若不增量、每轮全审的估算" />
            <StatCard label="Token 增量" value={plan.estimatedIncrementalTokens} hint={`节省 ${plan.savedPercent.toFixed(1)}%`} />
          </div>
          <Card title="模块决策" sub={`根指纹 ${plan.rootHash.slice(0, 16)}… · 上次 ${plan.previousRootHash?.slice(0, 16) ?? '无'}…`} flush>
            <table className="table">
              <thead><tr><th>模块</th><th>决策</th><th>估算 tokens</th><th>依据</th></tr></thead>
              <tbody>
                {plan.decisions.map((decision) => (
                  <tr key={decision.module}>
                    <td className="mono">{decision.module}</td>
                    <td><Badge tone={REASON_TONE[decision.reason] ?? 'gray'}>{REASON_LABEL[decision.reason] ?? decision.reason}</Badge></td>
                    <td>{decision.estimatedTokens}</td>
                    <td className="hint">{decision.changedFiles.slice(0, 4).join('、') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      ) : null}

      <Card
        title="发现生命周期"
        sub="新增 / 持续 / 解决 / 回归 / 豁免；持续存在不算新发现"
        actions={
          <div className="row">
            <select className="select" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}>
              <option value="open">未解决</option>
              <option value="resolved">已解决</option>
              <option value="waived">已豁免</option>
            </select>
            <select className="select" value={severityFilter} onChange={(event) => setSeverityFilter(event.target.value as typeof severityFilter)}>
              <option value="">全部严重度</option>
              {['P0', 'P1', 'P2', 'P3'].map((severity) => <option key={severity} value={severity}>{severity}</option>)}
            </select>
          </div>
        }
        flush
      >
        {findings.length === 0 ? (
          <Empty text={statusFilter === 'open' ? '没有未决发现，状态良好。' : '该状态下没有发现。'} />
        ) : (
          <table className="table">
            <thead><tr><th>严重度</th><th>规则</th><th>文件</th><th>消息</th><th>出现</th><th>回归</th><th>最近</th><th /></tr></thead>
            <tbody>
              {findings.map((finding) => (
                <tr key={finding.id}>
                  <td><SeverityBadge severity={finding.severity} /></td>
                  <td className="mono small">{finding.rule_id}</td>
                  <td className="mono small">{finding.file ?? '—'}{finding.line !== null ? `:${finding.line}` : ''}</td>
                  <td>{finding.message}</td>
                  <td>{finding.occurrences}</td>
                  <td>{finding.reopened_count > 0 ? <Badge tone="amber">{finding.reopened_count}</Badge> : '—'}</td>
                  <td className="muted">{formatTime(finding.last_seen_at)}</td>
                  <td className="row">
                    {finding.status === 'open' ? (
                      <>
                        <Button small onClick={() => resolve(finding, 'resolved')}>解决</Button>
                        <Button small variant="ghost" onClick={() => resolve(finding, 'waived')}>豁免</Button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card title={`规则库（${rules.length}）`} sub="规则命中由确定性检查产生，复检不再消耗 LLM token" actions={<Button small onClick={() => setModal({ title: '如何编译规则', body: <div className="hint">从发现编译规则：在「项目 → 规则」页新建规则，或运行 <span className="mono">aihub audit rules compile</span>。规则可导出为 ESLint / Semgrep / Ruff。</div> })}>说明</Button>} flush>
        {rules.length === 0 ? (
          <Empty text="还没有编译规则。TODO/console/密钥类问题可规则化，后续 0 LLM 复检。" />
        ) : (
          <table className="table">
            <thead><tr><th>规则</th><th>名称</th><th>语言</th><th>状态</th><th>命中</th></tr></thead>
            <tbody>
              {rules.map((rule) => (
                <tr key={rule.id}>
                  <td className="mono">{rule.id}</td>
                  <td>{rule.name ?? '—'}</td>
                  <td>{rule.language}</td>
                  <td>{rule.enabled === 1 ? <Badge tone="green">启用</Badge> : <Badge tone="gray">停用</Badge>}</td>
                  <td>{rule.hits}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {l1 !== null ? (
        <Card title="上次生成的 L1 包" sub={`~${l1.tokens} tokens · 预算 ${l1.budget} · 预检命中 ${l1.precheckFindings.length}`} actions={<Button small onClick={() => setModal({ title: 'L1 审计包', body: <pre className="pre">{l1.markdown}</pre> })}>查看</Button>} >
          <div className="hint">模块：{l1.auditedModules.join('、')}；预检命中 {l1.precheckFindings.length} 条（已确认，LLM 不重复报）。</div>
        </Card>
      ) : null}

      {modal !== null ? <Modal title={modal.title} onClose={() => setModal(null)} large>{modal.body}</Modal> : null}
    </div>
  );
}

void (null as unknown as RuleRow);
