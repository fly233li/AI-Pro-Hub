import { createHash } from 'node:crypto';

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/** 路径归一化后取短 id：用于候选项目稳定标识（不随扫描顺序变化） */
export function stablePathId(filePath: string, length = 12): string {
  const normalized = filePath.replaceAll('\\', '/').toLowerCase();
  return sha256Hex(normalized).slice(0, length);
}
