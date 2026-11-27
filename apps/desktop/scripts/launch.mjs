// 开发启动器：解析 electron 可执行文件并启动桌面壳
// 用法：node apps/desktop/scripts/launch.mjs [--shot --page=scan --action=preview-plan --out=desktop-m2.png]
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const repoRoot = path.resolve(appDir, '..', '..');

let electronBinary;
try {
  electronBinary = require('electron');
} catch (err) {
  console.error('[launch] 找不到 Electron，可先运行：pnpm install');
  console.error(String(err));
  process.exit(1);
}

const custom = new Map();
const passthrough = [];
let shot = false;
for (const arg of process.argv.slice(2)) {
  if (arg === '--shot') {
    shot = true;
    continue;
  }
  if (arg.startsWith('--page=') || arg.startsWith('--action=') || arg.startsWith('--out=') || arg.startsWith('--size=') || arg.startsWith('--js=')) {
    const index = arg.indexOf('=');
    custom.set(arg.slice(2, index), arg.slice(index + 1));
    continue;
  }
  passthrough.push(arg);
}

const args = [appDir];
if (shot) {
  const outDir = path.join(repoRoot, 'artifacts');
  mkdirSync(outDir, { recursive: true });
  const output = path.join(outDir, custom.get('out') ?? 'desktop-m2.png');
  args.push(`--screenshot=${output}`, `--screenshot-size=${custom.get('size') ?? '1440,900'}`);
  if (custom.has('page')) args.push(`--screenshot-page=${custom.get('page')}`);
  if (custom.has('action')) args.push(`--screenshot-action=${custom.get('action')}`);
  if (custom.has('js')) args.push(`--screenshot-js=${encodeURIComponent(custom.get('js'))}`);
}
args.push(...passthrough);

const env = { ...process.env, AIHUB_DEV: '1' };
// 关键：部分工具链（IDE/agent 宿主）会全局设置 ELECTRON_RUN_AS_NODE=1，
// 它会让 Electron 退化成纯 Node，导致 require('electron') 拿到 npm shim 而不是 API。
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_NO_ATTACH_CONSOLE;

const child = spawn(electronBinary, args, { stdio: 'inherit', env });
child.on('exit', (code) => process.exit(code ?? 0));
child.on('error', (err) => {
  console.error('[launch] 启动失败', err);
  process.exit(1);
});
