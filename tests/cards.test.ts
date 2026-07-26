import { expect, test } from 'vitest';
import { decisionCard, rootCard, stateBadge, truncate } from '../src/feishu/cards.js';

test('stateBadge maps all states', () => {
  expect(stateBadge('local-active')).toBe('🟢');
  expect(stateBadge('idle')).toBe('🌙');
  expect(stateBadge('bridge-running')).toBe('⚙️');
  expect(stateBadge('archived')).toBe('⚪');
});

test('truncate at 2000 chars with marker', () => {
  expect(truncate('短文本')).toBe('短文本');
  const long = 'x'.repeat(2500);
  const out = truncate(long);
  expect(out.length).toBeLessThanOrEqual(2000 + 10);
  expect(out.endsWith('（已截断）')).toBe(true);
});

test('rootCard contains badge, title and tier buttons', () => {
  const card = JSON.stringify(rootCard({
    title: '修复登录 bug', projectName: 'my-app', state: 'idle', tier: 'normal', sessionId: 's1',
  }));
  expect(card).toContain('🌙');
  expect(card).toContain('修复登录 bug');
  expect(card).toContain('my-app');
  expect(card).toContain('"tier":"verbose"');
});

test('decisionCard carries requestId in button values', () => {
  const card = JSON.stringify(decisionCard({
    requestId: 'r1', toolName: 'Bash', inputPreview: 'rm -rf node_modules', sessionId: 's1',
  }));
  expect(card).toContain('rm -rf node_modules');
  expect(card).toContain('"requestId":"r1"');
  expect(card).toContain('"decision":"allow"');
  expect(card).toContain('"decision":"deny"');
});
