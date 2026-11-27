import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBytes, formatDuration, formatTokens, relativeTime, truncateMiddle } from '../dist/index.js';

test('formatBytes 使用 1024 进制并保留一位小数', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatBytes(-1), '—');
});

test('formatTokens 缩写为 K/M/B', () => {
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(1240), '1.24K');
  assert.equal(formatTokens(1_240_000), '1.24M');
  assert.equal(formatTokens(2_000_000_000), '2B');
  assert.equal(formatTokens(-1), '—');
});

test('formatDuration 分级输出', () => {
  assert.equal(formatDuration(42), '42 ms');
  assert.equal(formatDuration(1500), '1.5 s');
  assert.equal(formatDuration(65_000), '1m 5s');
  assert.equal(formatDuration(3_600_000), '1h 0m');
});

test('relativeTime 输出中文相对时间', () => {
  const now = new Date('2026-11-27T12:00:00Z').getTime();
  assert.equal(relativeTime(new Date(now - 5_000), now), '刚刚');
  assert.equal(relativeTime(new Date(now - 65_000), now), '1 分钟前');
  assert.equal(relativeTime(new Date(now - 3 * 3600_000), now), '3 小时前');
  assert.equal(relativeTime(new Date(now - 2 * 86400_000), now), '2 天前');
  assert.match(relativeTime(new Date(now - 40 * 86400_000), now), /^\d{4}-\d{2}-\d{2}$/);
});

test('truncateMiddle 中间省略', () => {
  assert.equal(truncateMiddle('short', 10), 'short');
  assert.equal(truncateMiddle('abcdefghij', 5), 'ab…ij');
  assert.equal(truncateMiddle('C:\\Users\\me\\projects\\smart-desk', 16), 'C:\\User…art-desk');
});
