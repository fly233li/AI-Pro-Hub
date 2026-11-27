import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, errorText, type AgentsData, type InstallMcpResult, type ProjectRow } from '../api';
import { Badge, Button, Card, Empty, ErrorBanner, Icon, Loading, Modal, PageHeader } from '../components';
import type { Notify } from './types';

export function AgentsPage({ notify }: { notify: Notify }): ReactNode {
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [slug, setSlug] = useState<string | null>(null);
  const [data, setData] = useState<AgentsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<{ title: string; body: ReactNode } | null>(null);

  useEffect(() => {
    api
      .overview()
      .then((overview) => {
        setProjects(overview.projects);
        setSlug((current) => current ?? overview.projects[0]?.slug ?? null);
      })
      .catch((err: unknown) => setError(errorText(err)));
  }, []);

  const load = useCallback(() => {
    setError(null);
    api
      .agentsStatus(slug ?? undefined)
      .then((status) => setData(status))
      .catch((err: unknown) => setError(errorText(err)));
  }, [slug]);

  useEffect(() => {
    load();
  }, [load]);

  const install = (target: 'codex' | 'claude' | 'dsh'): void => {
    api
      .installMcp(target, true)
      .then((preview: InstallMcpResult) => {
        if (preview.action === 'manual') {
          setModal({ title: `${target} 手动配置片段`, body: <pre className="code">{preview.snippet}</pre> });
          return;
        }
        setModal({
          title: `注册 MCP 到 ${target}`,
          body: (
            <div>
              <div className="hint" style={{ marginBottom: 8 }}>
                将写入：<span className="mono">{preview.configPath}</span>
                {preview.backupPath !== null ? `（先备份 ${preview.backupPath}）` : ''}
              </div>
              <pre className="code">{preview.snippet}</pre>
              <div className="row section-gap">
                <Button onClick={() => setModal(null)}>取消</Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    api
                      .installMcp(target, false)
                      .then((result) => {
                        notify(result.verified ? `${target} MCP 已注册并通过回读验证` : `${target} MCP 已写入，但回读验证失败`);
                        setModal(null);
                        load();
                      })
                      .catch((err: unknown) => notify(errorText(err), 'error'));
                  }}
                >
                  确认写入
                </Button>
              </div>
            </div>
          ),
        });
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const inject = (): void => {
    if (slug === null) return;
    api
      .injectInstructions(slug)
      .then((result) => {
        notify(`指令块：更新 ${result.updated.length} 个文件${result.backups.length > 0 ? `，备份 ${result.backups.length} 个` : ''}`);
        load();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  if (error !== null) return <ErrorBanner message={error} onRetry={load} />;
  if (data === null) return <Loading text="正在检查智能体与 MCP 配置…" />;

  return (
    <div className="page">
      <PageHeader
        title="智能体与 MCP"
        desc="Hub 通过 MCP 给智能体提供上下文、会话、日志与审计能力；配置写入前会备份并回读验证。"
        actions={
          <>
            <select className="select" value={slug ?? ''} onChange={(event) => setSlug(event.target.value || null)}>
              <option value="">（不选择项目）</option>
              {projects.map((project) => <option key={project.slug} value={project.slug}>{project.displayName}</option>)}
            </select>
            <Button small onClick={load}><Icon name="refresh" size={12} /> 刷新</Button>
          </>
        }
      />

      <div className="grid-2">
        {data.mcp.map((target) => (
          <Card
            key={target.target}
            title={target.label}
            sub={target.target === 'dsh' ? '配置位置随版本变化，只给手动片段' : target.configPath ?? '配置文件未找到'}
            actions={
              <>
                <Badge tone={target.configured ? 'green' : 'gray'}>{target.configured ? '已注册' : '未注册'}</Badge>
                <Button small variant={target.configured ? 'default' : 'primary'} onClick={() => install(target.target)}>
                  {target.configured ? '更新' : '安装'}
                </Button>
              </>
            }
          >
            <div className="hint">
              {target.target === 'codex' ? '写入 ~/.codex/config.toml 的 [mcp_servers.aihub] 段；保留其它配置。' : null}
              {target.target === 'claude' ? '写入 ~/.claude.json 的 mcpServers.aihub；保留其它键。' : null}
              {target.target === 'dsh' ? 'DSH 的 MCP 配置位置不稳定，Hub 输出 JSON 片段供你手动合入。' : null}
            </div>
          </Card>
        ))}
      </div>

      <Card
        title="项目级指令块"
        sub="把受管块注入 AGENTS.md / CLAUDE.md，告诉智能体先读上下文、走会话流程"
        actions={<Button small variant="primary" onClick={inject} disabled={data.project === null}>注入 / 更新</Button>}
      >
        {data.project === null ? (
          <Empty text="没有选择项目。选择项目后检查 AGENTS.md / CLAUDE.md。" />
        ) : (
          <>
            <div className="hint" style={{ marginBottom: 8 }}>项目：{data.project.slug} · <span className="mono">{data.project.path}</span></div>
            {data.instructions.length === 0 ? (
              <Empty text="项目还没有 AGENTS.md / CLAUDE.md" />
            ) : (
              <div className="list">
                {data.instructions.map((instruction) => (
                  <div className="list-item" key={instruction.file}>
                    <span className="mono">{instruction.file}</span>
                    <Badge tone={instruction.present ? 'green' : 'amber'}>{instruction.present ? '已注入' : '未注入'}</Badge>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </Card>

      <Card title="MCP 工具面" sub="Node stdio；由智能体客户端启动">
        <div className="hint">
          Hub MCP 提供 project.context / project.passport_head / session.begin|checkpoint|validate|finish / handoff.get|update / log.list|append /
          audit.findings / git.branches / repo.plan / ticket.list 等 19 个工具。写操作必须带活动会话，避免别的智能体替你写。
        </div>
      </Card>

      {modal !== null ? <Modal title={modal.title} onClose={() => setModal(null)} large>{modal.body}</Modal> : null}
    </div>
  );
}
