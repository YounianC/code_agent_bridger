import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classify, lastUserEntrypoint, prepareForHeadless, realDesktopOps, suppressRespawn, type DesktopOps,
} from '../src/desktop.js';

const desk = (pid: number, status = 'idle') => ({ pid, sessionId: 's', status, entrypoint: 'claude-desktop' });

test('classify: no procs => clear', () => {
  expect(classify([])).toEqual({ kind: 'clear' });
});

test('classify: idle desktop procs => kill', () => {
  expect(classify([desk(1), desk(2)])).toEqual({ kind: 'kill', pids: [1, 2] });
});

test('classify: busy desktop => desktop-busy, never killed', () => {
  expect(classify([desk(1, 'busy')])).toEqual({ kind: 'desktop-busy' });
});

test('classify: terminal session present => terminal (left to old logic)', () => {
  expect(classify([{ pid: 1, sessionId: 's', status: 'idle', entrypoint: 'cli' }])).toEqual({ kind: 'terminal' });
});

function fakeOps(procs: ReturnType<typeof desk>[]): DesktopOps & { killed: number[] } {
  const alive = new Set(procs.map(p => p.pid));
  const killed: number[] = [];
  return {
    killed,
    findProcs: () => procs.filter(p => alive.has(p.pid)),
    allProcs: () => procs.filter(p => alive.has(p.pid)),
    kill: pid => { killed.push(pid); alive.delete(pid); return true; },
    isAlive: pid => alive.has(pid),
    desktopTitle: () => 'T', lastUserEntrypoint: () => null,
    desktopIndex: () => new Map(), pinnedSessionIds: () => [], archivedSessionIds: () => new Set(),
  };
}

test('prepareForHeadless kills idle desktop procs and waits for exit', async () => {
  const ops = fakeOps([desk(7)]);
  expect(await prepareForHeadless('s', ops, 200)).toEqual({ kind: 'killed', pids: [7] });
  expect(ops.killed).toEqual([7]);
});

test('prepareForHeadless leaves busy desktop alone', async () => {
  const ops = fakeOps([desk(7, 'busy')]);
  expect(await prepareForHeadless('s', ops, 200)).toEqual({ kind: 'desktop-busy' });
  expect(ops.killed).toEqual([]);
});

test('suppressRespawn kills only idle desktop procs', () => {
  expect(suppressRespawn('s', fakeOps([desk(3)]))).toEqual([3]);
  expect(suppressRespawn('s', fakeOps([desk(3, 'busy')]))).toEqual([]);
});

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-desk-')); }

test('realDesktopOps.findProcs maps sessions/<pid>.json and skips dead pids', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: 'abc', status: 'idle', entrypoint: 'claude-desktop' }));
  fs.writeFileSync(path.join(dir, '999999.json'),
    JSON.stringify({ pid: 999999, sessionId: 'abc', status: 'idle', entrypoint: 'claude-desktop' }));
  fs.writeFileSync(path.join(dir, '1.json'), JSON.stringify({ pid: 1, sessionId: 'other' }));
  const ops = realDesktopOps({ sessionsDir: dir, desktopSessionsDir: dir });
  expect(ops.findProcs('abc')).toEqual([{ pid: process.pid, sessionId: 'abc', status: 'idle', entrypoint: 'claude-desktop' }]);
});

test('findProcs with an empty session id matches nothing, not every live process', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: 'abc', status: 'idle', entrypoint: 'claude-desktop' }));
  const ops = realDesktopOps({ sessionsDir: dir, desktopSessionsDir: dir });
  expect(ops.findProcs('')).toEqual([]);
  expect(ops.allProcs().length).toBe(1);
});

test('realDesktopOps.kill refuses non-claude processes (pid reuse guard)', () => {
  const ops = realDesktopOps({ sessionsDir: tmp() });
  expect(ops.kill(process.pid)).toBe(false); // 测试进程是 node，不是 claude
});

test('realDesktopOps.desktopTitle finds desktop record by cliSessionId', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'acc', 'org'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'acc', 'org', 'local_x.json'), JSON.stringify({ cliSessionId: 'abc', title: '暗号测试' }));
  const ops = realDesktopOps({ sessionsDir: tmp(), desktopSessionsDir: dir });
  expect(ops.desktopTitle('abc')).toBe('暗号测试');
  expect(ops.desktopTitle('nope')).toBeNull();
});

test('realDesktopOps.pinnedSessionIds follows sidebar pinnedOrder, skipping archived', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'acc', 'org'), { recursive: true });
  const rec = (id: string, cli: string, extra = {}) =>
    fs.writeFileSync(path.join(dir, 'acc', 'org', `local_${id}.json`), JSON.stringify({ cliSessionId: cli, title: `T${id}`, ...extra }));
  rec('a', 'cli-a', { isStarred: true }); rec('b', 'cli-b', { isStarred: true }); rec('c', 'cli-c', { isStarred: true, isArchived: true });
  const cfg = path.join(tmp(), 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ preferences: { epitaxyPrefs: { 'dframe-local-slice': { pinnedOrder: ['code:local_b', 'code:local_c', 'code:local_a'] } } } }));
  const ops = realDesktopOps({ sessionsDir: tmp(), desktopSessionsDir: dir, desktopConfig: cfg });
  expect(ops.pinnedSessionIds()).toEqual(['cli-b', 'cli-a']);
  expect(ops.desktopIndex().get('cli-a')).toBe('Ta');
  expect(ops.desktopIndex().has('cli-c')).toBe(false);
});

// 桌面端取消置顶只是关掉会话记录上的星标，排序列表里的条目不会清掉
test('realDesktopOps.pinnedSessionIds only counts starred sessions; pinnedOrder just sorts them', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'acc', 'org'), { recursive: true });
  const rec = (id: string, extra = {}) =>
    fs.writeFileSync(path.join(dir, 'acc', 'org', `local_${id}.json`), JSON.stringify({ cliSessionId: `cli-${id}`, title: `T${id}`, ...extra }));
  rec('a', { isStarred: true });
  rec('b', { isStarred: false }); // 取消置顶了，但还留在排序列表里
  rec('c');                       // 从来没置顶过的旧记录，没有这个字段
  rec('d', { isStarred: true });
  rec('e', { isStarred: true });  // 置顶了，但排序列表里没有它
  const cfg = path.join(tmp(), 'cfg.json');
  fs.writeFileSync(cfg, JSON.stringify({ preferences: { epitaxyPrefs: { 'dframe-local-slice': { pinnedOrder: ['code:local_d', 'code:local_b', 'code:local_c', 'code:local_a'] } } } }));
  const ops = realDesktopOps({ sessionsDir: tmp(), desktopSessionsDir: dir, desktopConfig: cfg });
  expect(ops.pinnedSessionIds()).toEqual(['cli-d', 'cli-a', 'cli-e']);
  // 配置文件读不到：星标的照样算置顶，只是没有顺序可依
  const noCfg = realDesktopOps({ sessionsDir: tmp(), desktopSessionsDir: dir, desktopConfig: path.join(tmp(), 'missing.json') });
  expect(noCfg.pinnedSessionIds().sort()).toEqual(['cli-a', 'cli-d', 'cli-e']);
});

test('realDesktopOps.archivedSessionIds lists sessions archived in the desktop app', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'acc', 'org'), { recursive: true });
  const rec = (id: string, cli: string, extra = {}) =>
    fs.writeFileSync(path.join(dir, 'acc', 'org', `local_${id}.json`), JSON.stringify({ cliSessionId: cli, title: `T${id}`, ...extra }));
  rec('a', 'cli-a');
  rec('b', 'cli-b', { isArchived: true });
  rec('c', 'cli-c', { isArchived: false });
  // 同一个会话有两条记录、只归档了其中一条：桌面上还看得到它，不算已归档
  rec('d1', 'cli-d', { isArchived: true }); rec('d2', 'cli-d');
  const ops = realDesktopOps({ sessionsDir: tmp(), desktopSessionsDir: dir });
  expect([...ops.archivedSessionIds()]).toEqual(['cli-b']);
  expect(realDesktopOps({ sessionsDir: tmp(), desktopSessionsDir: path.join(tmp(), 'missing') }).archivedSessionIds().size).toBe(0);
});

test('lastUserEntrypoint skips tool results and meta entries', () => {
  const p = path.join(tmp(), 't.jsonl');
  const lines = [
    { type: 'user', entrypoint: 'claude-desktop', message: { content: '你好' } },
    { type: 'assistant', entrypoint: 'claude-desktop', message: { content: [] } },
    { type: 'user', entrypoint: 'sdk-cli', message: { content: [{ type: 'tool_result' }] } },
    { type: 'user', entrypoint: 'sdk-cli', isMeta: true, message: { content: 'meta' } },
  ];
  fs.writeFileSync(p, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  expect(lastUserEntrypoint(p)).toBe('claude-desktop');
  fs.appendFileSync(p, JSON.stringify({ type: 'user', entrypoint: 'sdk-cli', message: { content: '飞书来的' } }) + '\n');
  expect(lastUserEntrypoint(p)).toBe('sdk-cli');
  expect(lastUserEntrypoint('/nonexistent')).toBeNull();
});

test('allProcs lists every live claude process in one scan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-procs-'));
  fs.writeFileSync(path.join(dir, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: 'sa', status: 'busy', entrypoint: 'claude-desktop' }));
  fs.writeFileSync(path.join(dir, '999999.json'), JSON.stringify({ pid: 999999, sessionId: 'sb', status: 'idle' }));
  const ops = realDesktopOps({ sessionsDir: dir, desktopSessionsDir: path.join(dir, 'none'), desktopConfig: path.join(dir, 'none.json') });
  expect(ops.allProcs()).toEqual([{ pid: process.pid, sessionId: 'sa', status: 'busy', entrypoint: 'claude-desktop' }]);
  expect(ops.findProcs('sa').length).toBe(1);
  expect(ops.findProcs('sb')).toEqual([]); // 进程已不在
});
