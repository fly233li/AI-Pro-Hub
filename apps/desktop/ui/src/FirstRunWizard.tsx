import { useEffect, useState, type ReactNode } from 'react';
import type { HubSnapshot } from '@aihub/shared';
import { api, errorText } from './api';
import { Badge, Button, Icon, Modal } from './components';
import type { Notify } from './pages/types';

type Step = 0 | 1 | 2 | 3;

interface WizardProps {
  open: boolean;
  hub: HubSnapshot | null;
  notify: Notify;
  onClose: (options: { done: boolean }) => void;
  onNavigate: (page: 'scan' | 'projects' | 'overview') => void;
}

const STEP_TITLES = ['欢迎使用 AI-Pro Hub', '收拢本机项目', '连接智能体（MCP）', '完成'];

export function FirstRunWizard({ open, hub, notify, onClose, onNavigate }: WizardProps): ReactNode {
  const [step, setStep] = useState<Step>(0);
  const [busy, setBusy] = useState(false);
  const [initDone, setInitDone] = useState(hub?.initialized ?? false);
  const [scanInfo, setScanInfo] = useState<{ candidates: number; importable: number } | null>(null);
  const [mcpPreview, setMcpPreview] = useState<{ target: string; action: string; snippet: string } | null>(null);

  useEffect(() => {
    if (open) {
      setStep(0);
      setInitDone(hub?.initialized ?? false);
    }
  }, [open, hub?.initialized]);

  if (!open) return null;

  const initHub = (): void => {
    setBusy(true);
    api
      .initHub()
      .then((snapshot) => {
        setInitDone(snapshot.initialized);
        notify('中枢已初始化');
      })
      .catch((error: unknown) => notify(errorText(error), 'error'))
      .finally(() => setBusy(false));
  };

  const runScan = (): void => {
    setBusy(true);
    api
      .startScan({})
      .then((report) => {
        const importable = report.candidates.filter((candidate) => !candidate.alreadyInHub && candidate.recommendedMode !== 'ignore').length;
        setScanInfo({ candidates: report.candidates.length, importable });
        notify(`扫描完成：${report.candidates.length} 个候选`);
      })
      .catch((error: unknown) => notify(errorText(error), 'error'))
      .finally(() => setBusy(false));
  };

  const previewMcp = (target: 'codex' | 'claude' | 'dsh'): void => {
    setBusy(true);
    api
      .installMcp(target, true)
      .then((result) => setMcpPreview({ target, action: result.action, snippet: result.snippet }))
      .catch((error: unknown) => notify(errorText(error), 'error'))
      .finally(() => setBusy(false));
  };

  const installMcp = (): void => {
    if (mcpPreview === null) return;
    setBusy(true);
    api
      .installMcp(mcpPreview.target, false)
      .then((result) => {
        notify(result.verified ? `${mcpPreview.target} MCP 已注册并回读验证` : '已写入，但回读验证失败，请检查');
        setMcpPreview(null);
      })
      .catch((error: unknown) => notify(errorText(error), 'error'))
      .finally(() => setBusy(false));
  };

  const finish = (done: boolean): void => {
    onClose({ done });
  };

  return (
    <Modal
      title="首次启动向导"
      onClose={() => finish(false)}
      large
      footer={
        <>
          <Button variant="ghost" onClick={() => finish(false)}>稍后再说</Button>
          {step > 0 ? <Button onClick={() => setStep((step - 1) as Step)}>上一步</Button> : null}
          {step < 3 ? (
            <Button variant="primary" onClick={() => setStep((step + 1) as Step)}>
              下一步 <Icon name="arrow" size={12} />
            </Button>
          ) : (
            <Button variant="primary" onClick={() => finish(true)}>开始使用</Button>
          )}
        </>
      }
    >
      <div className="row" style={{ marginBottom: 14 }}>
        {STEP_TITLES.map((title, index) => (
          <Badge key={title} tone={index === step ? 'blue' : 'gray'}>{index + 1} · {title}</Badge>
        ))}
      </div>

      {step === 0 ? (
        <div>
          <p className="hint">
            这个工具把散落在 Codex / DeepSeek Harness / Claude Code 的项目收拢到一个中枢，每个项目生成一份机器可读护照，
            并在每轮开发后自动追加日志、重渲染护照、合流与增量审计。所有数据默认只留在本机。
          </p>
          <div className="list section-gap">
            <div className="list-item">
              <span>中枢状态</span>
              {initDone ? <Badge tone="green">已就绪</Badge> : <Badge tone="amber">未初始化</Badge>}
            </div>
            <div className="list-item">
              <span>中枢路径</span>
              <span className="mono">{hub?.root ?? '尚未选择'}</span>
            </div>
          </div>
          {!initDone ? (
            <div className="row section-gap">
              <Button variant="primary" onClick={initHub} disabled={busy}>{busy ? '初始化中…' : '初始化中枢'}</Button>
              <span className="hint">默认使用本机记录的中枢；可在「设置」页查看路径。</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {step === 1 ? (
        <div>
          <p className="hint">先扫描本机的智能体会话与常见开发目录。扫描只读、不移动文件；确认前不会写任何项目。</p>
          <div className="row section-gap">
            <Button variant="primary" onClick={runScan} disabled={busy}>
              <Icon name="scan" size={13} /> {busy ? '扫描中…' : '开始扫描'}
            </Button>
            {scanInfo !== null ? (
              <span className="hint">发现 {scanInfo.candidates} 个候选，其中 {scanInfo.importable} 个可导入</span>
            ) : null}
          </div>
          {scanInfo !== null ? (
            <div className="row section-gap">
              <Button onClick={() => { onNavigate('scan'); finish(false); }}>去选择导入</Button>
              <span className="hint">导入时会先展示干跑计划，确认后才执行。</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {step === 2 ? (
        <div>
          <p className="hint">把 Hub 的 MCP 能力注册给智能体。写入前会先备份配置，写入后回读验证；DSH 因配置位置不稳定只提供手动片段。</p>
          <div className="row section-gap">
            <Button onClick={() => previewMcp('codex')} disabled={busy}>注册 Codex MCP</Button>
            <Button onClick={() => previewMcp('claude')} disabled={busy}>注册 Claude MCP</Button>
            <Button onClick={() => previewMcp('dsh')} disabled={busy}>查看 DSH 片段</Button>
          </div>
          {mcpPreview !== null ? (
            <div className="section-gap">
              <div className="hint">
                目标：{mcpPreview.target} · 动作：{mcpPreview.action}
                {mcpPreview.action === 'manual' ? '（手动复制下面片段到 DSH 配置）' : '（将写入配置文件，先备份）'}
              </div>
              <pre className="code">{mcpPreview.snippet}</pre>
              {mcpPreview.action !== 'manual' ? (
                <div className="row section-gap">
                  <Button variant="primary" onClick={installMcp} disabled={busy}>确认写入</Button>
                  <Button onClick={() => setMcpPreview(null)}>取消</Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {step === 3 ? (
        <div>
          <p className="hint">向导完成。接下来可以：</p>
          <div className="row section-gap">
            <Button onClick={() => { onNavigate('overview'); finish(true); }}>去总览</Button>
            <Button onClick={() => { onNavigate('projects'); finish(true); }}>查看项目</Button>
            <Button onClick={() => { onNavigate('scan'); finish(true); }}>扫描导入</Button>
          </div>
          <p className="hint section-gap">提示：智能体开工前会调用 project.context 拿最小上下文，结束时用 session.finish 自动写日志与合流。</p>
        </div>
      ) : null}
    </Modal>
  );
}
