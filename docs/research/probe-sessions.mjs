// 一次性探针：验证能否从各智能体会话记录中解析出项目根目录（只打印路径与字段名，不打印对话内容）
import { readFileSync, readdirSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import path from 'node:path';

const home = process.env.USERPROFILE;
const out = [];

function walk(dir, filter, acc = [], depth = 0) {
  if (depth > 7) return acc;
  let ents = [];
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, filter, acc, depth + 1);
    else if (filter(e.name)) acc.push(p);
  }
  return acc;
}

function readZstdLine(p) {
  const buf = readFileSync(p);
  try { return zstdDecompressSync(buf).toString('utf8'); }
  catch (e) { return '__ERR__' + e.message; }
}

// ---------- Codex ----------
const codexFiles = walk(path.join(home, '.codex', 'sessions'), n => n.endsWith('.jsonl.zst')).sort();
const codexSample = codexFiles.at(-1);
let codexLineCount = 0, codexCwds = new Set(), codexTypes = new Set();
if (codexSample) {
  const txt = readZstdLine(codexSample);
  const lines = txt.split('\n');
  codexLineCount = lines.length;
  for (const l of lines.slice(0, 300)) {
    if (!l.trim()) continue;
    try {
      const o = JSON.parse(l);
      if (o.type) codexTypes.add(o.type);
      const c = o?.payload?.cwd ?? o?.cwd ?? o?.payload?.working_directory;
      if (typeof c === 'string') codexCwds.add(c);
    } catch { }
  }
}
out.push({ probe: 'codex', totalSessionFiles: codexFiles.length, sample: codexSample?.replace(home, '~'), decompressedLines: codexLineCount, recordTypes: [...codexTypes].slice(0, 10), cwds: [...codexCwds].slice(0, 6) });

// ---------- DeepSeek Harness ----------
const dshRoot = path.join(home, '.dsh', 'sessions');
const dshDirs = (() => { try { return readdirSync(dshRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; } })();
const dshFiles = walk(dshRoot, n => n.endsWith('.zstd')).sort();
let dshSample = dshFiles.at(-1), dshKeys = [], dshCwd = null, dshLineCount = 0;
if (dshSample) {
  const txt = readZstdLine(dshSample);
  const lines = txt.split('\n').filter(Boolean);
  dshLineCount = lines.length;
  for (const l of lines.slice(0, 200)) {
    try {
      const o = JSON.parse(l);
      if (!dshKeys.length) dshKeys = Object.keys(o).slice(0, 12);
      for (const k of ['cwd', 'workspace', 'workspaceRoot', 'projectPath']) {
        const v = o?.[k] ?? o?.payload?.[k] ?? o?.meta?.[k];
        if (typeof v === 'string' && v.length < 300) dshCwd = dshCwd || v;
      }
    } catch { }
  }
}
out.push({ probe: 'dsh', projectDirCount: dshDirs.length, encodedDirSamples: dshDirs.slice(0, 8), sample: dshSample?.replace(home, '~'), decompressedLines: dshLineCount, firstLineKeys: dshKeys, cwdFound: dshCwd });

// ---------- Claude Code ----------
const ccProjects = path.join(home, '.claude', 'projects');
const ccDirs = (() => { try { return readdirSync(ccProjects, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return []; } })();
const ccFiles = walk(ccProjects, n => n.endsWith('.jsonl')).sort();
const ccSample = ccFiles.at(-1);
let ccCwds = new Set(), ccLineCount = 0;
if (ccSample) {
  const txt = readFileSync(ccSample, 'utf8');
  const lines = txt.split('\n');
  ccLineCount = lines.length;
  for (const l of lines.slice(0, 300)) {
    if (!l.trim()) continue;
    try { const o = JSON.parse(l); if (typeof o.cwd === 'string') ccCwds.add(o.cwd); } catch { }
  }
}
out.push({ probe: 'claude', projectDirCount: ccDirs.length, encodedDirSamples: ccDirs.slice(0, 8), sample: ccSample?.replace(home, '~'), lines: ccLineCount, cwds: [...ccCwds].slice(0, 6) });

console.log(JSON.stringify(out, null, 2));
