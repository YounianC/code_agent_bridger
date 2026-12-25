import { expect, test } from 'vitest';
import { parseIncoming } from '../src/feishu/commands.js';

test('parses control commands', () => {
  expect(parseIncoming('/status')).toEqual({ kind: 'status' });
  expect(parseIncoming('/stop')).toEqual({ kind: 'stop' });
  expect(parseIncoming('/now')).toEqual({ kind: 'now' });
});

test('plain text and unknown slash fall through to text', () => {
  expect(parseIncoming('继续，把测试跑通')).toEqual({ kind: 'text', text: '继续，把测试跑通' });
  expect(parseIncoming('/unknown foo')).toEqual({ kind: 'text', text: '/unknown foo' });
  expect(parseIncoming('/quiet')).toEqual({ kind: 'text', text: '/quiet' }); // 档位命令已移除
});

test('menu and release keywords', () => {
  for (const t of ['菜单', '/m', '/menu', 'Menu']) expect(parseIncoming(t)).toEqual({ kind: 'menu' });
  for (const t of ['交还', '/back', '/release', '交还电脑']) expect(parseIncoming(t)).toEqual({ kind: 'release' });
  expect(parseIncoming('菜单怎么改')).toEqual({ kind: 'text', text: '菜单怎么改' });
});

test('「停止」 is the same as /stop, but only as a whole message', () => {
  for (const t of ['停止', ' 停止 ', '/停止']) expect(parseIncoming(t)).toEqual({ kind: 'stop' });
  expect(parseIncoming('停止使用旧接口')).toEqual({ kind: 'text', text: '停止使用旧接口' });
});

test('「网页」 and /web open the mobile web login', () => {
  expect(parseIncoming('网页')).toEqual({ kind: 'web' });
  expect(parseIncoming(' /web ')).toEqual({ kind: 'web' });
  expect(parseIncoming('网页怎么用')).toEqual({ kind: 'text', text: '网页怎么用' });
});
