import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type ElectronApi from 'electron';
import {
  APP_ID,
  APP_NAME,
  APP_VERSION,
  IPC,
  appInfoSchema,
  importExecutePayloadSchema,
  importPlanPayloadSchema,
  importUndoPayloadSchema,
  openPathPayloadSchema,
  passportVerifyPayloadSchema,
  scanStartPayloadSchema,
  type AppInfo,
  type DoctorReport,
  type HubSnapshot,
  type ImportMode,
  type ImportPlan,
  type ImportPlanPayload,
  type ImportResult,
  type ManagedProject,
  type PassportVerifyReport,
  type ScanReport,
} from '@aihub/shared';
import {
  HubError,
  ProjectsRepo,
  buildImportPlan,
  createLogger,
  executeImportPlan,
  getHubSnapshot,
  initHub,
  loadLastScan,
  openHub,
  passportPaths,
  resolveHubRoot,
  runDoctor,
  scanProjects,
  toHubError,
  undoImport,
  verifyPassport,
} from '@aihub/core';
import { registerUiIpcHandlers } from './ui-ipc.js';

// Electron 以 CJS 方式提供内置模块；在 ESM 主进程里用 createRequire 取得 API 对象。
const require = createRequire(import.meta.url);
const { app, BrowserWindow, Menu, ipcMain, shell, safeStorage } = require('electron') as typeof ElectronApi;

type MainWindow = InstanceType<typeof BrowserWindow>;
type Hub = Awaited<ReturnType<typeof openHub>>;

const APP_NAME_ZH = 'AI 项目中枢';

const here = path.dirname(fileURLToPath(import.meta.url));
// 开发: dist/main/index.js → appRoot=apps/desktop；打包: app/main.mjs → appRoot=app.getAppPath()
const appRoot = app.isPackaged ? app.getAppPath() : path.resolve(here, '..', '..');
const uiRendererFile = path.join(appRoot, 'dist', 'renderer', 'index.html');
const rendererFile = fs.existsSync(uiRendererFile) ? uiRendererFile : path.join(appRoot, 'renderer', 'index.html');
const preloadFile = app.isPackaged ? path.join(appRoot, 'preload.cjs') : path.join(here, '..', 'preload', 'preload.cjs');

const isDev = process.env.AIHUB_DEV === '1';
const logger = createLogger({ level: isDev ? 'debug' : 'info', scope: 'desktop' });

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

// 打包版直接运行 exe 时，Chromium 会拒绝 --screenshot=... 这类未知开关；提供环境变量入口
function argOrEnv(name: string, envName: string): string | undefined {
  const fromEnv = process.env[envName];
  if (fromEnv !== undefined && fromEnv.trim().length > 0) return fromEnv.trim();
  return argValue(name);
}

const screenshotPath = argOrEnv('screenshot', 'AIHUB_SCREENSHOT');
const screenshotJs = argOrEnv('screenshot-js', 'AIHUB_SCREENSHOT_JS');
const screenshotPage = argOrEnv('screenshot-page', 'AIHUB_SCREENSHOT_PAGE');
const screenshotAction = argOrEnv('screenshot-action', 'AIHUB_SCREENSHOT_ACTION');
const contentSize = (argOrEnv('screenshot-size', 'AIHUB_SCREENSHOT_SIZE') ?? '1320,860')
  .split(',')
  .map((value) => Number.parseInt(value, 10))
  .filter((value) => Number.isFinite(value) && value > 0);

let mainWindow: MainWindow | null = null;
let doctorCache: { at: number; report: DoctorReport } | null = null;
let lastScan: ScanReport | null = null;

async function withHub<T>(fn: (hub: Hub) => Promise<T>): Promise<T> {
  const hub = await openHub({ logger });
  try {
    return await fn(hub);
  } finally {
    hub.close();
  }
}

async function loadDoctor(force: boolean): Promise<DoctorReport> {
  const now = Date.now();
  if (!force && doctorCache !== null && now - doctorCache.at < 10_000) return doctorCache.report;
  const report = await runDoctor();
  doctorCache = { at: Date.now(), report };
  return report;
}

async function buildPlanFromScan(hub: Hub, payload: ImportPlanPayload): Promise<ImportPlan> {
  lastScan = lastScan ?? (await loadLastScan(hub.root));
  const report = lastScan;
  if (report === null) {
    throw new HubError('E_VALIDATION', '没有可用的扫描结果', { hint: '请先在「扫描导入」页运行一次扫描' });
  }
  const modeOverrides =
    payload.mode !== undefined && payload.mode !== 'auto'
      ? Object.fromEntries(report.candidates.map((candidate) => [candidate.id, payload.mode as ImportMode]))
      : undefined;
  return buildImportPlan({
    report,
    hubRoot: hub.root,
    hubProjectsDir: hub.paths.projectsDir,
    existingProjects: new ProjectsRepo(hub.db).list(),
    ...(payload.selectedIds !== undefined ? { selectedIds: payload.selectedIds } : {}),
    ...(modeOverrides !== undefined ? { modeOverrides } : {}),
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle(IPC.appInfo, (): AppInfo =>
    appInfoSchema.parse({
      name: APP_NAME,
      version: APP_VERSION,
      electron: process.versions.electron ?? null,
      chrome: process.versions.chrome ?? null,
      node: process.versions.node,
      locale: app.getLocale(),
    }),
  );

  ipcMain.handle(IPC.doctorReport, async (_event, raw: unknown): Promise<DoctorReport> => {
    const force = typeof raw === 'object' && raw !== null && (raw as { force?: unknown }).force === true;
    return loadDoctor(force);
  });

  ipcMain.handle(IPC.hubInfo, (): Promise<HubSnapshot> => getHubSnapshot());

  ipcMain.handle(IPC.initHub, async (): Promise<HubSnapshot> => {
    const resolved = await resolveHubRoot();
    const result = await initHub({ root: resolved.root, logger });
    logger.info('中枢已从桌面端初始化', { root: result.root, created: result.created });
    doctorCache = null;
    return getHubSnapshot({ root: result.root });
  });

  ipcMain.handle(IPC.openPath, async (_event, raw: unknown): Promise<boolean> => {
    const payload = openPathPayloadSchema.parse(raw);
    const error = await shell.openPath(payload.path);
    if (error) throw toHubError(new Error(error), 'E_FS');
    return true;
  });

  ipcMain.handle(IPC.projectsList, async (): Promise<ManagedProject[]> =>
    withHub(async (hub) => {
      const projects = new ProjectsRepo(hub.db).list();
      return projects.map((project) => {
        const rows = hub.db.all<{ severity: string; c: number }>(
          `SELECT severity, COUNT(*) AS c FROM findings WHERE project_id = ? AND status = 'open' GROUP BY severity`,
          [project.id],
        );
        const findingsBySeverity = { P0: 0, P1: 0, P2: 0, P3: 0 };
        for (const row of rows) {
          if (row.severity === 'P0' || row.severity === 'P1' || row.severity === 'P2' || row.severity === 'P3') {
            findingsBySeverity[row.severity] = row.c;
          }
        }
        const lastLog = hub.db.get<{ t: string | null }>(
          'SELECT started_at AS t FROM sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT 1',
          [project.id],
        );
        return {
          ...project,
          findingsBySeverity,
          passportPath: passportPaths(project.path).passportFile,
          lastLogAt: lastLog?.t ?? null,
        };
      });
    }),
  );

  ipcMain.handle(IPC.scanLast, async (): Promise<ScanReport | null> => {
    if (lastScan !== null) return lastScan;
    return withHub(async (hub) => {
      lastScan = await loadLastScan(hub.root);
      return lastScan;
    });
  });

  ipcMain.handle(IPC.scanStart, async (_event, raw: unknown): Promise<ScanReport> => {
    const payload = scanStartPayloadSchema.parse(raw ?? {});
    return withHub(async (hub) => {
      const report = await scanProjects({
        db: hub.db,
        hubRoot: hub.root,
        hubProjectsDir: hub.paths.projectsDir,
        ...(payload.days !== undefined ? { days: payload.days } : {}),
        includeDirectories: payload.includeDirectories !== false,
        detectRemotes: payload.detectRemotes !== false,
      });
      lastScan = report;
      return report;
    });
  });

  ipcMain.handle(IPC.importPlan, async (_event, raw: unknown): Promise<ImportPlan> => {
    const payload = importPlanPayloadSchema.parse(raw ?? {});
    return withHub((hub) => buildPlanFromScan(hub, payload));
  });

  ipcMain.handle(IPC.importExecute, async (_event, raw: unknown): Promise<ImportResult> => {
    const payload = importExecutePayloadSchema.parse(raw);
    return withHub(async (hub) => {
      const plan = await buildPlanFromScan(hub, payload);
      const report = lastScan;
      if (report === null) throw new HubError('E_VALIDATION', '扫描结果已失效，请重新扫描');
      const result = await executeImportPlan({
        plan,
        report,
        hubRoot: hub.root,
        paths: hub.paths,
        db: hub.db,
        confirm: true,
        ...(payload.selectedIds !== undefined ? { selectedIds: payload.selectedIds } : {}),
      });
      lastScan = null; // 已消费，UI 需要重新扫描才能再次规划
      return result;
    });
  });

  ipcMain.handle(IPC.importUndo, async (_event, raw: unknown) => {
    const payload = importUndoPayloadSchema.parse(raw);
    return withHub((hub) => undoImport({ token: payload.token, paths: hub.paths, hubRoot: hub.root, db: hub.db }));
  });

  ipcMain.handle(IPC.passportVerify, async (_event, raw: unknown): Promise<PassportVerifyReport> => {
    const payload = passportVerifyPayloadSchema.parse(raw);
    return withHub(async (hub) => {
      const project = new ProjectsRepo(hub.db).getBySlug(payload.slug);
      if (project === null) throw new HubError('E_VALIDATION', `找不到项目：${payload.slug}`);
      return verifyPassport(project.path, { slug: payload.slug });
    });
  });

  registerUiIpcHandlers(ipcMain, { appRoot, app, safeStorage });
}

async function captureAndQuit(win: MainWindow, target: string): Promise<void> {
  const file = path.resolve(target);
  try {
    if (win.webContents.isLoading()) {
      await new Promise<void>((resolve) => win.webContents.once('did-finish-load', () => resolve()));
    }
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const image = await win.webContents.capturePage();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, image.toPNG());
    console.log(`[aihub] screenshot saved: ${file}`);
    app.exit(0);
  } catch (error) {
    console.error('[aihub] screenshot failed', error);
    app.exit(1);
  }
}

function createWindow(): MainWindow {
  const width = contentSize[0] ?? 1320;
  const height = contentSize[1] ?? 860;
  const win = new BrowserWindow({
    width,
    height,
    minWidth: 1024,
    minHeight: 700,
    useContentSize: true,
    show: false,
    backgroundColor: '#FFFFFF',
    title: `${APP_NAME} · ${APP_NAME_ZH}`,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadFile,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => {
    win.show();
    if (!screenshotPath) win.focus();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });

  win.webContents.on('console-message', (...args: unknown[]) => {
    if (isDev || screenshotPath !== undefined) {
      const detail = args[1] as { message?: string; level?: string } | undefined;
      console.log('[renderer]', detail?.level ?? '', detail?.message ?? args.slice(1).join(' '));
    }
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error('渲染进程异常退出', { reason: details.reason, exitCode: details.exitCode });
  });

  void win.loadFile(rendererFile);

  if (screenshotPath) {
    win.webContents.once('did-finish-load', () => {
      if (screenshotPage !== undefined || screenshotAction !== undefined) {
        setTimeout(() => {
          win.webContents.send(IPC.gotoPage, {
            page: screenshotPage ?? 'overview',
            action: screenshotAction ?? null,
          });
        }, 500);
        if (screenshotJs !== undefined) {
          setTimeout(() => {
            const code = decodeURIComponent(screenshotJs);
            console.log('[aihub] screenshot js:', code.slice(0, 120));
            void win.webContents
              .executeJavaScript(code)
              .then((value: unknown) => console.log('[aihub] screenshot js result:', JSON.stringify(value)))
              .catch((error: unknown) => console.error('[aihub] screenshot js failed', error));
          }, 1200);
        }
      }
    });
    void captureAndQuit(win, screenshotPath);
  }

  return win;
}

app.setName(APP_NAME);
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app
    .whenReady()
    .then(() => {
      Menu.setApplicationMenu(null);
      registerIpcHandlers();
      mainWindow = createWindow();
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
      });
      logger.info('窗口已创建', { version: APP_VERSION, electron: process.versions.electron });
    })
    .catch((error: unknown) => {
      logger.error('启动失败', { error: String(error) });
      console.error('[aihub] failed to start', error);
      app.exit(1);
    });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
