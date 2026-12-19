import { expect, test } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { runResume, type RunnerEvents } from '../src/runner.js';

const fake = path.resolve('tests/helpers/fake-claude.cjs');
const collect = () => {
  const out = { texts: [] as string[], tools: [] as string[], result: null as any, errors: [] as string[] };
  const ev: RunnerEvents = {
    onAssistantText: t => out.texts.push(t),
    onToolUse: (n, i) => out.tools.push(`${n}:${(i as any).command}`),
    onResult: r => { out.result = r; },
    onError: e => out.errors.push(e),
  };
  return { out, ev };
};
const opts = (env?: Record<string, string>, timeoutMs?: number) => ({
  claudeBin: fake, bridgePort: 8747, mcpEntry: '/x/permission-mcp.js', timeoutMs,
  spawnFn: ((cmd: string, args: string[], o: any) =>
    spawn(cmd, args, { ...o, env: { ...process.env, ...env } })) as any,
});

test('parses stream-json into events', async () => {
  const { out, ev } = collect();
  const h = runResume({ sessionId: 's1', projectDir: process.cwd() }, '继续', ev, opts());
  await h.done;
  expect(out.texts).toEqual(['我先看下代码。']);
  expect(out.tools).toEqual(['Bash:npm test']);
  expect(out.result).toEqual({ ok: true, text: '修好了，测试全绿。' });
  expect(out.errors).toEqual([]);
});

test('non-zero exit surfaces stderr as error', async () => {
  const { out, ev } = collect();
  await runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x', ev, opts({ FAKE_MODE: 'fail' })).done;
  expect(out.errors.join()).toContain('boom');
  expect(out.result).toBeNull();
});

test('timeout kills process and reports error', async () => {
  const { out, ev } = collect();
  await runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x', ev, opts({ FAKE_MODE: 'hang' }, 300)).done;
  expect(out.errors.join()).toContain('超时');
}, 10_000);

test('spawn failure (missing binary) reports error and resolves done', async () => {
  const { out, ev } = collect();
  const h = runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x', ev, {
    claudeBin: '/nonexistent/claude-bin', bridgePort: 8747, mcpEntry: '/x/mcp.js',
  });
  await h.done; // 不应永远挂起
  expect(out.errors.join()).toContain('无法启动');
}, 5000);

test('permissionMode is passed to claude args', async () => {
  let capturedArgs: string[] = [];
  const spawnFn = ((cmd: string, args: string[], o: any) => {
    capturedArgs = args;
    return spawn(fake, [], { ...o, env: { ...process.env } });
  }) as any;
  await runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x',
    collect().ev,
    { claudeBin: fake, bridgePort: 8747, mcpEntry: '/x/m.js', permissionMode: 'acceptEdits', spawnFn }).done;
  expect(capturedArgs.join(' ')).toContain('--permission-mode acceptEdits');
});

test('auto mode passes native --permission-mode auto and keeps the permission prompt tool', async () => {
  let capturedArgs: string[] = [];
  const spawnFn = ((cmd: string, args: string[], o: any) => {
    capturedArgs = args;
    return spawn(fake, [], { ...o, env: { ...process.env } });
  }) as any;
  await runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x',
    collect().ev,
    { claudeBin: fake, bridgePort: 8747, mcpEntry: '/x/m.js', permissionMode: 'auto', spawnFn }).done;
  const joined = capturedArgs.join(' ');
  expect(joined).toContain('--permission-mode auto');
  expect(joined).not.toContain('--allowedTools');
  expect(joined).toContain('--permission-prompt-tool mcp__bridge__approve'); // 选择卡片仍可用
});

test('chrome defaults on and can be turned off', async () => {
  let capturedArgs: string[] = [];
  const spawnFn = ((cmd: string, args: string[], o: any) => {
    capturedArgs = args;
    return spawn(fake, [], { ...o, env: { ...process.env } });
  }) as any;
  await runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x',
    collect().ev,
    { claudeBin: fake, bridgePort: 8747, mcpEntry: '/x/m.js', spawnFn }).done;
  expect(capturedArgs).toContain('--chrome');
  await runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x',
    collect().ev,
    { claudeBin: fake, bridgePort: 8747, mcpEntry: '/x/m.js', chrome: false, spawnFn }).done;
  expect(capturedArgs).not.toContain('--chrome');
});

test('manual stop ends the run without reporting an error', async () => {
  const { out, ev } = collect();
  const h = runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x', ev, opts({ FAKE_MODE: 'hang' }));
  h.stop();
  await h.done;
  expect(out.errors).toEqual([]);
}, 10_000);

test('a failure result emitted because of a manual stop is not reported', async () => {
  const { out, ev } = collect();
  let ready!: () => void;
  const started = new Promise<void>(r => { ready = r; });
  const h = runResume({ sessionId: 's1', projectDir: process.cwd() }, 'x',
    { ...ev, onAssistantText: () => ready() }, opts({ FAKE_MODE: 'term-result' }));
  await started;
  h.stop();
  await h.done;
  expect(out.result).toBeNull();
  expect(out.errors).toEqual([]);
}, 10_000);
