import fsp from 'node:fs/promises';
import path from 'node:path';
import { trackedFileSizes } from '../git/index.js';

export interface PushIssue {
  id: 'large-file' | 'secret-file' | 'secret-content' | 'binary-artifact';
  severity: 'block' | 'warn';
  detail: string;
  files: string[];
}

export interface PushGuardResult {
  ok: boolean;
  issues: PushIssue[];
  checkedFiles: number;
  totalBytes: number;
}

export interface PushGuardOptions {
  maxFileBytes?: number;
  maxScanBytes?: number;
  maxFiles?: number;
}

const ENV_LIKE = /(^|\/)(\.env(\..*)?|id_rsa|id_ed25519|credentials|secrets?\.(json|ya?ml|toml))$/i;
const KEY_FILE = /\.(pem|key|pfx|p12|jks)$/i;
const BINARY_ARTIFACT = /\.(exe|dll|so|dylib|pdb|zip|7z|rar|iso|dmg|msi|apk|jar)$/i;

const SECRET_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: '私钥', pattern: /-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'GitHub token', pattern: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'AWS AccessKey', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'OpenAI/Anthropic key', pattern: /\bsk-(ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'Slack token', pattern: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: '通用密钥赋值', pattern: /(api[_-]?key|secret[_-]?key|access[_-]?token|password)\s*[:=]\s*["'][^"']{12,}["']/i },
];

/** 推送前检查：密钥/大文件/敏感文件名。只读，不改仓库。 */
export async function scanForPush(projectDir: string, options: PushGuardOptions = {}): Promise<PushGuardResult> {
  const maxFileBytes = options.maxFileBytes ?? 50 * 1024 * 1024;
  const maxScanBytes = options.maxScanBytes ?? 512 * 1024;
  const maxFiles = options.maxFiles ?? 2000;
  const files = await trackedFileSizes(projectDir);
  const issues: PushIssue[] = [];
  let checkedFiles = 0;
  let totalBytes = 0;

  const largeFiles: string[] = [];
  const secretFiles: string[] = [];
  const binaryFiles: string[] = [];
  const secretContent: string[] = [];

  for (const file of files.slice(0, maxFiles)) {
    checkedFiles++;
    totalBytes += file.size;
    const normalized = file.path.replaceAll('\\', '/');
    if (file.size > maxFileBytes) {
      largeFiles.push(`${file.path}（${(file.size / 1024 / 1024).toFixed(1)} MB）`);
      continue;
    }
    if (ENV_LIKE.test(normalized) || KEY_FILE.test(normalized)) {
      secretFiles.push(file.path);
      continue;
    }
    if (BINARY_ARTIFACT.test(normalized)) binaryFiles.push(file.path);
    if (normalized.startsWith('.aihub/audit/') || normalized.startsWith('.aihub/backups/')) continue;
    if (file.size > maxScanBytes) continue;
    try {
      const content = await fsp.readFile(path.join(projectDir, file.path), 'utf8');
      if (content.includes('\u0000')) continue;
      const hit = SECRET_PATTERNS.find((entry) => entry.pattern.test(content));
      if (hit !== undefined) secretContent.push(`${file.path}（${hit.name}）`);
    } catch {
      // 读不到就跳过（大文件/权限）
    }
  }

  if (largeFiles.length > 0) {
    issues.push({ id: 'large-file', severity: 'block', detail: `有 ${largeFiles.length} 个文件超过 50MB（GitHub 会拒收）`, files: largeFiles.slice(0, 10) });
  }
  if (secretFiles.length > 0) {
    issues.push({ id: 'secret-file', severity: 'block', detail: `仓库里跟踪了密钥/环境变量文件 ${secretFiles.length} 个`, files: secretFiles.slice(0, 10) });
  }
  if (secretContent.length > 0) {
    issues.push({ id: 'secret-content', severity: 'block', detail: `在 ${secretContent.length} 个文件里发现疑似明文密钥`, files: secretContent.slice(0, 10) });
  }
  if (binaryFiles.length > 0) {
    issues.push({ id: 'binary-artifact', severity: 'warn', detail: `仓库里跟踪了 ${binaryFiles.length} 个二进制/产物文件`, files: binaryFiles.slice(0, 10) });
  }
  return { ok: !issues.some((issue) => issue.severity === 'block'), issues, checkedFiles, totalBytes };
}
