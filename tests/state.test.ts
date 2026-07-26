import { expect, test } from 'vitest';
import type { SessionRow } from '../src/types.js';
import { decideDelivery, effectiveState, finalCheck, IDLE_AFTER_UNKNOWN_PID_MS } from '../src/state.js';

const base: SessionRow = {
  sessionId: 's', projectDir: '/p', transcriptPath: '/t.jsonl', rootMessageId: null,
  threadId: null, state: 'local-active', tier: 'normal', lastActivityAt: 0,
  pid: null, readOffset: 0, title: null,
};
const probes = (alive: boolean, mtime: number | null) => ({
  isPidAlive: () => alive, transcriptMtimeMs: () => mtime,
});

test('pid alive => local-active => queue', () => {
  const row = { ...base, pid: 42 };
  expect(effectiveState(row, 1000, probes(true, 500))).toBe('local-active');
  expect(decideDelivery(row, 1000, probes(true, 500))).toBe('queue-local-active');
});

test('pid dead => idle => deliver', () => {
  const row = { ...base, pid: 42 };
  expect(effectiveState(row, 1000, probes(false, 500))).toBe('idle');
  expect(decideDelivery(row, 1000, probes(false, 500))).toBe('deliver');
});

test('unknown pid: recent transcript write => local-active, 10min quiet => idle', () => {
  const now = IDLE_AFTER_UNKNOWN_PID_MS + 1000;
  expect(effectiveState(base, now, probes(false, now - 1000))).toBe('local-active');
  expect(effectiveState(base, now, probes(false, 500))).toBe('idle');
});

test('bridge-running => queue-busy; archived => reject', () => {
  expect(decideDelivery({ ...base, state: 'bridge-running' }, 0, probes(false, null))).toBe('queue-busy');
  expect(decideDelivery({ ...base, state: 'archived' }, 0, probes(false, null))).toBe('reject-archived');
});

test('finalCheck: needs 5s mtime quiet and dead-or-unknown pid', () => {
  expect(finalCheck({ ...base, pid: 42 }, 10_000, probes(true, 0))).toBe(false);
  expect(finalCheck(base, 10_000, probes(false, 8000))).toBe(false);  // 2s 前还在写
  expect(finalCheck(base, 10_000, probes(false, 4000))).toBe(true);   // 6s 静默
  expect(finalCheck(base, 10_000, probes(false, null))).toBe(true);   // 文件消失视为静默
});
