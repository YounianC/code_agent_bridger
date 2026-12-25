import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseItems, readHistory } from '../src/history.js';

const user = (text: string, extra: object = {}) => JSON.stringify({ type: 'user', timestamp: '2026-12-25T06:00:00Z', ...extra, message: { role: 'user', content: text } });
const asst = (content: object[]) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-25T06:00:05Z', message: { role: 'assistant', content } });
const text = (t: string) => ({ type: 'text', text: t });
const tool = (name: string, input: object) => ({ type: 'tool_use', name, input });
const toolResult = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });

function file(lines: string[], tail = ''): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-h-')), 't.jsonl');
  fs.writeFileSync(p, lines.map(l => l + '\n').join('') + tail);
  return p;
}

test('parseItems keeps real turns, merges consecutive tool calls, drops synthetic and tool-result lines', () => {
  const items = parseItems([
    user('<command-message>x</command-message>'),
    user('注入', { isMeta: true }),
    user('修复登录超时'),
    asst([text('我先看下代码。')]),
    asst([tool('Read', { file_path: '/p/src/auth.ts' })]),
    toolResult,
    asst([tool('Bash', { command: 'npm test', description: '跑测试' })]),
    toolResult,
    asst([{ type: 'thinking', thinking: '…' }, text('改好了。')]),
    'not json',
  ].join('\n'));
  expect(items.map(i => i.kind)).toEqual(['user', 'assistant', 'tools', 'assistant']);
  expect(items[0]).toMatchObject({ kind: 'user', text: '修复登录超时', at: Date.parse('2026-12-25T06:00:00Z') });
  expect((items[2] as any).steps).toEqual(['📖 Read：auth.ts', '💻 Bash：跑测试']);
  expect(items[3]).toMatchObject({ text: '改好了。' });
});

test('compaction summaries are not shown as something the user said', () => {
  const items = parseItems([
    user('修复登录超时'),
    user('This session is being continued from a previous conversation…', { isCompactSummary: true }),
    asst([text('接着改。')]),
  ].join('\n'));
  expect(items.map(i => (i as any).text)).toEqual(['修复登录超时', '接着改。']);
});

test('tail page, then older pages by cursor until the start of the file', () => {
  const lines = Array.from({ length: 6 }, (_, i) => user(`消息 ${i}`));
  const p = file(lines);
  const lineLen = Buffer.byteLength(lines[0]) + 1;
  const chunk = lineLen * 2 + 5; // 每页能容纳 2 个完整行
  const tail = readHistory(p, {}, chunk);
  expect(tail.items.map(i => (i as any).text)).toEqual(['消息 4', '消息 5']);
  expect(tail.endCursor).toBe(fs.statSync(p).size);
  const older = readHistory(p, { before: tail.startCursor }, chunk);
  expect(older.items.map(i => (i as any).text)).toEqual(['消息 2', '消息 3']);
  const oldest = readHistory(p, { before: older.startCursor }, chunk);
  expect(oldest.items.map(i => (i as any).text)).toEqual(['消息 0', '消息 1']);
  expect(oldest.startCursor).toBe(0);
});

test('after cursor returns only complete new lines and advances the cursor', () => {
  const p = file([user('第一条')]);
  const first = readHistory(p);
  expect(first.items.length).toBe(1);
  fs.appendFileSync(p, user('第二条') + '\n' + '{"type":"user","mess');
  const next = readHistory(p, { after: first.endCursor });
  expect(next.items.map(i => (i as any).text)).toEqual(['第二条']);
  const again = readHistory(p, { after: next.endCursor });
  expect(again.items).toEqual([]);
  expect(again.endCursor).toBe(next.endCursor);
});

test('a line longer than the chunk is still returned whole; a missing file is an empty page', () => {
  const p = file([user('短'), user('长'.repeat(500))]);
  const page = readHistory(p, {}, 64); // 块比最后一行小：自动加倍，直到拿到完整的行
  expect(page.items.map(i => (i as any).text.length)).toEqual([1, 500]);
  expect(page.startCursor).toBe(0);
  expect(readHistory('/nope/x.jsonl')).toEqual({ items: [], startCursor: 0, endCursor: 0 });
});
