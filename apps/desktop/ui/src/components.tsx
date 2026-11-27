import type { ReactNode } from 'react';

const ICON_PATHS: Record<string, string> = {
  overview:
    'M3 3h7v7H3zM14 3h7v4h-7zM14 10h7v11h-7zM3 13h7v8H3z',
  projects: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z',
  audit: 'M12 3l7 3v5c0 4.4-3 8.4-7 10-4-1.6-7-5.6-7-10V6l7-3z M9 12l2 2 4-4',
  tickets: 'M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v3a2 2 0 0 0 0 4v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3a2 2 0 0 0 0-4V7z',
  agents: 'M9 3h6v3h2a2 2 0 0 1 2 2v3h2v6h-2v3a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-3H3v-6h2V8a2 2 0 0 1 2-2h2V3z M9 12h.01 M15 12h.01 M9 16h6',
  scan: 'M12 3v3M12 18v3M3 12h3M18 12h3M7.8 7.8l-2.1-2.1M18.3 18.3l-2.1-2.1M16.2 7.8l2.1-2.1M5.7 18.3l2.1-2.1',
  settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-1.8 1.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V20h-2.6v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1-1.8-1.8.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H4v-2.6h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9L5.2 8.4 7 6.6l.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.5V5h2.6v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1 1.8 1.8-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.5 1h.1v2.6h-.1a1.7 1.7 0 0 0-1.5 1z',
  refresh: 'M4 4v6h6 M20 20v-6h-6 M4.5 9a8 8 0 0 1 13.2-3.4L20 8 M20 15a8 8 0 0 1-13.2 3.4L4 16',
  external: 'M14 4h6v6 M20 4l-9 9 M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12l5 5L19 7',
  play: 'M7 4v16l13-8L7 4z',
  plus: 'M12 5v14M5 12h14',
  arrow: 'M8 12h8M13 7l5 5-5 5',
  warning: 'M12 3l10 18H2L12 3z M12 10v5 M12 18h.01',
  download: 'M12 3v12 M7 10l5 5 5-5 M4 21h16',
  copy: 'M9 9h10v12H9z M5 15H4V3h12v1',
};

export type IconName = keyof typeof ICON_PATHS;

export function Icon({ name, size = 15 }: { name: IconName; size?: number }): ReactNode {
  const d = ICON_PATHS[name] ?? ICON_PATHS.overview ?? '';
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {d.split(' M').map((segment, index) => (
        <path key={index} d={index === 0 ? segment : `M${segment}`} />
      ))}
    </svg>
  );
}

export function PageHeader({ title, desc, actions }: { title: string; desc?: string; actions?: ReactNode }): ReactNode {
  return (
    <div className="page-header">
      <div>
        <h1 className="page-title">{title}</h1>
        {desc !== undefined ? <div className="page-desc">{desc}</div> : null}
      </div>
      {actions !== undefined ? <div className="row">{actions}</div> : null}
    </div>
  );
}

export function Card({
  title,
  sub,
  actions,
  children,
  flush = false,
}: {
  title?: string;
  sub?: string;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
}): ReactNode {
  return (
    <section className={`card${flush ? ' flush' : ''}`}>
      {title !== undefined ? (
        <header className="card-head">
          <div>
            <h2 className="card-title">{title}</h2>
            {sub !== undefined ? <div className="card-sub">{sub}</div> : null}
          </div>
          {actions !== undefined ? <div className="row">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function StatCard({ label, value, hint }: { label: string; value: ReactNode; hint?: string }): ReactNode {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint !== undefined ? <div className="stat-hint">{hint}</div> : null}
    </div>
  );
}

export type Tone = 'gray' | 'blue' | 'green' | 'amber' | 'red' | 'violet';

export function Badge({ tone = 'gray', children }: { tone?: Tone; children: ReactNode }): ReactNode {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function SeverityBadge({ severity }: { severity: string }): ReactNode {
  const tone: Tone = severity === 'P0' ? 'red' : severity === 'P1' ? 'amber' : severity === 'P2' ? 'blue' : 'gray';
  return <Badge tone={tone}>{severity}</Badge>;
}

export function StatusBadge({ status }: { status: string }): ReactNode {
  const tone: Tone = status === 'open' ? 'green' : status === 'resolved' ? 'blue' : status === 'waived' ? 'gray' : status === 'stale' ? 'amber' : 'gray';
  const label: Record<string, string> = { open: '进行中', resolved: '已解决', waived: '已豁免', stale: '陈旧' };
  return <Badge tone={tone}>{label[status] ?? status}</Badge>;
}

export function Button({
  children,
  onClick,
  variant = 'default',
  small = false,
  disabled = false,
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: 'default' | 'primary' | 'danger' | 'ghost';
  small?: boolean;
  disabled?: boolean;
  title?: string;
}): ReactNode {
  return (
    <button
      type="button"
      className={`btn${variant === 'default' ? '' : ` ${variant}`}${small ? ' small' : ''}`}
      onClick={onClick}
      disabled={disabled}
      title={title}
    >
      {children}
    </button>
  );
}

export function Tabs<T extends string>({
  tabs,
  active,
  onChange,
}: {
  tabs: Array<{ key: T; label: string }>;
  active: T;
  onChange: (key: T) => void;
}): ReactNode {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          role="tab"
          aria-selected={tab.key === active}
          className={`tab${tab.key === active ? ' active' : ''}`}
          onClick={() => onChange(tab.key)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

export function Modal({
  title,
  children,
  footer,
  onClose,
  large = false,
}: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  large?: boolean;
}): ReactNode {
  return (
    <div className="modal-overlay" onClick={onClose} role="presentation">
      <div className={`modal${large ? ' large' : ''}`} onClick={(event) => event.stopPropagation()} role="dialog" aria-modal="true">
        <header className="modal-head">
          <span>{title}</span>
          <Button variant="ghost" small onClick={onClose} title="关闭">
            <Icon name="close" size={14} />
          </Button>
        </header>
        <div className="modal-body">{children}</div>
        {footer !== undefined ? <footer className="modal-foot">{footer}</footer> : null}
      </div>
    </div>
  );
}

export function Loading({ text = '加载中…' }: { text?: string }): ReactNode {
  return <div className="loading">{text}</div>;
}

export function Empty({ text, action }: { text: string; action?: ReactNode }): ReactNode {
  return (
    <div className="empty">
      <div>{text}</div>
      {action !== undefined ? <div style={{ marginTop: 10 }}>{action}</div> : null}
    </div>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }): ReactNode {
  return (
    <div className="error-banner">
      <span>{message}</span>
      {onRetry !== undefined ? (
        <Button small onClick={onRetry}>
          <Icon name="refresh" size={12} /> 重试
        </Button>
      ) : null}
    </div>
  );
}

export function Kv({ items }: { items: Array<{ label: string; value: ReactNode }> }): ReactNode {
  return (
    <dl className="kv">
      {items.map((item) => (
        <div key={item.label} style={{ display: 'contents' }}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
