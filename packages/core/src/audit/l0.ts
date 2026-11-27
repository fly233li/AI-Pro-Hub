import fsp from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../hash.js';
import { runCommand } from '../process.js';
import { walkFiles } from '../scan/utils.js';

export type L0Severity = 'P0' | 'P1' | 'P2' | 'P3';

export interface L0Finding {
  id: string;
  ruleId: string;
  severity: L0Severity;
  title: string;
  file: string | null;
  message: string;
  evidence: string | null;
}

export interface L0Baseline {
  schema: 1;
  runId: string;
  generatedAt: string;
  slug: string;
  path: string;
  tree: string | null;
  findings: L0Finding[];
  summary: { P0: number; P1: number; P2: number; P3: number; total: number };
  stats: { filesScanned: number; bytes: number; truncated: boolean };
}

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.cs', '.c', '.cpp', '.h', '.hpp',
  '.rb', '.php', '.swift', '.json', '.yaml', '.yml', '.toml', '.ini', '.md', '.txt', '.sh', '.ps1', '.sql', '.html',
  '.css', '.scss', '.xml', '.env', '.conf', '.config',
]);

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.cs', '.c', '.cpp', '.h', '.hpp', '.rb', '.php', '.swift']);
const BINARY_EXTENSIONS = new Set(['.exe', '.dll', '.so', '.dylib', '.zip', '.7z', '.rar', '.iso', '.dmg', '.msi', '.pdb']);

interface SecretRule {
  ruleId: string;
  severity: L0Severity;
  title: string;
  regex: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  { ruleId: 'secrets/private-key', severity: 'P0', title: '疑似私钥文件内容', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { ruleId: 'secrets/aws-access-key', severity: 'P0', title: '疑似 AWS Access Key', regex: /AKIA[0-9A-Z]{16}/ },
  { ruleId: 'secrets/github-token', severity: 'P0', title: '疑似 GitHub Token', regex: /gh[pousr]_[A-Za-z0-9]{36,}/ },
  { ruleId: 'secrets/openai-key', severity: 'P0', title: '疑似大模型 API Key', regex: /sk-[A-Za-z0-9_-]{20,}/ },
  { ruleId: 'secrets/generic-credential', severity: 'P1', title: '疑似硬编码凭据', regex: /(api[_-]?key|secret|password|passwd|access[_-]?token)\s*[:=]\s*['"][^'"]{12,}['"]/i },
];

function maskEvidence(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return '***';
  return `${trimmed.slice(0, 3)}***${trimmed.slice(-4)}`;
}

function fingerprint(ruleId: string, file: string | null, detail: string): string {
  return sha256Hex(`${ruleId}|${file ?? ''}|${detail}`).slice(0, 10);
}

export interface L0Options {
  slug: string;
  tree?: string | null;
  now?: Date;
  /** 允许扫描系统/临时目录（测试用） */
  allowTempPaths?: boolean;
}

/**
 * L0 确定性审计：不调用任何模型、只读源码树，产出 baseline.json 的 findings。
 * 覆盖：密钥/凭据、Git 卫生、结构规范（README/License/gitignore/测试/lockfile）、
 * 体积（大文件/文件数）、待办债务、产物混入、目录过深、智能体指令缺失。
 */
export async function runL0Baseline(projectDir: string, options: L0Options): Promise<L0Baseline> {
  const started = Date.now();
  const now = options.now ?? new Date();
  const root = path.resolve(projectDir);
  const findings: L0Finding[] = [];
  const ignoredSegments = ['.aihub', 'node_modules', '.git', '.venv', 'venv', 'dist', 'build', 'out', 'coverage', '__pycache__', 'target', '.next', 'vendor'];

  const walk = await walkFiles(root, {
    maxDepth: 10,
    maxFiles: 6000,
    maxMs: 1800,
    skipDir: (name) => ignoredSegments.includes(name),
  });
  const files = walk.files;
  const relative = (fullPath: string): string => path.relative(root, fullPath).replaceAll('\\', '/');
  const topEntries = await fsp.readdir(root).catch(() => [] as string[]);
  const topSet = new Set(topEntries);

  const push = (ruleId: string, severity: L0Severity, title: string, file: string | null, message: string, evidence: string | null = null): void => {
    findings.push({ id: `F-${fingerprint(ruleId, file, message)}`, ruleId, severity, title, file, message, evidence });
  };

  // ---------- 结构 ----------
  if (!topSet.has('README.md') && !topSet.has('README') && !topSet.has('readme.md')) {
    push('structure/readme-missing', 'P3', '缺少 README', null, '项目根没有 README，新接手的智能体缺少入口说明');
  }
  if (!topSet.has('LICENSE') && !topSet.has('LICENSE.md') && !topSet.has('license')) {
    push('structure/license-missing', 'P3', '缺少 LICENSE', null, '未检测到许可证文件，发布前需确认');
  }
  const isGit = topSet.has('.git');
  if (isGit && !topSet.has('.gitignore')) {
    push('structure/gitignore-missing', 'P2', '缺少 .gitignore', null, 'Git 仓库没有 .gitignore，容易误提交产物与密钥');
  }
  const hasTests =
    topSet.has('tests') || topSet.has('test') || files.some((file) => /(\.(test|spec)\.[a-z]+$|_test\.(go|py|rs)$|Test\.java$)/i.test(file.name));
  if (!hasTests) {
    push('structure/tests-missing', 'P2', '缺少测试', null, '未检测到测试文件；后续改动缺少回归保障');
  }
  const lockfiles = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb', 'uv.lock', 'poetry.lock', 'Cargo.lock', 'go.sum', 'Pipfile.lock'];
  if (topSet.has('package.json') && !lockfiles.some((name) => topSet.has(name))) {
    push('structure/lockfile-missing', 'P3', '缺少依赖锁文件', 'package.json', '有 package.json 但没有锁文件，依赖版本不可复现');
  }
  if (!['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules'].some((name) => topSet.has(name))) {
    push('structure/agent-instructions-missing', 'P3', '缺少智能体指令文件', null, '建议新增 AGENTS.md（M3 可由 aihub 自动注入受管块）');
  }

  // ---------- 体积 ----------
  const largeFiles = files.filter((file) => file.size > 5 * 1024 * 1024).sort((a, b) => b.size - a.size).slice(0, 3);
  for (const file of largeFiles) {
    push('size/large-file', 'P2', '大文件', relative(file.fullPath), `文件 ${(file.size / 1024 / 1024).toFixed(1)} MB，可能拖慢克隆与上下文加载`);
  }
  if (files.length >= 5000) {
    push('size/too-many-files', 'P2', '文件数量过多', null, `受检文件 ${files.length} 个（可能已达上限），建议确认是否有产物未忽略`);
  }
  const totals = files.reduce((acc, file) => acc + file.size, 0);

  // ---------- 产物混入 ----------
  const binaries = files.filter((file) => BINARY_EXTENSIONS.has(path.extname(file.name).toLowerCase()));
  for (const file of binaries.slice(0, 3)) {
    push('artifact/binary-in-repo', 'P3', '二进制产物', relative(file.fullPath), '项目内存在二进制/压缩产物，确认是否应加入 .gitignore');
  }

  // ---------- 目录深度 ----------
  let maxDepth = 0;
  for (const file of files) {
    const depth = relative(file.fullPath).split('/').length - 1;
    if (depth > maxDepth) maxDepth = depth;
  }
  if (maxDepth > 8) {
    push('structure/deep-directory', 'P3', '目录过深', null, `最大目录深度 ${maxDepth} 层，建议压平到 8 层以内，便于智能体导航`);
  }

  // ---------- 密钥内容扫描 ----------
  const secretFindings = new Map<string, L0Finding>();
  const scanTargets = files
    .filter((file) => TEXT_EXTENSIONS.has(path.extname(file.name).toLowerCase()) && file.size < 256 * 1024)
    .slice(0, 150);
  let todoCount = 0;
  let codeScanned = 0;
  for (const file of scanTargets) {
    let text: string;
    try {
      text = await fsp.readFile(file.fullPath, 'utf8');
    } catch {
      continue;
    }
    const relFile = relative(file.fullPath);
    const ext = path.extname(file.name).toLowerCase();
    if (CODE_EXTENSIONS.has(ext)) {
      codeScanned++;
      const matches = text.match(/\b(TODO|FIXME)\b/g);
      if (matches) todoCount += matches.length;
    }
    for (const rule of SECRET_RULES) {
      const match = rule.regex.exec(text);
      if (!match) continue;
      const key = `${rule.ruleId}|${relFile}`;
      if (secretFindings.has(key)) continue;
      secretFindings.set(key, {
        id: `F-${fingerprint(rule.ruleId, relFile, match[0])}`,
        ruleId: rule.ruleId,
        severity: rule.severity,
        title: rule.title,
        file: relFile,
        message: `命中 ${rule.title} 特征，请立即轮换并移出仓库`,
        evidence: maskEvidence(match[0]),
      });
      if (secretFindings.size >= 10) break;
    }
    if (secretFindings.size >= 10) break;
  }
  findings.push(...secretFindings.values());

  // .env 类文件存在：只报告文件名，不读取内容
  const envFiles = files.filter((file) => /^\.env(\..+)?$/i.test(file.name)).slice(0, 5);
  if (envFiles.length > 0) {
    push(
      'secrets/env-file-present',
      'P1',
      '存在 .env 文件',
      null,
      `检测到 ${envFiles.length} 个环境变量文件（${envFiles.map((file) => relative(file.fullPath)).join('、')}），确认未被提交且内容不进日志`,
    );
  }

  if (todoCount > 40) {
    push('quality/todo-budget', 'P3', 'TODO/FIXME 过多', null, `扫描 ${codeScanned} 个源码文件发现 ${todoCount} 处 TODO/FIXME，建议收敛到工单`);
  }

  // ---------- Git 卫生 ----------
  if (isGit) {
    const tracked = await runCommand('git', ['-C', root, 'ls-files'], { timeoutMs: 5000, maxBuffer: 8 * 1024 * 1024 });
    if (tracked.ok) {
      const trackedFiles = tracked.stdout.split(/\r?\n/).filter(Boolean);
      const trackedNodeModules = trackedFiles.filter((name) => name.startsWith('node_modules/')).length;
      if (trackedNodeModules > 0) {
        push('git/tracked-node-modules', 'P1', 'node_modules 被 Git 跟踪', null, `已跟踪 ${trackedNodeModules} 个 node_modules 文件，仓库体积会失控`);
      }
      const trackedSecrets = trackedFiles.filter((name) => /(^|\/)(\.env(\..+)?|[^/]+\.(pem|key|pfx))$|(^|\/)credentials\.json$/i.test(name)).slice(0, 5);
      for (const secret of trackedSecrets) {
        push('git/tracked-secret-file', 'P0', '敏感文件已被 Git 跟踪', secret, '该文件已进入版本历史，需轮换密钥并从历史中移除');
      }
      const trackedBinaries = trackedFiles.filter((name) => BINARY_EXTENSIONS.has(path.extname(name).toLowerCase())).slice(0, 3);
      for (const binary of trackedBinaries) {
        push('git/tracked-binary', 'P2', '二进制产物被 Git 跟踪', binary, '建议从版本库移除并加入 .gitignore');
      }
    }
    // 孤儿/未跟踪文件：长期堆积通常意味着产物或临时文件没有归位
    const status = await runCommand('git', ['-C', root, 'status', '--porcelain', '--untracked-files=normal'], { timeoutMs: 5000, maxBuffer: 4 * 1024 * 1024 });
    if (status.ok) {
      const lines = status.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const untracked = lines.filter((line) => line.startsWith('??')).length;
      if (untracked > 20) {
        push('hygiene/untracked-files', 'P3', '未跟踪文件过多', null, `Git 中有 ${untracked} 个未跟踪文件，可能是产物/临时文件（孤儿文件）未归位`);
      }
    }
  }

  // 命名卫生：源码文件名含空格（脚本/导入易出错）
  const spacedCodeFiles = files.filter((file) => CODE_EXTENSIONS.has(path.extname(file.name).toLowerCase()) && file.name.includes(' ')).slice(0, 10);
  if (spacedCodeFiles.length > 0) {
    push(
      'naming/space-in-filename',
      'P3',
      '源码文件名含空格',
      relative(spacedCodeFiles[0]?.fullPath ?? root),
      `${spacedCodeFiles.length}+ 个源码文件名含空格，命令行/脚本引用容易出错`,
    );
  }

  findings.sort((a, b) => {
    const order = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
    if (order[a.severity] !== order[b.severity]) return order[a.severity] - order[b.severity];
    return `${a.ruleId}${a.file ?? ''}`.localeCompare(`${b.ruleId}${b.file ?? ''}`);
  });

  const summary = { P0: 0, P1: 0, P2: 0, P3: 0, total: findings.length };
  for (const finding of findings) summary[finding.severity] += 1;
  const runId = `L0-${sha256Hex(`${options.slug}|${root}|${options.tree ?? '-'}|${findings.map((finding) => finding.id).join(',')}`).slice(0, 12)}`;

  return {
    schema: 1,
    runId,
    generatedAt: now.toISOString(),
    slug: options.slug,
    path: root,
    tree: options.tree ?? null,
    findings,
    summary,
    stats: { filesScanned: files.length, bytes: totals, truncated: walk.truncated },
  };
}
