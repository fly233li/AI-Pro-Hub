import type {
  AppInfo,
  DoctorReport,
  HubSnapshot,
  ImportPlan,
  ImportResult,
  ManagedProject,
  PassportVerifyReport,
  ScanReport,
} from '@aihub/shared';

export interface UiError {
  code: string;
  message: string;
  hint: string | null;
}

export type Envelope<T> = { ok: true; data: T } | { ok: false; error: UiError };

export class ApiError extends Error {
  readonly code: string;
  readonly hint: string | null;

  constructor(error: UiError) {
    super(error.message);
    this.name = 'ApiError';
    this.code = error.code;
    this.hint = error.hint;
  }
}

async function call<T>(fn: () => Promise<unknown>): Promise<T> {
  const result = (await fn()) as Envelope<T>;
  if (result.ok) return result.data;
  throw new ApiError(result.error);
}

export interface FindingRow {
  id: string;
  rule_id: string;
  severity: string;
  file: string | null;
  line: number | null;
  status: string;
  message: string | null;
  occurrences: number;
  reopened_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export interface RuleRow {
  id: string;
  name: string | null;
  language: string;
  bodyPath: string;
  enabled: number;
  hits: number;
  createdAt: string;
  updatedAt: string | null;
}

export interface TicketRow {
  id: string;
  projectId: string | null;
  projectLabel: string | null;
  kind: string;
  severity: string;
  status: string;
  payload: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRow {
  id: string;
  slug: string;
  displayName: string;
  path: string;
  importMode: string;
  status: string;
  openFindings: number;
  worstSeverity: string | null;
  rev: number | null;
  branch: string | null;
  dirty: boolean;
}

export interface SessionRow {
  id: string;
  agent: string;
  intent: string;
  status: string;
  startedAt: string;
  lastHeartbeatAt: string;
  scopes: string[];
  branch: string | null;
  mode?: string;
  worktree?: string | null;
  slug: string;
}

export interface OverviewData {
  counts: {
    projects: number;
    openFindings: { P0: number; P1: number; P2: number; P3: number; total: number };
    openTickets: number;
    activeSessions: number;
    rules: number;
  };
  projects: ProjectRow[];
  activeSessions: SessionRow[];
  recentTickets: TicketRow[];
  recentRuns: Array<{ id: string; projectId: string; mode: string; findingsNew: number; findingsResolved: number; createdAt: string }>;
}

export interface ModuleDecision {
  module: string;
  reason: 'changed' | 'dependent' | 'new' | 'cached' | 'deleted';
  estimatedTokens: number;
  changedFiles: string[];
}

export interface AuditPlanData {
  schema: number;
  generatedAt: string;
  projectDir: string;
  rootHash: string;
  previousRootHash: string | null;
  fileCount: number;
  changedFiles: string[];
  addedFiles: string[];
  deletedFiles: string[];
  decisions: ModuleDecision[];
  auditedModules: string[];
  skippedModules: string[];
  cacheHitRate: number;
  estimatedFullTokens: number;
  estimatedIncrementalTokens: number;
  savedPercent: number;
}

export interface ProjectDetailData {
  slug: string;
  displayName: string;
  path: string;
  importMode: string;
  state: {
    rev: number;
    project: { displayName: string; slug: string; path: string; agents: string[] };
    repo: { branch: string | null; head: string | null; remote: string | null; devBranch: string };
    commands: Record<string, string>;
    audit: { lastRunId: string | null; lastAt: string | null; findings: number; openBySeverity: { P0: number; P1: number; P2: number; P3: number } };
    log: { seq: number; lastHash: string | null };
  } | null;
  logs: Array<{ id: number; type: string; agent: string; intent: string; status: string; startedAt: string | null }>;
  sessions: SessionRow[];
  git: {
    branch: string | null;
    head: string | null;
    dirty: boolean;
    changed: string[];
    branches: Array<{ name: string; current: boolean; head: string }>;
    worktrees: Array<{ path: string; branch: string | null; head: string | null }>;
  };
  findings: { open: number; bySeverity: Array<{ severity: string; count: number }>; top: FindingRow[] };
  rules: RuleRow[];
  modules: Array<{ path: string; level: string; lastAuditedAt: string | null; findingsOpen: number }>;
  instructions: Array<{ file: string; present: boolean }>;
  passportMarkdown: string | null;
  boardMarkdown: string | null;
}

export interface AgentMcpStatus {
  target: 'codex' | 'claude' | 'dsh';
  configPath: string | null;
  configured: boolean;
  label: string;
}

export interface AgentsData {
  hubRoot: string;
  mcp: AgentMcpStatus[];
  instructions: Array<{ file: string; present: boolean }>;
  project: { slug: string; path: string } | null;
}

export interface InstallMcpResult {
  target: string;
  configPath: string | null;
  action: 'created' | 'updated' | 'unchanged' | 'manual';
  backupPath: string | null;
  verified: boolean;
  snippet: string;
  notes: string[];
}

export interface GithubAuthView {
  configured: { login: string; updatedAt: string } | null;
  effective: { login: string | null; source: 'settings' | 'gh' | 'env' | null; hasToken: boolean };
  detected: { available: boolean; source: string | null; login: string | null; hint: string };
}

export interface RepoPlanData {
  plan: {
    displayName: string;
    slug: string;
    owner: string | null;
    repoName: string;
    remoteUrl: string | null;
    private: boolean;
    description: string;
    topics: string[];
    action: 'create' | 'adopt' | 'need-auth';
    existingRemote: string | null;
    notes: string[];
  };
  auth: GithubAuthView;
}

export interface RepoCreateResult {
  ok: boolean;
  plan: RepoPlanData['plan'];
  repo: { htmlUrl: string; cloneUrl: string; fullName: string } | null;
  guard: { ok: boolean; issues: Array<{ severity: string; detail: string }> } | null;
  pushed: boolean;
  error: string | null;
  auth?: GithubAuthView;
}

export interface L1PackData {
  tokens: number;
  budget: number;
  auditedModules: string[];
  includedModules: string[];
  precheckFindings: Array<{ ruleId: string; severity: string; file: string; line: number | null; message: string }>;
  openFindings: number;
  markdown: string;
}

export interface ImportPlanView extends ImportPlan {
  items: Array<ImportPlan['items'][number]>;
}


export interface HubSettingsData {
  autoUpdate: boolean;
  autoStart: boolean;
  logLevel: 'debug' | 'info' | 'warn';
  firstRunWizardDone: boolean;
}

export interface DiagnosticsReportData {
  path: string;
  bytes: number;
  createdAt: string;
}
interface Bridge {
  getAppInfo(): Promise<unknown>;
  getDoctorReport(options?: { force?: boolean }): Promise<unknown>;
  getHubInfo(): Promise<unknown>;
  initHub(): Promise<unknown>;
  openPath(path: string): Promise<unknown>;
  getProjects(): Promise<unknown>;
  getLastScan(): Promise<unknown>;
  startScan(options?: Record<string, unknown>): Promise<unknown>;
  buildImportPlan(options?: Record<string, unknown>): Promise<unknown>;
  executeImport(options: Record<string, unknown>): Promise<unknown>;
  undoImport(token: string): Promise<unknown>;
  verifyPassport(slug: string): Promise<unknown>;
  uiOverview(): Promise<unknown>;
  uiProjectDetail(slug: string): Promise<unknown>;
  uiAuditPlan(slug: string): Promise<unknown>;
  uiAuditRun(slug: string): Promise<unknown>;
  uiAuditFindings(payload: Record<string, unknown>): Promise<unknown>;
  uiResolveFinding(payload: Record<string, unknown>): Promise<unknown>;
  uiAuditRules(slug: string): Promise<unknown>;
  uiCompileRule(payload: Record<string, unknown>): Promise<unknown>;
  uiExportRule(payload: Record<string, unknown>): Promise<unknown>;
  uiL1Pack(payload: Record<string, unknown>): Promise<unknown>;
  uiTickets(payload?: Record<string, unknown>): Promise<unknown>;
  uiResolveTicket(payload: Record<string, unknown>): Promise<unknown>;
  uiAgentsStatus(payload?: Record<string, unknown>): Promise<unknown>;
  uiInjectInstructions(slug: string): Promise<unknown>;
  uiInstallMcp(payload: Record<string, unknown>): Promise<unknown>;
  uiRepoPlan(slug: string): Promise<unknown>;
  uiRepoPush(payload: Record<string, unknown>): Promise<unknown>;
  uiRepoCreate(payload: Record<string, unknown>): Promise<unknown>;
  uiGithubStatus(): Promise<unknown>;
  uiGithubSetToken(payload: Record<string, unknown>): Promise<unknown>;
  uiGithubClearToken(): Promise<unknown>;
  uiAbortSession(payload: Record<string, unknown>): Promise<unknown>;
  uiSettingsGet(): Promise<unknown>;
  uiSettingsSet(payload: Record<string, unknown>): Promise<unknown>;
  uiDiagnosticsExport(): Promise<unknown>;
  onGotoPage(callback: (payload: { page: string; action: string | null }) => void): () => void;
}

declare global {
  interface Window {
    aihub: Bridge;
  }
}

async function raw<T>(fn: () => Promise<unknown>): Promise<T> {
  return (await fn()) as T;
}

export const api = {
  appInfo: (): Promise<AppInfo> => raw(() => window.aihub.getAppInfo()),
  doctor: (force = false): Promise<DoctorReport> => raw(() => window.aihub.getDoctorReport({ force })),
  hubInfo: (): Promise<HubSnapshot> => raw(() => window.aihub.getHubInfo()),
  initHub: (): Promise<HubSnapshot> => raw(() => window.aihub.initHub()),
  openPath: (target: string): Promise<boolean> => raw(() => window.aihub.openPath(target)),
  projects: (): Promise<ManagedProject[]> => raw(() => window.aihub.getProjects()),
  lastScan: (): Promise<ScanReport | null> => raw(() => window.aihub.getLastScan()),
  startScan: (options: Record<string, unknown> = {}): Promise<ScanReport> => raw(() => window.aihub.startScan(options)),
  importPlan: (options: Record<string, unknown> = {}): Promise<ImportPlan> => raw(() => window.aihub.buildImportPlan(options)),
  executeImport: (options: Record<string, unknown>): Promise<ImportResult> => raw(() => window.aihub.executeImport(options)),
  undoImport: (token: string): Promise<unknown> => raw(() => window.aihub.undoImport(token)),
  verifyPassport: (slug: string): Promise<PassportVerifyReport> => raw(() => window.aihub.verifyPassport(slug)),

  overview: (): Promise<OverviewData> => call(() => window.aihub.uiOverview()),
  projectDetail: (slug: string): Promise<ProjectDetailData> => call(() => window.aihub.uiProjectDetail(slug)),
  auditPlan: (slug: string): Promise<AuditPlanData> => call(() => window.aihub.uiAuditPlan(slug)),
  auditRun: (slug: string): Promise<unknown> => call(() => window.aihub.uiAuditRun(slug)),
  auditFindings: (payload: Record<string, unknown>): Promise<FindingRow[]> => call(() => window.aihub.uiAuditFindings(payload)),
  resolveFinding: (payload: Record<string, unknown>): Promise<unknown> => call(() => window.aihub.uiResolveFinding(payload)),
  auditRules: (slug: string): Promise<RuleRow[]> => call(() => window.aihub.uiAuditRules(slug)),
  compileRule: (payload: Record<string, unknown>): Promise<{ rule: { id: string } }> => call(() => window.aihub.uiCompileRule(payload)),
  exportRule: (payload: Record<string, unknown>): Promise<{ content: string; format: string }> => call(() => window.aihub.uiExportRule(payload)),
  l1Pack: (payload: Record<string, unknown>): Promise<L1PackData> => call(() => window.aihub.uiL1Pack(payload)),
  tickets: (): Promise<TicketRow[]> => call(() => window.aihub.uiTickets({})),
  resolveTicket: (payload: Record<string, unknown>): Promise<unknown> => call(() => window.aihub.uiResolveTicket(payload)),
  agentsStatus: (slug?: string): Promise<AgentsData> => call(() => window.aihub.uiAgentsStatus(slug !== undefined ? { slug } : {})),
  injectInstructions: (slug: string): Promise<{ updated: string[]; unchanged: string[]; backups: string[] }> =>
    call(() => window.aihub.uiInjectInstructions(slug)),
  installMcp: (target: string, dryRun: boolean): Promise<InstallMcpResult> => call(() => window.aihub.uiInstallMcp({ target, dryRun })),
  repoPlan: (slug: string): Promise<RepoPlanData> => call(() => window.aihub.uiRepoPlan(slug)),
  repoPush: (slug: string, confirm: boolean): Promise<unknown> => call(() => window.aihub.uiRepoPush({ slug, confirm })),
  repoCreate: (slug: string, confirm: boolean): Promise<RepoCreateResult> => call(() => window.aihub.uiRepoCreate({ slug, confirm })),
  githubStatus: (): Promise<GithubAuthView> => call(() => window.aihub.uiGithubStatus()),
  githubSetToken: (token: string): Promise<GithubAuthView> => call(() => window.aihub.uiGithubSetToken({ token })),
  githubClearToken: (): Promise<GithubAuthView> => call(() => window.aihub.uiGithubClearToken()),
  abortSession: (payload: Record<string, unknown>): Promise<unknown> => call(() => window.aihub.uiAbortSession(payload)),
  settingsGet: (): Promise<HubSettingsData> => call(() => window.aihub.uiSettingsGet()),
  settingsSet: (patch: Partial<HubSettingsData>): Promise<HubSettingsData> => call(() => window.aihub.uiSettingsSet(patch)),
  diagnosticsExport: (): Promise<DiagnosticsReportData> => call(() => window.aihub.uiDiagnosticsExport()),
};

export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.hint !== null ? `${error.message}（${error.hint}）` : error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

export function formatTime(value: string | null | undefined): string {
  if (value === null || value === undefined || value.length === 0) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
