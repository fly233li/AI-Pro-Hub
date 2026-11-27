import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, errorText, formatTime, type OverviewData } from '../api';
import { Badge, Button, Card, Empty, ErrorBanner, Icon, Loading, PageHeader, SeverityBadge, StatCard } from '../components';
import type { Notify } from './types';

export function OverviewPage({ notify, onOpenProject }: { notify: Notify; onOpenProject: (slug: string) => void }): ReactNode {
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    api
      .overview()
      .then((overview) => setData(overview))
      .catch((err: unknown) => setError(errorText(err)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (loading && data === null) return <Loading text="正在读取中枢数据…" />;
  if (error !== null) return <ErrorBanner message={error} onRetry={load} />;
  if (data === null) return <Empty text="没有数据" />;

  const { counts } = data;
  const critical = counts.openFindings.P0 + counts.openFindings.P1;
  const attention = critical > 0 || counts.openTickets > 0;
  const next =
    counts.projects === 0
      ? { title: '先把项目收拢进来', desc: '运行一次扫描，把 Codex / DSH / Claude 的项目导入中枢', action: null }
      : critical > 0
        ? { title: `有 ${critical} 个 P0/P1 未决发现`, desc: '去「审计」页跑一次增量计划，优先处理高危问题', action: null }
        : counts.openTickets > 0
          ? { title: `有 ${counts.openTickets} 个待处理工单`, desc: '工单通常来自合流冲突，处理后才能继续推进', action: null }
          : counts.activeSessions > 0
            ? { title: `当前有 ${counts.activeSessions} 个智能体会话在开发`, desc: '会话完成后会自动写日志、重渲染护照并合流', action: null }
            : { title: '状态良好，可以开始下一轮开发', desc: '智能体开工前会先读上下文包，结束时自动续写护照', action: null };

  return (
    <div className="page">
      <PageHeader title="总览" desc="一个中枢里，所有 AI 项目的状态、风险与下一步。" />
      <div className="grid-4">
        <StatCard label="受管项目" value={counts.projects} hint="扫描导入后可统一管理" />
        <StatCard
          label="未决发现"
          value={counts.openFindings.total}
          hint={`P0 ${counts.openFindings.P0} · P1 ${counts.openFindings.P1} · P2 ${counts.openFindings.P2} · P3 ${counts.openFindings.P3}`}
        />
        <StatCard label="活动会话" value={counts.activeSessions} hint="worktree 模式可并行" />
        <StatCard label="待处理工单" value={counts.openTickets} hint={`已编译规则 ${counts.rules} 条`} />
      </div>

      <div className="grid-side">
        <Card title="下一步建议" sub={next.desc}>
          <div className="split">
            <div style={{ fontSize: 14, fontWeight: 600 }}>{next.title}</div>
            <Badge tone={attention ? 'amber' : 'green'}>{attention ? '需关注' : '平稳'}</Badge>
          </div>
          <div className="hint section-gap">
            工作流：扫描导入 → 智能体调用 project.context → 会话开发 → checkpoint/validate → finish 自动写日志与合流 → 增量审计发现 → 修复或规则化。
          </div>
        </Card>
        <Card title="最近审计">
          {data.recentRuns.length === 0 ? (
            <Empty text="还没有审计记录" />
          ) : (
            <div className="list">
              {data.recentRuns.slice(0, 6).map((run) => (
                <div className="list-item" key={run.id}>
                  <div>
                    <div className="mono">{run.id.slice(0, 22)}</div>
                    <div className="hint">{formatTime(run.createdAt)} · {run.mode}</div>
                  </div>
                  <div className="row">
                    <Badge tone="green">+{run.findingsNew}</Badge>
                    <Badge tone="blue">-{run.findingsResolved}</Badge>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <Card title="项目" sub={`${data.projects.length} 个受管项目`} flush>
        {data.projects.length === 0 ? (
          <Empty text="还没有项目。先去「扫描导入」页扫描本机智能体项目。" />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>项目</th>
                <th>slug</th>
                <th>分支</th>
                <th>护照 rev</th>
                <th>未决发现</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.projects.slice(0, 8).map((project) => (
                <tr key={project.id} className="clickable" onClick={() => onOpenProject(project.slug)}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{project.displayName}</div>
                    <div className="hint mono">{project.path}</div>
                  </td>
                  <td className="mono">{project.slug}</td>
                  <td>{project.branch ?? '—'}</td>
                  <td>{project.rev ?? '—'}</td>
                  <td>
                    {project.openFindings === 0 ? (
                      <Badge tone="green">0</Badge>
                    ) : (
                      <span className="row">
                        {project.worstSeverity !== null ? <SeverityBadge severity={project.worstSeverity} /> : null}
                        <span>{project.openFindings}</span>
                      </span>
                    )}
                  </td>
                  <td className="muted">
                    <Icon name="arrow" size={13} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {data.activeSessions.length > 0 ? (
        <Card title="活动会话" sub="git worktree 并行开发中">
          <div className="list">
            {data.activeSessions.map((session) => (
              <div className="list-item" key={session.id}>
                <div>
                  <div className="mono">{session.id}</div>
                  <div className="hint">{session.slug} · {session.agent} · {session.intent}</div>
                </div>
                <div className="row">
                  <Badge tone="violet">{session.mode ?? 'shared'}</Badge>
                  <Badge tone="blue">{session.scopes.join(', ')}</Badge>
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      <Card title="最近工单" sub="合流冲突与需要人工处理的事项">
        {data.recentTickets.length === 0 ? (
          <Empty text="没有待处理工单" />
        ) : (
          <div className="list">
            {data.recentTickets.slice(0, 5).map((ticket) => (
              <div className="list-item" key={ticket.id}>
                <div>
                  <div className="mono">{ticket.id}</div>
                  <div className="hint">{ticket.kind} · {formatTime(ticket.createdAt)}</div>
                </div>
                <Badge tone={ticket.severity === 'P0' || ticket.severity === 'P1' ? 'red' : 'amber'}>{ticket.severity}</Badge>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
