import fs from 'node:fs';
import type { SessionRow, SessionState } from './types.js';

export const IDLE_AFTER_UNKNOWN_PID_MS = 600_000;
export const FINAL_CHECK_QUIET_MS = 5_000;
export const ARCHIVE_AFTER_MS = 604_800_000;

export interface Probes {
  isPidAlive(pid: number): boolean;
  transcriptMtimeMs(p: string): number | null;
}

export const livePidProbe: Probes = {
  isPidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } },
  transcriptMtimeMs(p) { try { return fs.statSync(p).mtimeMs; } catch { return null; } },
};

export function effectiveState(row: SessionRow, now: number, probes: Probes): SessionState {
  if (row.state === 'archived' || row.state === 'bridge-running') return row.state;
  if (row.pid != null) return probes.isPidAlive(row.pid) ? 'local-active' : 'idle';
  const m = probes.transcriptMtimeMs(row.transcriptPath) ?? row.lastActivityAt;
  return now - m >= IDLE_AFTER_UNKNOWN_PID_MS ? 'idle' : 'local-active';
}

export type DeliveryDecision = 'deliver' | 'queue-local-active' | 'queue-busy' | 'reject-archived';

export function decideDelivery(row: SessionRow, now: number, probes: Probes): DeliveryDecision {
  const s = effectiveState(row, now, probes);
  if (s === 'archived') return 'reject-archived';
  if (s === 'bridge-running') return 'queue-busy';
  if (s === 'local-active') return 'queue-local-active';
  return 'deliver';
}

export function finalCheck(row: SessionRow, now: number, probes: Probes): boolean {
  if (row.pid != null && probes.isPidAlive(row.pid)) return false;
  const m = probes.transcriptMtimeMs(row.transcriptPath);
  return m == null || now - m >= FINAL_CHECK_QUIET_MS;
}
