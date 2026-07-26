import { expect, test } from 'vitest';
import { withRetry } from '../src/feishu/client.js';

test('retries with backoff then succeeds', async () => {
  let n = 0;
  const r = await withRetry(async () => { if (++n < 3) throw new Error('x'); return 'ok'; }, 3, 1);
  expect(r).toBe('ok');
  expect(n).toBe(3);
});

test('exhausts retries and throws', async () => {
  let n = 0;
  await expect(withRetry(async () => { n++; throw new Error('boom'); }, 3, 1)).rejects.toThrow('boom');
  expect(n).toBe(4); // 1 次原始 + 3 次重试
});
