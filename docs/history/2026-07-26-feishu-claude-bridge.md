> **已过时（历史存档）**：本文是 V1 初版方案，其中的自动线程模式、推送档位等设计已移除，现行行为以仓库根目录 README 为准。

# 飞书 × Claude Code 桥接 V1 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 本地 daemon 把 Claude Code 会话桥接到飞书：进度/决策推送到会话线程，飞书消息通过 `claude --resume -p` 无头续跑驱动会话。

**Architecture:** 单进程 Node/TS daemon。双事件源（fsevents 转录监听兜底 + hooks 增强）驱动会话状态机（local-active/idle/bridge-running/archived）；飞书长连接收消息与卡片回调；Runner 以 headless resume 执行飞书消息，权限请求经 `--permission-prompt-tool` MCP 工具变成飞书审批卡片。

**Tech Stack:** TypeScript 5（strict）、Node ≥ 20、better-sqlite3、chokidar、@larksuiteoapi/node-sdk（长连接 WSClient）、@modelcontextprotocol/sdk、vitest。

**Spec:** `docs/superpowers/specs/2026-07-26-feishu-claude-bridge-design.md`（本计划的需求来源，冲突时以 spec 为准）

## Global Constraints

- 个人工具单用户：只处理 config 中 `ownerOpenId` 发来的飞书事件，其余一律忽略。
- daemon HTTP 仅绑定 `127.0.0.1`，默认端口 `8747`。
- 推送档位 quiet / normal / verbose，默认 `normal`；长回复截断 `2000` 字并标注"（已截断）"。
- 每会话最多 1 个 headless 进程；全局并发上限默认 `2`。
- 轮次硬超时默认 `30` 分钟；权限卡片等待超时 `30` 分钟默认拒绝；**等待权限审批期间轮次超时计时暂停**。
- 临门检查：转录 mtime 最近 `5` 秒无写入，且记录 PID 已死或从未有 PID。
- 未知 PID 会话的闲置判定阈值：转录 `10` 分钟无写入。
- `7` 天无活动 → archived。
- 转录坏行跳过并记日志；飞书发送失败指数退避重试 `3` 次。
- 配置文件 `~/.bridge/config.json` 权限 `600`。
- 状态徽标：🟢 local-active / 🌙 idle / ⚙️ bridge-running / ⚪ archived。
- 所有代码 TS strict 模式，ESM（`"type": "module"`），测试框架 vitest。
- 测试中所有路径使用 `fs.mkdtempSync(path.join(os.tmpdir(), ...))` 临时目录，不碰真实 `~/.claude`。

---

### Task 1: 项目脚手架

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `src/types.ts`
- Test: `tests/smoke.test.ts`

**Interfaces:**
- Produces: `src/types.ts` 导出的共享类型，后续所有任务使用（签名见下）。

- [ ] **Step 1: 初始化 package**

```bash
npm init -y
npm i better-sqlite3 chokidar @larksuiteoapi/node-sdk @modelcontextprotocol/sdk
npm i -D typescript vitest tsx @types/node @types/better-sqlite3
```

- [ ] **Step 2: 写配置文件**

`package.json` 关键字段（合并进 npm init 的结果）：

```json
{
  "name": "code-agent-bridger",
  "type": "module",
  "bin": { "bridge": "dist/cli.js" },
  "scripts": {
    "build": "tsc",
    "test": "vitest run",
    "dev": "tsx src/cli.ts"
  }
}
```

`tsconfig.json`：

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "outDir": "dist",
    "rootDir": "src",
    "declaration": false,
    "skipLibCheck": true
  },
  "include": ["src"]
}
```

`vitest.config.ts`：

```ts
import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['tests/**/*.test.ts'] } });
```

`.gitignore`：

```
node_modules/
dist/
*.db
```

- [ ] **Step 3: 写共享类型 `src/types.ts`**

```ts
export type SessionState = 'local-active' | 'idle' | 'bridge-running' | 'archived';
export type Tier = 'quiet' | 'normal' | 'verbose';

export interface SessionRow {
  sessionId: string;
  projectDir: string;
  transcriptPath: string;
  rootMessageId: string | null;
  threadId: string | null;
  state: SessionState;
  tier: Tier;
  lastActivityAt: number; // epoch ms
  pid: number | null;     // hook 上报的 claude 进程 PID
  readOffset: number;     // 转录已读字节偏移
  title: string | null;
}

export interface HookEvent {
  hook_event_name: 'SessionStart' | 'Stop' | 'Notification' | 'SessionEnd';
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  ppid?: number;    // hook.js 注入：hook 进程父 PID = claude 进程
  message?: string; // Notification 文案
}

export interface TranscriptTurn {
  type: 'user' | 'assistant';
  text: string;
}

export interface PermissionDecision {
  behavior: 'allow' | 'deny';
  message?: string;
  updatedInput?: Record<string, unknown>;
}
```

- [ ] **Step 4: 写冒烟测试 `tests/smoke.test.ts` 并运行**

```ts
import { expect, test } from 'vitest';
test('toolchain works', () => { expect(1 + 1).toBe(2); });
```

Run: `npm test`
Expected: PASS（1 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "chore: TypeScript 项目脚手架与共享类型"
```

---

### Task 2: 配置模块 config.ts

**Files:**
- Create: `src/config.ts`
- Test: `tests/config.test.ts`

**Interfaces:**
- Produces: `interface BridgeConfig { appId: string; appSecret: string; ownerOpenId: string; port: number; maxConcurrent: number; defaultTier: Tier; projectsDir: string; claudeBin: string; bridgeDir: string }`；`loadConfig(bridgeDir?: string): BridgeConfig`（文件不存在时抛 `Error('config not found, run: bridge setup')`）；`saveConfig(cfg: Partial<BridgeConfig>, bridgeDir: string): void`（写文件后 chmod 600）；`defaultsFor(bridgeDir: string): Omit<BridgeConfig,'appId'|'appSecret'|'ownerOpenId'>`。

- [ ] **Step 1: 写失败测试 `tests/config.test.ts`**

```ts
import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig } from '../src/config.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-')); }

test('save then load roundtrip, defaults filled', () => {
  const dir = tmpDir();
  saveConfig({ appId: 'a', appSecret: 's', ownerOpenId: 'ou_x' }, dir);
  const cfg = loadConfig(dir);
  expect(cfg.appId).toBe('a');
  expect(cfg.ownerOpenId).toBe('ou_x');
  expect(cfg.port).toBe(8747);
  expect(cfg.maxConcurrent).toBe(2);
  expect(cfg.defaultTier).toBe('normal');
  expect(cfg.claudeBin).toBe('claude');
});

test('config file has 600 permission', () => {
  const dir = tmpDir();
  saveConfig({ appId: 'a', appSecret: 's', ownerOpenId: 'ou_x' }, dir);
  const mode = fs.statSync(path.join(dir, 'config.json')).mode & 0o777;
  expect(mode).toBe(0o600);
});

test('load without file throws helpful error', () => {
  expect(() => loadConfig(tmpDir())).toThrow(/bridge setup/);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/config.test.ts`
Expected: FAIL（Cannot find module '../src/config.js'）

- [ ] **Step 3: 实现 `src/config.ts`**

```ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tier } from './types.js';

export interface BridgeConfig {
  appId: string; appSecret: string; ownerOpenId: string;
  port: number; maxConcurrent: number; defaultTier: Tier;
  projectsDir: string; claudeBin: string; bridgeDir: string;
}

export function defaultsFor(bridgeDir: string) {
  return {
    port: 8747, maxConcurrent: 2, defaultTier: 'normal' as Tier,
    projectsDir: path.join(os.homedir(), '.claude', 'projects'),
    claudeBin: 'claude', bridgeDir,
  };
}

const file = (dir: string) => path.join(dir, 'config.json');

export function loadConfig(bridgeDir = path.join(os.homedir(), '.bridge')): BridgeConfig {
  if (!fs.existsSync(file(bridgeDir))) throw new Error('config not found, run: bridge setup');
  const raw = JSON.parse(fs.readFileSync(file(bridgeDir), 'utf8'));
  return { ...defaultsFor(bridgeDir), ...raw };
}

export function saveConfig(cfg: Partial<BridgeConfig>, bridgeDir: string): void {
  fs.mkdirSync(bridgeDir, { recursive: true });
  const existing = fs.existsSync(file(bridgeDir))
    ? JSON.parse(fs.readFileSync(file(bridgeDir), 'utf8')) : {};
  fs.writeFileSync(file(bridgeDir), JSON.stringify({ ...existing, ...cfg }, null, 2));
  fs.chmodSync(file(bridgeDir), 0o600);
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/config.test.ts`
Expected: PASS（3 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: 配置模块（~/.bridge/config.json，600 权限）"
```

---

### Task 3: 会话注册表与队列 db.ts

**Files:**
- Create: `src/db.ts`
- Test: `tests/db.test.ts`

**Interfaces:**
- Consumes: `SessionRow`, `SessionState`, `Tier`（Task 1）。
- Produces: `class Registry`：`constructor(dbPath: string)`；`upsertSession(p: { sessionId: string; projectDir: string; transcriptPath: string; tier?: Tier; now: number }): SessionRow`（已存在则返回现有行不覆盖）；`getSession(sessionId: string): SessionRow | undefined`；`getByThread(id: string): SessionRow | undefined`（匹配 rootMessageId 或 threadId）；`updateSession(sessionId: string, patch: Partial<SessionRow>): void`；`listSessions(states?: SessionState[]): SessionRow[]`；`enqueue(sessionId: string, text: string, now: number): void`；`dequeueAllMerged(sessionId: string): string | null`（FIFO 按时间序以 `\n\n` 合并并清空队列）；`queueLength(sessionId: string): number`；`close(): void`。

- [ ] **Step 1: 写失败测试 `tests/db.test.ts`**

```ts
import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';

function reg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-db-'));
  return new Registry(path.join(dir, 'test.db'));
}

test('upsert creates with defaults, second upsert keeps state', () => {
  const r = reg();
  const row = r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t.jsonl', now: 100 });
  expect(row.state).toBe('local-active');
  expect(row.tier).toBe('normal');
  expect(row.readOffset).toBe(0);
  r.updateSession('s1', { state: 'idle', rootMessageId: 'om_1', threadId: 'th_1' });
  const again = r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t.jsonl', now: 200 });
  expect(again.state).toBe('idle');
  expect(r.getByThread('om_1')?.sessionId).toBe('s1');
  expect(r.getByThread('th_1')?.sessionId).toBe('s1');
});

test('queue merges FIFO and clears', () => {
  const r = reg();
  r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t', now: 1 });
  r.enqueue('s1', '先跑测试', 1);
  r.enqueue('s1', '然后提交', 2);
  expect(r.queueLength('s1')).toBe(2);
  expect(r.dequeueAllMerged('s1')).toBe('先跑测试\n\n然后提交');
  expect(r.queueLength('s1')).toBe(0);
  expect(r.dequeueAllMerged('s1')).toBeNull();
});

test('listSessions filters by state', () => {
  const r = reg();
  r.upsertSession({ sessionId: 'a', projectDir: '/p', transcriptPath: '/t', now: 1 });
  r.upsertSession({ sessionId: 'b', projectDir: '/p', transcriptPath: '/t', now: 1 });
  r.updateSession('b', { state: 'archived' });
  expect(r.listSessions(['local-active']).map(s => s.sessionId)).toEqual(['a']);
  expect(r.listSessions().length).toBe(2);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/db.test.ts`
Expected: FAIL（Cannot find module '../src/db.js'）

- [ ] **Step 3: 实现 `src/db.ts`**

```ts
import Database from 'better-sqlite3';
import type { SessionRow, SessionState, Tier } from './types.js';

const toRow = (r: any): SessionRow => ({
  sessionId: r.session_id, projectDir: r.project_dir, transcriptPath: r.transcript_path,
  rootMessageId: r.root_message_id, threadId: r.thread_id, state: r.state as SessionState,
  tier: r.tier as Tier, lastActivityAt: r.last_activity_at, pid: r.pid,
  readOffset: r.read_offset, title: r.title,
});

const COLS: Record<keyof SessionRow, string> = {
  sessionId: 'session_id', projectDir: 'project_dir', transcriptPath: 'transcript_path',
  rootMessageId: 'root_message_id', threadId: 'thread_id', state: 'state', tier: 'tier',
  lastActivityAt: 'last_activity_at', pid: 'pid', readOffset: 'read_offset', title: 'title',
};

export class Registry {
  private db: Database.Database;
  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY, project_dir TEXT NOT NULL, transcript_path TEXT NOT NULL,
        root_message_id TEXT, thread_id TEXT, state TEXT NOT NULL DEFAULT 'local-active',
        tier TEXT NOT NULL DEFAULT 'normal', last_activity_at INTEGER NOT NULL,
        pid INTEGER, read_offset INTEGER NOT NULL DEFAULT 0, title TEXT);
      CREATE TABLE IF NOT EXISTS queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        text TEXT NOT NULL, created_at INTEGER NOT NULL);
    `);
  }

  upsertSession(p: { sessionId: string; projectDir: string; transcriptPath: string; tier?: Tier; now: number }): SessionRow {
    const existing = this.getSession(p.sessionId);
    if (existing) return existing;
    this.db.prepare(`INSERT INTO sessions (session_id, project_dir, transcript_path, tier, last_activity_at)
      VALUES (?, ?, ?, ?, ?)`).run(p.sessionId, p.projectDir, p.transcriptPath, p.tier ?? 'normal', p.now);
    return this.getSession(p.sessionId)!;
  }

  getSession(id: string): SessionRow | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id);
    return r ? toRow(r) : undefined;
  }

  getByThread(id: string): SessionRow | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE root_message_id = ? OR thread_id = ?').get(id, id);
    return r ? toRow(r) : undefined;
  }

  updateSession(id: string, patch: Partial<SessionRow>): void {
    const keys = Object.keys(patch) as (keyof SessionRow)[];
    if (!keys.length) return;
    const sets = keys.map(k => `${COLS[k]} = ?`).join(', ');
    this.db.prepare(`UPDATE sessions SET ${sets} WHERE session_id = ?`)
      .run(...keys.map(k => patch[k] as any), id);
  }

  listSessions(states?: SessionState[]): SessionRow[] {
    const rows = states?.length
      ? this.db.prepare(`SELECT * FROM sessions WHERE state IN (${states.map(() => '?').join(',')})`).all(...states)
      : this.db.prepare('SELECT * FROM sessions').all();
    return rows.map(toRow);
  }

  enqueue(id: string, text: string, now: number): void {
    this.db.prepare('INSERT INTO queue (session_id, text, created_at) VALUES (?, ?, ?)').run(id, text, now);
  }

  dequeueAllMerged(id: string): string | null {
    const rows = this.db.prepare('SELECT * FROM queue WHERE session_id = ? ORDER BY id').all(id) as any[];
    if (!rows.length) return null;
    this.db.prepare('DELETE FROM queue WHERE session_id = ?').run(id);
    return rows.map(r => r.text).join('\n\n');
  }

  queueLength(id: string): number {
    return (this.db.prepare('SELECT COUNT(*) c FROM queue WHERE session_id = ?').get(id) as any).c;
  }

  close(): void { this.db.close(); }
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/db.test.ts`
Expected: PASS（3 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: SQLite 会话注册表与消息队列"
```

---

### Task 4: 转录增量解析 transcript.ts

**Files:**
- Create: `src/transcript.ts`
- Test: `tests/transcript.test.ts`

**Interfaces:**
- Consumes: `TranscriptTurn`（Task 1）。
- Produces: `parseLines(text: string): { turns: TranscriptTurn[]; badLines: number }`；`readIncremental(filePath: string, fromOffset: number): { turns: TranscriptTurn[]; newOffset: number; badLines: number }`（按字节偏移增量读取，只消费完整行——最后不带换行的半行不消费）。

- [ ] **Step 1: 写失败测试 `tests/transcript.test.ts`**

```ts
import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseLines, readIncremental } from '../src/transcript.js';

const userLine = JSON.stringify({ type: 'user', message: { role: 'user', content: '帮我修 bug' } });
const userArrLine = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '数组形式' }] } });
const asstLine = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [
  { type: 'text', text: '好的，' }, { type: 'tool_use', name: 'Bash', input: {} }, { type: 'text', text: '我看看。' }] } });
const metaLine = JSON.stringify({ type: 'summary', summary: 'x' });

test('parses user/assistant turns, skips meta and bad lines', () => {
  const { turns, badLines } = parseLines([userLine, asstLine, metaLine, '{oops', userArrLine].join('\n') + '\n');
  expect(turns).toEqual([
    { type: 'user', text: '帮我修 bug' },
    { type: 'assistant', text: '好的，我看看。' },
    { type: 'user', text: '数组形式' },
  ]);
  expect(badLines).toBe(1);
});

test('readIncremental consumes only complete lines and advances offset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-tr-'));
  const f = path.join(dir, 't.jsonl');
  fs.writeFileSync(f, userLine + '\n' + asstLine.slice(0, 10)); // 半行
  const r1 = readIncremental(f, 0);
  expect(r1.turns).toEqual([{ type: 'user', text: '帮我修 bug' }]);
  fs.appendFileSync(f, asstLine.slice(10) + '\n');
  const r2 = readIncremental(f, r1.newOffset);
  expect(r2.turns).toEqual([{ type: 'assistant', text: '好的，我看看。' }]);
  expect(readIncremental(f, r2.newOffset).turns).toEqual([]);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/transcript.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/transcript.ts`**

```ts
import fs from 'node:fs';
import type { TranscriptTurn } from './types.js';

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('');
  }
  return '';
}

export function parseLines(text: string): { turns: TranscriptTurn[]; badLines: number } {
  const turns: TranscriptTurn[] = [];
  let badLines = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let j: any;
    try { j = JSON.parse(line); } catch { badLines++; continue; }
    if ((j.type === 'user' || j.type === 'assistant') && j.message) {
      const t = textOf(j.message.content);
      if (t) turns.push({ type: j.type, text: t });
    }
  }
  return { turns, badLines };
}

export function readIncremental(filePath: string, fromOffset: number) {
  const stat = fs.statSync(filePath);
  if (stat.size <= fromOffset) return { turns: [], newOffset: fromOffset, badLines: 0 };
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(stat.size - fromOffset);
  fs.readSync(fd, buf, 0, buf.length, fromOffset);
  fs.closeSync(fd);
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) return { turns: [], newOffset: fromOffset, badLines: 0 };
  const complete = buf.subarray(0, lastNl + 1).toString('utf8');
  const { turns, badLines } = parseLines(complete);
  return { turns, newOffset: fromOffset + lastNl + 1, badLines };
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/transcript.test.ts`
Expected: PASS（2 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: 转录 JSONL 增量解析（坏行容错，半行不消费）"
```

---

### Task 5: 状态机 state.ts

**Files:**
- Create: `src/state.ts`
- Test: `tests/state.test.ts`

**Interfaces:**
- Consumes: `SessionRow`, `SessionState`（Task 1）。
- Produces: 常量 `IDLE_AFTER_UNKNOWN_PID_MS = 600_000`、`FINAL_CHECK_QUIET_MS = 5_000`、`ARCHIVE_AFTER_MS = 604_800_000`；`interface Probes { isPidAlive(pid: number): boolean; transcriptMtimeMs(p: string): number | null }`；`effectiveState(row: SessionRow, now: number, probes: Probes): SessionState`；`type DeliveryDecision = 'deliver' | 'queue-local-active' | 'queue-busy' | 'reject-archived'`；`decideDelivery(row, now, probes): DeliveryDecision`；`finalCheck(row, now, probes): boolean`；`livePidProbe: Probes`（真实实现：`kill(pid, 0)` + `fs.statSync`）。

- [ ] **Step 1: 写失败测试 `tests/state.test.ts`**

```ts
import { expect, test } from 'vitest';
import type { SessionRow } from '../src/types.js';
import { decideDelivery, effectiveState, finalCheck, IDLE_AFTER_UNKNOWN_PID_MS } from '../src/state.js';

const base: SessionRow = {
  sessionId: 's', projectDir: '/p', transcriptPath: '/t.jsonl', rootMessageId: null,
  threadId: null, state: 'local-active', tier: 'normal', lastActivityAt: 0,
  pid: null, readOffset: 0, title: null,
};
const probes = (alive: boolean, mtime: number | null) => ({
  isPidAlive: () => alive, transcriptMtimeMs: () => mtime,
});

test('pid alive => local-active => queue', () => {
  const row = { ...base, pid: 42 };
  expect(effectiveState(row, 1000, probes(true, 500))).toBe('local-active');
  expect(decideDelivery(row, 1000, probes(true, 500))).toBe('queue-local-active');
});

test('pid dead => idle => deliver', () => {
  const row = { ...base, pid: 42 };
  expect(effectiveState(row, 1000, probes(false, 500))).toBe('idle');
  expect(decideDelivery(row, 1000, probes(false, 500))).toBe('deliver');
});

test('unknown pid: recent transcript write => local-active, 10min quiet => idle', () => {
  const now = IDLE_AFTER_UNKNOWN_PID_MS + 1000;
  expect(effectiveState(base, now, probes(false, now - 1000))).toBe('local-active');
  expect(effectiveState(base, now, probes(false, 500))).toBe('idle');
});

test('bridge-running => queue-busy; archived => reject', () => {
  expect(decideDelivery({ ...base, state: 'bridge-running' }, 0, probes(false, null))).toBe('queue-busy');
  expect(decideDelivery({ ...base, state: 'archived' }, 0, probes(false, null))).toBe('reject-archived');
});

test('finalCheck: needs 5s mtime quiet and dead-or-unknown pid', () => {
  expect(finalCheck({ ...base, pid: 42 }, 10_000, probes(true, 0))).toBe(false);
  expect(finalCheck(base, 10_000, probes(false, 8000))).toBe(false);  // 2s 前还在写
  expect(finalCheck(base, 10_000, probes(false, 4000))).toBe(true);   // 6s 静默
  expect(finalCheck(base, 10_000, probes(false, null))).toBe(true);   // 文件消失视为静默
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/state.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/state.ts`**

```ts
import fs from 'node:fs';
import type { SessionRow, SessionState } from './types.js';

export const IDLE_AFTER_UNKNOWN_PID_MS = 600_000;
export const FINAL_CHECK_QUIET_MS = 5_000;
export const ARCHIVE_AFTER_MS = 604_800_000;

export interface Probes {
  isPidAlive(pid: number): boolean;
  transcriptMtimeMs(p: string): number | null;
}

export const livePidProbe: Probes = {
  isPidAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } },
  transcriptMtimeMs(p) { try { return fs.statSync(p).mtimeMs; } catch { return null; } },
};

export function effectiveState(row: SessionRow, now: number, probes: Probes): SessionState {
  if (row.state === 'archived' || row.state === 'bridge-running') return row.state;
  if (row.pid != null) return probes.isPidAlive(row.pid) ? 'local-active' : 'idle';
  const m = probes.transcriptMtimeMs(row.transcriptPath) ?? row.lastActivityAt;
  return now - m >= IDLE_AFTER_UNKNOWN_PID_MS ? 'idle' : 'local-active';
}

export type DeliveryDecision = 'deliver' | 'queue-local-active' | 'queue-busy' | 'reject-archived';

export function decideDelivery(row: SessionRow, now: number, probes: Probes): DeliveryDecision {
  const s = effectiveState(row, now, probes);
  if (s === 'archived') return 'reject-archived';
  if (s === 'bridge-running') return 'queue-busy';
  if (s === 'local-active') return 'queue-local-active';
  return 'deliver';
}

export function finalCheck(row: SessionRow, now: number, probes: Probes): boolean {
  if (row.pid != null && probes.isPidAlive(row.pid)) return false;
  const m = probes.transcriptMtimeMs(row.transcriptPath);
  return m == null || now - m >= FINAL_CHECK_QUIET_MS;
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/state.test.ts`
Expected: PASS（5 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: 会话状态机与投递决策（含临门检查）"
```

---

### Task 6: 飞书卡片构造 feishu/cards.ts

**Files:**
- Create: `src/feishu/cards.ts`
- Test: `tests/cards.test.ts`

**Interfaces:**
- Consumes: `SessionState`, `Tier`（Task 1）。
- Produces: `stateBadge(s: SessionState): string`（🟢/🌙/⚙️/⚪）；`truncate(text: string, max?: number): string`（默认 2000，超长截断加 `\n（已截断）`）；`rootCard(p: { title: string; projectName: string; state: SessionState; tier: Tier; sessionId: string }): object`（含三个档位按钮，button value 为 `{ action: 'tier', tier, sessionId }`）；`decisionCard(p: { requestId: string; toolName: string; inputPreview: string; sessionId: string }): object`（按钮 value `{ action: 'permission', requestId, decision: 'allow' | 'deny' | 'deny-explain' }`）；`errorCard(p: { summary: string; stderrTail: string }): object`。

- [ ] **Step 1: 写失败测试 `tests/cards.test.ts`**

```ts
import { expect, test } from 'vitest';
import { decisionCard, rootCard, stateBadge, truncate } from '../src/feishu/cards.js';

test('stateBadge maps all states', () => {
  expect(stateBadge('local-active')).toBe('🟢');
  expect(stateBadge('idle')).toBe('🌙');
  expect(stateBadge('bridge-running')).toBe('⚙️');
  expect(stateBadge('archived')).toBe('⚪');
});

test('truncate at 2000 chars with marker', () => {
  expect(truncate('短文本')).toBe('短文本');
  const long = 'x'.repeat(2500);
  const out = truncate(long);
  expect(out.length).toBeLessThanOrEqual(2000 + 10);
  expect(out.endsWith('（已截断）')).toBe(true);
});

test('rootCard contains badge, title and tier buttons', () => {
  const card = JSON.stringify(rootCard({
    title: '修复登录 bug', projectName: 'my-app', state: 'idle', tier: 'normal', sessionId: 's1',
  }));
  expect(card).toContain('🌙');
  expect(card).toContain('修复登录 bug');
  expect(card).toContain('my-app');
  expect(card).toContain('"tier":"verbose"');
});

test('decisionCard carries requestId in button values', () => {
  const card = JSON.stringify(decisionCard({
    requestId: 'r1', toolName: 'Bash', inputPreview: 'rm -rf node_modules', sessionId: 's1',
  }));
  expect(card).toContain('rm -rf node_modules');
  expect(card).toContain('"requestId":"r1"');
  expect(card).toContain('"decision":"allow"');
  expect(card).toContain('"decision":"deny"');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/cards.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/feishu/cards.ts`**

```ts
import type { SessionState, Tier } from '../types.js';

const BADGES: Record<SessionState, string> = {
  'local-active': '🟢', idle: '🌙', 'bridge-running': '⚙️', archived: '⚪',
};
const STATE_TEXT: Record<SessionState, string> = {
  'local-active': '本地活跃', idle: '闲置可续跑', 'bridge-running': '飞书驱动中', archived: '已归档',
};

export function stateBadge(s: SessionState): string { return BADGES[s]; }

export function truncate(text: string, max = 2000): string {
  return text.length <= max ? text : text.slice(0, max - 6) + '\n（已截断）';
}

const btn = (label: string, value: object, type = 'default') => ({
  tag: 'button', text: { tag: 'plain_text', content: label }, type, value,
});

export function rootCard(p: { title: string; projectName: string; state: SessionState; tier: Tier; sessionId: string }): object {
  return {
    config: { update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `${stateBadge(p.state)} [${p.projectName}] ${truncate(p.title, 60)}` },
      template: p.state === 'bridge-running' ? 'orange' : p.state === 'archived' ? 'grey' : 'blue',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `状态：${stateBadge(p.state)} ${STATE_TEXT[p.state]}\n档位：**${p.tier}**` } },
      { tag: 'action', actions: (['quiet', 'normal', 'verbose'] as Tier[]).map(t =>
        btn(t === p.tier ? `● ${t}` : t, { action: 'tier', tier: t, sessionId: p.sessionId })) },
    ],
  };
}

export function decisionCard(p: { requestId: string; toolName: string; inputPreview: string; sessionId: string }): object {
  const v = (decision: string) => ({ action: 'permission', requestId: p.requestId, decision });
  return {
    header: { title: { tag: 'plain_text', content: '🔐 权限审批' }, template: 'red' },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `**${p.toolName}**\n\`\`\`\n${truncate(p.inputPreview, 500)}\n\`\`\`` } },
      { tag: 'action', actions: [
        btn('✅ 允许', v('allow'), 'primary'),
        btn('⛔ 拒绝', v('deny'), 'danger'),
        btn('✏️ 拒绝并说明', v('deny-explain')),
      ] },
    ],
  };
}

export function errorCard(p: { summary: string; stderrTail: string }): object {
  return {
    header: { title: { tag: 'plain_text', content: '❌ 轮次失败' }, template: 'red' },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: `${p.summary}\n\`\`\`\n${truncate(p.stderrTail, 800)}\n\`\`\`` } }],
  };
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/cards.test.ts`
Expected: PASS（4 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: 飞书卡片构造（根卡片/决策卡片/错误卡片）"
```

---

### Task 7: 线程命令解析 feishu/commands.ts

**Files:**
- Create: `src/feishu/commands.ts`
- Test: `tests/commands.test.ts`

**Interfaces:**
- Consumes: `Tier`（Task 1）。
- Produces: `type Command = { kind: 'tier'; tier: Tier } | { kind: 'status' } | { kind: 'stop' } | { kind: 'now' } | { kind: 'text'; text: string }`；`parseIncoming(raw: string): Command`（trim 后以 `/` 开头且匹配已知命令则解析，未知 `/xxx` 与普通文字均为 `text`）。

- [ ] **Step 1: 写失败测试 `tests/commands.test.ts`**

```ts
import { expect, test } from 'vitest';
import { parseIncoming } from '../src/feishu/commands.js';

test('parses tier and control commands', () => {
  expect(parseIncoming('/quiet')).toEqual({ kind: 'tier', tier: 'quiet' });
  expect(parseIncoming(' /verbose ')).toEqual({ kind: 'tier', tier: 'verbose' });
  expect(parseIncoming('/status')).toEqual({ kind: 'status' });
  expect(parseIncoming('/stop')).toEqual({ kind: 'stop' });
  expect(parseIncoming('/now')).toEqual({ kind: 'now' });
});

test('plain text and unknown slash fall through to text', () => {
  expect(parseIncoming('继续，把测试跑通')).toEqual({ kind: 'text', text: '继续，把测试跑通' });
  expect(parseIncoming('/unknown foo')).toEqual({ kind: 'text', text: '/unknown foo' });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/commands.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/feishu/commands.ts`**

```ts
import type { Tier } from '../types.js';

export type Command =
  | { kind: 'tier'; tier: Tier } | { kind: 'status' } | { kind: 'stop' }
  | { kind: 'now' } | { kind: 'text'; text: string };

export function parseIncoming(raw: string): Command {
  const t = raw.trim();
  if (t === '/quiet' || t === '/normal' || t === '/verbose') return { kind: 'tier', tier: t.slice(1) as Tier };
  if (t === '/status') return { kind: 'status' };
  if (t === '/stop') return { kind: 'stop' };
  if (t === '/now') return { kind: 'now' };
  return { kind: 'text', text: t };
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/commands.test.ts`
Expected: PASS（2 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: 线程内命令解析"
```

---

### Task 8: 飞书端口抽象与 Fake 实现 feishu/port.ts

**Files:**
- Create: `src/feishu/port.ts`, `tests/helpers/fake-feishu.ts`
- Test: `tests/fake-feishu.test.ts`

**Interfaces:**
- Produces（port.ts）:

```ts
export interface IncomingMessage { openId: string; text: string; messageId: string; rootId?: string; threadId?: string }
export interface CardAction { openId: string; messageId: string; value: Record<string, string> }
export interface FeishuPort {
  start(): Promise<void>;
  sendRootCard(openId: string, card: object): Promise<{ messageId: string }>;
  updateCard(messageId: string, card: object): Promise<void>;
  replyText(rootMessageId: string, text: string): Promise<{ messageId: string }>;
  replyCard(rootMessageId: string, card: object): Promise<{ messageId: string }>;
  onMessage(h: (m: IncomingMessage) => void): void;
  onCardAction(h: (a: CardAction) => void): void;
}
```

- Produces（fake-feishu.ts，供 Task 12 集成测试用）: `class FakeFeishu implements FeishuPort`，额外暴露 `sent: Array<{ kind: 'root' | 'update' | 'replyText' | 'replyCard'; target: string; content: object | string }>`、`emitMessage(m: IncomingMessage): void`、`emitCardAction(a: CardAction): void`；`sendRootCard` 返回自增 `om_1`, `om_2`…

- [ ] **Step 1: 写失败测试 `tests/fake-feishu.test.ts`**

```ts
import { expect, test } from 'vitest';
import { FakeFeishu } from './helpers/fake-feishu.js';

test('records sends and dispatches events', async () => {
  const f = new FakeFeishu();
  const { messageId } = await f.sendRootCard('ou_x', { a: 1 });
  expect(messageId).toBe('om_1');
  await f.replyText(messageId, 'hi');
  expect(f.sent.map(s => s.kind)).toEqual(['root', 'replyText']);

  const got: string[] = [];
  f.onMessage(m => got.push(m.text));
  f.emitMessage({ openId: 'ou_x', text: '继续', messageId: 'om_9', rootId: 'om_1' });
  expect(got).toEqual(['继续']);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/fake-feishu.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/feishu/port.ts`（上面 Interfaces 中的接口定义原样落盘）与 `tests/helpers/fake-feishu.ts`**

```ts
// tests/helpers/fake-feishu.ts
import type { CardAction, FeishuPort, IncomingMessage } from '../../src/feishu/port.js';

export class FakeFeishu implements FeishuPort {
  sent: Array<{ kind: 'root' | 'update' | 'replyText' | 'replyCard'; target: string; content: object | string }> = [];
  private msgHandlers: Array<(m: IncomingMessage) => void> = [];
  private actionHandlers: Array<(a: CardAction) => void> = [];
  private seq = 0;

  async start() {}
  async sendRootCard(openId: string, card: object) {
    this.sent.push({ kind: 'root', target: openId, content: card });
    return { messageId: `om_${++this.seq}` };
  }
  async updateCard(messageId: string, card: object) {
    this.sent.push({ kind: 'update', target: messageId, content: card });
  }
  async replyText(root: string, text: string) {
    this.sent.push({ kind: 'replyText', target: root, content: text });
    return { messageId: `om_${++this.seq}` };
  }
  async replyCard(root: string, card: object) {
    this.sent.push({ kind: 'replyCard', target: root, content: card });
    return { messageId: `om_${++this.seq}` };
  }
  onMessage(h: (m: IncomingMessage) => void) { this.msgHandlers.push(h); }
  onCardAction(h: (a: CardAction) => void) { this.actionHandlers.push(h); }
  emitMessage(m: IncomingMessage) { this.msgHandlers.forEach(h => h(m)); }
  emitCardAction(a: CardAction) { this.actionHandlers.forEach(h => h(a)); }
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/fake-feishu.test.ts`
Expected: PASS（1 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: FeishuPort 抽象与测试用 Fake 实现"
```

---

### Task 9: 本地 HTTP 端点 hooks/endpoint.ts

**Files:**
- Create: `src/hooks/endpoint.ts`
- Test: `tests/endpoint.test.ts`

**Interfaces:**
- Consumes: `HookEvent`, `PermissionDecision`（Task 1）。
- Produces:

```ts
export interface EndpointHandlers {
  onHookEvent(ev: HookEvent): void;
  onPermissionRequest(req: { sessionId: string; toolName: string; input: unknown }): Promise<PermissionDecision>;
  getStatus(): object;
}
export class BridgeServer {
  constructor(handlers: EndpointHandlers);
  listen(port: number): Promise<void>;   // 只绑 127.0.0.1；requestTimeout=0（长轮询）
  close(): Promise<void>;
}
```

路由：`POST /hook`（body=HookEvent，202）；`POST /permission/request`（挂起直到 handler resolve，返回 PermissionDecision JSON）；`GET /status`（handler 返回值 JSON）。

- [ ] **Step 1: 写失败测试 `tests/endpoint.test.ts`**

```ts
import { afterEach, expect, test } from 'vitest';
import { BridgeServer } from '../src/hooks/endpoint.js';
import type { HookEvent } from '../src/types.js';

let server: BridgeServer;
afterEach(async () => { await server?.close(); });

test('POST /hook dispatches, /permission/request blocks until decision, GET /status', async () => {
  const events: HookEvent[] = [];
  let resolveDecision!: (d: any) => void;
  server = new BridgeServer({
    onHookEvent: ev => events.push(ev),
    onPermissionRequest: () => new Promise(r => { resolveDecision = r; }),
    getStatus: () => ({ ok: true }),
  });
  await server.listen(18747);
  const base = 'http://127.0.0.1:18747';

  const r1 = await fetch(`${base}/hook`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' }),
  });
  expect(r1.status).toBe(202);
  expect(events[0]?.session_id).toBe('s1');

  const pending = fetch(`${base}/permission/request`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', toolName: 'Bash', input: { command: 'ls' } }),
  });
  await new Promise(r => setTimeout(r, 50));
  resolveDecision({ behavior: 'allow' });
  expect(await (await pending).json()).toEqual({ behavior: 'allow' });

  expect(await (await fetch(`${base}/status`)).json()).toEqual({ ok: true });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/endpoint.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/hooks/endpoint.ts`**

```ts
import http from 'node:http';
import type { HookEvent, PermissionDecision } from '../types.js';

export interface EndpointHandlers {
  onHookEvent(ev: HookEvent): void;
  onPermissionRequest(req: { sessionId: string; toolName: string; input: unknown }): Promise<PermissionDecision>;
  getStatus(): object;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => d += c); req.on('end', () => resolve(d)); req.on('error', reject);
  });
}

export class BridgeServer {
  private server: http.Server;
  constructor(private handlers: EndpointHandlers) {
    this.server = http.createServer(async (req, res) => {
      try {
        if (req.method === 'POST' && req.url === '/hook') {
          this.handlers.onHookEvent(JSON.parse(await readBody(req)));
          res.writeHead(202).end();
        } else if (req.method === 'POST' && req.url === '/permission/request') {
          const decision = await this.handlers.onPermissionRequest(JSON.parse(await readBody(req)));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(decision));
        } else if (req.method === 'GET' && req.url === '/status') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(this.handlers.getStatus()));
        } else {
          res.writeHead(404).end();
        }
      } catch (e) {
        res.writeHead(400).end(String(e));
      }
    });
    this.server.requestTimeout = 0;       // 权限长轮询最长 30 分钟
    this.server.headersTimeout = 0;
  }
  listen(port: number): Promise<void> {
    return new Promise(r => this.server.listen(port, '127.0.0.1', () => r()));
  }
  close(): Promise<void> {
    return new Promise(r => this.server.close(() => r()));
  }
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/endpoint.test.ts`
Expected: PASS（1 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: 本地 HTTP 端点（hook 上报 / 权限长轮询 / status）"
```

---

### Task 10: 权限审批 MCP 工具 permission-mcp.ts

**Files:**
- Create: `src/permission-mcp.ts`
- Test: `tests/permission-mcp.test.ts`

**Interfaces:**
- Consumes: daemon 的 `POST /permission/request`（Task 9）。
- Produces: 可执行入口 `dist/permission-mcp.js`（stdio MCP server，名义上叫 `bridge`，一个工具 `approve`）；供测试导出 `requestDecision(port: number, sessionId: string, toolName: string, input: unknown): Promise<PermissionDecision>`（fetch 无超时限制，失败时返回 `{ behavior: 'deny', message: 'bridge daemon unreachable' }`）。环境变量约定：`BRIDGE_PORT`、`BRIDGE_SESSION_ID`（由 Runner 注入）。claude 侧参数：`--permission-prompt-tool mcp__bridge__approve`。

- [ ] **Step 1: 写失败测试 `tests/permission-mcp.test.ts`**

```ts
import { afterEach, expect, test } from 'vitest';
import { BridgeServer } from '../src/hooks/endpoint.js';
import { requestDecision } from '../src/permission-mcp.js';

let server: BridgeServer;
afterEach(async () => { await server?.close(); });

test('requestDecision posts to daemon and returns decision', async () => {
  server = new BridgeServer({
    onHookEvent: () => {},
    onPermissionRequest: async req => {
      expect(req).toEqual({ sessionId: 's1', toolName: 'Bash', input: { command: 'ls' } });
      return { behavior: 'deny', message: '不行' };
    },
    getStatus: () => ({}),
  });
  await server.listen(18748);
  const d = await requestDecision(18748, 's1', 'Bash', { command: 'ls' });
  expect(d).toEqual({ behavior: 'deny', message: '不行' });
});

test('daemon unreachable => deny', async () => {
  const d = await requestDecision(18999, 's1', 'Bash', {});
  expect(d.behavior).toBe('deny');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/permission-mcp.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/permission-mcp.ts`**

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { PermissionDecision } from './types.js';

export async function requestDecision(
  port: number, sessionId: string, toolName: string, input: unknown,
): Promise<PermissionDecision> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/permission/request`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, toolName, input }),
    });
    return (await res.json()) as PermissionDecision;
  } catch {
    return { behavior: 'deny', message: 'bridge daemon unreachable' };
  }
}

async function main() {
  const port = Number(process.env.BRIDGE_PORT ?? 8747);
  const sessionId = process.env.BRIDGE_SESSION_ID ?? 'unknown';
  const server = new McpServer({ name: 'bridge', version: '1.0.0' });
  server.tool(
    'approve',
    '把权限请求转发到飞书审批卡片',
    { tool_name: z.string(), input: z.record(z.unknown()).optional(), tool_use_id: z.string().optional() },
    async args => {
      const decision = await requestDecision(port, sessionId, args.tool_name, args.input ?? {});
      return { content: [{ type: 'text', text: JSON.stringify(decision) }] };
    },
  );
  await server.connect(new StdioServerTransport());
}

// 仅作为可执行入口时启动（被测试 import 时不启动）
if (process.argv[1]?.endsWith('permission-mcp.js') || process.argv[1]?.endsWith('permission-mcp.ts')) {
  main().catch(() => process.exit(1));
}
```

注意：`zod` 是 `@modelcontextprotocol/sdk` 的 peer 依赖，如未随装则 `npm i zod`。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/permission-mcp.test.ts`
Expected: PASS（2 passed）

- [ ] **Step 5: 对照当前安装的 SDK 校验 API**

Run: `node -e "import('@modelcontextprotocol/sdk/server/mcp.js').then(m=>console.log(Object.keys(m)))"`
Expected: 输出包含 `McpServer`。若 SDK 版本 API 不同（如仅有 `Server`），按其 README 调整 `main()` 的写法，`requestDecision` 与测试不变。

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat: 权限审批 MCP 工具（approve -> daemon 长轮询）"
```

---

### Task 11: Runner runner.ts

**Files:**
- Create: `src/runner.ts`, `tests/helpers/fake-claude.cjs`
- Test: `tests/runner.test.ts`

**Interfaces:**
- Consumes: `BridgeConfig`（Task 2，取 `claudeBin`、`port`）。
- Produces:

```ts
export interface RunnerEvents {
  onAssistantText(text: string): void;   // stream 中每个 assistant 文本块
  onToolActivity(desc: string): void;    // 每个 tool_use，如 "Bash: npm test"
  onResult(r: { ok: boolean; text: string }): void;
  onError(err: string): void;            // 非零退出/超时/解析失败
}
export interface RunHandle {
  stop(): void;                          // SIGTERM，2s 后 SIGKILL
  pauseTimeout(): void;                  // 权限审批等待期间调用
  resumeTimeout(): void;
  done: Promise<void>;
}
export interface RunnerOpts {
  claudeBin: string; bridgePort: number; mcpEntry: string;   // permission-mcp.js 绝对路径
  timeoutMs?: number;                    // 默认 1_800_000
  spawnFn?: typeof import('node:child_process').spawn;       // 测试注入
}
export function runResume(
  session: { sessionId: string; projectDir: string },
  prompt: string, ev: RunnerEvents, opts: RunnerOpts,
): RunHandle;
```

生成的命令（spawn 数组形式，cwd=projectDir）：

```
<claudeBin> -p <prompt> --resume <sessionId> --output-format stream-json --verbose \
  --permission-prompt-tool mcp__bridge__approve --mcp-config <临时json路径>
```

临时 mcp-config JSON：`{"mcpServers":{"bridge":{"command":"node","args":[<mcpEntry>],"env":{"BRIDGE_PORT":"<port>","BRIDGE_SESSION_ID":"<sessionId>"}}}}`，写入 `os.tmpdir()`，进程结束后删除。

- [ ] **Step 1: 写 fake claude `tests/helpers/fake-claude.cjs`**

```js
#!/usr/bin/env node
// 模拟 claude -p --output-format stream-json 的输出
const mode = process.env.FAKE_MODE || 'ok';
const line = o => process.stdout.write(JSON.stringify(o) + '\n');
if (mode === 'ok') {
  line({ type: 'system', subtype: 'init', session_id: 'fake' });
  line({ type: 'assistant', message: { content: [{ type: 'text', text: '我先看下代码。' }] } });
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } });
  line({ type: 'result', subtype: 'success', result: '修好了，测试全绿。' });
  process.exit(0);
} else if (mode === 'fail') {
  process.stderr.write('boom\n');
  process.exit(1);
} else if (mode === 'hang') {
  setInterval(() => {}, 1000); // 挂住等超时
}
```

```bash
chmod +x tests/helpers/fake-claude.cjs
```

- [ ] **Step 2: 写失败测试 `tests/runner.test.ts`**

```ts
import { expect, test } from 'vitest';
import path from 'node:path';
import { runResume, type RunnerEvents } from '../src/runner.js';

const fake = path.resolve('tests/helpers/fake-claude.cjs');
const collect = () => {
  const out = { texts: [] as string[], tools: [] as string[], result: null as any, errors: [] as string[] };
  const ev: RunnerEvents = {
    onAssistantText: t => out.texts.push(t),
    onToolActivity: d => out.tools.push(d),
    onResult: r => { out.result = r; },
    onError: e => out.errors.push(e),
  };
  return { out, ev };
};
const opts = (env?: Record<string, string>, timeoutMs?: number) => ({
  claudeBin: fake, bridgePort: 8747, mcpEntry: '/x/permission-mcp.js', timeoutMs,
  spawnFn: ((cmd: string, args: string[], o: any) =>
    require('node:child_process').spawn(cmd, args, { ...o, env: { ...process.env, ...env } })) as any,
});

test('parses stream-json into events', async () => {
  const { out, ev } = collect();
  const h = runResume({ sessionId: 's1', projectDir: process.cwd() }, '继续', ev, opts());
  await h.done;
  expect(out.texts).toEqual(['我先看下代码。']);
  expect(out.tools).toEqual(['Bash: npm test']);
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
```

- [ ] **Step 3: 运行确认失败**

Run: `npx vitest run tests/runner.test.ts`
Expected: FAIL（Cannot find module '../src/runner.js'）

- [ ] **Step 4: 实现 `src/runner.ts`**

```ts
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RunnerEvents {
  onAssistantText(text: string): void;
  onToolActivity(desc: string): void;
  onResult(r: { ok: boolean; text: string }): void;
  onError(err: string): void;
}
export interface RunHandle {
  stop(): void; pauseTimeout(): void; resumeTimeout(): void; done: Promise<void>;
}
export interface RunnerOpts {
  claudeBin: string; bridgePort: number; mcpEntry: string;
  timeoutMs?: number; spawnFn?: typeof nodeSpawn;
}

function briefInput(input: any): string {
  if (input?.command) return String(input.command);
  if (input?.file_path) return String(input.file_path);
  const s = JSON.stringify(input ?? {});
  return s.length > 120 ? s.slice(0, 120) + '…' : s;
}

export function runResume(
  session: { sessionId: string; projectDir: string },
  prompt: string, ev: RunnerEvents, opts: RunnerOpts,
): RunHandle {
  const spawnFn = opts.spawnFn ?? nodeSpawn;
  const timeoutMs = opts.timeoutMs ?? 1_800_000;

  const mcpConfigPath = path.join(os.tmpdir(), `bridge-mcp-${session.sessionId}-${process.pid}.json`);
  fs.writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: { bridge: {
      command: 'node', args: [opts.mcpEntry],
      env: { BRIDGE_PORT: String(opts.bridgePort), BRIDGE_SESSION_ID: session.sessionId },
    } },
  }));

  const child = spawnFn(opts.claudeBin, [
    '-p', prompt, '--resume', session.sessionId,
    '--output-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'mcp__bridge__approve',
    '--mcp-config', mcpConfigPath,
  ], { cwd: session.projectDir, stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  let gotResult = false;
  let timedOut = false;
  let remaining = timeoutMs;
  let deadline = Date.now() + timeoutMs;
  let timer: NodeJS.Timeout | null = null;

  const kill = () => {
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000).unref();
  };
  const startTimer = () => {
    deadline = Date.now() + remaining;
    timer = setTimeout(() => { timedOut = true; kill(); }, remaining);
  };
  startTimer();

  let buf = '';
  child.stdout!.on('data', (c: Buffer) => {
    buf += c.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let j: any;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.type === 'assistant' && Array.isArray(j.message?.content)) {
        for (const b of j.message.content) {
          if (b.type === 'text' && b.text) ev.onAssistantText(b.text);
          if (b.type === 'tool_use') ev.onToolActivity(`${b.name}: ${briefInput(b.input)}`);
        }
      } else if (j.type === 'result') {
        gotResult = true;
        ev.onResult({ ok: j.subtype === 'success', text: j.result ?? j.error ?? '' });
      }
    }
  });
  child.stderr!.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });

  const done = new Promise<void>(resolve => {
    child.on('close', (code: number | null) => {
      if (timer) clearTimeout(timer);
      try { fs.unlinkSync(mcpConfigPath); } catch {}
      if (timedOut) ev.onError(`轮次超时（${Math.round(timeoutMs / 60000)} 分钟），已终止`);
      else if (code !== 0 && !gotResult) ev.onError(`claude 退出码 ${code}\n${stderr.slice(-800)}`);
      resolve();
    });
  });

  return {
    stop: kill,
    pauseTimeout() { if (timer) { clearTimeout(timer); timer = null; remaining = Math.max(0, deadline - Date.now()); } },
    resumeTimeout() { if (!timer) startTimer(); },
    done,
  };
}
```

- [ ] **Step 5: 运行确认通过**

Run: `npx vitest run tests/runner.test.ts`
Expected: PASS（3 passed）

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat: headless resume Runner（stream-json 解析、超时暂停、stop）"
```

---

### Task 12: 转录目录监听 watcher.ts

**Files:**
- Create: `src/watcher.ts`
- Test: `tests/watcher.test.ts`

**Interfaces:**
- Produces:

```ts
export interface WatcherEvents {
  onNewTranscript(p: { sessionId: string; transcriptPath: string; projectDir: string }): void;
  onTranscriptChange(p: { sessionId: string; transcriptPath: string }): void;
}
export function startWatcher(projectsDir: string, ev: WatcherEvents): { close(): Promise<void> };
```

约定：`projectsDir` 下一层目录名是编码后的项目路径（如 `-Users-me-app`），其中 `*.jsonl` 文件名（去扩展名）即 `sessionId`；`projectDir` 直接取该一层目录的绝对路径（编码名保留原样，仅用于展示项目名——展示时取目录名最后一段）。忽略非 `.jsonl` 文件。`add` 事件 → `onNewTranscript`，`change` 事件 → `onTranscriptChange`。

- [ ] **Step 1: 写失败测试 `tests/watcher.test.ts`**

```ts
import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startWatcher } from '../src/watcher.js';

let w: { close(): Promise<void> };
afterEach(async () => { await w?.close(); });

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

test('emits new-transcript and change events for jsonl files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-w-'));
  const proj = path.join(dir, '-Users-me-app');
  fs.mkdirSync(proj);
  const news: string[] = []; const changes: string[] = [];
  w = startWatcher(dir, {
    onNewTranscript: p => news.push(p.sessionId),
    onTranscriptChange: p => changes.push(p.sessionId),
  });
  await wait(300); // watcher 就绪
  fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), '{}\n');
  fs.writeFileSync(path.join(proj, 'ignore.txt'), 'x');
  await wait(500);
  expect(news).toEqual(['sess-1']);
  fs.appendFileSync(path.join(proj, 'sess-1.jsonl'), '{}\n');
  await wait(500);
  expect(changes).toContain('sess-1');
}, 10_000);
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/watcher.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/watcher.ts`**

```ts
import chokidar from 'chokidar';
import path from 'node:path';

export interface WatcherEvents {
  onNewTranscript(p: { sessionId: string; transcriptPath: string; projectDir: string }): void;
  onTranscriptChange(p: { sessionId: string; transcriptPath: string }): void;
}

export function startWatcher(projectsDir: string, ev: WatcherEvents): { close(): Promise<void> } {
  const watcher = chokidar.watch(projectsDir, {
    ignoreInitial: true, depth: 2, awaitWriteFinish: false,
  });
  const info = (file: string) => ({
    sessionId: path.basename(file, '.jsonl'),
    transcriptPath: file,
    projectDir: path.dirname(file),
  });
  watcher.on('add', f => { if (f.endsWith('.jsonl')) ev.onNewTranscript(info(f)); });
  watcher.on('change', f => { if (f.endsWith('.jsonl')) ev.onTranscriptChange(info(f)); });
  return { close: () => watcher.close() };
}
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/watcher.test.ts`
Expected: PASS（1 passed）

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: 转录目录监听（新会话发现 + 活动检测）"
```

---

### Task 13: Daemon 编排 daemon.ts

**Files:**
- Create: `src/daemon.ts`
- Test: `tests/daemon.test.ts`

**Interfaces:**
- Consumes: 前面所有模块（Registry、FeishuPort、runResume、startWatcher、BridgeServer、state、cards、commands、transcript）。
- Produces:

```ts
export interface DaemonDeps {
  cfg: BridgeConfig;
  registry: Registry;
  feishu: FeishuPort;
  probes: Probes;
  now?: () => number;                     // 默认 Date.now，测试注入
  runFn?: typeof runResume;               // 测试注入
  mcpEntry: string;
}
export class BridgeDaemon {
  constructor(deps: DaemonDeps);
  start(): Promise<void>;                 // 恢复对账 + watcher + endpoint + feishu.start
  stop(): Promise<void>;
  // 以下方法 public 以便测试直接驱动：
  handleHookEvent(ev: HookEvent): void;
  handleIncomingMessage(m: IncomingMessage): Promise<void>;
  handleCardAction(a: CardAction): Promise<void>;
  handleTranscriptChange(p: { sessionId: string; transcriptPath: string }): void;
  tryDeliver(sessionId: string): Promise<void>;   // 队列非空且可投递则启动 Runner
  sweep(): void;                          // 归档 7 天不活跃会话 + 更新卡片
  resolvePermission(requestId: string, d: PermissionDecision): void;
}
```

核心行为规则（实现依据，测试逐条覆盖）：

1. **新会话**（hook SessionStart 或 watcher onNewTranscript，二者幂等）：`upsertSession` → 无 rootMessageId 则读转录首个 user turn 作为 title（无则 "新会话"），`sendRootCard`，保存 `rootMessageId`（threadId 同 rootMessageId，收到首条线程消息事件时若带 threadId 再补记）。
2. **hook Stop**：读转录增量（`readIncremental` from `readOffset`），取最后一个 assistant turn；tier=normal/verbose 时 `replyText(root, truncate(text))`；更新 `readOffset`、`lastActivityAt`、pid（来自 ev.ppid）。
3. **hook Notification**：`replyText(root, '⏳ 会话正在等待你的输入/授权，请回到电脑处理：' + message)`。
4. **hook SessionEnd**：`updateSession(pid: null)` 并刷新根卡片。
5. **飞书消息**：`m.openId !== cfg.ownerOpenId` 直接忽略；无 rootId/threadId（不在线程里）→ `replyText` 提示"请在会话线程内回复"；按 `getByThread` 找会话；`parseIncoming` 分发：
   - `tier` → 更新 db + 根卡片；`status` → 回复状态文本（状态徽标、队列长度、最近活动时间）；
   - `stop` → 调用当前 RunHandle.stop()（无运行则回复"当前没有飞书驱动的轮次"）；
   - `now` → 跳过 decideDelivery 直接 `tryDeliver`（强制）；
   - `text` → `enqueue` 后按 `decideDelivery`：`deliver` → `tryDeliver`；`queue-local-active` → 回复"🖥️ 会话正在电脑上活跃，已排队（/now 强制投递）"；`queue-busy` → 回复"⏳ 会话忙碌中，已排队"；`reject-archived` → 回复"⚪ 会话已归档"。
6. **tryDeliver**：全局 bridge-running 计数 ≥ maxConcurrent 则不动（消息留在队列）；`finalCheck` 不过则不动；`dequeueAllMerged` 为空则不动；否则置 `bridge-running` + 更新根卡片 + `runFn` 启动，事件按 tier 过滤推线程（verbose: text+tool；normal: text；quiet: 仅 result/error）；`onResult` → `replyText(root, truncate(result.text))`（quiet 也推）；`onError` → `replyCard(root, errorCard(...))`；done 后置 idle、更新卡片、递归 `tryDeliver`（消费运行期间新排队的消息）。
7. **权限请求**（endpoint onPermissionRequest）：生成 `requestId`（自增），`replyCard(root, decisionCard(...))`，暂停对应 RunHandle 计时；返回 Promise 挂起，30 分钟超时 resolve `{behavior:'deny', message:'审批超时'}`；`resolvePermission` 提前 resolve；resolve 后恢复计时。幂等：requestId 已 resolve 则忽略后续点击。
8. **卡片回调**：`value.action === 'tier'` → 同 /tier；`value.action === 'permission'` → `decision === 'allow'` → `{behavior:'allow'}`；`deny` → `{behavior:'deny', message:'用户拒绝'}`；`deny-explain` → 同 deny，message 提示用户在线程补充说明（补充文字作为下一条排队消息自然进入）。
9. **watcher onTranscriptChange**：更新 `lastActivityAt`；若会话不处于 bridge-running 且原状态是 idle → 刷新根卡片为 local-active 视图（说明本地有人在用）。
10. **start() 恢复对账**：扫描 projectsDir 下所有 `*.jsonl` 补 `upsertSession`（不发根卡片，惰性等首次活动再发——避免启动风暴，但 spec 要求补建线程：对 `mtime < 7 天` 的未注册会话补发根卡片）；所有 `bridge-running` 置 idle 并 `replyText(root, '⚠️ daemon 重启，上一轮已中断，可重发消息')`；对每个有队列的会话 `tryDeliver`。
11. **sweep()**（start 里 `setInterval` 每小时）：`lastActivityAt` 距今 > 7 天且非 archived → 置 archived + 更新卡片。

- [ ] **Step 1: 写失败测试 `tests/daemon.test.ts`**

```ts
import { beforeEach, expect, test } from 'vitest';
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

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-d-'));
  reg = new Registry(path.join(dir, 'db.sqlite'));
  feishu = new FakeFeishu();
  runs = [];
  clock = { t: 1_000_000 };
  daemon = new BridgeDaemon({
    cfg: {
      appId: 'a', appSecret: 's', ownerOpenId: 'ou_me', port: 18750, maxConcurrent: 2,
      defaultTier: 'normal', projectsDir: path.join(dir, 'projects'), claudeBin: 'claude', bridgeDir: dir,
    },
    registry: reg, feishu,
    probes: { isPidAlive: () => false, transcriptMtimeMs: () => clock.t - 60_000 },
    now: () => clock.t, runFn: fakeRun as any, mcpEntry: '/x/permission-mcp.js',
  });
});

test('SessionStart creates root card with first prompt as title', () => {
  const tp = transcriptWith('修复登录 bug');
  daemon.handleHookEvent({ hook_event_name: 'SessionStart', session_id: 's1', transcript_path: tp, cwd: '/p', ppid: 42 });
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
  expect(feishu.sent.some(s => s.kind === 'replyText' && String(s.content).includes('完成了'))).toBe(true);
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
```

注：`handlePermissionRequest` 是 `BridgeDaemon` 的 public 方法（endpoint 的 `onPermissionRequest` 直接绑定它），签名 `handlePermissionRequest(req: { sessionId: string; toolName: string; input: unknown }): Promise<PermissionDecision>`。

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/daemon.test.ts`
Expected: FAIL（Cannot find module '../src/daemon.js'）

- [ ] **Step 3: 实现 `src/daemon.ts`**

按上面 11 条行为规则实现。骨架（完整实现按规则补齐每个分支）：

```ts
import fs from 'node:fs';
import path from 'node:path';
import type { BridgeConfig } from './config.js';
import { Registry } from './db.js';
import type { CardAction, FeishuPort, IncomingMessage } from './feishu/port.js';
import { decisionCard, errorCard, rootCard, truncate } from './feishu/cards.js';
import { parseIncoming } from './feishu/commands.js';
import { BridgeServer } from './hooks/endpoint.js';
import { ARCHIVE_AFTER_MS, decideDelivery, finalCheck, livePidProbe, type Probes } from './state.js';
import { readIncremental } from './transcript.js';
import { runResume, type RunHandle, type RunnerEvents } from './runner.js';
import { startWatcher } from './watcher.js';
import type { HookEvent, PermissionDecision, SessionRow, SessionState } from './types.js';

const PERMISSION_TIMEOUT_MS = 1_800_000;

export interface DaemonDeps {
  cfg: BridgeConfig; registry: Registry; feishu: FeishuPort; probes?: Probes;
  now?: () => number; runFn?: typeof runResume; mcpEntry: string;
}

export class BridgeDaemon {
  private cfg: BridgeConfig; private reg: Registry; private feishu: FeishuPort;
  private probes: Probes; private now: () => number; private runFn: typeof runResume;
  private mcpEntry: string;
  private handles = new Map<string, RunHandle>();          // sessionId -> 运行中句柄
  private pendingPerms = new Map<string, { resolve: (d: PermissionDecision) => void; sessionId: string; timer: NodeJS.Timeout }>();
  private permSeq = 0;
  private server?: BridgeServer; private watcher?: { close(): Promise<void> };
  private sweepTimer?: NodeJS.Timeout;

  constructor(d: DaemonDeps) {
    this.cfg = d.cfg; this.reg = d.registry; this.feishu = d.feishu;
    this.probes = d.probes ?? livePidProbe; this.now = d.now ?? Date.now;
    this.runFn = d.runFn ?? runResume; this.mcpEntry = d.mcpEntry;
    this.feishu.onMessage(m => { void this.handleIncomingMessage(m); });
    this.feishu.onCardAction(a => { void this.handleCardAction(a); });
  }

  // ---- 生命周期 ----
  async start(): Promise<void> {
    await this.feishu.start();
    this.server = new BridgeServer({
      onHookEvent: ev => this.handleHookEvent(ev),
      onPermissionRequest: req => this.handlePermissionRequest(req),
      getStatus: () => ({ sessions: this.reg.listSessions().length, running: this.handles.size }),
    });
    await this.server.listen(this.cfg.port);
    this.recover();
    this.watcher = startWatcher(this.cfg.projectsDir, {
      onNewTranscript: p => this.registerSession(p.sessionId, p.transcriptPath, p.projectDir),
      onTranscriptChange: p => this.handleTranscriptChange(p),
    });
    this.sweepTimer = setInterval(() => this.sweep(), 3_600_000);
    this.sweepTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    await this.watcher?.close(); await this.server?.close();
    for (const h of this.handles.values()) h.stop();
  }

  private recover(): void {
    // 扫描 projectsDir 补注册（mtime < 7 天的发根卡片）
    try {
      for (const projDir of fs.readdirSync(this.cfg.projectsDir)) {
        const abs = path.join(this.cfg.projectsDir, projDir);
        if (!fs.statSync(abs).isDirectory()) continue;
        for (const f of fs.readdirSync(abs)) {
          if (!f.endsWith('.jsonl')) continue;
          const tp = path.join(abs, f);
          const sessionId = path.basename(f, '.jsonl');
          if (!this.reg.getSession(sessionId) && this.now() - fs.statSync(tp).mtimeMs < ARCHIVE_AFTER_MS) {
            this.registerSession(sessionId, tp, abs);
          }
        }
      }
    } catch { /* projectsDir 不存在则跳过 */ }
    for (const s of this.reg.listSessions(['bridge-running'])) {
      this.reg.updateSession(s.sessionId, { state: 'idle' });
      if (s.rootMessageId) void this.feishu.replyText(s.rootMessageId, '⚠️ daemon 重启，上一轮已中断，可重发消息');
      void this.tryDeliver(s.sessionId);
    }
    for (const s of this.reg.listSessions(['idle', 'local-active'])) {
      if (this.reg.queueLength(s.sessionId) > 0) void this.tryDeliver(s.sessionId);
    }
  }

  // ---- 事件入口 ----
  handleHookEvent(ev: HookEvent): void { /* 规则 1-4 */ }
  async handleIncomingMessage(m: IncomingMessage): Promise<void> { /* 规则 5 */ }
  async handleCardAction(a: CardAction): Promise<void> { /* 规则 8 */ }
  handleTranscriptChange(p: { sessionId: string; transcriptPath: string }): void { /* 规则 9 */ }
  handlePermissionRequest(req: { sessionId: string; toolName: string; input: unknown }): Promise<PermissionDecision> { /* 规则 7 */ }
  resolvePermission(requestId: string, d: PermissionDecision): void { /* 规则 7 幂等 resolve */ }
  async tryDeliver(sessionId: string): Promise<void> { /* 规则 6 */ }
  sweep(): void { /* 规则 11 */ }

  // ---- 内部 ----
  private registerSession(sessionId: string, transcriptPath: string, projectDir: string, pid?: number): void { /* 规则 1 */ }
  private refreshRootCard(s: SessionRow, state?: SessionState): void {
    if (!s.rootMessageId) return;
    void this.feishu.updateCard(s.rootMessageId, rootCard({
      title: s.title ?? '新会话', projectName: path.basename(s.projectDir).split('-').pop() ?? s.projectDir,
      state: state ?? s.state, tier: s.tier, sessionId: s.sessionId,
    }));
  }
}
```

实现要点（容易踩坑处）：

- `registerSession` 幂等：已有 rootMessageId 直接返回；title 取 `readIncremental(tp, 0)` 的首个 user turn（截 60 字），并把 readOffset 保持 0（Stop 时才推进——title 读取不消费偏移）。
- `tryDeliver` 必须在 spawn 前 `finalCheck`，并检查 `this.handles.size < cfg.maxConcurrent` 与 `!this.handles.has(sessionId)`。
- Runner 事件 → tier 过滤在 daemon 侧做（Runner 不感知 tier）：构造 `RunnerEvents` 时按当前 `this.reg.getSession(id)!.tier` 实时查（支持运行中切档）。
- `handlePermissionRequest` 找不到会话或无 rootMessageId 时直接 resolve deny（防御）。
- 权限卡片发出时对 `this.handles.get(sessionId)?.pauseTimeout()`，resolve 后 `resumeTimeout()`。
- `onResult`/`onError` 推送后：`this.handles.delete(sessionId)`、置 idle、`refreshRootCard`、`void this.tryDeliver(sessionId)`。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/daemon.test.ts`
Expected: PASS（6 passed）

- [ ] **Step 5: 跑全量测试**

Run: `npm test`
Expected: 全部 PASS

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat: BridgeDaemon 编排（路由/队列/权限审批/恢复对账/归档）"
```

---

### Task 14: 飞书真实客户端 feishu/client.ts

**Files:**
- Create: `src/feishu/client.ts`
- Test: `tests/feishu-retry.test.ts`（只测重试逻辑；SDK 调用手动验证）

**Interfaces:**
- Consumes: `FeishuPort`（Task 8）、`BridgeConfig`（Task 2）。
- Produces: `class FeishuClient implements FeishuPort`，`constructor(cfg: { appId: string; appSecret: string })`；导出 `withRetry<T>(fn: () => Promise<T>, retries?: number, baseDelayMs?: number): Promise<T>`（指数退避，默认 3 次 / 500ms 起）。

- [ ] **Step 1: 写失败测试 `tests/feishu-retry.test.ts`**

```ts
import { expect, test } from 'vitest';
import { withRetry } from '../src/feishu/client.js';

test('retries with backoff then succeeds', async () => {
  let n = 0;
  const r = await withRetry(async () => { if (++n < 3) throw new Error('x'); return 'ok'; }, 3, 1);
  expect(r).toBe('ok');
  expect(n).toBe(3);
});

test('exhausts retries and throws', async () => {
  let n = 0;
  await expect(withRetry(async () => { n++; throw new Error('boom'); }, 3, 1)).rejects.toThrow('boom');
  expect(n).toBe(4); // 1 次原始 + 3 次重试
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/feishu-retry.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 3: 实现 `src/feishu/client.ts`**

```ts
import * as Lark from '@larksuiteoapi/node-sdk';
import type { CardAction, FeishuPort, IncomingMessage } from './port.js';

export async function withRetry<T>(fn: () => Promise<T>, retries = 3, baseDelayMs = 500): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      if (i < retries) await new Promise(r => setTimeout(r, baseDelayMs * 2 ** i));
    }
  }
  throw lastErr;
}

export class FeishuClient implements FeishuPort {
  private client: Lark.Client;
  private ws: Lark.WSClient;
  private msgHandlers: Array<(m: IncomingMessage) => void> = [];
  private actionHandlers: Array<(a: CardAction) => void> = [];

  constructor(cfg: { appId: string; appSecret: string }) {
    this.client = new Lark.Client({ appId: cfg.appId, appSecret: cfg.appSecret });
    this.ws = new Lark.WSClient({ appId: cfg.appId, appSecret: cfg.appSecret });
  }

  async start(): Promise<void> {
    const dispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: any) => {
        const msg = data.message;
        let text = '';
        try { text = JSON.parse(msg.content).text ?? ''; } catch {}
        const m: IncomingMessage = {
          openId: data.sender?.sender_id?.open_id ?? '',
          text, messageId: msg.message_id,
          rootId: msg.root_id, threadId: msg.thread_id,
        };
        this.msgHandlers.forEach(h => h(m));
      },
      'card.action.trigger': async (data: any) => {
        const a: CardAction = {
          openId: data.operator?.open_id ?? '',
          messageId: data.context?.open_message_id ?? '',
          value: data.action?.value ?? {},
        };
        this.actionHandlers.forEach(h => h(a));
        return {}; // 卡片回调需要返回响应体
      },
    } as any);
    this.ws.start({ eventDispatcher: dispatcher });
  }

  async sendRootCard(openId: string, card: object) {
    const res = await withRetry(() => this.client.im.message.create({
      params: { receive_id_type: 'open_id' },
      data: { receive_id: openId, msg_type: 'interactive', content: JSON.stringify(card) },
    }));
    return { messageId: (res as any).data.message_id as string };
  }

  async updateCard(messageId: string, card: object) {
    await withRetry(() => this.client.im.message.patch({
      path: { message_id: messageId }, data: { content: JSON.stringify(card) },
    }));
  }

  async replyText(root: string, text: string) {
    const res = await withRetry(() => this.client.im.message.reply({
      path: { message_id: root },
      data: { msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: true },
    }));
    return { messageId: (res as any).data.message_id as string };
  }

  async replyCard(root: string, card: object) {
    const res = await withRetry(() => this.client.im.message.reply({
      path: { message_id: root },
      data: { msg_type: 'interactive', content: JSON.stringify(card), reply_in_thread: true },
    }));
    return { messageId: (res as any).data.message_id as string };
  }

  onMessage(h: (m: IncomingMessage) => void) { this.msgHandlers.push(h); }
  onCardAction(h: (a: CardAction) => void) { this.actionHandlers.push(h); }
}
```

- [ ] **Step 4: 运行确认通过 + SDK API 校验**

Run: `npx vitest run tests/feishu-retry.test.ts && npx tsc --noEmit`
Expected: 测试 PASS；tsc 无报错。若 SDK 类型报错（方法名/参数结构随版本变化），对照 `node_modules/@larksuiteoapi/node-sdk` 的 README 与类型定义修正 `client.im.*` 调用与 `EventDispatcher` 注册名（事件名 `im.message.receive_v1` 与 `card.action.trigger` 为飞书官方事件/回调类型，不变）。

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "feat: 飞书长连接客户端（WSClient + 重试）"
```

---

### Task 15: CLI 与 hooks 安装 cli.ts

**Files:**
- Create: `src/cli.ts`, `src/install-hooks.ts`, `assets/hook.js`
- Test: `tests/install-hooks.test.ts`

**Interfaces:**
- Consumes: `loadConfig`/`saveConfig`（Task 2）、`BridgeDaemon`（Task 13）、`FeishuClient`（Task 14）。
- Produces: `bridge` CLI 子命令：`setup`（readline 交互收集 appId/appSecret/ownerOpenId，保存后发一条测试消息）、`install-hooks`、`start`（前台运行 daemon，日志打到 stdout 并追加 `~/.bridge/bridge.log`）、`status`（GET `http://127.0.0.1:<port>/status`）、`logs`（打印 log 尾部 50 行）；`install-hooks.ts` 导出 `mergeHooks(settings: Record<string, unknown>, hookCmd: string): Record<string, unknown>`（对 SessionStart/Stop/Notification/SessionEnd 四个事件幂等追加 command hook，不动其他配置）。

- [ ] **Step 1: 写 `assets/hook.js`（安装时复制到 `~/.bridge/hook.js`）**

```js
// 由 bridge install-hooks 安装。读 stdin 的 hook JSON，附加 ppid 后转发给 daemon。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
let port = 8747;
try { port = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.bridge', 'config.json'), 'utf8')).port ?? 8747; } catch {}
let data = '';
process.stdin.on('data', c => data += c);
process.stdin.on('end', async () => {
  try {
    const j = JSON.parse(data);
    j.ppid = process.ppid;
    await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(j), signal: AbortSignal.timeout(1500),
    });
  } catch { /* daemon 不在线时静默 */ }
  process.exit(0);
});
```

- [ ] **Step 2: 写失败测试 `tests/install-hooks.test.ts`**

```ts
import { expect, test } from 'vitest';
import { mergeHooks } from '../src/install-hooks.js';

const CMD = 'node ~/.bridge/hook.js';

test('adds all four events to empty settings', () => {
  const out = mergeHooks({}, CMD) as any;
  for (const ev of ['SessionStart', 'Stop', 'Notification', 'SessionEnd']) {
    expect(JSON.stringify(out.hooks[ev])).toContain(CMD);
  }
});

test('idempotent: running twice adds nothing', () => {
  const once = mergeHooks({}, CMD);
  expect(mergeHooks(once, CMD)).toEqual(once);
});

test('preserves existing unrelated hooks and settings', () => {
  const existing = {
    model: 'opus',
    hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'say done' }] }] },
  };
  const out = mergeHooks(existing, CMD) as any;
  expect(out.model).toBe('opus');
  expect(JSON.stringify(out.hooks.Stop)).toContain('say done');
  expect(JSON.stringify(out.hooks.Stop)).toContain(CMD);
});
```

- [ ] **Step 3: 运行确认失败**

Run: `npx vitest run tests/install-hooks.test.ts`
Expected: FAIL（Cannot find module）

- [ ] **Step 4: 实现 `src/install-hooks.ts`**

```ts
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
```

- [ ] **Step 5: 运行确认通过**

Run: `npx vitest run tests/install-hooks.test.ts`
Expected: PASS（3 passed）

- [ ] **Step 6: 实现 `src/cli.ts`**

```ts
#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { defaultsFor, loadConfig, saveConfig } from './config.js';
import { Registry } from './db.js';
import { BridgeDaemon } from './daemon.js';
import { FeishuClient } from './feishu/client.js';
import { mergeHooks } from './install-hooks.js';

const bridgeDir = path.join(os.homedir(), '.bridge');
const here = path.dirname(fileURLToPath(import.meta.url));

async function setup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const appId = await rl.question('飞书 App ID: ');
  const appSecret = await rl.question('飞书 App Secret: ');
  const ownerOpenId = await rl.question('你的 open_id (ou_...): ');
  rl.close();
  saveConfig({ appId, appSecret, ownerOpenId }, bridgeDir);
  const feishu = new FeishuClient({ appId, appSecret });
  const { messageId } = await feishu.sendRootCard(ownerOpenId, {
    header: { title: { tag: 'plain_text', content: '✅ bridge 配置成功' }, template: 'green' },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: '收到这条消息说明配置正确。' } }],
  });
  console.log(`配置已保存，测试消息已发送（${messageId}）`);
}

function installHooks() {
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.copyFileSync(path.join(here, '..', 'assets', 'hook.js'), path.join(bridgeDir, 'hook.js'));
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
  const hookCmd = `node ${path.join(bridgeDir, 'hook.js')}`;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(mergeHooks(settings, hookCmd), null, 2));
  console.log('hooks 已写入 ~/.claude/settings.json（幂等）');
}

async function start() {
  const cfg = loadConfig(bridgeDir);
  const logPath = path.join(bridgeDir, 'bridge.log');
  const log = (s: string) => {
    const line = `[${new Date().toISOString()}] ${s}`;
    console.log(line); fs.appendFileSync(logPath, line + '\n');
  };
  const daemon = new BridgeDaemon({
    cfg, registry: new Registry(path.join(bridgeDir, 'bridge.db')),
    feishu: new FeishuClient(cfg), mcpEntry: path.join(here, 'permission-mcp.js'),
  });
  await daemon.start();
  log(`bridged 已启动，端口 ${cfg.port}`);
  process.on('SIGINT', async () => { await daemon.stop(); process.exit(0); });
}

async function status() {
  const cfg = loadConfig(bridgeDir);
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/status`);
    console.log(JSON.stringify(await res.json(), null, 2));
  } catch { console.log('daemon 未运行'); }
}

function logs() {
  const p = path.join(bridgeDir, 'bridge.log');
  if (!fs.existsSync(p)) return console.log('暂无日志');
  console.log(fs.readFileSync(p, 'utf8').split('\n').slice(-50).join('\n'));
}

const cmd = process.argv[2];
const commands: Record<string, () => void | Promise<void>> = { setup, 'install-hooks': installHooks, start, status, logs };
if (commands[cmd]) { await commands[cmd](); }
else { console.log('用法: bridge <setup|install-hooks|start|status|logs>'); process.exit(cmd ? 1 : 0); }
```

- [ ] **Step 7: 构建并冒烟验证 CLI**

Run: `npm run build && node dist/cli.js`
Expected: 打印用法行，退出码 0。
Run: `node dist/cli.js status`
Expected: 若无配置文件，抛 "config not found, run: bridge setup"（预期行为）。

- [ ] **Step 8: Commit**

```bash
git add -A && git commit -m "feat: bridge CLI（setup/install-hooks/start/status/logs）与 hook 转发脚本"
```

---

### Task 16: 收尾——launchd、README、手动验收清单

**Files:**
- Create: `assets/com.younian.bridge.plist`, `README.md`, `docs/manual-acceptance.md`

**Interfaces:**
- Consumes: 全部前序任务的交付物。

- [ ] **Step 1: 写 `assets/com.younian.bridge.plist`**

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.younian.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>REPLACE_WITH_ABS_PATH/dist/cli.js</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/tmp/bridge.err.log</string>
</dict>
</plist>
```

README 中说明：`REPLACE_WITH_ABS_PATH` 替换为仓库绝对路径、node 路径用 `which node` 的结果，`launchctl load ~/Library/LaunchAgents/com.younian.bridge.plist` 启用（可选，不装则手动 `bridge start`）。

- [ ] **Step 2: 写 `README.md`**

内容必须包含：项目一句话简介；架构图（从 spec 复制）；安装步骤（`npm i && npm run build && npm link`）；飞书应用创建步骤（企业自建应用 → 开机器人 → 权限 `im:message`、`im:message:send_as_bot` → 事件订阅选"长连接"→ 订阅 `im.message.receive_v1`、回调选长连接方式接收 `card.action.trigger` → 发布版本）；`bridge setup` / `bridge install-hooks` / `bridge start` 三步走；线程命令表（/quiet /normal /verbose /status /stop /now）；已知边界（活跃会话不能注入、回电脑先切会话刷新、桌面 App hooks 可能不触发的降级说明——引用 spec §10）。

- [ ] **Step 3: 写 `docs/manual-acceptance.md`（真机端到端验收清单）**

```markdown
# 手动验收清单（真机）

前置：bridge setup 完成、install-hooks 完成、bridge start 运行中、飞书收到过测试消息。

- [ ] 1. 终端 `claude` 开新会话，说一句话 → 飞书单聊出现根消息卡片（🟢，标题=首条 prompt）
- [ ] 2. 本地聊两轮 → normal 档下线程里收到每轮 assistant 回复摘要
- [ ] 3. 退出 claude（Ctrl+C / /exit）→ 根卡片变 🌙
- [ ] 4. 在线程里发"把 README 的错别字修一下" → 卡片变 ⚙️，线程陆续收到进度与最终结果，完成后回 🌙
- [ ] 5. 终端 `claude --resume` 打开该会话 → 飞书驱动的轮次完整在历史里
- [ ] 6. 在线程发一条会触发权限的指令（如"跑 rm -rf /tmp/testdir"）→ 收到红色审批卡片 → 点拒绝 → agent 收到拒绝并调整
- [ ] 7. 点审批卡片"允许" → 工具执行成功
- [ ] 8. /quiet 后再驱动一轮 → 中间文本不推，只推最终结果
- [ ] 9. /status → 返回状态/队列信息
- [ ] 10. 桌面 App 开新会话 → 观察是否出现根卡片（hooks 路径）；若无，等 watcher 发现（转录路径）也算通过，并记录 hooks 是否触发（spec §10 验证项 1）
- [ ] 11. 桌面 App 会话保持打开、人为等 10 分钟静默 → 从飞书发消息 → 能续跑；回桌面 App 切换会话 → 新轮次可见（spec 中的人工约定）
- [ ] 12. bridge-running 时连发 3 条消息 → 提示排队，完成后合并为一轮投递
- [ ] 13. 杀掉 daemon 再启动 → 收到"上一轮已中断"提示（若当时有运行中轮次），排队消息自动投递
- [ ] 14. 验证 `claude --resume <id> -p` 默认不 fork session id（spec §10 验证项 2）：跑一轮后 `ls ~/.claude/projects/<proj>/` 确认没有新增 jsonl
```

- [ ] **Step 4: 全量测试 + 构建**

Run: `npm test && npm run build`
Expected: 全部 PASS，构建无错误。

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "docs: README、launchd 模板与手动验收清单"
```

---

## Self-Review 记录

- **Spec 覆盖**：连接器(T14)、注册表(T3)、状态机/路由(T5,T13)、Runner(T11)、权限 MCP(T9,T10)、hooks 安装与 hook.js(T15)、转录监听(T12)、卡片与档位(T6,T13)、线程命令(T7)、owner 校验(T13 规则5)、重试(T14)、恢复对账(T13 规则10)、归档(T13 规则11)、截断(T6)、launchd/验收(T16)。spec §10 的 5 个验证项：1/2 进入验收清单（T16），3(/stop 落盘) 在验收 6-7 中顺带观察，4/5 由 Runner 解析容错兜底。
- **占位符扫描**：Task 13 Step 3 的骨架中方法体标注"规则 N"——规则本身在同一任务内完整定义（11 条行为规则含具体文案与分支），实现者无需外部信息；其余任务代码完整。
- **类型一致性**：`HookEvent` 字段用 snake_case（与 Claude Code hook 输入一致），`ppid` 由 hook.js 注入——T1 定义、T9/T13/T15 使用一致；`FeishuPort` 五个方法在 T8 定义、T13/T14 实现与调用一致；`handlePermissionRequest` 签名在 T13 测试与实现一致。
