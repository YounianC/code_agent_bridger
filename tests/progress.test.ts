import { expect, test } from 'vitest';
import { ProgressCard, describeTool } from '../src/progress.js';
import { FakeFeishu } from './helpers/fake-feishu.js';

const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));
const s = (o: unknown) => JSON.stringify(o);

test('describeTool summarises common tools', () => {
  expect(describeTool('Bash', { command: 'npm test', description: '跑测试' })).toBe('💻 Bash：跑测试');
  expect(describeTool('Bash', { command: 'ls\n  -la' })).toBe('💻 Bash：ls -la');
  expect(describeTool('Read', { file_path: '/a/b/daemon.ts' })).toBe('📖 Read：daemon.ts');
  expect(describeTool('Edit', { file_path: '/a/x.ts' })).toBe('✏️ Edit：x.ts');
  expect(describeTool('mcp__logservice__query_by_logstore', {})).toBe('🔌 logservice · query_by_logstore');
  expect(describeTool('Weird', {})).toBe('🔧 Weird');
  expect(describeTool('Bash', { command: 'x'.repeat(200) }).length).toBeLessThan(80);
});

test('first step sends a card, later steps throttle into one update, finish marks done', async () => {
  const f = new FakeFeishu();
  let t = 0;
  const p = new ProgressCard(f, 'ou', '会话A', () => {}, { throttleMs: 30, now: () => t });
  p.add('💻 Bash：一');
  await tick();
  expect(f.sent.length).toBe(1);
  expect(f.sent[0].kind).toBe('card');
  expect(s(f.sent[0].content)).toContain('进行中 · 1 步');

  p.add('📖 Read：二');
  p.add('📖 Read：三');
  await tick(60);
  const updates = f.sent.filter(x => x.kind === 'update');
  expect(updates.length).toBe(1);
  expect(updates[0].target).toBe(f.sent[0].id);
  expect(s(updates[0].content)).toContain('进行中 · 3 步');

  t = 12_000;
  p.finish(true);
  p.add('不该再加');
  await tick();
  const last = f.sent.at(-1)!;
  expect(last.kind).toBe('update');
  expect(s(last.content)).toContain('执行了 3 步 · 12s');
  expect(s(last.content)).not.toContain('不该再加');
});

test('finish without any step sends nothing; failure is marked', async () => {
  const f = new FakeFeishu();
  new ProgressCard(f, 'ou', 'A', () => {}).finish(true);
  await tick();
  expect(f.sent.length).toBe(0);

  const p = new ProgressCard(f, 'ou', 'A', () => {});
  p.add('🔧 X');
  p.finish(false);
  await tick();
  expect(s(f.sent.at(-1)!.content)).toContain('已中断');
});

test('long step lists only show the tail', async () => {
  const f = new FakeFeishu();
  const p = new ProgressCard(f, 'ou', 'A', () => {});
  for (let i = 1; i <= 20; i++) p.add(`🔧 step${i}`);
  p.finish(true);
  await tick();
  const c = s(f.sent.at(-1)!.content);
  expect(c).toContain('前面还有 8 步');
  expect(c).toContain('step20');
  expect(c).not.toContain('step8\\n');
});
