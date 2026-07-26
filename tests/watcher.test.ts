import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startWatcher } from '../src/watcher.js';

let w: { close(): Promise<void> };
afterEach(async () => { await w?.close(); });

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

test('emits new-transcript and change events for jsonl files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-w-'));
  const proj = path.join(dir, '-Users-me-app');
  fs.mkdirSync(proj);
  const news: string[] = []; const changes: string[] = [];
  w = startWatcher(dir, {
    onNewTranscript: p => news.push(p.sessionId),
    onTranscriptChange: p => changes.push(p.sessionId),
  });
  await wait(300); // watcher 就绪
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), '{}\n');
  fs.writeFileSync(path.join(proj, 'ignore.txt'), 'x');
  await wait(500);
  expect(news).toEqual(['sess-1']);
  fs.appendFileSync(path.join(proj, 'sess-1.jsonl'), '{}\n');
  await wait(500);
  expect(changes).toContain('sess-1');
}, 10_000);
