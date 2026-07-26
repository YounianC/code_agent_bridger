import { beforeEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeDaemon } from '../src/daemon.js';
import { Registry } from '../src/db.js';
import { FakeFeishu } from './helpers/fake-feishu.js';
import type { RunnerEvents, RunHandle, RunnerOpts } from '../src/runner.js';

let dir: string, reg: Registry, feishu: FakeFeishu, daemon: BridgeDaemon;
let runs: Array<{ sessionId: string; prompt: string; ev: RunnerEvents; handle: RunHandle & { finish(ok?: boolean): void } }>;
let clock = { t: 1_000_000 };

function fakeRun(session: { sessionId: string; projectDir: string }, prompt: string, ev: RunnerEvents, _o: RunnerOpts) {
  let resolveDone!: () => void;
  const handle = {
    stop: () => {}, pauseTimeout: () => {}, resumeTimeout: () => {},
    done: new Promise<void>(r => { resolveDone = r; }),
    finish(ok = true) { ev.onResult({ ok, text: '完成了' }); resolveDone(); },
  };
  runs.push({ sessionId: session.sessionId, prompt, ev, handle });
  return handle;
}

function transcriptWith(userText: string): string {
  const p = path.join(dir, 'proj', 's1.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ type: 'user', message: { role: 'user', content: userText } }) + '\n');
  return p;
}

function makeDaemon(overrides: { log?: (s: string) => void } = {}) {
  return new BridgeDaemon({
    cfg: {
      appId: 'a', appSecret: 's', ownerOpenId: 'ou_me', port: 18750, maxConcurrent: 2,
      defaultTier: 'normal', projectsDir: path.join(dir, 'projects'), claudeBin: 'claude', bridgeDir: dir,
    },
    registry: reg, feishu,
    probes: { isPidAlive: () => false, transcriptMtimeMs: () => clock.t - 60_000 },
    now: () => clock.t, runFn: fakeRun as any, mcpEntry: '/x/permission-mcp.js',
    ...overrides,
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-d-'));
  reg = new Registry(path.join(dir, 'db.sqlite'));
  feishu = new FakeFeishu();
  runs = [];
  clock = { t: 1_000_000 };
  daemon = makeDaemon();
});

test('SessionStart creates root card with first prompt as title', async () => {
  const tp = transcriptWith('修复登录 bug');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, cwd: '/p', ppid: 42 });
  await new Promise(r => setTimeout(r, 10)); // 根卡片发送是异步的
  expect(feishu.sent[0].kind).toBe('root');
  expect(JSON.stringify(feishu.sent[0].content)).toContain('修复登录 bug');
  expect(reg.getSession('s1')?.rootMessageId).toBe('om_1');
});

test('owner message on idle session delivers via runner and replies result', async () => {
  const tp = transcriptWith('初始任务');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '继续跑测试', messageId: 'om_9', rootId: 'om_1' });
  expect(runs.length).toBe(1);
  expect(runs[0].prompt).toBe('继续跑测试');
  expect(reg.getSession('s1')?.state).toBe('bridge-running');
  runs[0].handle.finish();
  await runs[0].handle.done;
  await new Promise(r => setTimeout(r, 10));
  expect(feishu.sent.some(s => s.kind === 'replyMd' && String(s.content).includes('完成了'))).toBe(true);
  expect(reg.getSession('s1')?.state).toBe('idle');
});

test('non-owner message is ignored', async () => {
  transcriptWith('x');
  await daemon.handleIncomingMessage({ openId: 'ou_stranger', text: 'hack', messageId: 'om_9', rootId: 'om_1' });
  expect(runs.length).toBe(0);
});

test('message while bridge-running queues, then auto-delivers merged after done', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '第一条', messageId: 'm1', rootId: 'om_1' });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '第二条', messageId: 'm2', rootId: 'om_1' });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '第三条', messageId: 'm3', rootId: 'om_1' });
  expect(runs.length).toBe(1);
  expect(reg.queueLength('s1')).toBe(2);
  runs[0].handle.finish();
  await runs[0].handle.done;
  await new Promise(r => setTimeout(r, 10));
  expect(runs.length).toBe(2);
  expect(runs[1].prompt).toBe('第二条\n\n第三条');
});

test('permission request posts decision card, card action resolves allow', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: 'go', messageId: 'm1', rootId: 'om_1' });
  const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'rm -rf x' } });
  await new Promise(r => setTimeout(r, 10));
  const card = feishu.sent.find(s => s.kind === 'replyCard' && JSON.stringify(s.content).includes('权限审批'));
  expect(card).toBeTruthy();
  const requestId = JSON.stringify(card!.content).match(/"requestId":"(\w+)"/)![1];
  await daemon.handleCardAction({ openId: 'ou_me', messageId: 'om_x', value: { action: 'permission', requestId, decision: 'allow' } });
  expect(await pending).toEqual({ behavior: 'allow' });
});

test('tier command updates tier and quiet suppresses assistant text', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '/quiet', messageId: 'm1', rootId: 'om_1' });
  expect(reg.getSession('s1')?.tier).toBe('quiet');
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: 'go', messageId: 'm2', rootId: 'om_1' });
  const before = feishu.sent.length;
  runs[0].ev.onAssistantText('中间进度');
  expect(feishu.sent.length).toBe(before); // quiet 不推中间文本
});

test('recover registers existing transcripts without cards, card sent lazily on activity', async () => {
  const projects = path.join(dir, 'projects', '-Users-me-app');
  fs.mkdirSync(projects, { recursive: true });
  const tp = path.join(projects, 'old-1.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', message: { role: 'user', content: '历史会话' } }) + '\n');
  daemon.recover();
  await new Promise(r => setTimeout(r, 10));
  expect(reg.getSession('old-1')).toBeTruthy();
  expect(feishu.sent.filter(s => s.kind === 'root').length).toBe(0); // 不发卡片
  daemon.handleTranscriptChange({ sessionId: 'old-1', transcriptPath: tp });
  await new Promise(r => setTimeout(r, 10));
  expect(feishu.sent.filter(s => s.kind === 'root').length).toBe(1); // 有活动才发
});

test('concurrent registration triggers send exactly one root card', async () => {
  const projects = path.join(dir, 'projects', '-Users-me-app');
  fs.mkdirSync(projects, { recursive: true });
  const tp = path.join(projects, 'race-1.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', message: { role: 'user', content: '任务' } }) + '\n');
  daemon.recover(); // 登记（无卡片）
  await new Promise(r => setTimeout(r, 10));
  // 模拟活跃期连续多个 change 事件 + SessionStart 同时到达
  daemon.handleTranscriptChange({ sessionId: 'race-1', transcriptPath: tp });
  daemon.handleTranscriptChange({ sessionId: 'race-1', transcriptPath: tp });
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 'race-1', transcript_path: tp, ppid: 42 });
  daemon.handleTranscriptChange({ sessionId: 'race-1', transcriptPath: tp });
  await new Promise(r => setTimeout(r, 20));
  expect(feishu.sent.filter(s => s.kind === 'root').length).toBe(1);
});

test('blank session gets no card; card sent with real title when first prompt appears', async () => {
  const projects = path.join(dir, 'projects', '-Users-me-app');
  fs.mkdirSync(projects, { recursive: true });
  const tp = path.join(projects, 'late-1.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'file-history-snapshot' }) + '\n'); // 还没有用户消息
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 'late-1', transcript_path: tp, ppid: 42 });
  await new Promise(r => setTimeout(r, 10));
  expect(reg.getSession('late-1')?.title).toBe('新会话');
  expect(feishu.sent.filter(s => s.kind === 'root').length).toBe(0); // 空白会话不发卡片
  fs.appendFileSync(tp, JSON.stringify({ type: 'user', message: { role: 'user', content: '真正的首条消息' } }) + '\n');
  daemon.handleTranscriptChange({ sessionId: 'late-1', transcriptPath: tp });
  await new Promise(r => setTimeout(r, 10));
  expect(reg.getSession('late-1')?.title).toBe('真正的首条消息');
  const roots = feishu.sent.filter(s => s.kind === 'root');
  expect(roots.length).toBe(1);
  expect(JSON.stringify(roots[0].content)).toContain('真正的首条消息');
});

test('bad stored titles (command-message/Caveat) are re-extracted on activity', async () => {
  const projects = path.join(dir, 'projects', '-Users-me-app');
  fs.mkdirSync(projects, { recursive: true });
  const tp = path.join(projects, 'bad-1.jsonl');
  fs.writeFileSync(tp,
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<command-message>xx</command-message>' } }) + '\n'
    + JSON.stringify({ type: 'user', message: { role: 'user', content: '真实标题' } }) + '\n');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 'bad-1', transcript_path: tp, ppid: 42 });
  await new Promise(r => setTimeout(r, 10));
  reg.updateSession('bad-1', { title: '<command-message>xx</command-message>' }); // 模拟旧版本存的坏标题
  daemon.handleTranscriptChange({ sessionId: 'bad-1', transcriptPath: tp });
  await new Promise(r => setTimeout(r, 10));
  expect(reg.getSession('bad-1')?.title).toBe('真实标题');
});

test('Stop pushes user prompt together with assistant reply', async () => {
  const tp = transcriptWith('修复登录 bug');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await new Promise(r => setTimeout(r, 10));
  fs.appendFileSync(tp, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '我修好了，改了 auth.ts' }] } }) + '\n');
  daemon.handleHookEvent({ hook_event_name: 'Stop', session_id: 's1', ppid: 42 });
  await new Promise(r => setTimeout(r, 10));
  const md = feishu.sent.filter(s => s.kind === 'replyMd').pop();
  expect(String(md?.content)).toContain('修复登录 bug');   // 用户的提问
  expect(String(md?.content)).toContain('我修好了');        // agent 的回复
});

test('delivery self-heals store-dir projectDir using transcript cwd', async () => {
  const projects = path.join(dir, 'projects', '-Users-me-app');
  fs.mkdirSync(projects, { recursive: true });
  const tp = path.join(projects, 'cwd-1.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'user', cwd: '/real/app', message: { role: 'user', content: '任务' } }) + '\n');
  daemon.recover(); // watcher/恢复路径注册：projectDir 会被记成转录存储目录
  await new Promise(r => setTimeout(r, 10));
  daemon.handleTranscriptChange({ sessionId: 'cwd-1', transcriptPath: tp }); // 触发懒发卡片
  await new Promise(r => setTimeout(r, 10));
  const root = reg.getSession('cwd-1')!.rootMessageId!;
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '继续', messageId: 'm1', rootId: root }); // 默认直投：本地活跃也立即投递
  expect(runs.length).toBe(1);
  expect(runs[0].sessionId).toBe('cwd-1');
  expect(reg.getSession('cwd-1')?.projectDir).toBe('/real/app');
});

test('local-active session delivers immediately by default (queueWhenActive off)', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await new Promise(r => setTimeout(r, 10));
  reg.updateSession('s1', { pid: null }); // 无 pid + 60s 内有写入 => 本地活跃
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '直接跑', messageId: 'm1', rootId: 'om_1' });
  expect(runs.length).toBe(1);
  expect(runs[0].prompt).toBe('直接跑');
});

test('summary line preferred as session title', async () => {
  const projects = path.join(dir, 'projects', '-Users-me-app');
  fs.mkdirSync(projects, { recursive: true });
  const tp = path.join(projects, 'sum-1.jsonl');
  fs.writeFileSync(tp,
    JSON.stringify({ type: 'summary', summary: '飞书智能体集成与多会话' }) + '\n'
    + JSON.stringify({ type: 'user', message: { role: 'user', content: '第一条很长的原始提问文本' } }) + '\n');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 'sum-1', transcript_path: tp, ppid: 42 });
  await new Promise(r => setTimeout(r, 10));
  expect(reg.getSession('sum-1')?.title).toBe('飞书智能体集成与多会话');
});

test('AskUserQuestion renders option buttons; tapping one returns the choice', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: 'go', messageId: 'm1', rootId: 'om_1' });
  const pending = daemon.handlePermissionRequest({
    sessionId: 's1', toolName: 'AskUserQuestion',
    input: { questions: [{ question: '选哪个方案？', header: '方案', options: [
      { label: '方案 A', description: '快' }, { label: '方案 B', description: '稳' }], multiSelect: false }] },
  });
  await new Promise(r => setTimeout(r, 10));
  const card = feishu.sent.filter(s => s.kind === 'replyCard').pop();
  const cardStr = JSON.stringify(card!.content);
  expect(cardStr).toContain('选哪个方案？');
  expect(cardStr).toContain('方案 A');
  expect(cardStr).toContain('方案 B');
  const requestId = cardStr.match(/"requestId":"(\w+)"/)![1];
  await daemon.handleCardAction({ openId: 'ou_me', messageId: 'om_x', value: { action: 'choice', requestId, label: '方案 B' } });
  const d = await pending;
  expect(d.behavior).toBe('deny');
  expect(d.message).toContain('方案 B');
});

test('fork continuation rebinds thread instead of creating a new card', async () => {
  const projects = path.join(dir, 'projects', '-Users-me-app');
  fs.mkdirSync(projects, { recursive: true });
  const l1 = JSON.stringify({ type: 'user', uuid: 'u1', cwd: '/real/app', message: { role: 'user', content: '原始任务' } });
  const l2 = JSON.stringify({ type: 'assistant', uuid: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } });
  const tp1 = path.join(projects, 'orig-1.jsonl');
  fs.writeFileSync(tp1, l1 + '\n' + l2 + '\n');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 'orig-1', transcript_path: tp1, ppid: 42 });
  await new Promise(r => setTimeout(r, 10));
  expect(reg.getSession('orig-1')?.rootMessageId).toBe('om_1');

  // 分叉：完整拷贝原历史 + 新增一轮，新 session id
  const tp2 = path.join(projects, 'fork-1.jsonl');
  fs.writeFileSync(tp2, l1 + '\n' + l2 + '\n'
    + JSON.stringify({ type: 'user', uuid: 'u3', message: { role: 'user', content: '桌面上继续说的话' } }) + '\n');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 'fork-1', transcript_path: tp2, ppid: 43 });
  await new Promise(r => setTimeout(r, 10));

  expect(feishu.sent.filter(s => s.kind === 'root').length).toBe(1); // 不新建卡片
  expect(reg.getSession('fork-1')?.rootMessageId).toBe('om_1');      // 线程跟随分叉
  expect(reg.getSession('orig-1')?.rootMessageId).toBeNull();
  expect(reg.getSession('orig-1')?.state).toBe('archived');

  // 老线程里的消息现在路由到分叉会话
  reg.updateSession('fork-1', { pid: null });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '继续', messageId: 'm1', rootId: 'om_1' });
  expect(runs.length).toBe(1);
  expect(runs[0].sessionId).toBe('fork-1');
});

test('result identical to last streamed assistant text is pushed only once', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: 'go', messageId: 'm1', rootId: 'om_1' });
  runs[0].ev.onAssistantText('答案正文');
  runs[0].ev.onResult({ ok: true, text: '答案正文' }); // stream-json 的 result 就是最后一段助手文本
  const hits = feishu.sent.filter(s => s.kind === 'replyMd' && String(s.content).includes('答案正文'));
  expect(hits.length).toBe(1);
});

test('incoming text gets a reaction receipt', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '干活', messageId: 'om_msg1', rootId: 'om_1' });
  expect(feishu.reactions).toEqual([{ messageId: 'om_msg1', emoji: 'Get' }]);
});

test('empty/image-only message gets receipt and friendly reply, not silent drop', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '', messageId: 'om_img', rootId: 'om_1' });
  expect(feishu.reactions).toEqual([{ messageId: 'om_img', emoji: 'Get' }]);
  expect(feishu.sent.some(s => s.kind === 'replyText' && String(s.content).includes('图片'))).toBe(true);
  expect(runs.length).toBe(0);
  expect(reg.queueLength('s1')).toBe(0);
});

test('requestIds do not collide across daemon restarts', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  void daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: {} });
  await new Promise(r => setTimeout(r, 10));
  const id1 = JSON.stringify(feishu.sent.filter(s => s.kind === 'replyCard').pop()!.content).match(/"requestId":"(\w+)"/)![1];

  // 模拟 daemon 重启：同一注册表上新建实例，旧卡片仍留在飞书里
  const daemon2 = makeDaemon();
  void daemon2.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: {} });
  await new Promise(r => setTimeout(r, 10));
  const id2 = JSON.stringify(feishu.sent.filter(s => s.kind === 'replyCard').pop()!.content).match(/"requestId":"(\w+)"/)![1];
  expect(id2).not.toBe(id1); // 旧卡片的点击不能命中新进程里的同名请求
});

test('feishu send failures are logged, not swallowed', async () => {
  const logs: string[] = [];
  feishu.replyText = async () => { throw new Error('boom-send'); };
  daemon = makeDaemon({ log: s => logs.push(s) });
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await new Promise(r => setTimeout(r, 10));
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '/status', messageId: 'm1', rootId: 'om_1' });
  await new Promise(r => setTimeout(r, 10));
  expect(logs.some(l => l.includes('boom-send'))).toBe(true);
});

test('message queued at max concurrency gets feedback and delivers when a slot frees', async () => {
  const mk = (id: string) => {
    const p = path.join(dir, 'proj', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ type: 'user', message: { role: 'user', content: `任务${id}` } }) + '\n');
    return p;
  };
  for (const id of ['c1', 'c2', 'c3']) {
    daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: id, transcript_path: mk(id), ppid: 42 });
  }
  await new Promise(r => setTimeout(r, 20));
  for (const id of ['c1', 'c2', 'c3']) {
    await daemon.handleIncomingMessage({ openId: 'ou_me', text: `跑${id}`, messageId: `m_${id}`, rootId: reg.getSession(id)!.rootMessageId! });
  }
  expect(runs.length).toBe(2); // maxConcurrent=2，第三条只能排队
  const root3 = reg.getSession('c3')!.rootMessageId!;
  expect(feishu.sent.some(s => s.kind === 'replyText' && s.target === root3 && String(s.content).includes('排队'))).toBe(true); // 不能静默
  runs[0].handle.finish();
  await runs[0].handle.done;
  await new Promise(r => setTimeout(r, 10));
  expect(runs.some(r2 => r2.sessionId === 'c3')).toBe(true); // 并发释放后自动补投
});

test('permission timeout flips card to terminal state', async () => {
  vi.useFakeTimers();
  try {
    const tp = transcriptWith('x');
    daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
    await vi.advanceTimersByTimeAsync(10);
    const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'x' } });
    await vi.advanceTimersByTimeAsync(10);
    const cardEntry = feishu.sent.filter(s => s.kind === 'replyCard').pop()!;
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect((await pending).behavior).toBe('deny');
    const upd = feishu.sent.filter(s => s.kind === 'update' && s.target === cardEntry.id);
    expect(upd.length).toBe(1); // 超时后卡片收起按钮，不再是可点状态
    expect(JSON.stringify(upd[0].content)).toContain('超时');
  } finally { vi.useRealTimers(); }
});

test('stale card from a previous daemon life flips to expired on click', async () => {
  // 'stale0000' 长度与 bootId（8 位）不同，保证不会撞上本次前缀
  await daemon.handleCardAction({ openId: 'ou_me', messageId: 'om_old', value: { action: 'permission', requestId: 'rstale0000_1', decision: 'allow' } });
  const upd = feishu.sent.filter(s => s.kind === 'update' && s.target === 'om_old');
  expect(upd.length).toBe(1); // 点了没反应会让用户反复点：应刷成"已失效"终态
  expect(JSON.stringify(upd[0].content)).toContain('失效');
});

test('card action updates card in place; second tap is a no-op', async () => {
  const tp = transcriptWith('x');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: 'go', messageId: 'm1', rootId: 'om_1' });
  const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'x' } });
  await new Promise(r => setTimeout(r, 10));
  const cardStr = JSON.stringify(feishu.sent.filter(s => s.kind === 'replyCard').pop()!.content);
  const requestId = cardStr.match(/"requestId":"(\w+)"/)![1];
  await daemon.handleCardAction({ openId: 'ou_me', messageId: 'om_card', value: { action: 'permission', requestId, decision: 'allow' } });
  await pending;
  const updates = feishu.sent.filter(s => s.kind === 'update' && s.target === 'om_card');
  expect(updates.length).toBe(1);
  expect(JSON.stringify(updates[0].content)).toContain('已允许');
  await daemon.handleCardAction({ openId: 'ou_me', messageId: 'om_card', value: { action: 'permission', requestId, decision: 'deny' } });
  expect(feishu.sent.filter(s => s.kind === 'update' && s.target === 'om_card').length).toBe(1); // 重复点击不再更新
});
