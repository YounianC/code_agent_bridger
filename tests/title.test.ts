import { expect, test } from 'vitest';
import { cleanTitle } from '../src/title.js';

test('cleanTitle trims quotes/punctuation and rejects empty or overlong output', () => {
  expect(cleanTitle('排查菲律宾客服被WAF拦截\n')).toBe('排查菲律宾客服被WAF拦截');
  expect(cleanTitle('「修复登录问题」。')).toBe('修复登录问题');
  expect(cleanTitle('\n\n  **整理11月需求**  ')).toBe('整理11月需求');
  expect(cleanTitle('')).toBeNull();
  expect(cleanTitle('x'.repeat(40))).toBeNull();
});
