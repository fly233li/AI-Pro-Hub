import { useEffect, useState, type ReactNode } from 'react';
import type { AppInfo, DoctorReport, HubSnapshot } from '@aihub/shared';
import { api, errorText, type DiagnosticsReportData, type GithubAuthView, type HubSettingsData } from '../api';
import { Badge, Button, Card, ErrorBanner, Icon, Kv, Loading, PageHeader } from '../components';
import type { Notify } from './types';

export function SettingsPage({ notify }: { notify: Notify }): ReactNode {
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [hub, setHub] = useState<HubSnapshot | null>(null);
  const [settings, setSettings] = useState<HubSettingsData | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsReportData | null>(null);
  const [github, setGithub] = useState<GithubAuthView | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [tokenBusy, setTokenBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (): void => {
    setError(null);
    Promise.all([api.appInfo(), api.doctor(true), api.hubInfo(), api.settingsGet(), api.githubStatus()])
      .then(([info, report, hubInfo, hubSettings, githubStatus]) => {
        setAppInfo(info);
        setDoctor(report);
        setHub(hubInfo);
        setSettings(hubSettings);
        setGithub(githubStatus);
      })
      .catch((err: unknown) => setError(errorText(err)));
  };

  useEffect(() => {
    load();
  }, []);

  if (error !== null) return <ErrorBanner message={error} onRetry={load} />;
  if (appInfo === null || doctor === null || hub === null || settings === null) return <Loading text="正在自检…" />;

  const saveSettings = (patch: Partial<HubSettingsData>): void => {
    setSaving(true);
    api
      .settingsSet(patch)
      .then((next) => {
        setSettings(next);
        notify('设置已保存');
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setSaving(false));
  };

  const exportDiagnostics = (): void => {
    api
      .diagnosticsExport()
      .then((report) => {
        setDiagnostics(report);
        notify(`诊断包已生成：${report.path}`);
      })
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const saveGitHubToken = (): void => {
    const token = tokenInput.trim();
    if (token.length === 0) {
      notify('请先粘贴 GitHub Token', 'error');
      return;
    }
    setTokenBusy(true);
    api
      .githubSetToken(token)
      .then((status) => {
        setGithub(status);
        setTokenInput('');
        notify(`GitHub 账号已设置为 ${status.effective.login ?? '未知'}（令牌已加密保存）`);
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setTokenBusy(false));
  };

  const clearGitHubToken = (): void => {
    setTokenBusy(true);
    api
      .githubClearToken()
      .then((status) => {
        setGithub(status);
        notify('已清除保存的 GitHub 令牌，回退到 gh / 环境变量');
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setTokenBusy(false));
  };

  const refreshGitHub = (): void => {
    api
      .githubStatus()
      .then((status) => setGithub(status))
      .catch((err: unknown) => notify(errorText(err), 'error'));
  };

  const initHub = (): void => {
    setBusy(true);
    api
      .initHub()
      .then((snapshot) => {
        setHub(snapshot);
        notify('中枢已初始化');
        load();
      })
      .catch((err: unknown) => notify(errorText(err), 'error'))
      .finally(() => setBusy(false));
  };

  return (
    <div className="page">
      <PageHeader
        title="设置"
        desc="环境、中枢与版本信息。所有数据默认只在本机。"
        actions={
          <Button onClick={load}>
            <Icon name="refresh" size={13} /> 重新自检
          </Button>
        }
      />
      <div className="grid-2">
        <Card title="中枢">
          <Kv
            items={[
              { label: '路径', value: <span className="mono">{hub.root}</span> },
              { label: '状态', value: hub.initialized ? <Badge tone="green">已初始化</Badge> : <Badge tone="amber">未初始化</Badge> },
              { label: 'schema', value: `v${hub.dbSchemaVersion}` },
              { label: '项目 / 智能体', value: `${hub.projects} / ${hub.agents}` },
              { label: '配置文件', value: <span className="mono small">{hub.configPath ?? '—'}</span> },
            ]}
          />
          <div className="row section-gap">
            <Button onClick={() => void api.openPath(hub.root)}>打开中枢目录</Button>
            {!hub.initialized ? (
              <Button variant="primary" onClick={initHub} disabled={busy}>
                初始化中枢
              </Button>
            ) : null}
          </div>
        </Card>
        <Card title="版本">
          <Kv
            items={[
              { label: 'AI-Pro Hub', value: `v${appInfo.version}` },
              { label: 'Electron', value: appInfo.electron ?? '—' },
              { label: 'Chromium', value: appInfo.chrome ?? '—' },
              { label: 'Node', value: appInfo.node },
              { label: '语言', value: appInfo.locale },
            ]}
          />
          <div className="hint section-gap">M6 · 桌面端 UI 产品化（React）：总览 / 项目 / 审计 / 工单 / 智能体 / 扫描导入。</div>
        </Card>
      </div>

      <Card
        title="行为设置"
        sub="持久化在中枢 SQLite；自动更新与开机自启默认关闭"
        actions={<Button onClick={exportDiagnostics}>导出诊断包</Button>}
      >
        <div className="list">
          <div className="list-item">
            <div>
              <div style={{ fontWeight: 600 }}>开机自启</div>
              <div className="hint">打包版开启后写入系统登录项；开发模式只记录设置，不写系统。</div>
            </div>
            <Button variant={settings.autoStart ? 'primary' : 'default'} disabled={saving} onClick={() => saveSettings({ autoStart: !settings.autoStart })}>
              {settings.autoStart ? '已开启' : '已关闭'}
            </Button>
          </div>
          <div className="list-item">
            <div>
              <div style={{ fontWeight: 600 }}>自动更新</div>
              <div className="hint">M7 暂未接入自动更新器，默认关闭；后续版本接入后可在这里开启。</div>
            </div>
            <Badge tone="gray">未接入 · 关闭</Badge>
          </div>
          <div className="list-item">
            <div>
              <div style={{ fontWeight: 600 }}>日志级别</div>
              <div className="hint">影响后续 CLI/桌面端日志输出（info 为默认）。</div>
            </div>
            <select
              className="select"
              value={settings.logLevel}
              disabled={saving}
              onChange={(event) => saveSettings({ logLevel: event.target.value as HubSettingsData['logLevel'] })}
            >
              <option value="debug">debug</option>
              <option value="info">info</option>
              <option value="warn">warn</option>
            </select>
          </div>
          <div className="list-item">
            <div>
              <div style={{ fontWeight: 600 }}>首次启动向导</div>
              <div className="hint">重新显示向导（下次启动或刷新后生效）。</div>
            </div>
            <Button disabled={saving} onClick={() => saveSettings({ firstRunWizardDone: false })}>重新显示</Button>
          </div>
          {diagnostics !== null ? (
            <div className="list-item">
              <div>
                <div style={{ fontWeight: 600 }}>上次诊断包</div>
                <div className="hint mono">{diagnostics.path}</div>
              </div>
              <Button
                onClick={() => {
                  const index = Math.max(diagnostics.path.lastIndexOf('\\'), diagnostics.path.lastIndexOf('/'));
                  void api.openPath(index > 0 ? diagnostics.path.slice(0, index) : hub.root);
                }}
              >
                打开目录
              </Button>
            </div>
          ) : null}
        </div>
      </Card>

      <Card
        title="GitHub 账号"
        sub="决定「建仓 / 推送 / 建仓计划」使用哪个账号；令牌用系统加密（DPAPI）保存在中枢"
        actions={<Button small onClick={refreshGitHub}>刷新状态</Button>}
      >
        <div className="list">
          <div className="list-item">
            <div>
              <div style={{ fontWeight: 600 }}>当前生效账号</div>
              <div className="hint">
                {github === null
                  ? '读取中…'
                  : github.effective.login !== null
                    ? `${github.effective.login} · 来源：${github.effective.source === 'settings' ? '设置中保存的令牌' : github.effective.source === 'gh' ? 'gh CLI 登录' : '环境变量'}`
                    : `没有可用账号${github.detected.hint.length > 0 ? `（${github.detected.hint}）` : ''}`}
              </div>
            </div>
            {github?.configured !== null && github?.configured !== undefined ? <Badge tone="green">已保存令牌</Badge> : <Badge tone="gray">未保存令牌</Badge>}
          </div>
          <div className="list-item">
            <div>
              <div style={{ fontWeight: 600 }}>使用 Personal Access Token</div>
              <div className="hint">
                生成一个具备 <span className="mono">repo</span> 权限的 Token：
                <a href="https://github.com/settings/tokens" target="_blank" rel="noreferrer"> github.com/settings/tokens </a>
                （fine-grained 也可，需目标账号的仓库读写权限）。保存后会替换 gh/环境变量账号。
              </div>
            </div>
          </div>
          <div className="row" style={{ padding: '0 10px 4px' }}>
            <input
              className="input"
              style={{ flex: 1, minWidth: 260 }}
              type="password"
              placeholder="粘贴 ghp_… / github_pat_…"
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              autoComplete="off"
            />
            <Button variant="primary" onClick={saveGitHubToken} disabled={tokenBusy}>{tokenBusy ? '校验中…' : '保存令牌'}</Button>
            <Button onClick={clearGitHubToken} disabled={tokenBusy || github?.configured == null}>清除已保存</Button>
          </div>
          {github?.configured !== null && github?.configured !== undefined ? (
            <div className="hint" style={{ padding: '0 10px 8px' }}>
              已保存账号：<span className="mono">{github.configured.login}</span> · 更新于 {new Date(github.configured.updatedAt).toLocaleString()}（令牌不会以明文写入数据库或日志）
            </div>
          ) : null}
          <div className="hint" style={{ padding: '0 10px 8px' }}>
            不想给 Token 也可以继续用 <span className="mono">gh auth login</span>；CLI 仍按 gh / GITHUB_TOKEN 解析（桌面端保存的令牌只用于桌面端）。
          </div>
        </div>
      </Card>

      <Card title="环境自检" sub={`${doctor.checks.filter((check) => check.status === 'ok').length} ok · ${doctor.checks.filter((check) => check.status === 'warn').length} warn · 耗时 ${doctor.durationMs}ms`}>
        <table className="table">
          <thead>
            <tr>
              <th>检查项</th>
              <th>结果</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {doctor.checks.map((check) => (
              <tr key={check.id}>
                <td>{check.title}</td>
                <td>
                  <Badge tone={check.status === 'ok' ? 'green' : check.status === 'warn' ? 'amber' : check.status === 'fail' ? 'red' : 'gray'}>
                    {check.status}
                  </Badge>
                </td>
                <td className="hint">
                  {check.detail}
                  {check.hint !== null ? <div className="mono">{check.hint}</div> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
