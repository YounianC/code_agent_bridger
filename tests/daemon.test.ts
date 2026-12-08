import { beforeEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeDaemon, transcriptDirFor } from '../src/daemon.js';
import { Registry } from '../src/db.js';
import { FakeFeishu } from './helpers/fake-feishu.js';
import type { RunnerEvents, RunHandle, RunnerOpts } from '../src/runner.js';
import { noopDesktopOps, type DesktopOps } from '../src/desktop.js';

let dir: string, reg: Registry, feishu: FakeFeishu, daemon: BridgeDaemon;
let runs: Array<{ sessionId: string; isNew?: boolean; projectDir: string; prompt: string; ev: RunnerEvents; handle: RunHandle & { finish(ok?: boolean): void } }>;
let clock = { t: 1_000_000 };
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

function fakeRun(session: { sessionId: string; projectDir: string; isNew?: boolean }, prompt: string, ev: RunnerEvents, _o: RunnerOpts) {
  let resolveDone!: () => void;
  const handle = {
    stop: () => {}, pauseTimeout: () => {}, resumeTimeout: () => {},
    done: new Promise<void>(r => { resolveDone = r; }),
    finish(ok = true) { ev.onResult({ ok, text: '完成了' }); resolveDone(); },
  };
  runs.push({ sessionId: session.sessionId, isNew: session.isNew, projectDir: session.projectDir, prompt, ev, handle });
  return handle;
}

const userLine = (text: string, extra: object = {}) => JSON.stringify({ type: 'user', ...extra, message: { role: 'user', content: text } });
const asstLine = (text: string, extra: object = {}) => JSON.stringify({ type: 'assistant', ...extra, message: { role: 'assistant', content: [{ type: 'text', text }] } });

// 放在 projectsDir 下，和真实布局一致（列表扫描依赖它）
function transcript(id: string, lines: string[], proj = '-Users-me-app'): string {
  const p = path.join(dir, 'projects', proj, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, lines.map(l => l + '\n').join(''));
  return p;
}

const transcriptWith = (userText: string) => transcript('s1', [userLine(userText)]);

async function startSession(id: string, tp: string, cwd?: string) {
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: id, transcript_path: tp, cwd, ppid: 42 });
  await tick();
}

const msg = (text: string, messageId = `m_${Math.random()}`) =>
  daemon.handleIncomingMessage({ openId: 'ou_me', text, messageId });
const click = (value: Record<string, string>, messageId = 'om_card') =>
  daemon.handleCardAction({ openId: 'ou_me', messageId, value });
const select = (id: string) => click({ action: 'switch', sessionId: id }, 'om_list');

const lastOf = (kind: string) => feishu.sent.filter(s => s.kind === kind).pop();
const str = (x: unknown) => typeof x === 'string' ? x : JSON.stringify(x);

function makeDaemon(overrides: { log?: (s: string) => void; desktop?: DesktopOps } = {}) {
  return new BridgeDaemon({
    cfg: {
      appId: 'a', appSecret: 's', ownerOpenId: 'ou_me', port: 18750, maxConcurrent: 2,
      projectsDir: path.join(dir, 'projects'), claudeBin: 'claude', bridgeDir: dir,
      queueWhenActive: false, permissionMode: 'auto',
    },
    registry: reg, feishu,
    probes: { isPidAlive: () => false, transcriptMtimeMs: () => clock.t - 60_000 },
    now: () => clock.t, runFn: fakeRun as any, mcpEntry: '/x/permission-mcp.js',
    desktop: noopDesktopOps, // 默认不碰真实的 ~/.claude/sessions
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

// ---- 默认安静 + 菜单 ----

test('new sessions are registered silently: no card per session', async () => {
  await startSession('s1', transcriptWith('修复登录 bug'), '/p/app');
  expect(reg.getSession('s1')?.title).toBe('修复登录 bug');
  expect(feishu.sent.length).toBe(0);
});

test('menu command sends the menu card; without a current session text gets the menu instead of running', async () => {
  await startSession('s1', transcriptWith('x'));
  await msg('菜单');
  expect(str(lastOf('card')!.content)).toContain('Claude 会话菜单');
  await msg('随便说点');
  expect(runs.length).toBe(0);
  expect(str(lastOf('card')!.content)).toContain('先选一个会话');
});

test('switch sets current session, shows last turn, then plain messages go to it with a session label', async () => {
  const tp = transcript('s1', [userLine('修复登录 bug', { cwd: '/real/app' }), asstLine('改了 auth.ts')]);
  await startSession('s1', tp, '/real/app');
  await select('s1');
  const notice = str(feishu.sent.find(s => s.kind === 'update' && s.target === 'om_list')!.content);
  expect(notice).toContain('已切换');
  expect(notice).toContain('修复登录 bug');
  expect(notice).toContain('改了 auth.ts');

  await msg('继续跑测试');
  expect(runs.length).toBe(1);
  expect(runs[0].prompt).toBe('继续跑测试');
  expect(runs[0].isNew).toBe(false);
  expect(reg.getSession('s1')?.state).toBe('bridge-running');
  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  const out = str(lastOf('md')!.content);
  expect(out).toContain('[app] 修复登录 bug'); // 单聊里靠灰色标签区分会话
  expect(out).toContain('完成了');
  expect(reg.getSession('s1')?.state).toBe('idle');
});

test('non-owner message is ignored', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await daemon.handleIncomingMessage({ openId: 'ou_stranger', text: 'hack', messageId: 'om_9' });
  expect(runs.length).toBe(0);
});

test('recent list pages, skips blank sessions, marks current and watched', async () => {
  for (let i = 0; i < 10; i++) {
    const tp = transcript(`r${i}`, [userLine(`任务${i}`)]);
    const t = new Date(1_700_000_000_000 + i * 1000);
    fs.utimesSync(tp, t, t);
  }
  transcript('blank', [JSON.stringify({ type: 'file-history-snapshot' })]); // 空白会话不列出
  await click({ action: 'list', page: '0' });
  const p0 = str(lastOf('update')!.content);
  expect(p0).toContain('任务9'); // 最新在前
  expect(p0).not.toContain('任务1');
  expect(p0).not.toContain('blank');
  expect(p0).toContain('下一页');
  await click({ action: 'switch', sessionId: 'r9' });
  await click({ action: 'watch', sessionId: 'r8', kind: 'recent', page: '1' });
  expect(str(lastOf('update')!.content)).toContain('任务1'); // 第二页
  await click({ action: 'list', page: '0' });
  const again = str(lastOf('update')!.content);
  expect(again).toContain('当前会话');
  expect(again).toContain('"action":"unwatch","sessionId":"r8"');
});

test('pinned list follows desktop pinned order', async () => {
  transcript('p1', [userLine('置顶一')]);
  transcript('p2', [userLine('置顶二')]);
  daemon = makeDaemon({ desktop: { ...noopDesktopOps, pinnedSessionIds: () => ['p2', 'gone', 'p1'], desktopIndex: () => new Map([['p2', '桌面标题二']]) } });
  await click({ action: 'pinned' });
  const card = str(lastOf('update')!.content);
  expect(card).toContain('置顶会话');
  expect(card.indexOf('桌面标题二')).toBeLessThan(card.indexOf('置顶一'));
});

// ---- 进展推送：只推当前 + 看进度的会话 ----

test('local progress is pushed only for current or watched sessions', async () => {
  const tp1 = transcript('s1', [userLine('会话一')]);
  const tp2 = transcript('s2', [userLine('会话二')]);
  await startSession('s1', tp1);
  await startSession('s2', tp2);
  await select('s1');
  const before = feishu.sent.length;
  fs.appendFileSync(tp1, userLine('电脑上问的') + '\n' + asstLine('电脑上答的') + '\n');
  fs.appendFileSync(tp2, asstLine('没关注的') + '\n');
  daemon.handleHookEvent({ hook_event_name: 'Stop', session_id: 's1', ppid: 42 });
  daemon.handleHookEvent({ hook_event_name: 'Stop', session_id: 's2', ppid: 42 });
  await tick();
  const pushed = feishu.sent.slice(before).map(s => str(s.content)).join('\n');
  expect(pushed).toContain('电脑上问的');
  expect(pushed).toContain('电脑上答的');
  expect(pushed).not.toContain('没关注的');
  expect(pushed).not.toContain('🧑 会话一'); // 切换前的历史不补推（已在切换卡片里展示）

  await click({ action: 'watch', sessionId: 's2', kind: 'recent', page: '0' });
  fs.appendFileSync(tp2, asstLine('关注后的进展') + '\n');
  daemon.handleHookEvent({ hook_event_name: 'Stop', session_id: 's2', ppid: 42 });
  await tick();
  expect(str(lastOf('md')!.content)).toContain('关注后的进展');
  await click({ action: 'unwatch', sessionId: 's2', kind: 'recent', page: '0' });
  const n = feishu.sent.filter(s => s.kind === 'md').length;
  fs.appendFileSync(tp2, asstLine('取消后的') + '\n');
  daemon.handleHookEvent({ hook_event_name: 'Stop', session_id: 's2', ppid: 42 });
  await tick();
  expect(feishu.sent.filter(s => s.kind === 'md').length).toBe(n);
});

test('transcript changes of the current session are debounced into one push', async () => {
  vi.useFakeTimers();
  try {
    const tp = transcriptWith('x');
    daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, ppid: 42 });
    await vi.advanceTimersByTimeAsync(10);
    await select('s1');
    const n = feishu.sent.filter(s => s.kind === 'md').length;
    fs.appendFileSync(tp, asstLine('第一段') + '\n');
    daemon.handleTranscriptChange({ sessionId: 's1', transcriptPath: tp });
    fs.appendFileSync(tp, asstLine('第二段') + '\n');
    daemon.handleTranscriptChange({ sessionId: 's1', transcriptPath: tp });
    await vi.advanceTimersByTimeAsync(2_100);
    const mds = feishu.sent.filter(s => s.kind === 'md').slice(n);
    expect(mds.length).toBe(1);
    expect(str(mds[0].content)).toContain('第一段');
    expect(str(mds[0].content)).toContain('第二段');
  } finally { vi.useRealTimers(); }
});

test('Notification alerts only for followed sessions', async () => {
  await startSession('s1', transcript('s1', [userLine('一')]));
  await startSession('s2', transcript('s2', [userLine('二')]));
  await select('s1');
  daemon.handleHookEvent({ hook_event_name: 'Notification', session_id: 's2', message: '要授权' });
  expect(feishu.sent.some(s => str(s.content).includes('等待你的输入'))).toBe(false);
  daemon.handleHookEvent({ hook_event_name: 'Notification', session_id: 's1', message: '要授权' });
  expect(str(lastOf('md')!.content)).toContain('等待你的输入');
});

// ---- 新会话 ----

test('new session: pick a project dir, next message starts it with --session-id', async () => {
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-proj-'));
  transcript('old', [userLine('老会话', { cwd: realDir })]);
  await click({ action: 'new' });
  const pick = str(lastOf('update')!.content);
  expect(pick).toContain(`"dir":"${realDir}"`);
  await click({ action: 'newdir', dir: realDir });
  await msg('帮我写个脚本');
  expect(runs.length).toBe(1);
  expect(runs[0].isNew).toBe(true);
  expect(runs[0].projectDir).toBe(realDir);
  const id = runs[0].sessionId;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const tp = reg.getSession(id)!.transcriptPath;
  expect(tp).toBe(path.join(transcriptDirFor(path.join(dir, 'projects'), realDir), `${id}.jsonl`));
  expect(reg.getMeta('current')).toBe(id);
  expect(reg.getMeta('newDir')).toBeNull();
  // 首轮写出转录后，后续轮次走 --resume
  fs.mkdirSync(path.dirname(tp), { recursive: true });
  fs.writeFileSync(tp, userLine('帮我写个脚本') + '\n');
  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  await msg('再改一下');
  expect(runs[1].isNew).toBe(false);
});

// ---- 投递与队列 ----

test('message while bridge-running queues, then auto-delivers merged after done', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('第一条');
  await msg('第二条');
  await msg('第三条');
  expect(runs.length).toBe(1);
  expect(reg.queueLength('s1')).toBe(2);
  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  expect(runs.length).toBe(2);
  expect(runs[1].prompt).toBe('第二条\n\n第三条');
});

test('recover registers existing transcripts without sending anything', async () => {
  transcript('old-1', [userLine('历史会话')]);
  daemon.recover();
  await tick();
  expect(reg.getSession('old-1')).toBeTruthy();
  expect(feishu.sent.length).toBe(0);
});

test('blank session gets placeholder title, real title once first prompt appears', async () => {
  const tp = transcript('late-1', [JSON.stringify({ type: 'file-history-snapshot' })]);
  await startSession('late-1', tp);
  expect(reg.getSession('late-1')?.title).toBe('新会话');
  fs.appendFileSync(tp, userLine('真正的首条消息') + '\n');
  daemon.handleTranscriptChange({ sessionId: 'late-1', transcriptPath: tp });
  await tick();
  expect(reg.getSession('late-1')?.title).toBe('真正的首条消息');
});

test('bad stored titles (command-message/Caveat) are re-extracted on activity', async () => {
  const tp = transcript('bad-1', [userLine('<command-message>xx</command-message>'), userLine('真实标题')]);
  await startSession('bad-1', tp);
  reg.updateSession('bad-1', { title: '<command-message>xx</command-message>' });
  daemon.handleTranscriptChange({ sessionId: 'bad-1', transcriptPath: tp });
  await tick();
  expect(reg.getSession('bad-1')?.title).toBe('真实标题');
});

test('summary line preferred as session title', async () => {
  const tp = transcript('sum-1', [JSON.stringify({ type: 'summary', summary: '飞书智能体集成与多会话' }), userLine('第一条很长的原始提问文本')]);
  await startSession('sum-1', tp);
  expect(reg.getSession('sum-1')?.title).toBe('飞书智能体集成与多会话');
});

test('delivery self-heals store-dir projectDir using transcript cwd', async () => {
  transcript('cwd-1', [userLine('任务', { cwd: '/real/app' })]);
  daemon.recover(); // 恢复路径注册：projectDir 会被记成转录存储目录
  await tick();
  await select('cwd-1');
  await msg('继续');
  expect(runs.length).toBe(1);
  expect(runs[0].sessionId).toBe('cwd-1');
  expect(reg.getSession('cwd-1')?.projectDir).toBe('/real/app');
});

test('local-active session delivers immediately by default (queueWhenActive off)', async () => {
  await startSession('s1', transcriptWith('x'));
  reg.updateSession('s1', { pid: null }); // 无 pid + 60s 内有写入 => 本地活跃
  await select('s1');
  await msg('直接跑');
  expect(runs.length).toBe(1);
  expect(runs[0].prompt).toBe('直接跑');
});

test('switching to an archived session revives it', async () => {
  await startSession('s1', transcriptWith('x'));
  reg.updateSession('s1', { state: 'archived' });
  await select('s1');
  await msg('还能聊吗');
  expect(runs.length).toBe(1);
});

test('fork continuation moves the current pointer to the new branch', async () => {
  const l1 = userLine('原始任务', { uuid: 'u1', cwd: '/real/app' });
  const l2 = asstLine('好的', { uuid: 'u2' });
  await startSession('orig-1', transcript('orig-1', [l1, l2]));
  await select('orig-1');
  await startSession('fork-1', transcript('fork-1', [l1, l2, userLine('桌面上继续说的话', { uuid: 'u3' })]));
  expect(reg.getMeta('current')).toBe('fork-1');
  expect(reg.getSession('orig-1')?.state).toBe('archived');
  reg.updateSession('fork-1', { pid: null });
  await msg('继续');
  expect(runs.length).toBe(1);
  expect(runs[0].sessionId).toBe('fork-1');
});

test('result identical to last streamed assistant text is pushed only once', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('go');
  runs[0].ev.onAssistantText('答案正文');
  runs[0].ev.onResult({ ok: true, text: '答案正文' });
  expect(feishu.sent.filter(s => s.kind === 'md' && str(s.content).includes('答案正文')).length).toBe(1);
});

test('incoming text gets a reaction receipt; image-only message gets a friendly reply', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('干活', 'om_msg1');
  await msg('', 'om_img');
  expect(feishu.reactions).toEqual([{ messageId: 'om_msg1', emoji: 'Get' }, { messageId: 'om_img', emoji: 'Get' }]);
  expect(feishu.sent.some(s => s.kind === 'text' && str(s.content).includes('图片'))).toBe(true);
  expect(runs.length).toBe(1);
});

test('message queued at max concurrency gets feedback and delivers when a slot frees', async () => {
  for (const id of ['c1', 'c2', 'c3']) await startSession(id, transcript(id, [userLine(`任务${id}`)]));
  for (const id of ['c1', 'c2', 'c3']) { await select(id); await msg(`跑${id}`); }
  expect(runs.length).toBe(2);
  expect(feishu.sent.some(s => s.kind === 'md' && str(s.content).includes('任务c3') && str(s.content).includes('排队'))).toBe(true);
  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  expect(runs.some(r2 => r2.sessionId === 'c3')).toBe(true);
});

test('stop and release from the menu', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await click({ action: 'stop' });
  expect(str(lastOf('update')!.content)).toContain('没有飞书驱动的轮次');
  await click({ action: 'release' });
  expect(str(lastOf('update')!.content)).toContain('已交还');
  expect(reg.getMeta('current')).toBeNull();
});

test('feishu send failures are logged, not swallowed', async () => {
  const logs: string[] = [];
  feishu.sendMd = async () => { throw new Error('boom-send'); };
  daemon = makeDaemon({ log: s => logs.push(s) });
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('/status');
  await tick();
  expect(logs.some(l => l.includes('boom-send'))).toBe(true);
});

// ---- 审批 / 选择 ----

const requestIdOf = (card: unknown) => str(card).match(/"requestId":"(\w+)"/)![1];

test('permission request posts labeled decision card, card action resolves allow and updates in place once', async () => {
  await startSession('s1', transcriptWith('修 bug'));
  await select('s1');
  await msg('go');
  const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'rm -rf x' } });
  await tick();
  const card = lastOf('card')!;
  expect(str(card.content)).toContain('权限审批');
  expect(str(card.content)).toContain('修 bug');
  const requestId = requestIdOf(card.content);
  await click({ action: 'permission', requestId, decision: 'allow' });
  expect(await pending).toEqual({ behavior: 'allow' });
  expect(feishu.sent.filter(s => s.kind === 'update' && s.target === 'om_card').length).toBe(1);
  await click({ action: 'permission', requestId, decision: 'deny' });
  expect(feishu.sent.filter(s => s.kind === 'update' && s.target === 'om_card').length).toBe(1);
});

test('AskUserQuestion renders option buttons; tapping one returns the choice', async () => {
  await startSession('s1', transcriptWith('x'));
  const pending = daemon.handlePermissionRequest({
    sessionId: 's1', toolName: 'AskUserQuestion',
    input: { questions: [{ question: '选哪个方案？', header: '方案', options: [
      { label: '方案 A', description: '快' }, { label: '方案 B', description: '稳' }], multiSelect: false }] },
  });
  await tick();
  const cardStr = str(lastOf('card')!.content);
  expect(cardStr).toContain('选哪个方案？');
  expect(cardStr).toContain('方案 B');
  await click({ action: 'choice', requestId: requestIdOf(cardStr), label: '方案 B' });
  const d = await pending;
  expect(d.behavior).toBe('deny');
  expect(d.message).toContain('方案 B');
});

test('requestIds do not collide across daemon restarts; stale cards flip to expired', async () => {
  await startSession('s1', transcriptWith('x'));
  void daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: {} });
  await tick();
  const id1 = requestIdOf(lastOf('card')!.content);
  const daemon2 = makeDaemon();
  void daemon2.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: {} });
  await tick();
  expect(requestIdOf(lastOf('card')!.content)).not.toBe(id1);
  await click({ action: 'permission', requestId: 'rstale0000_1', decision: 'allow' }, 'om_old');
  expect(str(feishu.sent.filter(s => s.kind === 'update' && s.target === 'om_old')[0]?.content)).toContain('失效');
});

test('permission timeout flips card to terminal state', async () => {
  vi.useFakeTimers();
  try {
    daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: transcriptWith('x'), ppid: 42 });
    await vi.advanceTimersByTimeAsync(10);
    const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'x' } });
    await vi.advanceTimersByTimeAsync(10);
    const cardEntry = lastOf('card')!;
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect((await pending).behavior).toBe('deny');
    const upd = feishu.sent.filter(s => s.kind === 'update' && s.target === cardEntry.id);
    expect(upd.length).toBe(1);
    expect(str(upd[0].content)).toContain('超时');
  } finally { vi.useRealTimers(); }
});

// ---- 桌面会话协调 ----

function desktopOps(status: 'idle' | 'busy', lastEntry: string | null = 'claude-desktop') {
  const alive = new Set([4242]);
  const killed: number[] = [];
  const ops: DesktopOps & { killed: number[]; status: string } = {
    killed, status,
    findProcs: () => [...alive].map(pid => ({ pid, sessionId: 's1', status: ops.status, entrypoint: 'claude-desktop' })),
    kill: pid => { killed.push(pid); alive.delete(pid); return true; },
    isAlive: pid => alive.has(pid),
    desktopTitle: () => '暗号测试',
    desktopIndex: () => new Map([['s1', '暗号测试']]),
    pinnedSessionIds: () => [],
    lastUserEntrypoint: () => lastEntry,
  };
  return ops;
}

test('idle desktop process is stopped before delivery; desktop title used as label', async () => {
  const ops = desktopOps('idle');
  daemon = makeDaemon({ desktop: ops });
  await startSession('s1', transcriptWith('初始任务'));
  await select('s1');
  await msg('继续');
  expect(ops.killed).toEqual([4242]);
  expect(runs.length).toBe(1);
  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  expect(str(lastOf('md')!.content)).toContain('暗号测试');
});

test('transcript write by the exiting desktop process does not block delivery', async () => {
  const ops = desktopOps('idle');
  const tp = transcriptWith('初始任务');
  // 被停掉的桌面进程退出时补写转录：mtime 变成「刚刚」
  ops.kill = pid => { ops.killed.push(pid); fs.appendFileSync(tp, '{"type":"cost-state"}\n'); return true; };
  ops.isAlive = () => false;
  daemon = new BridgeDaemon({
    cfg: { appId: 'a', appSecret: 's', ownerOpenId: 'ou_me', port: 18750, maxConcurrent: 2,
      projectsDir: path.join(dir, 'projects'), claudeBin: 'claude', bridgeDir: dir, queueWhenActive: false, permissionMode: 'auto' },
    registry: reg, feishu, probes: { isPidAlive: () => false, transcriptMtimeMs: () => clock.t - 1_000 },
    now: () => clock.t, runFn: fakeRun as any, mcpEntry: '/x', desktop: ops,
  });
  await startSession('s1', tp);
  reg.updateSession('s1', { state: 'idle' });
  expect(await (async () => { reg.enqueue('s1', '现在在干什么', clock.t); return daemon.tryDeliver('s1'); })()).toBe(true);
  expect(ops.killed).toEqual([4242]);
  expect(runs[0].prompt).toBe('现在在干什么');
});

test('message held by the quiet-window check is retried, not left in the queue', async () => {
  vi.useFakeTimers();
  try {
    daemon = new BridgeDaemon({
      cfg: { appId: 'a', appSecret: 's', ownerOpenId: 'ou_me', port: 18750, maxConcurrent: 2,
        projectsDir: path.join(dir, 'projects'), claudeBin: 'claude', bridgeDir: dir, queueWhenActive: false, permissionMode: 'auto' },
      registry: reg, feishu, probes: { isPidAlive: () => false, transcriptMtimeMs: () => 999_000 },
      now: () => clock.t, runFn: fakeRun as any, mcpEntry: '/x', desktop: noopDesktopOps,
    });
    daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: transcriptWith('x'), ppid: 42 });
    await vi.advanceTimersByTimeAsync(10);
    reg.enqueue('s1', '稍后投', clock.t);
    expect(await daemon.tryDeliver('s1')).toBe(false); // 1 秒前刚写过转录
    clock.t += 20_000;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(runs.map(r => r.prompt)).toEqual(['稍后投']);
  } finally { vi.useRealTimers(); }
});

test('release gives the refresh hint only when the last user turn came from Feishu', async () => {
  daemon = makeDaemon({ desktop: desktopOps('idle', 'sdk-cli') });
  await startSession('s1', transcriptWith('初始任务'));
  await select('s1');
  await msg('交还');
  expect(str(lastOf('text')!.content)).toContain('/refresh-session 暗号测试');

  daemon = makeDaemon({ desktop: desktopOps('idle', 'claude-desktop') });
  await select('s1');
  await msg('交还');
  expect(str(lastOf('text')!.content)).not.toContain('/refresh-session');
});

test('busy desktop session is not killed: message queues with desktop notice, /now does not override', async () => {
  const ops = desktopOps('busy');
  daemon = makeDaemon({ desktop: ops });
  await startSession('s1', transcriptWith('初始任务'));
  await select('s1');
  await msg('继续');
  expect(runs.length).toBe(0);
  expect(ops.killed).toEqual([]);
  expect(reg.queueLength('s1')).toBe(1);
  expect(feishu.sent.some(s => s.kind === 'md' && str(s.content).includes('正在电脑上运行'))).toBe(true);
  await msg('/now');
  expect(runs.length).toBe(0);
  ops.status = 'idle';
  expect(await daemon.tryDeliver('s1')).toBe(true);
  expect(ops.killed).toEqual([4242]);
  await daemon.stop();
});
