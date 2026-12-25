import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionCatalog, isBadTitle, oneLine } from '../src/catalog.js';
import { Registry } from '../src/db.js';
import { noopDesktopOps } from '../src/desktop.js';

const user = (text: string, extra: object = {}) => JSON.stringify({ type: 'user', ...extra, message: { role: 'user', content: text } });
const asst = (text: string) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cat-'));
  const projectsDir = path.join(dir, 'projects');
  const reg = new Registry(path.join(dir, 'db.sqlite'));
  const write = (proj: string, id: string, lines: string[]) => {
    const p = path.join(projectsDir, proj, `${id}.jsonl`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, lines.map(l => l + '\n').join(''));
    return p;
  };
  const cat = new SessionCatalog({ projectsDir, reg, desktop: noopDesktopOps, now: () => 1_000_000 });
  return { cat, write, reg };
}

test('scan lists transcripts; the title falls back to the first real user prompt', () => {
  const { cat, write } = setup();
  write('-w-alpha', 'a1', [user('<command-message>x</command-message>'), user('修复登录 bug'), asst('改好了')]);
  const files = cat.scan();
  expect(files.map(f => f.sessionId)).toEqual(['a1']);
  expect(cat.titleOf(files[0])).toBe('修复登录 bug');
  expect(isBadTitle('新会话')).toBe(true);
  expect(oneLine('a\n  b')).toBe('a b');
});

test('projectDirOf reads the real cwd; preview is the first line of the last assistant message', () => {
  const { cat, write } = setup();
  write('-w-alpha', 'a1', [user('任务', { cwd: '/w/alpha' }), asst('第一段'), asst('最后一段\n第二行')]);
  const f = cat.scan()[0];
  expect(cat.projectDirOf(f)).toBe('/w/alpha');
  expect(cat.preview(f)).toBe('最后一段');
  expect(cat.labelParts('a1', undefined, f)).toEqual({ title: '任务', proj: 'alpha' });
});

test('preview is refreshed when the transcript changes', () => {
  const { cat, write } = setup();
  const p = write('-w-alpha', 'a1', [user('任务'), asst('旧回答')]);
  expect(cat.preview(cat.scan()[0])).toBe('旧回答');
  fs.appendFileSync(p, asst('新回答') + '\n');
  fs.utimesSync(p, new Date(), new Date(Date.now() + 5000)); // 确保 mtime 变化
  expect(cat.preview(cat.scan()[0])).toBe('新回答');
});

test('recent leaves out sessions hidden in the bridge, the same way as ones archived on the desktop', () => {
  const { cat, write, reg } = setup();
  const p = write('-w-alpha', 'a1', [user('任务A'), asst('好')]);
  write('-w-alpha', 'b1', [user('任务B'), asst('好')]);
  expect(cat.recent().map(f => f.sessionId).sort()).toEqual(['a1', 'b1']);
  reg.upsertSession({ sessionId: 'a1', projectDir: '/w/alpha', transcriptPath: p, now: 1 });
  reg.setHidden('a1', 5);
  expect(cat.recent().map(f => f.sessionId)).toEqual(['b1']); // 不缓存：点了归档马上生效
  reg.setHidden('a1', null);
  expect(cat.recent().map(f => f.sessionId).sort()).toEqual(['a1', 'b1']);
});
