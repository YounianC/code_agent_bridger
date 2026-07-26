import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseLines, readIncremental } from '../src/transcript.js';

const userLine = JSON.stringify({ type: 'user', message: { role: 'user', content: '帮我修 bug' } });
const userArrLine = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '数组形式' }] } });
const asstLine = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [
  { type: 'text', text: '好的，' }, { type: 'tool_use', name: 'Bash', input: {} }, { type: 'text', text: '我看看。' }] } });
const metaLine = JSON.stringify({ type: 'summary', summary: 'x' });

test('parses user/assistant turns, skips meta and bad lines', () => {
  const { turns, badLines } = parseLines([userLine, asstLine, metaLine, '{oops', userArrLine].join('\n') + '\n');
  expect(turns).toEqual([
    { type: 'user', text: '帮我修 bug' },
    { type: 'assistant', text: '好的，我看看。' },
    { type: 'user', text: '数组形式' },
  ]);
  expect(badLines).toBe(1);
});

test('readIncremental consumes only complete lines and advances offset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-tr-'));
  const f = path.join(dir, 't.jsonl');
  fs.writeFileSync(f, userLine + '\n' + asstLine.slice(0, 10)); // 半行
  const r1 = readIncremental(f, 0);
  expect(r1.turns).toEqual([{ type: 'user', text: '帮我修 bug' }]);
  fs.appendFileSync(f, asstLine.slice(10) + '\n');
  const r2 = readIncremental(f, r1.newOffset);
  expect(r2.turns).toEqual([{ type: 'assistant', text: '好的，我看看。' }]);
  expect(readIncremental(f, r2.newOffset).turns).toEqual([]);
});

test('extractCwd finds real project dir from transcript lines', async () => {
  const { extractCwd } = await import('../src/transcript.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cwd-'));
  const f = path.join(dir, 't.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'summary', summary: 'x' }) + '\n'
    + JSON.stringify({ type: 'user', cwd: '/real/app', message: { role: 'user', content: 'hi' } }) + '\n');
  expect(extractCwd(f)).toBe('/real/app');
  expect(extractCwd(path.join(dir, 'nope.jsonl'))).toBeNull();
});
