import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, errorText, formatTime, type TicketRow } from '../api';
import { Badge, Button, Card, Empty, ErrorBanner, Loading, Modal, PageHeader } from '../components';
import type { Notify } from './types';

export function TicketsPage({ notify }: { notify: Notify }): ReactNode {
  const [tickets, setTickets] = useState<TicketRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<TicketRow | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setError(null);
    api
      .tickets()
      .then((list) => setTickets(list))
      .catch((err: unknown) => setError(errorText(err)));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const resolve = (): void => {
    if (selected === null) return;
    setBusy(true);
    api
      .resolveTicket({ ticketId: selected.id, note })
      .then(() => {
        notify(`工单 ${selected.id} 已标记解决`);
        setSelected(null);
        setNote('');
        load();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setBusy(false));
  };

  if (error !== null) return <ErrorBanner message={error} onRetry={load} />;
  if (tickets === null) return <Loading text="正在读取工单…" />;

  return (
    <div className="page">
      <PageHeader title="工单" desc="合流冲突、破坏性变更等需要人工介入的事项。处理记录会写回工单。" />
      <Card title={`全部工单（${tickets.length}）`} sub="按创建时间倒序" flush>
        {tickets.length === 0 ? (
          <Empty text="没有工单。冲突发生时 Hub 会自动生成。" />
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>工单</th>
                <th>类型</th>
                <th>项目</th>
                <th>严重度</th>
                <th>状态</th>
                <th>创建时间</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tickets.map((ticket) => (
                <tr key={ticket.id}>
                  <td className="mono">{ticket.id}</td>
                  <td>{ticket.kind}</td>
                  <td>{ticket.projectLabel ?? '—'}</td>
                  <td>
                    <Badge tone={ticket.severity === 'P0' || ticket.severity === 'P1' ? 'red' : 'amber'}>{ticket.severity}</Badge>
                  </td>
                  <td>
                    <Badge tone={ticket.status === 'open' ? 'green' : 'gray'}>{ticket.status === 'open' ? '进行中' : '已解决'}</Badge>
                  </td>
                  <td className="muted">{formatTime(ticket.createdAt)}</td>
                  <td>
                    {ticket.status === 'open' ? (
                      <Button
                        small
                        onClick={() => {
                          setSelected(ticket);
                          setNote('');
                        }}
                      >
                        处理
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {selected !== null ? (
        <Modal
          title={`处理工单 ${selected.id}`}
          onClose={() => setSelected(null)}
          footer={
            <>
              <Button onClick={() => setSelected(null)}>取消</Button>
              <Button variant="primary" onClick={resolve} disabled={busy}>
                {busy ? '提交中…' : '标记已解决'}
              </Button>
            </>
          }
        >
          <div className="hint" style={{ marginBottom: 10 }}>
            类型 {selected.kind} · 严重度 {selected.severity}
          </div>
          <pre className="pre">{JSON.stringify(selected.payload, null, 2)}</pre>
          <div style={{ marginTop: 12 }}>
            <div className="hint" style={{ marginBottom: 6 }}>处理说明（可选）</div>
            <textarea className="textarea" value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：已手工解决冲突并重新合流" />
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
