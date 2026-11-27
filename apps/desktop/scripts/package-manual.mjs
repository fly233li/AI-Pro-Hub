// 手工打包（便携版）：esbuild 打包主进程 → 复制 Electron dist → 生成 release 目录与 zip
// 不依赖 electron-builder / NSIS 网络下载；NSIS 安装包留待签名工具链可用时再补。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const repoRoot = path.resolve(appDir, '..', '..');
const stageDir = path.join(appDir, 'packaging', 'app');
const releaseRoot = path.join(repoRoot, 'release');

function log(message) {
  console.log(`[package] ${message}`);
}

async function main() {
  const { APP_VERSION } = await import(pathToFileURL(path.join(repoRoot, 'packages', 'shared', 'dist', 'index.js')).href);
  const electronPkg = JSON.parse(fs.readFileSync(path.join(appDir, 'node_modules', 'electron', 'package.json'), 'utf8'));
  const electronDist = path.join(appDir, 'node_modules', 'electron', 'dist');
  if (!fs.existsSync(path.join(electronDist, 'electron.exe'))) {
    throw new Error('Electron 二进制不存在：先运行 node apps/desktop/node_modules/electron/install.js（ELECTRON_MIRROR）');
  }
  if (!fs.existsSync(path.join(appDir, 'dist', 'renderer', 'index.html'))) {
    throw new Error('UI 未构建：先运行 node apps/desktop/scripts/build-ui.mjs');
  }

  log(`版本 v${APP_VERSION} · Electron ${electronPkg.version}`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(stageDir, 'dist'), { recursive: true });

  await build({
    entryPoints: [path.join(appDir, 'src', 'main', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    outfile: path.join(stageDir, 'main.mjs'),
    external: ['electron', '@aihub/core', '@aihub/shared', 'typescript', 'pinyin-pro', 'zod'],
    sourcemap: false,
    logLevel: 'warning',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  log('main.mjs 已打包（workspace 包与第三方依赖保持外部）');

  // 复制运行时依赖（避免把 CJS 依赖 bundle 成 ESM 后 dynamic require 失败）
  const stageModules = path.join(stageDir, 'node_modules');
  fs.mkdirSync(path.join(stageModules, '@aihub'), { recursive: true });
  for (const pkg of ['core', 'shared']) {
    fs.cpSync(path.join(repoRoot, 'packages', pkg), path.join(stageModules, '@aihub', pkg), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}node_modules`) && !src.includes(`${path.sep}src`) && !src.includes(`${path.sep}test`),
    });
  }
  const reqDesktop = createRequire(pathToFileURL(path.join(appDir, 'package.json')).href);
  const reqCore = createRequire(pathToFileURL(path.join(repoRoot, 'packages', 'core', 'package.json')).href);
  for (const [name, resolver] of [['typescript', reqDesktop], ['pinyin-pro', reqCore], ['zod', reqCore]]) {
    const manifest = resolver.resolve(`${name}/package.json`);
    fs.cpSync(path.dirname(manifest), path.join(stageModules, name), { recursive: true, dereference: true });
  }
  log('运行时依赖已复制（core/shared/typescript/pinyin-pro/zod）');

  fs.copyFileSync(path.join(appDir, 'dist', 'preload', 'preload.cjs'), path.join(stageDir, 'preload.cjs'));
  fs.cpSync(path.join(appDir, 'dist', 'renderer'), path.join(stageDir, 'dist', 'renderer'), { recursive: true });
  fs.writeFileSync(
    path.join(stageDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'ai-pro-hub',
        productName: 'AI-Pro Hub',
        version: APP_VERSION,
        private: true,
        type: 'module',
        main: 'main.mjs',
        description: 'AI-Pro Hub 桌面端（便携版）',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const dest = path.join(releaseRoot, `AI-Pro-Hub-${APP_VERSION}-win-x64`);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(releaseRoot, { recursive: true });
  log('复制 Electron 运行时…');
  fs.cpSync(electronDist, dest, { recursive: true });
  // 保留 resources/default_app.asar：Electron 的引导壳需要它来加载 resources/app
  fs.cpSync(stageDir, path.join(dest, 'resources', 'app'), { recursive: true });
  const exe = path.join(dest, 'electron.exe');
  if (fs.existsSync(exe)) fs.renameSync(exe, path.join(dest, 'AI-Pro Hub.exe'));
  fs.copyFileSync(path.join(appDir, 'build', 'icon.ico'), path.join(dest, 'AI-Pro Hub.ico'));
  fs.writeFileSync(
    path.join(dest, 'README.txt'),
    [
      'AI-Pro Hub 便携版',
      '',
      '运行：AI-Pro Hub.exe',
      '首次启动会显示向导；数据默认写入中枢目录（默认 D:\\AI-Pro-Hub，可用 AIHUB_HOME 指定）。',
      '卸载：删除本目录即可。',
      '',
      '注意：当前便携版由手工打包生成，exe 图标/版本信息尚未嵌入（需签名工具链）；NSIS 安装包待后续补齐。',
      '',
    ].join('\r\n'),
    'utf8',
  );
  log(`便携目录：${dest}`);

  const zipPath = path.join(releaseRoot, `AI-Pro-Hub-${APP_VERSION}-win-x64.zip`);
  fs.rmSync(zipPath, { force: true });
  log('压缩便携版 zip…');
  const zip = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `Compress-Archive -Path '${dest}' -DestinationPath '${zipPath}' -CompressionLevel Optimal`],
    { stdio: 'inherit' },
  );
  if (zip.status !== 0) throw new Error('压缩失败（可手动用资源管理器压缩 release 目录）');

  const info = {
    appVersion: APP_VERSION,
    electron: electronPkg.version,
    platform: 'win32-x64',
    packaging: 'manual-portable',
    generatedAt: new Date().toISOString(),
    portableDir: path.relative(repoRoot, dest).replaceAll('\\', '/'),
    zip: path.relative(repoRoot, zipPath).replaceAll('\\', '/'),
    zipBytes: fs.statSync(zipPath).size,
    notes: ['未生成 NSIS 安装包：本机网络下载 NSIS/winCodeSign 不稳定，已改用便携目录+zip', 'exe 图标与版本信息未嵌入，后续用 electron-builder/rcedit 补'],
  };
  fs.writeFileSync(path.join(releaseRoot, 'BUILD-INFO.json'), `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  log(`完成：${info.zip}（${(info.zipBytes / 1024 / 1024).toFixed(1)} MB）`);
  console.log(JSON.stringify(info, null, 2));
}

main().catch((error) => {
  console.error('[package] 失败', error);
  process.exit(1);
});
