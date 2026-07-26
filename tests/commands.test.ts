import { expect, test } from 'vitest';
import { parseIncoming } from '../src/feishu/commands.js';

test('parses tier and control commands', () => {
  expect(parseIncoming('/quiet')).toEqual({ kind: 'tier', tier: 'quiet' });
  expect(parseIncoming(' /verbose ')).toEqual({ kind: 'tier', tier: 'verbose' });
  expect(parseIncoming('/status')).toEqual({ kind: 'status' });
  expect(parseIncoming('/stop')).toEqual({ kind: 'stop' });
  expect(parseIncoming('/now')).toEqual({ kind: 'now' });
});

test('plain text and unknown slash fall through to text', () => {
  expect(parseIncoming('继续，把测试跑通')).toEqual({ kind: 'text', text: '继续，把测试跑通' });
  expect(parseIncoming('/unknown foo')).toEqual({ kind: 'text', text: '/unknown foo' });
});
