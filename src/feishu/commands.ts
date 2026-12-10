export type Command =
  | { kind: 'status' } | { kind: 'stop' }
  | { kind: 'now' } | { kind: 'menu' } | { kind: 'release' } | { kind: 'text'; text: string };

const MENU = new Set(['菜单', '/m', '/menu', 'menu', '/菜单']);
const RELEASE = new Set(['/back', '/release', '交还', '/交还', '交还电脑', '关闭话题', '/close']);

export function parseIncoming(raw: string): Command {
  const t = raw.trim();
  if (t === '/status') return { kind: 'status' };
  if (t === '/stop') return { kind: 'stop' };
  if (t === '/now') return { kind: 'now' };
  if (MENU.has(t.toLowerCase())) return { kind: 'menu' };
  if (RELEASE.has(t.toLowerCase())) return { kind: 'release' };
  return { kind: 'text', text: t };
}
