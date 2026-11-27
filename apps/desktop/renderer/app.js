'use strict';

/**
 * AI-Pro Hub 渲染层（M2）：原生 DOM，无框架、无外部依赖。
 * 数据只通过 preload 暴露的 window.aihub 获取；所有动态文本用 textContent 写入。
 */

const bridge = window.aihub;

const state = {
  appInfo: null,
  doctor: null,
  hub: null,
  projects: [],
  scan: null,
  scanRunning: false,
  selected: new Set(),
  plan: null,
  result: null,
  undone: new Set(),
  scanConsumed: false,
  planBusy: false,
  execBusy: false,
};

const STATUS_TONE = { ok: 'ok', warn: 'warn', fail: 'fail', skip: 'idle' };
const STATUS_LABEL = { ok: 'ok', warn: 'warn', fail: 'fail', skip: 'skip' };
const MODE_LABEL = { 'in-place': '原地登记', moved: '移入中枢', linked: '链接', ignore: '忽略' };
const ACTION_LABEL = { import: '导入', skip: '跳过', conflict: '冲突' };
const ACTION_TONE = { import: 'ok', skip: 'idle', conflict: 'warn' };

const $ = (id) => document.getElementById(id);

function setText(id, value) {
  const node = $(id);
  if (!node) return;
  node.textContent = value === undefined || value === null || value === '' ? '—' : String(value);
}

function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function cleanErrorMessage(error) {
  const raw = error && error.message ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function relativeTime(iso) {
  if (!iso) return '—';
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return '—';
  const diff = Date.now() - time;
  if (diff < 60_000) return '刚刚';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return iso.slice(0, 10);
}

function timeLabel(iso) {
  return iso ? iso.replace('T', ' ').slice(0, 16) : '—';
}

/* ---------------- 提示 / 错误 / 模态 ---------------- */

function toast(message, tone = 'ok', timeout = 3200) {
  const stack = $('toasts');
  const node = el('div', `toast is-${tone}`, message);
  stack.appendChild(node);
  setTimeout(() => node.remove(), timeout);
}

function showError(message) {
  setText('error-message', message);
  $('error-banner').hidden = false;
}

function hideError() {
  $('error-banner').hidden = true;
}

function apiError(error, fallback = '操作失败') {
  const message = cleanErrorMessage(error) || fallback;
  showError(message);
  toast(message, 'fail', 4200);
}

function openModal(options) {
  return new Promise((resolve) => {
    const backdrop = $('modal-backdrop');
    const bodyEl = $('modal-body');
    clear(bodyEl);
    setText('modal-title', options.title);
    if (typeof options.body === 'string') bodyEl.textContent = options.body;
    else if (options.body) bodyEl.appendChild(options.body);
    const cancel = $('modal-cancel');
    const confirm = $('modal-confirm');
    cancel.textContent = options.showConfirm === false ? '关闭' : (options.cancelText ?? '取消');
    confirm.textContent = options.confirmText ?? '确认';
    confirm.hidden = options.showConfirm === false;
    backdrop.hidden = false;

    const close = (value) => {
      backdrop.hidden = true;
      cancel.removeEventListener('click', onCancel);
      confirm.removeEventListener('click', onConfirm);
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onCancel = () => close(false);
    const onConfirm = () => close(true);
    const onKey = (event) => {
      if (event.key === 'Escape') close(false);
    };
    cancel.addEventListener('click', onCancel);
    confirm.addEventListener('click', onConfirm);
    document.addEventListener('keydown', onKey);
  });
}

function confirmDialog(title, body, confirmText = '确认') {
  return openModal({ title, body, confirmText });
}

/* ---------------- 概览 ---------------- */

function updateOverviewProjects() {
  setText('stat-projects', state.projects.length);
  const withFindings = state.projects.filter(
    (project) => project.findingsBySeverity.P0 + project.findingsBySeverity.P1 + project.findingsBySeverity.P2 > 0,
  ).length;
  setText('stat-projects-sub', state.projects.length === 0 ? '去「扫描导入」开始' : `${withFindings} 个有待处理发现`);
}

function renderOverview() {
  const { doctor, hub, appInfo } = state;
  const hubReady = Boolean(hub && hub.initialized);
  setText('stat-hub', hubReady ? '已就绪' : '未初始化');
  $('stat-hub').className = `stat-value ${hubReady ? 'is-ok' : 'is-warn'}`;
  setText('stat-hub-sub', hub ? hub.root : '读取中');

  updateOverviewProjects();

  const agentChecks = (doctor ? doctor.checks : []).filter(
    (check) => check.id.startsWith('agent-') && check.id !== 'agents-summary',
  );
  setText('stat-agents', agentChecks.length > 0 ? String(agentChecks.length) : '0');
  $('stat-agents').className = `stat-value ${agentChecks.length > 0 ? 'is-ok' : 'is-warn'}`;
  setText('stat-agents-sub', agentChecks.length > 0 ? agentChecks.map((check) => check.title).join(' · ') : '未发现本机智能体');

  if (doctor) {
    const { fail, warn, ok } = doctor.summary;
    const verdict = fail > 0 ? '异常' : warn > 0 ? '注意' : '正常';
    setText('stat-doctor', verdict);
    $('stat-doctor').className = `stat-value ${fail > 0 ? 'is-fail' : warn > 0 ? 'is-warn' : 'is-ok'}`;
    setText('stat-doctor-sub', `${ok} ok · ${warn} warn · ${doctor.durationMs}ms`);
  } else {
    setText('stat-doctor', '—');
    setText('stat-doctor-sub', '正在检测');
  }

  renderChecks(doctor);
  renderHubCard(hub, doctor);
  renderRuntime(appInfo, doctor);
}

function renderChecks(doctor) {
  const wrap = $('checks');
  clear(wrap);
  if (!doctor) {
    for (let index = 0; index < 5; index++) wrap.appendChild(el('div', 'skeleton'));
    return;
  }
  for (const check of doctor.checks) {
    const row = el('div', 'check');
    const tone = STATUS_TONE[check.status] || 'idle';
    row.appendChild(el('i', `check-dot dot-${tone}`));
    const main = el('div', 'check-main');
    main.appendChild(el('div', 'check-title', check.title));
    if (check.detail) main.appendChild(el('div', 'check-detail', check.detail));
    if (check.hint) main.appendChild(el('div', 'check-hint', `↳ ${check.hint}`));
    row.appendChild(main);
    row.appendChild(el('span', 'check-status', STATUS_LABEL[check.status] || check.status));
    wrap.appendChild(row);
  }
  const { ok, warn, fail, skip } = doctor.summary;
  setText('checks-meta', `${ok} ok · ${warn} warn · ${fail} fail · ${skip} skip`);
}

function renderHubCard(hub, doctor) {
  const ready = Boolean(hub && hub.initialized);
  setText('hub-state', ready ? '已初始化' : '未初始化');
  $('hub-state').className = `pill ${ready ? 'is-ok' : 'is-warn'}`;
  setText('hub-chip', hub ? hub.root : '—');
  setText('hub-root', hub ? hub.root : '—');
  setText('hub-db', hub ? hub.dbPath : '—');
  setText(
    'hub-schema',
    hub && hub.dbSchemaVersion !== null && hub.dbSchemaVersion !== undefined
      ? `v${hub.dbSchemaVersion}${doctor && doctor.schemaVersion ? ` / 期望 v${doctor.schemaVersion}` : ''}`
      : '—',
  );
  const openHub = $('btn-open-hub');
  const openLogs = $('btn-open-logs');
  openHub.disabled = !ready;
  openLogs.disabled = !ready;
  if (ready) {
    openHub.dataset.path = hub.root;
    openLogs.dataset.path = `${hub.root.endsWith('\\') ? hub.root.slice(0, -1) : hub.root}\\_cache\\logs`;
  }
  $('btn-init').hidden = ready;
}

function renderRuntime(appInfo, doctor) {
  setText('rt-electron', appInfo ? appInfo.electron : '—');
  setText('rt-node', appInfo ? appInfo.node : '—');
  setText('rt-chrome', appInfo ? appInfo.chrome : '—');
  setText('rt-platform', doctor ? `${doctor.runtime.platform}/${doctor.runtime.arch}` : appInfo ? appInfo.locale : '—');
  const dot = $('health-dot');
  const text = $('health-text');
  if (!doctor) {
    dot.className = 'dot dot-idle';
    text.textContent = '检测中';
    return;
  }
  if (doctor.summary.fail > 0) {
    dot.className = 'dot dot-fail';
    text.textContent = '需要处理';
  } else if (doctor.summary.warn > 0) {
    dot.className = 'dot dot-warn';
    text.textContent = '注意';
  } else {
    dot.className = 'dot dot-ok';
    text.textContent = '环境正常';
  }
}

async function refreshCore(force = false) {
  try {
    const [appInfo, doctor, hub] = await Promise.all([
      bridge.getAppInfo(),
      bridge.getDoctorReport({ force }),
      bridge.getHubInfo(),
    ]);
    state.appInfo = appInfo;
    state.doctor = doctor;
    state.hub = hub;
    renderOverview();
  } catch (error) {
    apiError(error, '读取环境信息失败');
  }
}

/* ---------------- 项目列表 ---------------- */

const SEVERITY_ORDER = ['P0', 'P1', 'P2', 'P3'];

function severityBadges(findings) {
  const wrap = el('span', 'badges');
  let shown = 0;
  for (const severity of SEVERITY_ORDER) {
    const count = findings[severity];
    if (!count) continue;
    const tone = severity === 'P0' ? 'is-p0' : severity === 'P1' ? 'is-p1' : '';
    wrap.appendChild(el('span', `badge ${tone}`, `${severity} ×${count}`));
    shown++;
  }
  if (shown === 0) wrap.appendChild(el('span', 'badge is-ok', '无阻断项'));
  return wrap;
}

async function refreshProjects() {
  try {
    const projects = await bridge.getProjects();
    state.projects = Array.isArray(projects) ? projects : [];
    renderProjects();
    updateOverviewProjects();
    return state.projects;
  } catch (error) {
    apiError(error, '读取项目列表失败');
    return state.projects;
  }
}

function renderProjects() {
  const empty = $('projects-empty');
  const table = $('projects-table');
  const body = $('projects-body');
  clear(body);
  const projects = state.projects;
  empty.hidden = projects.length > 0;
  table.hidden = projects.length === 0;

  for (const project of projects) {
    const row = el('tr');
    const nameCell = el('td');
    nameCell.appendChild(el('div', '', project.displayName));
    nameCell.appendChild(el('div', 'path-cell', project.path));
    row.appendChild(nameCell);
    const slugCell = el('td');
    slugCell.appendChild(el('span', 'badge', project.slug));
    row.appendChild(slugCell);
    row.appendChild(el('td', 'path-cell', project.linkPath ? `→ ${project.path}` : project.path));
    row.appendChild(el('td', '', MODE_LABEL[project.importMode] ?? project.importMode));
    const findingsCell = el('td');
    findingsCell.appendChild(severityBadges(project.findingsBySeverity));
    row.appendChild(findingsCell);

    const actions = el('td', 'col-actions');
    const wrap = el('div', 'row-actions');
    const openButton = el('button', 'btn ghost small', '目录');
    openButton.dataset.action = 'open-project';
    openButton.dataset.slug = project.slug;
    const passportButton = el('button', 'btn ghost small', '护照');
    passportButton.dataset.action = 'open-passport';
    passportButton.dataset.slug = project.slug;
    const verifyButton = el('button', 'btn ghost small', '校验');
    verifyButton.dataset.action = 'verify';
    verifyButton.dataset.slug = project.slug;
    wrap.append(openButton, passportButton, verifyButton);
    actions.appendChild(wrap);
    row.appendChild(actions);
    body.appendChild(row);
  }
}

function findProject(slug) {
  return state.projects.find((project) => project.slug === slug) ?? null;
}

async function openProjectPath(slug, passport = false) {
  const project = findProject(slug);
  if (!project) return;
  try {
    await bridge.openPath(passport ? project.passportPath : project.path);
  } catch (error) {
    apiError(error, '打开路径失败');
  }
}

async function verifyProject(slug) {
  const project = findProject(slug);
  if (!project) return;
  try {
    const report = await bridge.verifyPassport(slug);
    const box = el('div');
    const head = el('div', 'check-line');
    head.appendChild(el('span', '', report.ok ? '✔ 护照有效' : '✖ 护照需要修复'));
    head.appendChild(el('span', 'badge', `rev ${report.rev ?? '—'}`));
    box.appendChild(head);
    for (const check of report.checks) {
      const line = el('div', 'check-line');
      const tone = STATUS_TONE[check.status] || 'idle';
      line.appendChild(el('i', `check-dot dot-${tone}`));
      line.appendChild(el('span', '', `${check.title}：${check.detail}`));
      box.appendChild(line);
    }
    await openModal({
      title: `护照校验 · ${project.displayName}`,
      body: box,
      showConfirm: false,
    });
  } catch (error) {
    apiError(error, '校验护照失败');
  }
}

/* ---------------- 扫描 ---------------- */

const SELECTABLE = (candidate) =>
  candidate.recommendedMode !== 'ignore' && candidate.existingProjectSlug === null && candidate.alreadyInHub !== true && candidate.conflicts.length === 0;

function applyDefaultSelection() {
  state.selected = new Set();
  if (!state.scan) return;
  for (const candidate of state.scan.candidates) {
    if (SELECTABLE(candidate)) state.selected.add(candidate.id);
  }
}

async function loadLastScan() {
  try {
    const last = await bridge.getLastScan();
    if (last) {
      state.scan = last;
      state.scanConsumed = false;
      applyDefaultSelection();
      renderScanResult();
    }
  } catch (error) {
    apiError(error, '读取上次扫描结果失败');
  }
}

function showScanIntro(show) {
  $('scan-intro').hidden = !show;
  $('scan-result').hidden = show;
}

function renderScanResult() {
  const scan = state.scan;
  if (!scan) {
    showScanIntro(true);
    return;
  }
  showScanIntro(false);
  const conflicts = scan.candidates.filter((candidate) => candidate.conflicts.length > 0).length;
  const recommended = scan.candidates.filter(SELECTABLE).length;
  setText('scan-stat-projects', scan.candidates.length);
  setText('scan-stat-projects-sub', `目录发现 ${scan.stats.fromDirectories} · 会话 ${scan.stats.fromSessions}`);
  setText('scan-stat-sessions', scan.stats.sessions);
  setText('scan-stat-adapters', scan.adapters.map((adapter) => `${adapter.name} ${adapter.filesFound}`).join(' · '));
  setText('scan-stat-conflicts', `${scan.candidates.filter((candidate) => candidate.existingProjectSlug !== null || candidate.alreadyInHub).length} / ${conflicts}`);
  setText('scan-stat-recommended', recommended);
  setText('scan-stat-time', `扫描于 ${relativeTime(scan.generatedAt)} · 用时 ${(scan.durationMs / 1000).toFixed(1)}s`);

  renderScanTable();
  renderWarnings(scan);
  updateScanControls();
}

function renderScanTable() {
  const body = $('scan-body');
  clear(body);
  const scan = state.scan;
  if (!scan) return;
  for (const candidate of scan.candidates) {
    const selectable = SELECTABLE(candidate);
    const row = el('tr');

    const checkCell = el('td', 'col-check');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.disabled = !selectable;
    checkbox.checked = selectable && state.selected.has(candidate.id);
    checkbox.dataset.id = candidate.id;
    if (!selectable) {
      checkbox.title =
        candidate.existingProjectSlug !== null
          ? '已登记为项目'
          : candidate.alreadyInHub
            ? '已在中心项目目录内'
            : candidate.conflicts.length > 0
              ? '存在同名冲突，暂不能直接导入'
              : '推荐忽略';
    }
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selected.add(candidate.id);
      else state.selected.delete(candidate.id);
      updateScanControls();
    });
    checkCell.appendChild(checkbox);
    row.appendChild(checkCell);

    const nameCell = el('td');
    nameCell.appendChild(el('div', '', candidate.displayName));
    nameCell.appendChild(el('div', 'path-cell', candidate.path));
    row.appendChild(nameCell);

    row.appendChild(el('td', '', candidate.agentIds.length > 0 ? candidate.agentIds.join(' · ') : '—'));
    row.appendChild(el('td', '', candidate.languages.length > 0 ? candidate.languages.slice(0, 2).join(' / ') : '—'));
    row.appendChild(el('td', 'col-num', candidate.sessionCount > 0 ? String(candidate.sessionCount) : '—'));
    row.appendChild(el('td', '', relativeTime(candidate.lastActivityAt)));

    const modeCell = el('td');
    modeCell.appendChild(el('span', 'badge', MODE_LABEL[candidate.recommendedMode] ?? candidate.recommendedMode));
    if (candidate.conflicts.length > 0) modeCell.appendChild(el('span', 'badge is-p1', '同名冲突'));
    if (candidate.existingProjectSlug !== null) modeCell.appendChild(el('span', 'badge', '已登记'));
    if (candidate.alreadyInHub) modeCell.appendChild(el('span', 'badge', '在中心'));
    row.appendChild(modeCell);

    body.appendChild(row);
  }
}

function renderWarnings(scan) {
  const details = $('scan-warnings');
  const list = $('scan-warning-list');
  clear(list);
  details.hidden = scan.warnings.length === 0;
  setText('scan-warnings-summary', `扫描警告（${scan.warnings.length}）`);
  for (const warning of scan.warnings.slice(0, 20)) list.appendChild(el('li', '', warning));
}

function selectedCount() {
  return state.selected.size;
}

function updateScanControls() {
  const boxes = [...document.querySelectorAll('#scan-body input[type="checkbox"]')];
  const checked = boxes.filter((box) => box.checked).length;
  const all = $('scan-check-all');
  all.checked = boxes.length > 0 && checked === boxes.length;
  all.indeterminate = checked > 0 && checked < boxes.length;
  const planButton = $('btn-plan');
  planButton.disabled = selectedCount() === 0 || state.planBusy || state.scanConsumed;
  planButton.textContent = state.scanConsumed ? '请重新扫描' : state.planBusy ? '生成中…' : '生成导入计划';
}

async function runScan() {
  if (state.scanRunning) return;
  state.scanRunning = true;
  $('scan-progress').hidden = false;
  $('scan-result').hidden = true;
  $('scan-intro').hidden = true;
  setText('scan-progress-text', '正在解析会话记录与目录特征…（首次约 3–10 秒）');
  $('btn-scan').disabled = true;
  try {
    const report = await bridge.startScan({
      days: Number($('scan-days').value),
      includeDirectories: $('scan-dirs').checked,
      detectRemotes: $('scan-remotes').checked,
    });
    state.scan = report;
    state.scanConsumed = false;
    state.plan = null;
    state.result = null;
    $('plan-card').hidden = true;
    $('result-card').hidden = true;
    applyDefaultSelection();
    renderScanResult();
    toast(`扫描完成：${report.candidates.length} 个候选项目`, 'ok');
  } catch (error) {
    apiError(error, '扫描失败');
  } finally {
    state.scanRunning = false;
    $('scan-progress').hidden = true;
    $('btn-scan').disabled = false;
  }
}

/* ---------------- 导入计划 / 执行 / 撤销 ---------------- */

async function generatePlan() {
  if (!state.scan || state.planBusy) return;
  if (selectedCount() === 0) {
    toast('请先勾选要导入的项目', 'warn');
    return;
  }
  state.planBusy = true;
  updateScanControls();
  try {
    const mode = $('import-mode').value;
    const plan = await bridge.buildImportPlan({
      selectedIds: [...state.selected],
      ...(mode !== 'auto' ? { mode } : {}),
    });
    state.plan = plan;
    renderPlan();
    toast(`干跑计划：${plan.summary.import} 个待导入`, 'ok');
  } catch (error) {
    apiError(error, '生成导入计划失败');
  } finally {
    state.planBusy = false;
    updateScanControls();
  }
}

function renderPlan() {
  const plan = state.plan;
  const card = $('plan-card');
  const body = $('plan-body');
  clear(body);
  if (!plan) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  setText(
    'plan-summary',
    `待导入 ${plan.summary.import} · 跳过 ${plan.summary.skip} · 冲突 ${plan.summary.conflict} · 原地 ${plan.summary.byMode['in-place']} / 移入 ${plan.summary.byMode.moved} / 链接 ${plan.summary.byMode.linked}`,
  );
  for (const item of plan.items.filter((entry) => entry.action !== 'skip')) {
    const row = el('tr');
    const actionCell = el('td');
    actionCell.appendChild(el('span', `badge ${ACTION_TONE[item.action] === 'ok' ? 'is-ok' : item.action === 'conflict' ? 'is-p1' : ''}`, ACTION_LABEL[item.action] ?? item.action));
    row.appendChild(actionCell);
    row.appendChild(el('td', '', item.displayName));
    row.appendChild(el('td', '', item.slug));
    row.appendChild(el('td', '', MODE_LABEL[item.mode] ?? item.mode));
    row.appendChild(el('td', 'path-cell', item.path));
    body.appendChild(row);
  }
  const safe = $('plan-safe');
  safe.checked = false;
  const execute = $('btn-execute');
  execute.disabled = true;
  execute.textContent = plan.summary.import > 0 ? '确认并导入' : '无可导入项';
  $('plan-card').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function executePlan() {
  if (!state.plan || state.execBusy) return;
  const plan = state.plan;
  const modes = [];
  if (plan.summary.byMode['in-place'] > 0) modes.push(`原地登记 ${plan.summary.byMode['in-place']}`);
  if (plan.summary.byMode.moved > 0) modes.push(`移入中枢 ${plan.summary.byMode.moved}（会先备份）`);
  if (plan.summary.byMode.linked > 0) modes.push(`链接 ${plan.summary.byMode.linked}`);
  const ok = await confirmDialog(
    '确认执行导入',
    [
      `将导入 ${plan.summary.import} 个项目：${modes.join('，')}。`,
      '',
      '• 原地登记只新增 .aihub/ 护照目录，不移动、不改名现有文件；',
      '• 移入中枢会先做完整备份，再移动项目；',
      '• 每个成功项都可以在结果里撤销。',
      '',
      '确认继续？',
    ].join('\n'),
    '确认导入',
  );
  if (!ok) return;

  state.execBusy = true;
  $('btn-execute').disabled = true;
  $('btn-execute').textContent = '导入中…';
  try {
    const mode = $('import-mode').value;
    const result = await bridge.executeImport({
      confirm: true,
      selectedIds: [...state.selected],
      ...(mode !== 'auto' ? { mode } : {}),
    });
    state.result = result;
    state.plan = null;
    state.scanConsumed = true;
    $('plan-card').hidden = true;
    renderResult();
    await refreshProjects();
    await refreshCore(true);
    toast(`导入完成：成功 ${result.items.filter((item) => item.status === 'imported').length} 个`, 'ok', 4200);
  } catch (error) {
    apiError(error, '导入失败');
  } finally {
    state.execBusy = false;
    updateScanControls();
  }
}

function renderResult() {
  const result = state.result;
  const card = $('result-card');
  const list = $('result-list');
  clear(list);
  if (!result) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const imported = result.items.filter((item) => item.status === 'imported');
  const failed = result.items.filter((item) => item.status === 'failed');
  setText('result-summary', `成功 ${imported.length} · 失败 ${failed.length}`);
  for (const item of result.items) {
    const row = el('div', 'result-item');
    row.appendChild(el('i', `check-dot dot-${item.status === 'imported' ? 'ok' : 'fail'}`));
    const grow = el('div', 'grow');
    grow.appendChild(el('div', '', `${item.slug} · ${MODE_LABEL[item.mode] ?? item.mode}`));
    grow.appendChild(el('div', 'path-cell', item.error ? item.error : (item.projectPath ?? '')));
    row.appendChild(grow);
    const undone = item.undoToken ? state.undone.has(item.undoToken) : false;
    if (item.status === 'imported' && item.undoToken) {
      const undoButton = el('button', 'btn ghost small', undone ? '已撤销' : '撤销');
      undoButton.disabled = undone;
      undoButton.addEventListener('click', () => void undoImported(item, undoButton, row));
      row.appendChild(undoButton);
    }
    list.appendChild(row);
  }
}

async function undoImported(item, button) {
  const ok = await confirmDialog(
    '撤销这次导入？',
    [`项目：${item.slug}`, `模式：${MODE_LABEL[item.mode] ?? item.mode}`, '', '会删除本次创建的 .aihub/ 或链接；移入模式会把项目移回原路径。DB 记录一并删除。'].join('\n'),
    '撤销导入',
  );
  if (!ok) return;
  button.disabled = true;
  button.textContent = '撤销中…';
  try {
    const result = await bridge.undoImport(item.undoToken);
    if (result.ok) {
      state.undone.add(item.undoToken);
      button.textContent = '已撤销';
      toast(`已撤销：${item.slug}`, 'ok');
      await refreshProjects();
      await refreshCore(true);
    } else {
      button.disabled = false;
      button.textContent = '撤销';
      toast(result.message || '未能撤销', 'warn');
    }
  } catch (error) {
    button.disabled = false;
    button.textContent = '撤销';
    apiError(error, '撤销失败');
  }
}

/* ---------------- 导航与事件 ---------------- */

function switchPage(page) {
  for (const button of document.querySelectorAll('.rail-btn[data-page]')) {
    button.classList.toggle('is-active', button.dataset.page === page);
  }
  for (const section of document.querySelectorAll('.page')) {
    section.hidden = section.id !== `page-${page}`;
  }
  if (page === 'projects') void refreshProjects();
  if (page === 'scan' && !state.scan) void loadLastScan();
}

async function handleGotoPage(payload) {
  const page = payload && payload.page ? payload.page : 'overview';
  switchPage(page);
  if (page === 'scan') {
    if (!state.scan) await loadLastScan();
    if (payload.action === 'preview-plan' && state.scan && !state.scanConsumed) {
      applyDefaultSelection();
      renderScanResult();
      await generatePlan();
    }
  }
}

function bindEvents() {
  for (const button of document.querySelectorAll('.rail-btn[data-page]')) {
    button.addEventListener('click', () => switchPage(button.dataset.page));
  }
  for (const trigger of document.querySelectorAll('[data-goto]')) {
    trigger.addEventListener('click', () => switchPage(trigger.dataset.goto));
  }

  $('btn-refresh').addEventListener('click', () => void refreshCore(true));
  $('btn-dismiss-error').addEventListener('click', hideError);
  $('btn-open-hub').addEventListener('click', () => {
    const target = $('btn-open-hub').dataset.path;
    if (target) void bridge.openPath(target).catch((error) => apiError(error, '打开目录失败'));
  });
  $('btn-open-logs').addEventListener('click', () => {
    const target = $('btn-open-logs').dataset.path;
    if (target) void bridge.openPath(target).catch((error) => apiError(error, '打开日志失败'));
  });
  $('btn-init').addEventListener('click', async () => {
    const button = $('btn-init');
    button.disabled = true;
    button.textContent = '初始化中…';
    try {
      await bridge.initHub();
      await refreshCore(true);
      toast('中枢已初始化', 'ok');
    } catch (error) {
      apiError(error, '初始化失败');
    } finally {
      button.textContent = '初始化中枢';
      button.disabled = false;
    }
  });

  $('btn-refresh-projects').addEventListener('click', () => void refreshProjects());
  $('btn-empty-scan').addEventListener('click', () => switchPage('scan'));
  $('projects-body').addEventListener('click', (event) => {
    const target = event.target.closest('button[data-action]');
    if (!target) return;
    const slug = target.dataset.slug;
    if (!slug) return;
    if (target.dataset.action === 'open-project') void openProjectPath(slug, false);
    else if (target.dataset.action === 'open-passport') void openProjectPath(slug, true);
    else if (target.dataset.action === 'verify') void verifyProject(slug);
  });

  $('btn-scan').addEventListener('click', () => void runScan());
  $('btn-select-recommended').addEventListener('click', () => {
    applyDefaultSelection();
    renderScanTable();
    updateScanControls();
  });
  $('btn-select-none').addEventListener('click', () => {
    state.selected = new Set();
    renderScanTable();
    updateScanControls();
  });
  $('scan-check-all').addEventListener('change', (event) => {
    const checked = event.target.checked;
    if (checked) applyDefaultSelection();
    else state.selected = new Set();
    renderScanTable();
    updateScanControls();
  });
  $('btn-plan').addEventListener('click', () => void generatePlan());
  $('plan-safe').addEventListener('change', (event) => {
    $('btn-execute').disabled = state.execBusy || event.target.checked !== true;
  });
  $('btn-execute').addEventListener('click', () => void executePlan());
}

function bootstrap() {
  if (!bridge) {
    showError('未检测到桌面桥接：请在 Electron 桌面端打开本页面（pnpm desktop）。');
    return;
  }
  bindEvents();
  bridge.onGotoPage((payload) => void handleGotoPage(payload));
  void refreshCore(false).then(() => refreshProjects());
  void loadLastScan();
}

bootstrap();
