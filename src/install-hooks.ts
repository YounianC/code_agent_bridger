const EVENTS = ['SessionStart', 'Stop', 'Notification', 'SessionEnd'] as const;

export function mergeHooks(settings: Record<string, any>, hookCmd: string): Record<string, any> {
  const out = structuredClone(settings);
  out.hooks ??= {};
  for (const ev of EVENTS) {
    out.hooks[ev] ??= [];
    const present = JSON.stringify(out.hooks[ev]).includes(hookCmd);
    if (!present) out.hooks[ev].push({ matcher: '', hooks: [{ type: 'command', command: hookCmd }] });
  }
  return out;
}
