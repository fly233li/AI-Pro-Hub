// 构建 React 渲染层：用 Vite 的 Node API（避免依赖 pnpm 是否在 PATH）
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const configFile = path.resolve(here, '..', 'vite.config.ts');

try {
  await build({ configFile, mode: 'production' });
  console.log('[build-ui] dist/renderer 构建完成');
} catch (error) {
  console.error('[build-ui] 构建失败', error);
  process.exit(1);
}
