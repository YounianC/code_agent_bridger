import type { Tier } from '../types.js';

export type Command =
  | { kind: 'tier'; tier: Tier } | { kind: 'status' } | { kind: 'stop' }
  | { kind: 'now' } | { kind: 'text'; text: string };

export function parseIncoming(raw: string): Command {
  const t = raw.trim();
  if (t === '/quiet' || t === '/normal' || t === '/verbose') return { kind: 'tier', tier: t.slice(1) as Tier };
  if (t === '/status') return { kind: 'status' };
  if (t === '/stop') return { kind: 'stop' };
  if (t === '/now') return { kind: 'now' };
  return { kind: 'text', text: t };
}
