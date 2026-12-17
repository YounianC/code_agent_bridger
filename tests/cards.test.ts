import { expect, test } from 'vitest';
import { decisionCard, menuCard, sessionListCard, truncate } from '../src/feishu/cards.js';

test('truncate at 2000 chars with marker', () => {
  expect(truncate('短文本')).toBe('短文本');
  const long = 'x'.repeat(2500);
  const out = truncate(long);
  expect(out.length).toBeLessThanOrEqual(2000 + 10);
  expect(out.endsWith('（已截断）')).toBe(true);
});

test('menuCard shows current session and navigation', () => {
  const card = JSON.stringify(menuCard({ current: { sessionId: 's1', label: '[app] 修复登录', status: '空闲' }, watching: ['[x] 看着的'] }));
  expect(card).toContain('[app] 修复登录');
  expect(card).toContain('"action":"list"');
  expect(card).toContain('"action":"release"');
  expect(card).not.toContain('"action":"tier"');
  expect(card).toContain('看着的');
  const empty = JSON.stringify(menuCard({ current: null, watching: [] }));
  expect(empty).toContain('还没有选中会话');
  expect(empty).not.toContain('"action":"tier"');
});

test('sessionListCard renders switch/watch buttons and paging', () => {
  const card = JSON.stringify(sessionListCard({ kind: 'recent', page: 1, hasMore: true, items: [
    { sessionId: 's1', label: '[a] 一', ago: '刚刚', status: '', isCurrent: true, watched: false },
    { sessionId: 's2', label: '[a] 二', ago: '1 天前', status: '🖥️ 电脑上运行中', isCurrent: false, watched: true },
  ] }));
  expect(card).toContain('9. [a] 一');
  expect(card).toContain('当前会话');
  expect(card).toContain('"action":"switch","sessionId":"s2"');
  expect(card).toContain('"action":"unwatch","sessionId":"s2"');
  expect(card).toContain('"page":"0"');
  expect(card).toContain('"page":"2"');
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

test('button rows carry a layout so phones show two per row', () => {
  const card: any = menuCard({ current: null, watching: [] });
  const rows = card.elements.filter((e: any) => e.tag === 'action');
  expect(rows.every((r: any) => r.actions.length <= 2 && r.layout === 'bisected')).toBe(true);
  expect(rows.map((r: any) => r.actions.length)).toEqual([2, 2, 1]);
});
