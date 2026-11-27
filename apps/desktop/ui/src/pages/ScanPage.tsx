import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { ImportPlan, ImportResult, ScanReport } from '@aihub/shared';
import { api, errorText } from '../api';
import { Badge, Button, Card, Empty, ErrorBanner, Icon, Loading, Modal, PageHeader } from '../components';
import type { Notify } from './types';

export function ScanPage({ notify }: { notify: Notify }): ReactNode {
  const [report, setReport] = useState<ScanReport | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'scan' | 'plan' | 'import' | null>(null);
  const [confirm, setConfirm] = useState(false);

  const loadLast = useCallback(() => {
    setError(null);
    api
      .lastScan()
      .then((last) => {
        if (last !== null) {
          setReport(last);
          setSelected(new Set(last.candidates.filter((candidate) => !candidate.alreadyInHub && candidate.recommendedMode !== 'ignore').map((candidate) => candidate.id)));
        }
      })
      .catch((err: unknown) => setError(errorText(err)));
  }, []);

  useEffect(() => {
    loadLast();
  }, [loadLast]);

  const scan = (): void => {
    setBusy('scan');
    setError(null);
    setPlan(null);
    setResult(null);
    api
      .startScan({})
      .then((next) => {
        setReport(next);
        setSelected(new Set(next.candidates.filter((candidate) => !candidate.alreadyInHub && candidate.recommendedMode !== 'ignore').map((candidate) => candidate.id)));
        notify(`扫描完成：${next.candidates.length} 个候选（${next.durationMs}ms）`);
      })
      .catch((err: unknown) => setError(errorText(err)))
      .finally(() => setBusy(null));
  };

  const buildPlan = (): void => {
    if (selected.size === 0) {
      notify('先勾选要导入的项目', 'error');
      return;
    }
    setBusy('plan');
    api
      .importPlan({ selectedIds: [...selected] })
      .then((next) => setPlan(next))
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setBusy(null));
  };

  const execute = (): void => {
    setBusy('import');
    api
      .executeImport({ selectedIds: [...selected] })
      .then((next) => {
        setResult(next);
        setPlan(null);
        setConfirm(false);
        setReport(null);
        setSelected(new Set());
        notify(`导入完成：${next.items.filter((item) => item.status === 'imported').length} 个成功`);
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setBusy(null));
  };

  const undo = (token: string): void => {
    api
      .undoImport(token)
      .then(() => {
        notify('已撤销导入');
        setResult(null);
        loadLast();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const toggle = (id: string): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const candidates = report?.candidates ?? [];
  const importable = candidates.filter((candidate) => !candidate.alreadyInHub && candidate.recommendedMode !== 'ignore');

  return (
    <div className="page">
      <PageHeader
        title="扫描导入"
        desc="只读扫描 Codex / DeepSeek Harness / Claude 等项目根；确认前不写任何文件。"
        actions={
          <>
            <Button small onClick={loadLast}>读取上次扫描</Button>
            <Button small variant="primary" onClick={scan} disabled={busy === 'scan'}>
              <Icon name="scan" size={13} /> {busy === 'scan' ? '扫描中…' : '开始扫描'}
            </Button>
          </>
        }
      />

      {error !== null ? <ErrorBanner message={error} onRetry={loadLast} /> : null}

      {report !== null ? (
        <>
          <div className="row">
            <Badge tone="blue">候选 {report.candidates.length}</Badge>
            <Badge tone="green">可直接导入 {importable.length}</Badge>
            <Badge tone="amber">已在中枢 {report.stats.alreadyInHub}</Badge>
            <span className="muted small">耗时 {report.durationMs}ms · 根目录 {report.roots.join('、') || '默认'}</span>
          </div>
          <Card
            title="候选项目"
            sub="勾选后生成干跑计划；确认执行才会写文件（原地登记默认不移动项目）"
            actions={
              <>
                <Button small onClick={() => setSelected(new Set(importable.map((candidate) => candidate.id)))}>全选可导入</Button>
                <Button small onClick={() => setSelected(new Set())}>清空</Button>
                <Button small variant="primary" onClick={buildPlan} disabled={busy === 'plan' || selected.size === 0}>
                  {busy === 'plan' ? '生成中…' : `生成导入计划（${selected.size}）`}
                </Button>
              </>
            }
            flush
          >
            {candidates.length === 0 ? (
              <Empty text="扫描没有发现候选项目。可能是没有智能体会话，或目录都已在中枢。" />
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: 32 }} />
                    <th>项目</th>
                    <th>来源</th>
                    <th>会话 / 文件</th>
                    <th>推荐方式</th>
                    <th>状态</th>
                    <th>原因</th>
                  </tr>
                </thead>
                <tbody>
                  {candidates.map((candidate) => {
                    const disabled = candidate.alreadyInHub || candidate.recommendedMode === 'ignore';
                    return (
                      <tr key={candidate.id}>
                        <td>
                          <input type="checkbox" checked={selected.has(candidate.id)} disabled={disabled} onChange={() => toggle(candidate.id)} />
                        </td>
                        <td>
                          <div style={{ fontWeight: 600 }}>{candidate.displayName}</div>
                          <div className="hint mono">{candidate.path}</div>
                        </td>
                        <td className="small">{candidate.agentIds.join(', ') || candidate.source}</td>
                        <td className="small">{candidate.sessionCount} / {candidate.fileCount}</td>
                        <td><Badge tone={candidate.recommendedMode === 'moved' ? 'amber' : candidate.recommendedMode === 'linked' ? 'violet' : 'blue'}>{candidate.recommendedMode}</Badge></td>
                        <td>
                          {candidate.alreadyInHub ? <Badge tone="gray">已在中枢</Badge> : candidate.conflicts.length > 0 ? <Badge tone="red">冲突</Badge> : <Badge tone="green">可导入</Badge>}
                        </td>
                        <td className="hint">{candidate.reasons.slice(0, 2).join('；')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Card>
        </>
      ) : null}

      {report === null && result === null ? (
        <Card><Empty text="还没有扫描结果。点击「开始扫描」读取本机智能体项目。" /></Card>
      ) : null}

      {plan !== null ? (
        <Card title="导入计划（干跑）" sub={`可导入 ${plan.summary.import} · 跳过 ${plan.summary.skip} · 冲突 ${plan.summary.conflict}`} actions={<Button small variant="primary" onClick={() => setConfirm(true)}>执行导入</Button>} flush>
          <table className="table">
            <thead><tr><th>项目</th><th>slug</th><th>方式</th><th>动作</th><th>说明</th></tr></thead>
            <tbody>
              {plan.items.map((item) => (
                <tr key={item.candidateId}>
                  <td>{item.displayName}<div className="hint mono">{item.path}</div></td>
                  <td className="mono">{item.slug}</td>
                  <td>{item.mode}</td>
                  <td><Badge tone={item.action === 'import' ? 'green' : item.action === 'conflict' ? 'red' : 'gray'}>{item.action}</Badge></td>
                  <td className="hint">{item.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : null}

      {result !== null ? (
        <Card title="导入结果" sub="失败项会保留原样；支持撤销" flush>
          <table className="table">
            <thead><tr><th>项目</th><th>方式</th><th>状态</th><th>路径</th><th /></tr></thead>
            <tbody>
              {result.items.map((item) => (
                <tr key={item.candidateId}>
                  <td className="mono">{item.slug}</td>
                  <td>{item.mode}</td>
                  <td><Badge tone={item.status === 'imported' ? 'green' : item.status === 'failed' ? 'red' : 'gray'}>{item.status}</Badge></td>
                  <td className="hint">{item.projectPath ?? item.error ?? '—'}</td>
                  <td>{item.undoToken !== null ? <Button small onClick={() => undo(item.undoToken as string)}>撤销</Button> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : null}

      {confirm && plan !== null ? (
        <Modal
          title="确认执行导入"
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>取消</Button>
              <Button variant="primary" onClick={execute} disabled={busy === 'import'}>
                {busy === 'import' ? '导入中…' : '确认导入'}
              </Button>
            </>
          }
        >
          <div className="hint">
            将导入 {plan.summary.import} 个项目。默认「原地登记」不会移动你的文件；若计划里有 moved 模式，会先备份再移动（可从结果里撤销）。
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
