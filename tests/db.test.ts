import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';

function reg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-db-'));
  return new Registry(path.join(dir, 'test.db'));
}

test('upsert creates with defaults, second upsert keeps state', () => {
  const r = reg();
  const row = r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t.jsonl', now: 100 });
  expect(row.state).toBe('local-active');
  expect(row.tier).toBe('normal');
  expect(row.readOffset).toBe(0);
  r.updateSession('s1', { state: 'idle', rootMessageId: 'om_1', threadId: 'th_1' });
  const again = r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t.jsonl', now: 200 });
  expect(again.state).toBe('idle');
  expect(r.getByThread('om_1')?.sessionId).toBe('s1');
  expect(r.getByThread('th_1')?.sessionId).toBe('s1');
});

test('queue merges FIFO and clears', () => {
  const r = reg();
  r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t', now: 1 });
  r.enqueue('s1', '先跑测试', 1);
  r.enqueue('s1', '然后提交', 2);
  expect(r.queueLength('s1')).toBe(2);
  expect(r.dequeueAllMerged('s1')).toBe('先跑测试\n\n然后提交');
  expect(r.queueLength('s1')).toBe(0);
  expect(r.dequeueAllMerged('s1')).toBeNull();
});

test('queuedSessionIds lists distinct sessions in FIFO order', () => {
  const r = reg();
  r.enqueue('b', 'x', 1);
  r.enqueue('a', 'y', 2);
  r.enqueue('b', 'z', 3);
  expect(r.queuedSessionIds()).toEqual(['b', 'a']);
});

test('listSessions filters by state', () => {
  const r = reg();
  r.upsertSession({ sessionId: 'a', projectDir: '/p', transcriptPath: '/t', now: 1 });
  r.upsertSession({ sessionId: 'b', projectDir: '/p', transcriptPath: '/t', now: 1 });
  r.updateSession('b', { state: 'archived' });
  expect(r.listSessions(['local-active']).map(s => s.sessionId)).toEqual(['a']);
  expect(r.listSessions().length).toBe(2);
});
