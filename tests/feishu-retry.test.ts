import { expect, test } from 'vitest';
import { extractImageKeys, extractMessageText, withRetry } from '../src/feishu/client.js';

test('extractMessageText: text / post-with-image / image-only', () => {
  expect(extractMessageText('text', JSON.stringify({ text: '你好' }))).toBe('你好');
  const post = JSON.stringify({ title: '', content: [
    [{ tag: 'text', text: '带图消息的' }, { tag: 'text', text: '文字部分' }],
    [{ tag: 'img', image_key: 'k1' }],
    [{ tag: 'text', text: '第二行' }],
  ] });
  expect(extractMessageText('post', post)).toBe('带图消息的文字部分\n第二行');
  expect(extractMessageText('image', JSON.stringify({ image_key: 'k1' }))).toBe('');
  expect(extractMessageText('text', '{oops')).toBe('');
});

test('extractImageKeys: image / post with images / text', () => {
  expect(extractImageKeys('image', JSON.stringify({ image_key: 'k1' }))).toEqual(['k1']);
  const post = JSON.stringify({ content: [[{ tag: 'text', text: '看' }, { tag: 'img', image_key: 'a' }], [{ tag: 'img', image_key: 'b' }]] });
  expect(extractImageKeys('post', post)).toEqual(['a', 'b']);
  expect(extractImageKeys('text', JSON.stringify({ text: 'x' }))).toEqual([]);
  expect(extractImageKeys('image', '{oops')).toEqual([]);
});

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
