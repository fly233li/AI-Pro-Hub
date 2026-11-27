// 清理构建产物：dist / *.tsbuildinfo / artifacts
import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = ['packages', 'apps'];

let removed = 0;
function walk(dir, depth = 0) {
  if (depth > 3) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (!entry.isDirectory()) {
      if (entry.name.endsWith('.tsbuildinfo')) {
        rmSync(full, { force: true });
        removed++;
      }
      continue;
    }
    if (entry.name === 'node_modules') continue;
    if (entry.name === 'dist') {
      rmSync(full, { recursive: true, force: true });
      removed++;
      continue;
    }
    walk(full, depth + 1);
  }
}

for (const t of targets) walk(path.join(root, t));
const artifacts = path.join(root, 'artifacts');
try {
  if (statSync(artifacts).isDirectory()) {
    rmSync(artifacts, { recursive: true, force: true });
    removed++;
  }
} catch {
  /* ignore */
}
console.log(`[clean] removed ${removed} path(s)`);
