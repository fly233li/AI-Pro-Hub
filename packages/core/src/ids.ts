import { randomUUID } from 'node:crypto';

/** 生成带前缀的稳定 id：proj_xxx / sess_xxx */
export function createId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
}
