import { beforeEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeDaemon, transcriptDirFor } from '../src/daemon.js';
import { Registry } from '../src/db.js';
import { FakeFeishu } from './helpers/fake-feishu.js';
import type { LoginLink } from '../src/hooks/endpoint.js';
import type { RunnerEvents, RunHandle, RunnerOpts } from '../src/runner.js';
import { noopDesktopOps, type DesktopOps } from '../src/desktop.js';
import { BadRequestError } from '../src/web/backend.js';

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
const topicMsg = (root: string, text: string) =>
  daemon.handleIncomingMessage({ openId: 'ou_me', text, messageId: `m_${Math.random()}`, rootId: root });
const click = (value: Record<string, string>, messageId = 'om_card') =>
  daemon.handleCardAction({ openId: 'ou_me', messageId, value });
const select = (id: string) => click({ action: 'switch', sessionId: id }, 'om_list');

const lastOf = (kind: string) => feishu.sent.filter(s => s.kind === kind).pop();
const str = (x: unknown) => typeof x === 'string' ? x : JSON.stringify(x);

function makeDaemon(overrides: { log?: (s: string) => void; desktop?: DesktopOps; titleFn?: (t: string) => Promise<string | null>; cfg?: Record<string, unknown>; permissionCardDelayMs?: number; loginLink?: () => LoginLink } = {}) {
  const { cfg: cfgOverride, ...rest } = overrides;
  return new BridgeDaemon({
    cfg: {
      appId: 'a', appSecret: 's', ownerOpenId: 'ou_me', port: 18750, maxConcurrent: 2,
      projectsDir: path.join(dir, 'projects'), claudeBin: 'claude', bridgeDir: dir,
      queueWhenActive: false, permissionMode: 'auto',
      ...cfgOverride,
    },
    registry: reg, feishu,
    probes: { isPidAlive: () => false, transcriptMtimeMs: () => clock.t - 60_000 },
    now: () => clock.t, runFn: fakeRun as any, mcpEntry: '/x/permission-mcp.js',
    desktop: noopDesktopOps, // 默认不碰真实的 ~/.claude/sessions
    titleFn: async () => null, // 不真的调 claude 起标题
    ...rest,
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
  await tick();
  const root = feishu.sent.filter(s => s.kind === 'card' && s.target === 'ou_me' && str(s.content).includes('新会话')).pop()!.id!;
  await select('old'); // 当前会话是别的，不受影响
  await msg('不该开新会话的消息'); // 话题外的消息不会开新会话
  runs.length = 0;
  await topicMsg(root, '帮我写个脚本');
  expect(runs.length).toBe(1);
  expect(runs[0].isNew).toBe(true);
  expect(runs[0].projectDir).toBe(realDir);
  const id = runs[0].sessionId;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  const tp = reg.getSession(id)!.transcriptPath;
  expect(tp).toBe(path.join(transcriptDirFor(path.join(dir, 'projects'), realDir), `${id}.jsonl`));
  expect(reg.getMeta('current')).toBe('old');
  expect(reg.getSession(id)!.topicRoot).toBe(root); // 新会话绑在这个话题上
  expect(reg.getMeta(`newTopic:${root}`)).toBeNull();
  const title = feishu.sent.filter(s => s.kind === 'update' && s.target === root).pop()!;
  expect(title.content.header.title.content).toContain('帮我写个脚本'); // 话题卡片换成会话名
  // 首轮写出转录后，后续轮次走 --resume
  fs.mkdirSync(path.dirname(tp), { recursive: true });
  fs.writeFileSync(tp, userLine('帮我写个脚本') + '\n');
  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  await topicMsg(root, '再改一下');
  expect(runs[1].sessionId).toBe(id);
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

test('tool calls show in a progress card that closes before the next text segment', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('go');
  const ev = runs[0].ev;
  ev.onToolUse!('Bash', { command: 'npm test', description: '跑测试' });
  ev.onToolUse!('Read', { file_path: '/p/a.ts' });
  await tick();
  const cards = () => feishu.sent.filter(s => str(s.content).includes('进行中') || str(s.content).includes('执行了'));
  expect(cards()[0].kind).toBe('card');
  expect(str(cards()[0].content)).toContain('跑测试');
  ev.onAssistantText('中间说一句');
  await tick();
  const last = cards().at(-1)!;
  expect(last.kind).toBe('update');
  expect(str(last.content)).toContain('执行了 2 步');
  ev.onToolUse!('Grep', { pattern: 'foo' });
  runs[0].handle.finish();
  await tick();
  const fresh = feishu.sent.filter(s => s.kind === 'card' && str(s.content).includes('Grep'));
  expect(fresh.length).toBe(1);
  expect(str(cards().at(-1)!.content)).toContain('执行了 1 步');
});

test('incoming text gets a reaction receipt; empty content gets a friendly reply', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('干活', 'om_msg1');
  await msg('', 'om_img');
  expect(feishu.reactions).toEqual([{ messageId: 'om_msg1', emoji: 'Get' }, { messageId: 'om_img', emoji: 'Get' }]);
  expect(feishu.sent.some(s => s.kind === 'text' && str(s.content).includes('空内容'))).toBe(true);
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

test('typing a reply while a choice card is pending answers the question instead of queueing', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('go');
  expect(runs.length).toBe(1);
  const pending = daemon.handlePermissionRequest({
    sessionId: 's1', toolName: 'AskUserQuestion',
    input: { questions: [{ question: '选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] }] },
  });
  await tick();
  const cardId = lastOf('card')!.id!;
  await msg('都不要，用方案 C');
  const d = await pending;
  expect(d.behavior).toBe('deny');
  expect(d.message).toContain('都不要，用方案 C');
  expect(reg.queueLength('s1')).toBe(0);
  expect(runs.length).toBe(1); // 没有另起一轮
  const upd = feishu.sent.filter(s => s.kind === 'update' && s.target === cardId);
  expect(upd.length).toBe(1);
  expect(str(upd[0].content)).toContain('都不要，用方案 C');
});

test('typing while a permission card is pending denies with the text as explanation', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('go');
  const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'rm -rf x' } });
  await tick();
  await msg('别删，先备份');
  const d = await pending;
  expect(d.behavior).toBe('deny');
  expect(d.message).toContain('别删，先备份');
  expect(reg.queueLength('s1')).toBe(0);
});

test('a pending card of another session does not swallow messages to the current session', async () => {
  await startSession('s1', transcriptWith('x'));
  await startSession('s2', transcript('s2', [userLine('y')]));
  let settled = false;
  const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: {} });
  void pending.then(() => { settled = true; });
  await tick();
  await select('s2');
  await msg('hello s2');
  await tick();
  expect(settled).toBe(false);
  expect(runs.at(-1)!.sessionId).toBe('s2');
  expect(runs.at(-1)!.prompt).toBe('hello s2');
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
    allProcs: () => [...alive].map(pid => ({ pid, sessionId: 's1', status: ops.status, entrypoint: 'claude-desktop' })),
    kill: pid => { killed.push(pid); alive.delete(pid); return true; },
    isAlive: pid => alive.has(pid),
    desktopTitle: () => '暗号测试',
    desktopIndex: () => new Map([['s1', '暗号测试']]),
    pinnedSessionIds: () => [], archivedSessionIds: () => new Set(),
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
  expect(str(lastOf('text')!.content)).toContain('Ctrl+R 刷新，「暗号测试」');

  daemon = makeDaemon({ desktop: desktopOps('idle', 'claude-desktop') });
  await select('s1');
  await msg('交还');
  expect(str(lastOf('text')!.content)).not.toContain('Ctrl+R');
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

// ---- 话题：每个会话在单聊里开一个话题，并行驱动 ----


async function openTopic(id: string): Promise<string> {
  await click({ action: 'topic', sessionId: id, kind: 'recent', page: '0' }, 'om_list');
  await tick();
  const root = feishu.sent.filter(s => s.kind === 'card' && str(s.content).includes('👇 点下面的回复进入话题，在话题里')).pop()!;
  expect(root.target).toBe('ou_me'); // 话题根发在单聊里
  return root.id!;
}

test('open topic: root card shows the session; replies in the topic go to that session without switching', async () => {
  await startSession('s1', transcript('s1', [userLine('修 bug', { cwd: '/p/app' }), asstLine('改好了')]), '/p/app');
  await startSession('s2', transcript('s2', [userLine('写文档', { cwd: '/p/doc' })]), '/p/doc');
  await select('s1'); // 当前会话是 s1
  const root2 = await openTopic('s2');
  expect(reg.getSession('s2')?.topicRoot).toBe(root2);
  expect(str(lastOf('update')!.content)).toContain('话题置底'); // 列表原地刷新
  const rootCard = str(feishu.sent.find(s => s.id === root2)!.content);
  expect(rootCard).not.toContain('写文档</'); // 话题卡片保持短小，不放最近一轮
  expect(rootCard).not.toContain('最近一轮');
  const intro = feishu.sent.find(s => s.kind === 'md' && s.target === `thread:${root2}`);
  expect(str(intro!.content)).toContain('在这里回复'); // 话题马上有第一条，卡片下出现回复入口
  expect(str(intro!.content)).toContain('🧑 写文档'); // 最近一轮放在话题里

  await topicMsg(root2, '补一段安装说明');
  expect(runs.map(r => [r.sessionId, r.prompt])).toEqual([['s2', '补一段安装说明']]);
  await msg('跑测试'); // 话题外的消息照旧发给当前会话
  expect(runs.map(r => r.sessionId)).toEqual(['s2', 's1']); // 两个会话并行

  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  const outs = feishu.sent.filter(s => s.kind === 'md' && str(s.content).includes('完成了'));
  expect(outs.map(o => o.target)).toEqual([`thread:${root2}`]); // s2 的输出回到它的话题
  expect(str(outs[0].content)).not.toContain('[doc]'); // 话题里不加会话标签
});

test('topic session: permission cards and progress go into the topic', async () => {
  await startSession('s2', transcript('s2', [userLine('写文档')]));
  const root = await openTopic('s2');
  await topicMsg(root, '开始');
  runs[0].ev.onToolUse?.('Read', { file_path: '/p/README.md' });
  void daemon.handlePermissionRequest({ sessionId: 's2', toolName: 'Bash', input: { command: 'rm -rf x' } });
  await tick();
  const cards = feishu.sent.filter(s => s.kind === 'card' && s.id !== root);
  expect(cards.length).toBeGreaterThanOrEqual(2);
  expect(cards.every(c => c.target === `thread:${root}`)).toBe(true);
});

test('topic session gets local progress pushes even when not current or watched', async () => {
  const tp = transcript('s2', [userLine('写文档')]);
  await startSession('s2', tp);
  const root = await openTopic('s2');
  fs.appendFileSync(tp, userLine('电脑上补一句') + '\n' + asstLine('好的') + '\n');
  daemon.handleTranscriptChange({ sessionId: 's2', transcriptPath: tp });
  daemon.handleHookEvent({ hook_event_name: 'Stop', session_id: 's2' });
  await tick();
  const push = lastOf('md')!;
  expect(push.target).toBe(`thread:${root}`);
  expect(str(push.content)).toContain('电脑上补一句');
});

test('「交还」inside a topic closes it; the topic no longer routes and the session is not released elsewhere', async () => {
  await startSession('s1', transcript('s1', [userLine('修 bug')]));
  await startSession('s2', transcript('s2', [userLine('写文档')]));
  await select('s1');
  const root = await openTopic('s2');
  await topicMsg(root, '交还');
  expect(reg.getSession('s2')?.topicRoot).toBeNull();
  expect(lastOf('md')!.target).toBe(`thread:${root}`); // 关闭回执发在话题里
  expect(str(lastOf('md')!.content)).toContain('话题已关闭');
  expect(reg.getMeta('current')).toBe('s1'); // 当前会话不受影响
});

test('clicking an open topic again moves it to the bottom; the old topic still routes to the session', async () => {
  await startSession('s1', transcript('s1', [userLine('修 bug')]));
  await startSession('s2', transcript('s2', [userLine('写文档')]));
  await select('s1');
  const oldRoot = await openTopic('s2');
  await click({ action: 'topic', sessionId: 's2', kind: 'recent', page: '0' }, 'om_list');
  await tick();
  const roots = feishu.sent.filter(s => s.kind === 'card' && s.target === 'ou_me' && str(s.content).includes('👇 点下面的回复进入话题，在话题里'));
  const newRoot = roots.pop()!.id!;
  expect(newRoot).not.toBe(oldRoot);
  expect(reg.getSession('s2')?.topicRoot).toBe(newRoot);
  expect(feishu.sent.some(s => s.target === `thread:${oldRoot}` && str(s.content).includes('移到最新位置'))).toBe(true);

  await topicMsg(oldRoot, '旧话题里说的'); // 旧话题回复仍然发给 s2
  expect(runs.map(r => [r.sessionId, r.prompt])).toEqual([['s2', '旧话题里说的']]);
  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  expect(lastOf('md')!.target).toBe(`thread:${newRoot}`); // 输出发到最新的话题

  await topicMsg(newRoot, '交还'); // 关闭后新旧话题都不再路由
  expect(reg.getSessionByTopic(oldRoot)).toBeUndefined();
  expect(reg.getSessionByTopic(newRoot)).toBeUndefined();
});

test('fork-follow moves the topic to the new branch', async () => {
  const tp = transcript('s2', [userLine('写文档', { uuid: 'u1' })]);
  await startSession('s2', tp);
  const root = await openTopic('s2');
  const forked = transcript('s2b', [userLine('写文档', { uuid: 'u1' }), asstLine('继续')]);
  await startSession('s2b', forked);
  await tick();
  expect(reg.getSession('s2b')?.topicRoot).toBe(root);
  expect(reg.getSession('s2')?.topicRoot).toBeNull();
});

test('recent list uses the last real conversation time, not the file mtime', async () => {
  const iso = (msAgo: number) => new Date(clock.t - msAgo).toISOString();
  // a：3 小时前聊过，但文件刚被写过（进程退出补写的非对话行）；b：10 分钟前聊过
  const a = transcript('a', [userLine('老会话', { timestamp: iso(3 * 3600_000) }), JSON.stringify({ type: 'cost-state', timestamp: iso(1000) })]);
  const b = transcript('b', [userLine('新会话', { timestamp: iso(10 * 60_000) })]);
  fs.utimesSync(a, new Date(clock.t / 1000 * 1000), new Date(clock.t));
  fs.utimesSync(b, new Date(clock.t - 10 * 60_000), new Date(clock.t - 10 * 60_000));
  await click({ action: 'list', page: '0' });
  const list = str(lastOf('update')!.content);
  expect(list.indexOf('新会话')).toBeLessThan(list.indexOf('老会话')); // 按对话时间排
  expect(list).toContain('3 小时前');
  expect(list).toContain('10 分钟前');
});

test('topic root card is titled with the session name and refreshed on restart', async () => {
  await startSession('s2', transcript('s2', [userLine('写文档', { cwd: '/p/doc' })]), '/p/doc');
  const root = await openTopic('s2');
  const card = feishu.sent.find(s => s.id === root)!;
  expect(card.content.header.title.content).toBe('写文档 · doc');
  daemon.recover();
  await tick();
  const upd = feishu.sent.filter(s => s.kind === 'update' && s.target === root).pop()!;
  expect(upd.content.header.title.content).toBe('写文档 · doc');
});

// ---- 图片 ----

test('images are downloaded and their paths are appended to the prompt', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '看下这个报错', messageId: 'om_img1', imageKeys: ['k1', 'k2'] });
  expect(feishu.downloads.map(d => d.imageKey)).toEqual(['k1', 'k2']);
  expect(runs.length).toBe(1);
  expect(runs[0].prompt).toContain('看下这个报错');
  expect(runs[0].prompt).toContain(path.join(dir, 'images', 'om_img1-1.png'));
  expect(runs[0].prompt).toContain('om_img1-2.png');
  expect(fs.existsSync(path.join(dir, 'images', 'om_img1-1.png'))).toBe(true);
});

test('image-only message is sent; a failed download tells the user and sends nothing', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '', messageId: 'om_img2', imageKeys: ['k1'] });
  expect(runs.length).toBe(1);
  expect(runs[0].prompt).toContain('om_img2-1.png');
  runs[0].handle.finish();
  await runs[0].handle.done;
  await tick();
  feishu.downloadFails = true;
  await daemon.handleIncomingMessage({ openId: 'ou_me', text: '再看这张', messageId: 'om_img3', imageKeys: ['k3'] });
  expect(runs.length).toBe(1);
  expect(str(lastOf('text')!.content)).toContain('图片下载失败');
});

test('a session started in a topic gets a short generated title on its topic card', async () => {
  daemon = makeDaemon({ titleFn: async t => (t.includes('WAF') ? '排查WAF拦截' : null) });
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-proj-'));
  await click({ action: 'newdir', dir: realDir });
  await tick();
  const root = feishu.sent.filter(s => s.kind === 'card' && str(s.content).includes('新会话 · ')).pop()!.id!;
  await topicMsg(root, 'https://rhino.example/log?x=1 帮我看下为什么被 WAF 拦截');
  await tick();
  const id = runs[0].sessionId;
  expect(reg.getSession(id)!.title).toBe('排查WAF拦截');
  const last = feishu.sent.filter(s => s.kind === 'update' && s.target === root).pop()!;
  expect(last.content.header.title.content).toBe(`排查WAF拦截 · ${path.basename(realDir)}`);
});

// ---- 配对：setup 时不填 open_id，在飞书里发配对码绑定 owner ----

test('unpaired daemon ignores messages until the pairing code arrives, then binds the sender', async () => {
  daemon = makeDaemon({ cfg: { ownerOpenId: '', pairingCode: '482913' } });
  await daemon.handleIncomingMessage({ openId: 'ou_x', text: '菜单', messageId: 'm1' });
  expect(feishu.sent.length).toBe(0);

  await daemon.handleIncomingMessage({ openId: 'ou_x', text: ' 482913 ', messageId: 'm2' });
  const ok = lastOf('card')!;
  expect(ok.target).toBe('ou_x');
  expect(str(ok.content)).toContain('配对成功');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  expect(saved.ownerOpenId).toBe('ou_x');
  expect(saved.pairingCode ?? '').toBe('');

  await daemon.handleIncomingMessage({ openId: 'ou_x', text: '菜单', messageId: 'm3' });
  expect(feishu.sent.filter(s => s.kind === 'card').length).toBe(2); // 配对成功卡 + 菜单
  const n = feishu.sent.length;
  await daemon.handleIncomingMessage({ openId: 'ou_other', text: '482913', messageId: 'm4' });
  expect(feishu.sent.length).toBe(n); // 配对码用过即失效，别人再发也不理
});

test('paired daemon never re-pairs even if a pairing code is left in config', async () => {
  daemon = makeDaemon({ cfg: { pairingCode: '111111' } });
  await daemon.handleIncomingMessage({ openId: 'ou_other', text: '111111', messageId: 'm1' });
  expect(feishu.sent.length).toBe(0);
});

// ---- 卡片被飞书拒收时不能静默丢消息 ----

test('when a markdown card is rejected, the output falls back to plain text and the reason is logged', async () => {
  const logs: string[] = [];
  daemon = makeDaemon({ log: s => logs.push(s) });
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  feishu.mdFails = true;
  await msg('/status');
  await tick();
  const t = lastOf('text')!;
  expect(str(t.content)).toContain('队列');
  expect(logs.some(l => l.includes('code=230099'))).toBe(true);
});

// ---- 回复里提到本机图片：上传并作为图片消息发到飞书 ----

test('image paths in a Claude reply are uploaded and sent as image messages after the text', async () => {
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('画张图');
  const png = path.join(dir, 'out.png'); fs.writeFileSync(png, 'png');
  const own = path.join(dir, 'images'); fs.mkdirSync(own, { recursive: true });
  const echoed = path.join(own, 'om_9-1.png'); fs.writeFileSync(echoed, 'png');
  runs[0].ev.onAssistantText(`生成好了：${png}
你发来的截图是 ${echoed}`);
  await new Promise(r => setTimeout(r, 450)); // 图片延迟 300ms 发出
  expect(feishu.uploads).toEqual([png]); // 用户自己发来的图片不回传
  const img = lastOf('image')!;
  expect(img.content).toEqual({ image_key: 'img_1' });
  expect(img.target).toBe('ou_me');
});

test('a failed image upload is reported without losing the text', async () => {
  const logs: string[] = [];
  daemon = makeDaemon({ log: s => logs.push(s) });
  await startSession('s1', transcriptWith('x'));
  await select('s1');
  await msg('画张图');
  const png = path.join(dir, 'out.png'); fs.writeFileSync(png, 'png');
  feishu.uploadImage = async () => { throw new Error('HTTP 400 code=234001 bad image'); };
  runs[0].ev.onAssistantText(`生成好了：${png}`);
  await new Promise(r => setTimeout(r, 450)); // 图片延迟 300ms 发出
  expect(str(lastOf('md')!.content)).toContain('生成好了');
  expect(feishu.dump()).toContain('图片发送失败');
  expect(logs.some(l => l.includes('code=234001'))).toBe(true);
});

test('images from a session that has a topic go into that topic, not the main chat', async () => {
  await startSession('s2', transcript('s2', [userLine('写文档', { cwd: '/p/doc' })]), '/p/doc');
  const root = await openTopic('s2');
  await topicMsg(root, '画张图');
  const png = path.join(dir, 'topic.png'); fs.writeFileSync(png, 'png');
  runs.at(-1)!.ev.onAssistantText(`图在这：${png}`);
  await new Promise(r => setTimeout(r, 450));
  const img = lastOf('image')!;
  expect(img.target).toBe(`thread:${root}`);
});

// ---- 话题内菜单 / 停止 ----

// s1 是当前会话，s2 在话题里；两个都在跑
async function twoRunning() {
  await startSession('s1', transcript('s1', [userLine('修 bug')]));
  await startSession('s2', transcript('s2', [userLine('写文档')]));
  await select('s1');
  const root = await openTopic('s2');
  await msg('跑测试');
  await topicMsg(root, '补文档');
  const run = (id: string) => runs.find(r => r.sessionId === id)!;
  const stops = { s1: vi.spyOn(run('s1').handle, 'stop'), s2: vi.spyOn(run('s2').handle, 'stop') };
  return { root, run, stops };
}

test('menu inside a topic is sent into the topic and shows only that session', async () => {
  const { root } = await twoRunning();
  await topicMsg(root, '菜单');
  const card = lastOf('card')!;
  expect(card.target).toBe(`thread:${root}`);
  const s = str(card.content);
  expect(s).toContain('写文档');
  expect(s).not.toContain('修 bug');
  expect(s).toContain('⏹ 停止');
  expect(s).toContain('刷新状态');
  expect(s).toContain('关闭话题');
  expect(s).not.toContain('最近会话');
  expect(s).not.toContain('立即投递'); // 没有排队
});

test('stop button in the topic menu stops the topic session, not the current one', async () => {
  const { root, stops } = await twoRunning();
  await topicMsg(root, '再补一段'); // 排队
  await click({ action: 'topic-stop', root });
  expect(stops.s2).toHaveBeenCalledTimes(1);
  expect(stops.s1).not.toHaveBeenCalled();
  const s = str(lastOf('update')!.content);
  expect(s).toContain('已请求终止');
  expect(s).toContain('1 条排队消息');
  expect(s).not.toContain('⏹ 停止');
});

test('「停止」 typed in a topic stops only that session', async () => {
  const { root, stops } = await twoRunning();
  await topicMsg(root, '停止');
  expect(stops.s2).toHaveBeenCalledTimes(1);
  expect(stops.s1).not.toHaveBeenCalled();
});

test('「停止」 in a topic without a session never stops the current session', async () => {
  const { stops } = await twoRunning();
  await topicMsg('om_unbound', '停止');
  expect(stops.s1).not.toHaveBeenCalled();
  expect(lastOf('text')!.target).toBe('thread:om_unbound');
  expect(str(lastOf('text')!.content)).toContain('没有绑定会话');
});

test('topic menu offers deliver-now for queued messages of an idle session', async () => {
  await startSession('s2', transcript('s2', [userLine('写文档')]));
  const root = await openTopic('s2');
  reg.enqueue('s2', '排队的话', clock.t);
  await click({ action: 'topic-menu', root });
  const s = str(lastOf('update')!.content);
  expect(s).toContain('立即投递');
  expect(s).toContain('排队 1 条');
  expect(s).not.toContain('⏹ 停止'); // 没在跑
  await click({ action: 'topic-now', root });
  expect(runs.map(r => r.prompt)).toEqual(['排队的话']);
  expect(str(lastOf('update')!.content)).toContain('已投递');
});

test('close button in the topic menu unbinds the topic; later clicks on old cards say so', async () => {
  const { root, stops } = await twoRunning();
  await click({ action: 'topic-close', root });
  expect(reg.getSession('s2')?.topicRoot).toBeNull();
  expect(reg.getMeta('current')).toBe('s1');
  expect(str(lastOf('update')!.content)).toContain('话题已关闭');
  await click({ action: 'topic-stop', root });
  expect(stops.s1).not.toHaveBeenCalled();
  expect(str(lastOf('update')!.content)).toContain('话题已关闭');
});

test('menu in a new-session topic before its first message answers in the topic', async () => {
  reg.setMeta('newTopic:om_new', '/p/app');
  await topicMsg('om_new', '菜单');
  expect(lastOf('card')!.target).toBe('thread:om_new');
  expect(str(lastOf('card')!.content)).toContain('第一条消息');
});

test('main menu stop is bound to the session shown on the card', async () => {
  const { stops } = await twoRunning();
  await msg('菜单');
  expect(str(lastOf('card')!.content)).toContain('"action":"stop","sessionId":"s1"');
  await select('s2'); // 之后切走了
  await click({ action: 'stop', sessionId: 's1' });
  expect(stops.s1).toHaveBeenCalledTimes(1);
  expect(stops.s2).not.toHaveBeenCalled();
  expect(str(lastOf('update')!.content)).toContain('修 bug'); // 写明停的是哪个
});

test('stopping while an approval card is pending expires it, so the next message is not swallowed', async () => {
  const { root, run } = await twoRunning();
  const decision = daemon.handlePermissionRequest({ sessionId: 's2', toolName: 'Bash', input: { command: 'rm x' } });
  await tick();
  await topicMsg(root, '停止');
  expect((await decision).behavior).toBe('deny');
  expect(feishu.sent.some(s => s.kind === 'update' && str(s.content).includes('已停止'))).toBe(true);
  await topicMsg(root, '换个方案');
  run('s2').handle.finish();
  await run('s2').handle.done;
  await tick();
  expect(runs.at(-1)!.prompt).toBe('换个方案');
});

// ---- 手机网页 ----

test('web-origin turn streams nothing to Feishu; a reminder is sent only when the page is not in the foreground', async () => {
  await startSession('s1', transcriptWith('修复登录 bug'), '/p/app');
  const events: any[] = [];
  daemon.subscribe(e => events.push(e));
  daemon.setPageVisible(true);
  expect(await daemon.webSend('s1', '继续')).toEqual({ status: 'started' });
  expect(runs[0].prompt).toBe('继续');
  runs[0].ev.onAssistantText('正在处理');
  runs[0].ev.onToolUse!('Bash', { command: 'ls' });
  runs[0].handle.finish();
  await tick();
  expect(feishu.sent.length).toBe(0);
  expect(events.some(e => e.type === 'session' && e.sessionId === 's1')).toBe(true);

  daemon.setPageVisible(false);
  await daemon.webSend('s1', '再来一次');
  runs[1].handle.finish();
  await tick();
  expect(feishu.dump()).toContain('网页发起的轮次已完成');
  expect(feishu.dump()).toContain('完成了');
});

test('a turn that merges Feishu and web messages is treated as Feishu-origin', async () => {
  await startSession('s1', transcriptWith('x'), '/p/app');
  await select('s1');
  await msg('第一条');
  expect(await daemon.webSend('s1', '网页排队')).toEqual({ status: 'queued', reason: 'busy' });
  await msg('飞书排队');
  runs[0].handle.finish();
  await tick();
  expect(runs[1].prompt).toBe('网页排队\n\n飞书排队');
  runs[1].ev.onAssistantText('混合轮次的输出');
  await tick();
  expect(feishu.dump()).toContain('混合轮次的输出');
});

test('web new session leaves the Feishu current session alone and validates the directory', async () => {
  await startSession('s1', transcriptWith('x'), '/p/app');
  await select('s1');
  const proj = path.join(fs.realpathSync(dir), 'proj'); // macOS 的临时目录本身就在软链接下面
  fs.mkdirSync(proj);
  await tick();
  const before = feishu.sent.length;
  const { sessionId } = await daemon.webNewSession(proj, '新任务');
  expect(runs[0]).toMatchObject({ sessionId, isNew: true, projectDir: proj, prompt: '新任务' });
  expect(reg.getMeta('current')).toBe('s1');
  expect(feishu.sent.length).toBe(before);
  await expect(daemon.webNewSession('relative/x', 'a')).rejects.toThrow('绝对路径');
  await expect(daemon.webNewSession(path.join(dir, 'nope'), 'a')).rejects.toThrow('不存在');
  await expect(daemon.webSend('nope', 'a')).rejects.toThrow();
});

test('transcript changes emit one debounced activity event, for any session', async () => {
  const tp = transcript('s9', [userLine('x')]);
  await startSession('s9', tp);
  const events: any[] = [];
  daemon.subscribe(e => events.push(e));
  daemon.handleTranscriptChange({ sessionId: 's9', transcriptPath: tp });
  daemon.handleTranscriptChange({ sessionId: 's9', transcriptPath: tp });
  await tick(400);
  expect(events.filter(e => e.type === 'activity' && e.sessionId === 's9').length).toBe(1);
});

test('a turn interrupted by a daemon restart leaves a notice the page can fetch until the next turn', async () => {
  await startSession('s1', transcriptWith('x'), '/p/app');
  await startSession('s2', transcript('s2', [userLine('二')]), '/p/app');
  reg.updateSession('s1', { state: 'bridge-running' }); // 上一个进程留下的状态
  daemon = makeDaemon();
  daemon.recover();
  await tick();
  const notice = '⚠️ daemon 重启，上一轮已中断，可重发消息';
  expect(daemon.interruptedNotice('s1')).toBe(notice);
  expect(daemon.interruptedNotice('s2')).toBeNull();
  expect(str(lastOf('md')!.content)).toContain(notice);
  await daemon.webSend('s1', '重发');
  expect(runs.length).toBe(1);
  expect(daemon.interruptedNotice('s1')).toBeNull();
});

test('web queue notice for a full concurrency limit does not mention /now; Feishu keeps the hint', async () => {
  daemon = makeDaemon({ cfg: { maxConcurrent: 1 } });
  await startSession('s1', transcriptWith('x'), '/p/app');
  await startSession('s2', transcript('s2', [userLine('二')]), '/p/app');
  const events: any[] = [];
  daemon.subscribe(e => events.push(e));
  await daemon.webSend('s1', '占住并发');
  expect(await daemon.webSend('s2', '网页排队')).toEqual({ status: 'queued', reason: 'concurrency' });
  expect(events.filter(e => e.type === 'notice').map(e => e.text)).toEqual(['⏳ 已排队（并发已满或会话刚有活动），空闲后自动投递']);
  await select('s2');
  await msg('飞书排队');
  expect(str(lastOf('md')!.content)).toContain('⏳ 已排队（并发已满或会话刚有活动），空闲后自动投递；/now 可强制投递');
});

test('web queue notice for a locally active session does not mention /now; Feishu keeps the hint', async () => {
  daemon = makeDaemon({ cfg: { queueWhenActive: true } });
  await startSession('s1', transcriptWith('x'), '/p/app');
  reg.updateSession('s1', { pid: null }); // 无 pid + 60s 内有写入 => 本地活跃
  const events: any[] = [];
  daemon.subscribe(e => events.push(e));
  expect(await daemon.webSend('s1', '网页排队')).toEqual({ status: 'queued', reason: 'desktop-busy' });
  expect(events.filter(e => e.type === 'notice').map(e => e.text)).toEqual(['🖥️ 会话正在电脑上活跃，已排队，空闲后自动投递']);
  await select('s1');
  await msg('飞书排队');
  expect(str(lastOf('md')!.content)).toContain('🖥️ 会话正在电脑上活跃，已排队（发送 /now 强制投递）');
});

test('web-origin permission while the page is visible: the Feishu card waits; answering on the web cancels it', async () => {
  daemon = makeDaemon({ permissionCardDelayMs: 40 });
  await startSession('s1', transcriptWith('x'), '/p/app');
  daemon.setPageVisible(true);
  await daemon.webSend('s1', '删掉临时文件');
  const events: any[] = [];
  daemon.subscribe(e => events.push(e));
  const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'rm -rf tmp' } });
  await tick();
  expect(feishu.sent.filter(s => s.kind === 'card').length).toBe(0);
  const view = daemon.pendingOf('s1')!;
  expect(view).toMatchObject({ kind: 'permission', toolName: 'Bash', preview: 'rm -rf tmp' });
  expect(daemon.webAnswer(view.requestId, { decision: 'allow' })).toBe(true);
  expect(await pending).toEqual({ behavior: 'allow' });
  await tick(80);
  expect(feishu.sent.filter(s => s.kind === 'card').length).toBe(0); // 已处理，不再补发
  expect(daemon.pendingOf('s1')).toBeNull();
  expect(daemon.webAnswer(view.requestId, { decision: 'allow' })).toBe(false);
  expect(events).toContainEqual({ type: 'permission', sessionId: 's1', requestId: view.requestId, state: 'pending' });
  expect(events).toContainEqual({ type: 'permission', sessionId: 's1', requestId: view.requestId, state: 'resolved' });
});

test('an unanswered web-origin permission falls back to a Feishu card after the delay', async () => {
  daemon = makeDaemon({ permissionCardDelayMs: 40 });
  await startSession('s1', transcriptWith('x'), '/p/app');
  daemon.setPageVisible(true);
  await daemon.webSend('s1', '删掉临时文件');
  void daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'rm -rf tmp' } });
  await tick();
  expect(feishu.sent.filter(s => s.kind === 'card').length).toBe(0);
  await tick(80);
  expect(str(lastOf('card')!.content)).toContain('权限审批');
});

test('Feishu-origin permission is carded immediately; answering a choice on the web flips that card', async () => {
  await startSession('s1', transcriptWith('x'), '/p/app');
  await select('s1');
  await msg('帮我选个方案');
  daemon.setPageVisible(true); // 页面在前台也一样：是否延迟只看这一轮是不是网页发起的
  const pending = daemon.handlePermissionRequest({
    sessionId: 's1', toolName: 'AskUserQuestion',
    input: { questions: [{ question: '用哪个方案？', options: [{ label: '方案 A', description: '快' }, { label: '方案 B' }] }] },
  });
  await tick();
  const card = lastOf('card')!;
  expect(str(card.content)).toContain('需要你选择');
  const view = daemon.pendingOf('s1')!;
  expect(view).toMatchObject({ kind: 'choice', preview: '用哪个方案？', question: '用哪个方案？', options: [{ label: '方案 A', description: '快' }, { label: '方案 B' }] });
  expect(daemon.webAnswer(view.requestId, { choice: '方案 B' })).toBe(true);
  expect((await pending).message).toContain('方案 B');
  await tick();
  const update = feishu.sent.find(s => s.kind === 'update' && s.target === card.id)!;
  expect(str(update.content)).toContain('已选择：方案 B');
});

test('a web answer given while the card is still being sent is applied to the card once it arrives', async () => {
  await startSession('s1', transcriptWith('x'), '/p/app');
  await select('s1');
  let arrive!: () => void;
  const sendCard = feishu.sendCard.bind(feishu);
  feishu.sendCard = async (to, card) => {
    await new Promise<void>(r => { arrive = r; });
    return sendCard(to, card);
  };
  const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'ls' } });
  await tick();
  expect(daemon.webAnswer(daemon.pendingOf('s1')!.requestId, { decision: 'allow' })).toBe(true);
  expect(await pending).toEqual({ behavior: 'allow' });
  arrive();
  await tick();
  const card = lastOf('card')!;
  const updates = feishu.sent.filter(s => s.kind === 'update' && s.target === card.id);
  expect(updates.length).toBe(1);
  expect(str(updates[0].content)).toContain('已允许（手机网页）');
});

test('a run that ends on its own expires its pending request: no late card, nothing left to answer', async () => {
  daemon = makeDaemon({ permissionCardDelayMs: 40 });
  await startSession('s1', transcriptWith('x'), '/p/app');
  daemon.setPageVisible(true);
  await daemon.webSend('s1', '删掉临时文件');
  const pending = daemon.handlePermissionRequest({ sessionId: 's1', toolName: 'Bash', input: { command: 'rm -rf tmp' } });
  await tick();
  runs[runs.length - 1].handle.finish(false);
  await tick(80);
  expect(feishu.sent.filter(s => s.kind === 'card').length).toBe(0);
  expect(daemon.pendingOf('s1')).toBeNull();
  expect((await pending).behavior).toBe('deny');
});

test('a typed reply to AskUserQuestion without options is still a direct answer, not a refusal', async () => {
  await startSession('s1', transcriptWith('x'), '/p/app');
  await select('s1');
  const pending = daemon.handlePermissionRequest({
    sessionId: 's1', toolName: 'AskUserQuestion', input: { questions: [{ question: '叫什么名字？' }] },
  });
  await tick();
  expect(daemon.pendingOf('s1')!.kind).toBe('permission'); // 网页按通用审批展示
  await msg('叫 bridge');
  expect((await pending).message).toContain('直接回复：「叫 bridge」');
});

test('sessions archived in the desktop app are left out of the recent lists, but still show while running', async () => {
  daemon.stop();
  daemon = makeDaemon({ desktop: { ...noopDesktopOps, archivedSessionIds: () => new Set(['old1', 'old2']) } });
  const keep = transcript('keep1', [userLine('还在用的', { cwd: '/w/alpha' }), asstLine('好')], '-w-alpha');
  const old1 = transcript('old1', [userLine('归档了的', { cwd: '/w/alpha' }), asstLine('好')], '-w-alpha');
  const old2 = transcript('old2', [userLine('归档了但正在跑', { cwd: '/w/alpha' }), asstLine('好')], '-w-alpha');
  await startSession('keep1', keep, '/w/alpha');
  await startSession('old1', old1, '/w/alpha');
  await startSession('old2', old2, '/w/alpha');

  // 飞书的最近会话
  await click({ action: 'list', page: '0' });
  const card = str(lastOf('update')!.content);
  expect(card).toContain('还在用的');
  expect(card).not.toContain('归档了的');
  expect(card).not.toContain('归档了但正在跑');

  // 网页：最近里没有；正在跑的不藏
  await daemon.webSend('old2', '继续');
  const g = daemon.webListSessions();
  expect(g.running.map(s => s.id)).toEqual(['old2']);
  expect(g.recent.map(s => s.id)).toEqual(['keep1']);
  expect(daemon.webListProjects()).toEqual([{ dir: '/w/alpha', name: 'alpha', sessions: 2, running: 1, pending: 0 }]);
  // 知道 id 的话仍然能打开（比如飞书提醒里的直达链接）
  expect(daemon.webGetSession('old1')).toMatchObject({ id: 'old1', title: '归档了的' });
});

test('a session archived on the web leaves the recent lists, is listed under archived, and comes back when restored or messaged', async () => {
  const a = transcript('a1', [userLine('任务A', { cwd: '/w/alpha' }), asstLine('A 完成')], '-w-alpha');
  const b = transcript('b1', [userLine('任务B', { cwd: '/w/alpha' }), asstLine('B 完成')], '-w-alpha');
  transcript('c1', [userLine('任务C', { cwd: '/w/alpha' }), asstLine('C 完成')], '-w-alpha'); // bridge 还没接触过的会话
  await startSession('a1', a, '/w/alpha');
  await startSession('b1', b, '/w/alpha');
  const events: any[] = [];
  daemon.subscribe(ev => events.push(ev));

  expect(daemon.webArchive('a1', true)).toBe(true);
  expect(daemon.webArchive('c1', true)).toBe(true);
  expect(daemon.webArchive('nope', true)).toBe(false);
  expect(events).toContainEqual({ type: 'session', sessionId: 'a1' }); // 别的设备上的列表也跟着变
  let g = daemon.webListSessions();
  expect(g.recent.map(s => s.id)).toEqual(['b1']);
  expect(g.archived).toBe(2);
  expect(daemon.webListArchived().map(s => s.id).sort()).toEqual(['a1', 'c1']);
  expect(daemon.webGetSession('a1')).toMatchObject({ archived: true, title: '任务A' }); // 知道地址照样能打开
  expect(daemon.webGetSession('b1')).toMatchObject({ archived: false });
  // 飞书的最近会话是同一份
  await click({ action: 'list', page: '0' });
  expect(str(lastOf('update')!.content)).not.toContain('任务A');

  expect(daemon.webArchive('c1', false)).toBe(true);
  g = daemon.webListSessions();
  expect(g.recent.map(s => s.id).sort()).toEqual(['b1', 'c1']);
  expect(g.archived).toBe(1);

  // 给归档了的会话发消息：自己回来，跑完也留在「最近」
  await daemon.webSend('a1', '继续');
  g = daemon.webListSessions();
  expect(g.running.map(s => s.id)).toEqual(['a1']);
  expect(g.archived).toBe(0);
  expect(daemon.webGetSession('a1')).toMatchObject({ archived: false });
});

test('web session list: one group per session by priority; the project filter only narrows pinned and recent', async () => {
  const a = transcript('a1', [userLine('任务A', { cwd: '/w/alpha' }), asstLine('A 完成')], '-w-alpha');
  const b = transcript('b1', [userLine('任务B', { cwd: '/w/beta' }), asstLine('B 完成')], '-w-beta');
  const c = transcript('c1', [userLine('任务C', { cwd: '/w/beta' }), asstLine('C 完成')], '-w-beta');
  await startSession('a1', a, '/w/alpha');
  await startSession('b1', b, '/w/beta');
  await startSession('c1', c, '/w/beta');
  await daemon.webSend('a1', '继续'); // a1 运行中（网页驱动）
  void daemon.handlePermissionRequest({ sessionId: 'b1', toolName: 'Bash', input: { command: 'ls' } });
  await tick();

  const filtered = daemon.webListSessions('/w/alpha');
  expect(filtered.attention.map(s => s.id)).toEqual(['b1']); // 不受筛选影响
  expect(filtered.attention[0]).toMatchObject({ status: 'pending', pending: { kind: 'permission', preview: 'ls' } });
  expect(filtered.running.map(s => s.id)).toEqual(['a1']);
  expect(filtered.running[0]).toMatchObject({ status: 'running', driver: 'web', project: 'alpha', projectDir: '/w/alpha', title: '任务A' });
  expect(filtered.recent).toEqual([]); // c1 属于 beta 被筛掉；a1 已在「运行中」

  const all = daemon.webListSessions();
  expect(all.recent.map(s => s.id)).toEqual(['c1']);
  expect(all.recent[0]).toMatchObject({ status: 'idle', driver: null, preview: 'C 完成', queued: 0, pending: null });
  expect(daemon.webListProjects()).toEqual(expect.arrayContaining([
    { dir: '/w/alpha', name: 'alpha', sessions: 1, running: 1, pending: 0 },
    { dir: '/w/beta', name: 'beta', sessions: 2, running: 0, pending: 1 },
  ]));
});

test('web history returns transcript items plus queued messages; unknown sessions are not found', async () => {
  const tp = transcript('s1', [userLine('修复登录 bug'), asstLine('改了 auth.ts')]);
  await startSession('s1', tp, '/p/app');
  await daemon.webSend('s1', '第一条'); // 开始运行
  await daemon.webSend('s1', '第二条'); // 排队
  const h = daemon.webHistory('s1', {});
  expect(h.items.map(i => i.kind)).toEqual(['user', 'assistant']);
  expect(h.queued).toEqual(['第二条']);
  expect(h.session).toMatchObject({ id: 's1', status: 'running', queued: 1 });
  expect(daemon.webHistory('s1', { after: h.endCursor }).items).toEqual([]);
  expect(() => daemon.webHistory('nope', {})).toThrow();
  expect(daemon.webGetSession('nope')).toBeNull();
});

test('web history lists the local images a reply mentions, and only those can be fetched', async () => {
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  const shown = path.join(out, 'chart.png'), other = path.join(out, 'other.png'), notImage = path.join(out, 'notes.txt');
  for (const f of [shown, other, notImage]) fs.writeFileSync(f, 'data');
  const tp = transcript('s1', [userLine('画个图'), asstLine(`图片做好了：${shown}`), asstLine('没有图片的回复')]);
  await startSession('s1', tp, '/p/app');

  // 还没拉过历史也能取：依据是转录里出现过这个路径
  expect(daemon.webImage('s1', shown)).toBe(shown);

  const items = daemon.webHistory('s1', {}).items;
  expect(items[1]).toMatchObject({ kind: 'assistant', images: [shown] });
  expect(items[2]).not.toHaveProperty('images');
  expect(daemon.webImage('s1', shown)).toBe(shown);

  expect(() => daemon.webImage('s1', other)).toThrow();     // 存在，但这个会话没提到过
  expect(() => daemon.webImage('s1', notImage)).toThrow();  // 不是图片
  expect(() => daemon.webImage('s1', tp)).toThrow();        // 转录文件本身
  expect(() => daemon.webImage('s1', 'chart.png')).toThrow();
  expect(() => daemon.webImage('nope', shown)).toThrow();
  expect(daemon.webBackend().image('s1', shown)).toBe(shown);
});

test('an image sent from the web page is saved under the bridge dir and shown back only to the session that mentions it', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const b = daemon.webBackend();
  const sent = b.saveUpload(png), unsent = b.saveUpload(png);
  expect(path.dirname(sent)).toBe(path.join(dir, 'images'));
  expect(fs.readFileSync(sent).equals(png)).toBe(true);
  expect(() => b.saveUpload(Buffer.from('<script>alert(1)</script>'))).toThrow(BadRequestError);

  const note = `看这张图\n\n[我在手机网页上发了 1 张图片，请用 Read 工具查看]\n- ${sent}`;
  await startSession('s1', transcript('s1', [userLine(note), asstLine('看到了')]), '/p/app');
  await startSession('s2', transcript('s2', [userLine('别的会话'), asstLine('好')]), '/p/app');
  expect(daemon.webImage('s1', sent)).toBe(sent);
  expect(daemon.webHistory('s1', {}).items[1]).not.toHaveProperty('images'); // 回复里不重复带用户自己发的图
  expect(() => daemon.webImage('s2', sent)).toThrow();   // 别的会话看不到
  expect(() => daemon.webImage('s1', unsent)).toThrow(); // 传了但没发进这个会话
});

test('web history carries the restart notice when a session is opened, not on every page', async () => {
  const tp = transcript('s1', [userLine('a'), asstLine('b')]);
  await startSession('s1', tp, '/p/app');
  expect(daemon.webHistory('s1', {}).notices).toEqual([]);
  reg.updateSession('s1', { state: 'bridge-running' });
  await daemon.recover();
  const h = daemon.webHistory('s1', {});
  expect(h.notices).toEqual(['⚠️ daemon 重启，上一轮已中断，可重发消息']);
  expect(daemon.webHistory('s1', { after: h.endCursor }).notices).toEqual([]);
  // 页面留着这个会话的内容、重新打开时只拉增量，这时也要带上提示
  expect(daemon.webHistory('s1', { after: h.endCursor, notices: true }).notices).toEqual(h.notices);
  expect(daemon.webHistory('s1', { before: h.endCursor, notices: true }).notices).toEqual([]);
});

test('a new device login is announced in Feishu; webBackend exposes the web operations', async () => {
  daemon.onDeviceLogin('Mozilla/5.0 (iPhone)');
  await tick();
  expect(feishu.dump()).toContain('新设备已登录');
  const b = daemon.webBackend();
  expect(b.listSessions().recent).toEqual([]);
  expect(b.stop('nope')).toContain('没有');
});

test('「网页」 replies with a one-time login card; without publicUrl it explains how to set it up', async () => {
  await msg('网页');
  expect(feishu.dump()).toContain('publicUrl');
  daemon = makeDaemon({ cfg: { publicUrl: 'https://b.example.com' }, loginLink: () => 'https://b.example.com/#/login?t=abc' });
  await msg('/web');
  expect(str(lastOf('card')!.content)).toContain('https://b.example.com/#/login?t=abc');
  // 卡片之后单独发一条只有网址的消息，长按就能整条复制到系统浏览器
  const tail = feishu.sent.slice(-2);
  expect(tail.map(s => s.kind)).toEqual(['card', 'text']);
  expect(tail[1].content).toBe('https://b.example.com/#/login?t=abc');
  expect(runs.length).toBe(0); // 不会被当成发给会话的消息
});

test('a web session started through a symlinked directory behaves like one started with the real path', async () => {
  const real = path.join(fs.realpathSync(dir), 'Real');
  const link = path.join(dir, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const { sessionId } = await daemon.webNewSession(link, '新任务');
  expect(runs[0].projectDir).toBe(real);
  // claude 按解析后的 cwd 给转录目录起名
  const tp = path.join(transcriptDirFor(path.join(dir, 'projects'), real), `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(tp), { recursive: true });
  fs.writeFileSync(tp, [userLine('新任务', { cwd: real }), asstLine('好的')].join('\n') + '\n');
  expect(daemon.webHistory(sessionId, {}).items.map(i => i.kind)).toEqual(['user', 'assistant']);
  runs[0].handle.finish();
  await tick();
  // 页面按用户输入的软链接路径筛选，也要能看到这个会话
  for (const project of [link, real]) expect(daemon.webListSessions(project).recent.map(s => s.id)).toEqual([sessionId]);

  fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'broken'));
  await expect(daemon.webNewSession(path.join(dir, 'broken'), 'a')).rejects.toThrow('不存在');
});

test('a failed web-origin turn sends the reminder with the direct link when the page is not in the foreground', async () => {
  daemon = makeDaemon({ cfg: { publicUrl: 'https://b.example.com/' } });
  await startSession('s1', transcriptWith('x'), '/p/app');
  await daemon.webSend('s1', '继续');
  runs[0].ev.onError('claude 退出码 1\nboom: no such model');
  await tick();
  expect(feishu.sent.map(s => s.kind)).toEqual(['md']); // 只有提醒，没有错误卡片
  const md = str(lastOf('md')!.content);
  expect(md).toContain('网页发起的轮次未完成');
  expect(md).toContain('claude 退出码 1 boom: no such model');
  expect(md).toContain('https://b.example.com/#/s/s1');

  daemon.setPageVisible(true);
  runs[0].ev.onError('又错了');
  await tick();
  expect(feishu.sent.length).toBe(1); // 页面在前台已经看到了
});

test('a failed Feishu-origin turn still sends the error card', async () => {
  await startSession('s1', transcriptWith('x'), '/p/app');
  await select('s1');
  await msg('继续');
  runs[0].ev.onError('claude 退出码 1\nboom');
  await tick();
  expect(str(lastOf('card')!.content)).toContain('轮次失败');
});

test('a typed answer tells the agent where it came from', async () => {
  await startSession('s1', transcriptWith('x'), '/p/app');
  await select('s1');
  const choice = { questions: [{ question: '用哪个？', options: [{ label: 'A' }] }] };
  const ask = async (toolName: string, input: unknown, answer: () => Promise<unknown>) => {
    const p = daemon.handlePermissionRequest({ sessionId: 's1', toolName, input });
    await tick();
    await answer();
    return (await p).message!;
  };
  for (const [tool, input] of [['AskUserQuestion', choice], ['Bash', { command: 'ls' }]] as const) {
    const web = await ask(tool, input, () => daemon.webSend('s1', '都不要'));
    expect(web).toContain('在手机网页上');
    expect(web).not.toContain('飞书');
    expect(await ask(tool, input, () => msg('都不要'))).toContain('在飞书上');
  }
});

test('「网页」 says so when the web service is down or publicUrl is malformed, and sends no link', async () => {
  daemon = makeDaemon({ cfg: { publicUrl: 'https://b.example.com' }, loginLink: () => ({ error: '手机网页服务没有运行：端口被占用' }) });
  await msg('网页');
  expect(str(lastOf('text')!.content)).toContain('手机网页服务没有运行：端口被占用');
  daemon = makeDaemon({ cfg: { publicUrl: 'b.example.com' }, loginLink: () => 'b.example.com/#/login?t=abc' });
  await msg('网页');
  expect(str(lastOf('text')!.content)).toContain('publicUrl 配置有误');
  expect(str(lastOf('text')!.content)).toContain('b.example.com');
  expect(feishu.sent.some(s => s.kind === 'card')).toBe(false);
  // 提醒里的直达链接同理：地址无效就不带
  await startSession('s1', transcriptWith('x'), '/p/app');
  await daemon.webSend('s1', '继续');
  runs[0].handle.finish();
  await tick();
  expect(str(lastOf('md')!.content)).toContain('网页发起的轮次已完成');
  expect(str(lastOf('md')!.content)).not.toContain('#/s/');
});

test('the web list caches pinned sessions briefly; the Feishu pinned list always reads them fresh', async () => {
  let pinned = ['a1']; let reads = 0;
  daemon = makeDaemon({ desktop: { ...noopDesktopOps, pinnedSessionIds: () => { reads++; return pinned; } } });
  transcript('a1', [userLine('任务A', { cwd: '/w/alpha' }), asstLine('A')], '-w-alpha');
  transcript('b1', [userLine('任务B', { cwd: '/w/beta' }), asstLine('B')], '-w-beta');
  const webPinned = () => daemon.webListSessions().pinned.map(s => s.id);
  expect(webPinned()).toEqual(['a1']);
  pinned = ['b1'];
  clock.t += 29_000;
  expect(webPinned()).toEqual(['a1']);
  expect(reads).toBe(1);
  await click({ action: 'pinned' });
  expect(str(lastOf('update')!.content)).toContain('任务B');
  clock.t += 2_000;
  expect(webPinned()).toEqual(['b1']);
});
