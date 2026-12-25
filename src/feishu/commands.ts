export type Command =
  | { kind: 'status' } | { kind: 'stop' }
  | { kind: 'now' } | { kind: 'menu' } | { kind: 'release' } | { kind: 'web' } | { kind: 'text'; text: string };

const MENU = new Set(['菜单', '/m', '/menu', 'menu', '/菜单']);
const STOP = new Set(['/stop', '停止', '/停止']);
const RELEASE = new Set(['/back', '/release', '交还', '/交还', '交还电脑', '关闭话题', '/close']);
const WEB = new Set(['网页', '/web', '手机网页']);

export function parseIncoming(raw: string): Command {
  const t = raw.trim();
  if (t === '/status') return { kind: 'status' };
  if (STOP.has(t.toLowerCase())) return { kind: 'stop' };
  if (t === '/now') return { kind: 'now' };
  if (MENU.has(t.toLowerCase())) return { kind: 'menu' };
  if (RELEASE.has(t.toLowerCase())) return { kind: 'release' };
  if (WEB.has(t.toLowerCase())) return { kind: 'web' };
  return { kind: 'text', text: t };
}
