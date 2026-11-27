import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { PassportVerifyReport } from '@aihub/shared';
import { api, errorText, formatTime, type AuditPlanData, type FindingRow, type L1PackData, type ProjectDetailData, type ProjectRow, type RepoPlanData, type RuleRow } from '../api';
import { Badge, Button, Card, Empty, ErrorBanner, Icon, Kv, Loading, Modal, PageHeader, SeverityBadge, Tabs } from '../components';
import type { Notify } from './types';

type DetailTab = 'overview' | 'passport' | 'board' | 'logs' | 'findings' | 'rules' | 'git';

const TABS: Array<{ key: DetailTab; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'passport', label: '护照' },
  { key: 'board', label: '看板' },
  { key: 'logs', label: '日志' },
  { key: 'findings', label: '发现' },
  { key: 'rules', label: '规则' },
  { key: 'git', label: 'Git / 仓库' },
];

export function ProjectsPage({ notify, initialSlug }: { notify: Notify; initialSlug: string | null }): ReactNode {
  const [slug, setSlug] = useState<string | null>(initialSlug);
  const [projects, setProjects] = useState<ProjectRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSlug(initialSlug);
  }, [initialSlug]);

  const load = useCallback(() => {
    setError(null);
    api
      .overview()
      .then((overview) => setProjects(overview.projects))
      .catch((err: unknown) => setError(errorText(err)));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (error !== null) return <ErrorBanner message={error} onRetry={load} />;
  if (projects === null) return <Loading text="正在读取项目…" />;
  if (slug !== null) {
    return <ProjectDetailView slug={slug} notify={notify} onBack={() => setSlug(null)} onChanged={load} />;
  }

  return (
    <div className="page">
      <PageHeader title={`项目（${projects.length}）`} desc="每个项目一份机器可读护照；点开查看状态、发现与 Git。" />
      <Card flush>
        {projects.length === 0 ? (
          <Empty text="还没有项目。去「扫描导入」页扫描本机智能体项目。" />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>项目</th>
                <th>slug</th>
                <th>导入方式</th>
                <th>分支</th>
                <th>护照 rev</th>
                <th>未决发现</th>
                <th>Git</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {projects.map((project) => (
                <tr key={project.id} className="clickable" onClick={() => setSlug(project.slug)}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{project.displayName}</div>
                    <div className="hint mono">{project.path}</div>
                  </td>
                  <td className="mono">{project.slug}</td>
                  <td>{project.importMode}</td>
                  <td>{project.branch ?? '—'}</td>
                  <td>{project.rev ?? '—'}</td>
                  <td>
                    {project.openFindings === 0 ? <Badge tone="green">0</Badge> : <span className="row">{project.worstSeverity !== null ? <SeverityBadge severity={project.worstSeverity} /> : null}<span>{project.openFindings}</span></span>}
                  </td>
                  <td>{project.dirty ? <Badge tone="amber">有未提交</Badge> : <Badge tone="green">干净</Badge>}</td>
                  <td className="muted"><Icon name="arrow" size={13} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

function ProjectDetailView({
  slug,
  notify,
  onBack,
  onChanged,
}: {
  slug: string;
  notify: Notify;
  onBack: () => void;
  onChanged: () => void;
}): ReactNode {
  const [detail, setDetail] = useState<ProjectDetailData | null>(null);
  const [tab, setTab] = useState<DetailTab>('overview');
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<{ title: string; body: ReactNode } | null>(null);
  const [confirmAbort, setConfirmAbort] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api
      .projectDetail(slug)
      .then((data) => setDetail(data))
      .catch((err: unknown) => setError(errorText(err)));
  }, [slug]);

  useEffect(() => {
    load();
  }, [load]);

  const findings = detail?.findings.top ?? [];

  const resolve = (finding: FindingRow, status: 'resolved' | 'waived'): void => {
    api
      .resolveFinding({ slug, findingId: finding.id, status, note: status === 'waived' ? '桌面端标记误报/接受风险' : '已修复' })
      .then(() => {
        notify(`发现 ${finding.id} 已${status === 'waived' ? '豁免' : '解决'}`);
        load();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const compileRule = (form: { rule: string; severity: string; message: string; pattern: string; fileGlob: string }): void => {
    api
      .compileRule({ slug, ...form })
      .then((result) => {
        notify(`规则 ${result.rule.id} 已生成`);
        setModal(null);
        load();
        onChanged();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const exportRule = (rule: RuleRow, format: 'eslint' | 'semgrep' | 'ruff'): void => {
    api
      .exportRule({ slug, ruleId: rule.id, format })
      .then((result) => setModal({ title: `${rule.id} → ${format}`, body: <pre className="code">{result.content}</pre> }))
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const verify = (): void => {
    api
      .verifyPassport(slug)
      .then((report: PassportVerifyReport) => {
        setModal({
          title: `护照校验 · ${report.slug}`,
          body: (
            <div className="list">
              {report.checks.map((check) => (
                <div className="list-item" key={check.id}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{check.title}</div>
                    <div className="hint">{check.detail}</div>
                  </div>
                  <Badge tone={check.status === 'ok' ? 'green' : check.status === 'warn' ? 'amber' : 'red'}>{check.status}</Badge>
                </div>
              ))}
            </div>
          ),
        });
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const inject = (): void => {
    api
      .injectInstructions(slug)
      .then((result) => {
        notify(`指令块：更新 ${result.updated.length} 个文件`);
        load();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const abort = (sessionId: string): void => {
    setConfirmAbort(null);
    api
      .abortSession({ slug, sessionId })
      .then(() => {
        notify('会话已放弃');
        load();
        onChanged();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  if (error !== null) return <ErrorBanner message={error} onRetry={load} />;
  if (detail === null) return <Loading text="正在读取项目详情…" />;

  const state = detail.state;
  return (
    <div className="page">
      <PageHeader
        title={detail.displayName}
        desc={`${detail.slug} · ${detail.path}`}
        actions={
          <>
            <Button small onClick={onBack}>← 返回列表</Button>
            <Button small onClick={() => void api.openPath(detail.path)}>打开目录</Button>
            <Button small onClick={verify}>校验护照</Button>
            <Button small variant="primary" onClick={inject}>注入指令块</Button>
          </>
        }
      />
      <div className="row">
        <Badge tone="blue">rev {state?.rev ?? '—'}</Badge>
        <Badge tone={detail.git.dirty ? 'amber' : 'green'}>{detail.git.dirty ? `未提交 ${detail.git.changed.length}` : 'Git 干净'}</Badge>
        <Badge tone="gray">{detail.importMode}</Badge>
        {detail.sessions.length > 0 ? <Badge tone="violet">{detail.sessions.length} 个活动会话</Badge> : null}
        {state?.repo.branch !== null && state?.repo.branch !== undefined ? <Badge tone="gray">{state.repo.branch}</Badge> : null}
      </div>

      <Tabs tabs={TABS} active={tab} onChange={setTab} />

      {tab === 'overview' ? (
        <>
          <div className="grid-side">
            <Card title="项目坐标">
              <Kv
                items={[
                  { label: 'slug', value: <span className="mono">{detail.slug}</span> },
                  { label: '路径', value: <span className="mono small">{detail.path}</span> },
                  { label: 'Git 分支', value: detail.git.branch ?? '—' },
                  { label: 'HEAD', value: <span className="mono">{detail.git.head?.slice(0, 10) ?? '—'}</span> },
                  { label: '日志序号', value: state !== null ? `#${String(state.log.seq).padStart(4, '0')}` : '—' },
                  { label: '验证命令', value: Object.keys(state?.commands ?? {}).length > 0 ? Object.entries(state?.commands ?? {}).map(([key, value]) => <div key={key} className="mono">{key}: {value}</div>) : '—' },
                ]}
              />
            </Card>
            <Card title="未决发现" sub={`共 ${detail.findings.open} 条`}>
              {detail.findings.bySeverity.length === 0 ? (
                <Empty text="没有未决发现" />
              ) : (
                <div className="list">
                  {detail.findings.bySeverity.map((row) => (
                    <div className="split" key={row.severity}>
                      <span className="row"><SeverityBadge severity={row.severity} /><span>{row.count} 条</span></span>
                      <div style={{ flex: 1, marginLeft: 12 }}>
                        <div className="bar">
                          <span
                            className={`bar-${row.severity.toLowerCase()}`}
                            style={{ width: `${Math.min(100, (row.count / Math.max(1, detail.findings.open)) * 100)}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="hint section-gap">去「审计」页查看增量计划与完整生命周期。</div>
            </Card>
          </div>

          <div className="grid-2">
            <Card title="活动会话">
              {detail.sessions.length === 0 ? (
                <Empty text="没有活动会话" />
              ) : (
                <div className="list">
                  {detail.sessions.map((session) => (
                    <div className="list-item" key={session.id}>
                      <div>
                        <div className="mono">{session.id}</div>
                        <div className="hint">{session.agent} · {session.scopes.join(', ')} · {session.intent}</div>
                      </div>
                      <Button small variant="danger" onClick={() => setConfirmAbort(session.id)}>放弃</Button>
                    </div>
                  ))}
                </div>
              )}
            </Card>
            <Card title="智能体指令与 Git 变更">
              <Kv
                items={[
                  ...detail.instructions.map((instruction) => ({
                    label: instruction.file,
                    value: instruction.present ? <Badge tone="green">已注入</Badge> : <Badge tone="amber">未注入</Badge>,
                  })),
                  { label: '未提交文件', value: detail.git.changed.length === 0 ? '—' : detail.git.changed.slice(0, 8).map((file) => <div key={file} className="mono">{file}</div>) },
                ]}
              />
            </Card>
          </div>
        </>
      ) : null}

      {tab === 'passport' ? (
        <Card title="PROJECT.md" sub="生成物，请勿手改（由 Hub 渲染）">
          <pre className="pre">{detail.passportMarkdown ?? '（缺少护照）'}</pre>
        </Card>
      ) : null}

      {tab === 'board' ? (
        <Card title="BOARD.md" sub="交接看板：认领 / 下一步 / 阻塞 / 最近交接">
          <pre className="pre">{detail.boardMarkdown ?? '（缺少看板）'}</pre>
        </Card>
      ) : null}

      {tab === 'logs' ? (
        <Card title={`会话日志（最近 ${detail.logs.length} 篇）`} sub="只追加、带 prev 哈希链" flush>
          {detail.logs.length === 0 ? (
            <Empty text="还没有日志" />
          ) : (
            <table className="table">
              <thead>
                <tr><th>#</th><th>时间</th><th>智能体</th><th>类型</th><th>意图</th><th>状态</th></tr>
              </thead>
              <tbody>
                {detail.logs.map((log) => (
                  <tr key={log.id}>
                    <td className="mono">{String(log.id).padStart(4, '0')}</td>
                    <td className="muted">{formatTime(log.startedAt)}</td>
                    <td>{log.agent}</td>
                    <td>{log.type}</td>
                    <td>{log.intent}</td>
                    <td>{log.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      ) : null}

      {tab === 'findings' ? (
        <Card title="未决发现" sub="生命周期：持续/解决/豁免/回归；数字表示出现次数" flush>
          {findings.length === 0 ? (
            <Empty text="没有未决发现" />
          ) : (
            <table className="table">
              <thead>
                <tr><th>严重度</th><th>规则</th><th>文件</th><th>消息</th><th>次数</th><th>最近出现</th><th /></tr>
              </thead>
              <tbody>
                {findings.map((finding) => (
                  <tr key={finding.id}>
                    <td><SeverityBadge severity={finding.severity} /></td>
                    <td className="mono">{finding.rule_id}</td>
                    <td className="mono small">{finding.file ?? '—'}</td>
                    <td>{finding.message}</td>
                    <td>{finding.occurrences}{finding.reopened_count > 0 ? <Badge tone="amber">回归 {finding.reopened_count}</Badge> : null}</td>
                    <td className="muted">{formatTime(finding.last_seen_at)}</td>
                    <td className="row">
                      <Button small onClick={() => resolve(finding, 'resolved')}>解决</Button>
                      <Button small variant="ghost" onClick={() => resolve(finding, 'waived')}>豁免</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      ) : null}

      {tab === 'rules' ? (
        <Card title={`已编译规则（${detail.rules.length}）`} sub="发现 → 确定性规则，复检不烧 token" actions={<Button small variant="primary" onClick={() => setModal({ title: '编译规则', body: <CompileRuleForm onSubmit={compileRule} /> })}>新建规则</Button>} flush>
          {detail.rules.length === 0 ? (
            <Empty text="还没有规则。可把 TODO/console/密钥类发现编译成规则。" />
          ) : (
            <table className="table">
              <thead><tr><th>规则</th><th>名称</th><th>语言</th><th>状态</th><th>命中</th><th>导出</th></tr></thead>
              <tbody>
                {detail.rules.map((rule) => (
                  <tr key={rule.id}>
                    <td className="mono">{rule.id}</td>
                    <td>{rule.name ?? '—'}</td>
                    <td>{rule.language}</td>
                    <td>{rule.enabled === 1 ? <Badge tone="green">启用</Badge> : <Badge tone="gray">停用</Badge>}</td>
                    <td>{rule.hits}</td>
                    <td className="row">
                      <Button small onClick={() => exportRule(rule, 'eslint')}>ESLint</Button>
                      <Button small onClick={() => exportRule(rule, 'semgrep')}>Semgrep</Button>
                      <Button small onClick={() => exportRule(rule, 'ruff')}>Ruff</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      ) : null}

      {tab === 'git' ? <GitTab slug={slug} detail={detail} notify={notify} /> : null}

      {modal !== null ? <Modal title={modal.title} onClose={() => setModal(null)}>{modal.body}</Modal> : null}
      {confirmAbort !== null ? (
        <Modal
          title="确认放弃会话"
          onClose={() => setConfirmAbort(null)}
          footer={
            <>
              <Button onClick={() => setConfirmAbort(null)}>取消</Button>
              <Button variant="danger" onClick={() => abort(confirmAbort)}>确认放弃</Button>
            </>
          }
        >
          <div className="hint">放弃会释放租约、清理 worktree 并归档会话（不写日志、不改护照）。已提交的代码保留在分支里。</div>
        </Modal>
      ) : null}
    </div>
  );
}

function GitTab({ slug, detail, notify }: { slug: string; detail: ProjectDetailData; notify: Notify }): ReactNode {
  const [repoPlan, setRepoPlan] = useState<RepoPlanData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pushResult, setPushResult] = useState<unknown>(null);
  const [confirmPush, setConfirmPush] = useState(false);
  const [confirmCreate, setConfirmCreate] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);

  useEffect(() => {
    api
      .repoPlan(slug)
      .then((data) => setRepoPlan(data))
      .catch((err: unknown) => setError(errorText(err)));
  }, [slug]);

  const dryRun = (): void => {
    api
      .repoPush(slug, false)
      .then((result) => setPushResult(result))
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const push = (): void => {
    api
      .repoPush(slug, true)
      .then((result) => {
        setConfirmPush(false);
        setPushResult(result);
        notify('推送完成');
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const createRepo = (confirm: boolean): void => {
    setCreateBusy(true);
    api
      .repoCreate(slug, confirm)
      .then((result) => {
        setPushResult(result);
        if (!confirm) {
          setConfirmCreate(true);
          return;
        }
        setConfirmCreate(false);
        if (result.ok) notify(`已创建仓库并推送：${result.repo?.htmlUrl ?? result.plan.repoName}`);
        else notify(result.error ?? '建仓失败', 'error');
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setCreateBusy(false));
  };

  return (
    <div className="grid-2">
      <Card title="分支">
        <div className="list">
          {detail.git.branches.map((branch) => (
            <div className="list-item" key={branch.name}>
              <span className="mono">{branch.current ? '* ' : '  '}{branch.name}</span>
              <span className="muted small">{branch.head}</span>
            </div>
          ))}
        </div>
      </Card>
      <Card title="worktree" sub="会话并行开发用；合流后自动清理">
        {detail.git.worktrees.length === 0 ? (
          <Empty text="没有 worktree" />
        ) : (
          <div className="list">
            {detail.git.worktrees.map((worktree) => (
              <div className="list-item" key={worktree.path}>
                <span className="mono small">{worktree.path}</span>
                <Badge tone="gray">{worktree.branch ?? '—'}</Badge>
              </div>
            ))}
          </div>
        )}
      </Card>
      <Card title="GitHub 建仓" sub="真实写操作需要确认" actions={<Button small onClick={dryRun}>推送 dry-run</Button>}>
        {error !== null ? <ErrorBanner message={error} /> : null}
        {repoPlan === null ? (
          <Loading text="读取建仓计划…" />
        ) : (
          <>
            <Kv
              items={[
                { label: '账号', value: repoPlan.auth.effective.login ?? <Badge tone="amber">未登录</Badge> },
                { label: '来源', value: repoPlan.auth.effective.source === 'settings' ? '设置中保存的令牌' : repoPlan.auth.effective.source === 'gh' ? 'gh CLI' : repoPlan.auth.effective.source === 'env' ? 'GITHUB_TOKEN' : '—' },
                { label: '仓库', value: <span className="mono">{repoPlan.plan.owner ?? '—'}/{repoPlan.plan.repoName}</span> },
                { label: '远端', value: <span className="mono small">{repoPlan.plan.remoteUrl ?? '—'}</span> },
                { label: '动作', value: <Badge tone={repoPlan.plan.action === 'create' ? 'blue' : repoPlan.plan.action === 'adopt' ? 'green' : 'amber'}>{repoPlan.plan.action}</Badge> },
                { label: 'topics', value: repoPlan.plan.topics.join(', ') },
              ]}
            />
            <div className="hint section-gap">{repoPlan.auth.detected.hint}</div>
            <div className="hint">要换账号：到「设置 → GitHub 账号」保存目标账号的 Token，再刷新本页。</div>
            {repoPlan.plan.notes.map((note) => <div className="hint" key={note}>· {note}</div>)}
            <div className="row section-gap">
              <Button small onClick={dryRun}>推送检查</Button>
              <Button small variant="primary" onClick={() => setConfirmPush(true)} disabled={!repoPlan.auth.effective.hasToken}>推送 main/dev</Button>
              {repoPlan.plan.action === 'create' ? (
                <Button small onClick={() => createRepo(false)} disabled={createBusy || !repoPlan.auth.effective.hasToken}>
                  {createBusy ? '处理中…' : '创建仓库并推送'}
                </Button>
              ) : null}
            </div>
          </>
        )}
      </Card>
      <Card title="推送结果 / 安全检查">
        {pushResult === null ? (
          <Empty text="还没有执行推送检查" />
        ) : (
          <pre className="pre">{JSON.stringify(pushResult, null, 2)}</pre>
        )}
      </Card>
      {confirmPush ? (
        <Modal
          title="确认推送"
          onClose={() => setConfirmPush(false)}
          footer={
            <>
              <Button onClick={() => setConfirmPush(false)}>取消</Button>
              <Button variant="danger" onClick={push}>确认推送</Button>
            </>
          }
        >
          <div className="hint">将把 <span className="mono">main</span> 与 <span className="mono">dev</span> 推送到远端。推送前会跑密钥/大文件扫描；被拦截则不会推送。</div>
        </Modal>
      ) : null}
      {confirmCreate ? (
        <Modal
          title="确认创建 GitHub 仓库并推送"
          onClose={() => setConfirmCreate(false)}
          footer={
            <>
              <Button onClick={() => setConfirmCreate(false)}>取消</Button>
              <Button variant="primary" onClick={() => createRepo(true)} disabled={createBusy}>{createBusy ? '创建中…' : '确认创建并推送'}</Button>
            </>
          }
        >
          <div className="hint">
            将在账号 <span className="mono">{repoPlan?.auth.effective.login ?? '—'}</span> 下创建私有仓库
            <span className="mono"> {repoPlan?.plan.owner}/{repoPlan?.plan.repoName}</span>，并推送 <span className="mono">main</span> / <span className="mono">dev</span>。
            这是外部写操作；推送前会执行密钥/大文件扫描，被拦截则不会推送。
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

function CompileRuleForm({ onSubmit }: { onSubmit: (form: { rule: string; severity: string; message: string; pattern: string; fileGlob: string }) => void }): ReactNode {
  const [form, setForm] = useState({ rule: 'todo-comment', severity: 'P2', message: '发现 TODO 注释', pattern: '\\bTODO\\b', fileGlob: '**/*.{ts,tsx,js,jsx}' });
  const fields = useMemo(
    () => [
      { key: 'rule' as const, label: '规则名', placeholder: 'todo-comment' },
      { key: 'message' as const, label: '问题描述', placeholder: '发现 TODO 注释' },
      { key: 'pattern' as const, label: '正则', placeholder: '\\bTODO\\b' },
      { key: 'fileGlob' as const, label: '文件 glob', placeholder: '**/*.{ts,tsx,js,jsx}' },
    ],
    [],
  );
  return (
    <div className="list">
      {fields.map((field) => (
        <div key={field.key}>
          <div className="hint" style={{ marginBottom: 4 }}>{field.label}</div>
          <input className="input" style={{ width: '100%' }} value={form[field.key]} onChange={(event) => setForm({ ...form, [field.key]: event.target.value })} placeholder={field.placeholder} />
        </div>
      ))}
      <div>
        <div className="hint" style={{ marginBottom: 4 }}>严重度</div>
        <select className="select" value={form.severity} onChange={(event) => setForm({ ...form, severity: event.target.value })}>
          {['P0', 'P1', 'P2', 'P3'].map((severity) => <option key={severity}>{severity}</option>)}
        </select>
      </div>
      <Button variant="primary" onClick={() => onSubmit(form)}>生成规则</Button>
    </div>
  );
}

void (null as unknown as FindingRow);
