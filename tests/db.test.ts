import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Registry } from '../src/db.js';

function reg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-db-'));
  return new Registry(path.join(dir, 'test.db'));
}

test('upsert creates with defaults, second upsert keeps state', () => {
  const r = reg();
  const row = r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t.jsonl', now: 100 });
  expect(row.state).toBe('local-active');
  expect(row.readOffset).toBe(0);
  r.updateSession('s1', { state: 'idle' });
  const again = r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t.jsonl', now: 200 });
  expect(again.state).toBe('idle');
});

test('old database with legacy thread/tier columns still works', () => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-db-old-')), 'db.sqlite');
  const old = new Database(p);
  old.exec(`CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY, project_dir TEXT NOT NULL, transcript_path TEXT NOT NULL,
    root_message_id TEXT, thread_id TEXT, state TEXT NOT NULL DEFAULT 'local-active',
    tier TEXT NOT NULL DEFAULT 'normal', last_activity_at INTEGER NOT NULL,
    pid INTEGER, read_offset INTEGER NOT NULL DEFAULT 0, title TEXT)`);
  old.close();
  const r = new Registry(p);
  const row = r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t.jsonl', now: 1 });
  expect(row.sessionId).toBe('s1');
  r.updateSession('s1', { title: 'x' });
  expect(r.getSession('s1')?.title).toBe('x');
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
