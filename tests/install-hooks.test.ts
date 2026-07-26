import { expect, test } from 'vitest';
import { mergeHooks } from '../src/install-hooks.js';

const CMD = 'node ~/.bridge/hook.js';

test('adds all four events to empty settings', () => {
  const out = mergeHooks({}, CMD) as any;
  for (const ev of ['SessionStart', 'Stop', 'Notification', 'SessionEnd']) {
    expect(JSON.stringify(out.hooks[ev])).toContain(CMD);
  }
});

test('idempotent: running twice adds nothing', () => {
  const once = mergeHooks({}, CMD);
  expect(mergeHooks(once, CMD)).toEqual(once);
});

test('preserves existing unrelated hooks and settings', () => {
  const existing = {
    model: 'opus',
    hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'say done' }] }] },
  };
  const out = mergeHooks(existing, CMD) as any;
  expect(out.model).toBe('opus');
  expect(JSON.stringify(out.hooks.Stop)).toContain('say done');
  expect(JSON.stringify(out.hooks.Stop)).toContain(CMD);
});
