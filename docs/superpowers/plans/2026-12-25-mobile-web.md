# 手机端网页客户端 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 bridge 加一个手机网页客户端：会话列表、按项目筛选、聊天、审批、停止、新会话，飞书保留全部功能并负责提醒。

**Architecture:** daemon 内新增一个只监听 127.0.0.1:8748 的网页服务（静态页面 + JSON 接口 + SSE 事件流），由用户自己的公网隧道指向它；现有 8747 端口不变、不暴露。聊天内容只从转录文件读取，事件流只发「有变化」的通知，页面收到后增量拉取。网页发的消息带 `web` 来源，走和飞书同一条排队、桌面协调、续跑路径。

**Tech Stack:** Node 20+、TypeScript（ESM，`tsc` 编译）、better-sqlite3、vitest；前端原生 JS 模块，不打包；`marked` + `dompurify` 渲染 Markdown。

设计文档：`docs/superpowers/specs/2026-12-25-mobile-web-design.md`
视觉稿：<https://claude.ai/artifact/CrvHMZvaB2K86V9XPwcDV3>

## Global Constraints

- **不要在这个工作区里运行 `bridge start` 或 `npm run dev start`。** 用户的 daemon 正在本机运行，再起一个会抢占 8747 端口，并抢走飞书长连接的事件。前端联调只用 Task 10 的演示服务（端口 8749）。
- 源码是 ESM：相对导入必须带 `.js` 后缀（如 `import { x } from './catalog.js'`）。
- 测试命令：`npm test`（全部）或 `npx vitest run tests/<文件>`（单个）。类型检查：`npm run build`。每个任务结束时两者都要通过。
- 网页服务只监听 `127.0.0.1`，默认端口 `8748`；现有 `8747` 端口的行为不变。
- 接口鉴权：`/api/*` 除 `POST /api/login` 外都要求有效设备 Cookie，否则 401。
- Cookie 名 `bridge_device`，属性 `HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`，请求的 Host 不是本机地址时再加 `Secure`。数据库只存 SHA-256 哈希。
- 登录令牌：5 分钟有效、单次使用、只存内存、最多 5 个未使用。登录失败 10 分钟内 10 次则锁定 10 分钟。
- 所有 POST 要求 `Content-Type: application/json`，且 `Origin` 的主机是 `publicUrl` 的主机或本机地址。
- `Host` 必须是 `publicUrl` 的主机或本机地址（`127.0.0.1`、`localhost`、`[::1]`，端口任意），否则 403。
- 设计文档 4.1 的假设（无头运行时转录逐条实时写入）没有在计划阶段实测：实测需要在本机再起一个 claude 进程，留给真机验收第 29 项。实现上不依赖它：runner 的每个回调都会发 `activity` 事件，页面在有轮次运行时每 4 秒兜底拉一次增量，所以最坏情况是内容出现得晚，不会丢。
- 第一版不做：网页上传图片、网页后台推送、多用户、深色模式、Service Worker、管理隧道进程。
- 界面文案用简体中文。提交信息沿用仓库风格（`feat: …`、`refactor: …`、`docs: …`），末尾加一行 `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`。

## 文件结构

| 文件 | 新建/修改 | 职责 |
|---|---|---|
| `src/config.ts` | 改 | 新增 `webPort`、`publicUrl` |
| `src/types.ts` | 改 | 新增 `MessageOrigin`、`WebDeviceRow` |
| `src/db.ts` | 改 | `queue.origin`、`queueOrigin`、`queuedTexts`、`web_devices` 读写 |
| `src/catalog.ts` | 新建 | 会话目录：扫描转录、标题、项目、最后对话时间、预览（自 daemon 抽出） |
| `src/history.ts` | 新建 | 转录 → 聊天条目，按字节游标翻页 |
| `src/web/backend.ts` | 新建 | `WebBackend` 接口与接口数据类型 |
| `src/web/auth.ts` | 新建 | 登录令牌、设备登录态、限流 |
| `src/web/server.ts` | 新建 | HTTP 服务：静态文件、路由、鉴权、SSE |
| `src/desktop.ts` | 改 | `DesktopOps.allProcs()` |
| `src/daemon.ts` | 改 | 消息来源、事件、提醒规则、审批视图、`webBackend()` |
| `src/feishu/commands.ts`、`src/feishu/cards.ts` | 改 | 「网页」命令与登录链接卡片 |
| `src/hooks/endpoint.ts` | 改 | 本机 `GET /web/login-link` |
| `src/cli.ts` | 改 | 启动网页服务、`bridge web-link` |
| `web/index.html`、`web/style.css`、`web/app.js`、`web/manifest.webmanifest`、`web/icon.svg` | 新建 | 前端 |
| `tests/helpers/web-demo.ts` | 新建 | 前端联调用的演示服务（假数据） |
| `tests/*.test.ts` | 新建/改 | 见各任务 |
| `README.md`、`docs/manual-acceptance.md` | 改 | 使用说明与验收清单 |

---

### Task 1: 配置与数据库

**Files:**
- Modify: `src/config.ts`、`src/types.ts`、`src/db.ts`
- Test: `tests/config.test.ts`、`tests/db.test.ts`

**Interfaces:**
- Produces:
  - `BridgeConfig.webPort: number`（默认 8748）、`BridgeConfig.publicUrl: string`（默认 `''`）
  - `type MessageOrigin = 'feishu' | 'web'`
  - `interface WebDeviceRow { tokenHash: string; userAgent: string; createdAt: number; lastSeenAt: number }`
  - `Registry.enqueue(id, text, now, origin?: MessageOrigin)`（默认 `'feishu'`）
  - `Registry.queueOrigin(id): MessageOrigin | null`（队列为空返回 null；全部是 web 才返回 `'web'`）
  - `Registry.queuedTexts(id): string[]`
  - `Registry.addWebDevice(tokenHash, userAgent, now)`、`getWebDevice(tokenHash)`、`touchWebDevice(tokenHash, now)`、`listWebDevices()`、`deleteWebDevice(tokenHash)`、`clearWebDevices()`

- [ ] **Step 1: 写失败的测试**

在 `tests/config.test.ts` 末尾追加（顶部缺的 import 一并补上：`fs`、`os`、`path`、`loadConfig`、`saveConfig`）：

```ts
test('web defaults: webPort 8748 and empty publicUrl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cfg-web-'));
  saveConfig({ appId: 'a', appSecret: 's', ownerOpenId: 'ou' }, dir);
  const cfg = loadConfig(dir);
  expect(cfg.webPort).toBe(8748);
  expect(cfg.publicUrl).toBe('');
});
```

在 `tests/db.test.ts` 末尾追加：

```ts
test('queue remembers origin; a batch is web-origin only when every message is', () => {
  const r = reg();
  r.upsertSession({ sessionId: 's1', projectDir: '/p', transcriptPath: '/t.jsonl', now: 1 });
  expect(r.queueOrigin('s1')).toBeNull();
  r.enqueue('s1', 'a', 1, 'web');
  expect(r.queueOrigin('s1')).toBe('web');
  r.enqueue('s1', 'b', 2);
  expect(r.queueOrigin('s1')).toBe('feishu');
  expect(r.queuedTexts('s1')).toEqual(['a', 'b']);
});

test('old queue table without the origin column is migrated', () => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-db-q-')), 'db.sqlite');
  const old = new Database(p);
  old.exec('CREATE TABLE queue (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL)');
  old.prepare('INSERT INTO queue (session_id, text, created_at) VALUES (?, ?, ?)').run('s1', 'old', 1);
  old.close();
  const r = new Registry(p);
  expect(r.queueOrigin('s1')).toBe('feishu');
  expect(r.queuedTexts('s1')).toEqual(['old']);
});

test('web devices: add, touch, list newest first, delete, clear', () => {
  const r = reg();
  r.addWebDevice('h1', 'iPhone', 100);
  r.addWebDevice('h2', 'iPad', 200);
  expect(r.getWebDevice('h1')).toEqual({ tokenHash: 'h1', userAgent: 'iPhone', createdAt: 100, lastSeenAt: 100 });
  r.touchWebDevice('h1', 300);
  expect(r.listWebDevices().map(d => d.tokenHash)).toEqual(['h1', 'h2']);
  r.deleteWebDevice('h1');
  expect(r.getWebDevice('h1')).toBeUndefined();
  r.clearWebDevices();
  expect(r.listWebDevices()).toEqual([]);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/config.test.ts tests/db.test.ts`
Expected: FAIL，报 `cfg.webPort` 为 undefined、`r.queueOrigin is not a function` 等。

- [ ] **Step 3: 实现**

`src/config.ts`：`BridgeConfig` 里加两个字段，`defaultsFor` 里加默认值。

```ts
  // BridgeConfig 内
  webPort: number;   // 手机网页服务端口，只监听 127.0.0.1
  publicUrl: string; // 公网隧道地址（如 https://bridge.example.com）；空串表示还没配置
```

```ts
  // defaultsFor 返回值内
    webPort: 8748,
    publicUrl: '',
```

`src/types.ts` 末尾追加：

```ts
export type MessageOrigin = 'feishu' | 'web';

export interface WebDeviceRow {
  tokenHash: string;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
}
```

`src/db.ts`：import 改为 `import type { MessageOrigin, SessionRow, SessionState, WebDeviceRow } from './types.js';`。在构造函数末尾（`topic_roots` 建表之后）追加：

```ts
    // 消息来源：网页发起的轮次不往飞书推正文。老库补列，老数据按飞书算
    const qcols = (this.db.prepare('PRAGMA table_info(queue)').all() as any[]).map(c => c.name);
    if (!qcols.includes('origin')) this.db.exec("ALTER TABLE queue ADD COLUMN origin TEXT NOT NULL DEFAULT 'feishu'");
    // 手机网页的已登录设备：只存 Cookie 的哈希
    this.db.exec(`CREATE TABLE IF NOT EXISTS web_devices (
      token_hash TEXT PRIMARY KEY, user_agent TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL)`);
```

把 `enqueue` 换成下面的版本，并在它后面加两个方法：

```ts
  enqueue(id: string, text: string, now: number, origin: MessageOrigin = 'feishu'): void {
    this.db.prepare('INSERT INTO queue (session_id, text, created_at, origin) VALUES (?, ?, ?, ?)').run(id, text, now, origin);
  }

  /** 队列里这批消息的来源：全部来自网页才算 web；队列为空返回 null */
  queueOrigin(id: string): MessageOrigin | null {
    const r = this.db.prepare("SELECT COUNT(*) n, SUM(origin = 'web') w FROM queue WHERE session_id = ?").get(id) as any;
    if (!r.n) return null;
    return r.w === r.n ? 'web' : 'feishu';
  }

  queuedTexts(id: string): string[] {
    return (this.db.prepare('SELECT text FROM queue WHERE session_id = ? ORDER BY id').all(id) as any[]).map(r => r.text);
  }
```

在 `close()` 之前加设备相关方法：

```ts
  addWebDevice(tokenHash: string, userAgent: string, now: number): void {
    this.db.prepare('INSERT OR REPLACE INTO web_devices (token_hash, user_agent, created_at, last_seen_at) VALUES (?, ?, ?, ?)')
      .run(tokenHash, userAgent, now, now);
  }

  getWebDevice(tokenHash: string): WebDeviceRow | undefined {
    const r = this.db.prepare('SELECT * FROM web_devices WHERE token_hash = ?').get(tokenHash) as any;
    return r ? { tokenHash: r.token_hash, userAgent: r.user_agent, createdAt: r.created_at, lastSeenAt: r.last_seen_at } : undefined;
  }

  touchWebDevice(tokenHash: string, now: number): void {
    this.db.prepare('UPDATE web_devices SET last_seen_at = ? WHERE token_hash = ?').run(now, tokenHash);
  }

  listWebDevices(): WebDeviceRow[] {
    return (this.db.prepare('SELECT * FROM web_devices ORDER BY last_seen_at DESC').all() as any[])
      .map(r => ({ tokenHash: r.token_hash, userAgent: r.user_agent, createdAt: r.created_at, lastSeenAt: r.last_seen_at }));
  }

  deleteWebDevice(tokenHash: string): void {
    this.db.prepare('DELETE FROM web_devices WHERE token_hash = ?').run(tokenHash);
  }

  clearWebDevices(): void {
    this.db.prepare('DELETE FROM web_devices').run();
  }
```

- [ ] **Step 4: 运行，确认通过**

Run: `npm test && npm run build`
Expected: 全部 PASS，`tsc` 无报错。

- [ ] **Step 5: 提交**

```bash
git add src/config.ts src/types.ts src/db.ts tests/config.test.ts tests/db.test.ts
git commit -m "feat: 网页客户端的配置项、消息来源与设备表" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 2: 抽出会话目录 `catalog.ts`

把 `daemon.ts` 里扫描转录、取标题、取项目名的代码原样搬到独立模块，飞书列表和网页列表共用。行为不变，现有测试就是回归保障；另外新增两个网页要用的方法（真实项目目录、预览）。

**Files:**
- Create: `src/catalog.ts`
- Modify: `src/daemon.ts`
- Test: `tests/catalog.test.ts`

**Interfaces:**
- Consumes: `Registry`、`DesktopOps`、`transcript.ts` 的 `extractCwd` / `extractFirstUserText` / `extractSummary` / `lastTurnAt` / `readTailTurns`
- Produces（都从 `src/catalog.ts` 导出）：
  - `PLACEHOLDER_TITLE`、`RECENT_MAX`、`isSyntheticText(t)`、`isBadTitle(t)`、`oneLine(t, max = 60)`
  - `interface TranscriptFile { sessionId: string; transcriptPath: string; mtimeMs: number }`
  - `class SessionCatalog`，构造参数 `{ projectsDir: string; reg: Registry; desktop: DesktopOps; now: () => number }`，方法：
    `scan(): TranscriptFile[]`、`extractTitle(tp): string | null`、`lastTalkAt(f): number`、`titleOf(f): string | null`、
    `labelParts(id, row?, f?): { title: string; proj: string }`、`labelFor(id, row?, f?): string`、`label(id): string`、`topicTitle(id): string`、
    `recentDirs(): string[]`、`projectDirOf(f, row?): string | null`、`preview(f): string`

- [ ] **Step 1: 写失败的测试**

新建 `tests/catalog.test.ts`：

```ts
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
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/catalog.test.ts`
Expected: FAIL，`Cannot find module '../src/catalog.js'`。

- [ ] **Step 3: 新建 `src/catalog.ts`**

```ts
// 会话目录：扫描 ~/.claude/projects 下的转录，给出标题、项目、最后对话时间和预览。
// 飞书的会话列表卡片和手机网页的会话列表共用。
import fs from 'node:fs';
import path from 'node:path';
import type { Registry } from './db.js';
import type { DesktopOps } from './desktop.js';
import { extractCwd, extractFirstUserText, extractSummary, lastTurnAt, readTailTurns } from './transcript.js';
import type { SessionRow } from './types.js';

export const PLACEHOLDER_TITLE = '新会话';
export const RECENT_MAX = 80;       // 最近会话最多看多少个转录
const DESK_INDEX_TTL_MS = 30_000;   // 桌面会话标题索引缓存

// 合成消息（命令注入/skill 注入/系统提示）不适合做标题
export function isSyntheticText(t: string): boolean {
  return t.startsWith('<') || t.startsWith('Caveat:') || t.startsWith('Base directory for this skill');
}

// 占位或从合成消息误抓的标题，允许后续活动时重新提取
export function isBadTitle(t: string | null): boolean {
  return !t || t === PLACEHOLDER_TITLE || isSyntheticText(t);
}

export function oneLine(t: string, max = 60): string {
  const s = t.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export interface TranscriptFile { sessionId: string; transcriptPath: string; mtimeMs: number }

export class SessionCatalog {
  private deskCache?: { at: number; index: Map<string, string> };
  private turnAtCache = new Map<string, { mtimeMs: number; at: number }>();
  private previewCache = new Map<string, { mtimeMs: number; text: string }>();
  private cwdCache = new Map<string, string>();

  constructor(private d: { projectsDir: string; reg: Registry; desktop: DesktopOps; now: () => number }) {}

  // 所有会话转录（只看项目目录下一层，子代理转录在更深的目录里），按修改时间倒序
  scan(): TranscriptFile[] {
    const out: TranscriptFile[] = [];
    let projs: string[] = [];
    try { projs = fs.readdirSync(this.d.projectsDir); } catch { return out; }
    for (const p of projs) {
      const abs = path.join(this.d.projectsDir, p);
      let names: string[] = [];
      try { names = fs.readdirSync(abs); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        const tp = path.join(abs, n);
        try { out.push({ sessionId: n.slice(0, -6), transcriptPath: tp, mtimeMs: fs.statSync(tp).mtimeMs }); } catch { /* 刚删 */ }
      }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  extractTitle(transcriptPath: string): string | null {
    const s = extractSummary(transcriptPath) ?? extractFirstUserText(transcriptPath, isSyntheticText);
    return s ? oneLine(s) : null;
  }

  // 最后一次对话的时间（读转录尾部，按文件修改时间缓存）；读不到就退回文件修改时间
  lastTalkAt(f: TranscriptFile): number {
    const c = this.turnAtCache.get(f.transcriptPath);
    if (c && c.mtimeMs === f.mtimeMs) return c.at;
    const at = Math.min(lastTurnAt(f.transcriptPath) ?? f.mtimeMs, f.mtimeMs);
    this.turnAtCache.set(f.transcriptPath, { mtimeMs: f.mtimeMs, at });
    return at;
  }

  private deskIndex(): Map<string, string> {
    if (!this.deskCache || this.d.now() - this.deskCache.at > DESK_INDEX_TTL_MS) {
      this.deskCache = { at: this.d.now(), index: this.d.desktop.desktopIndex() };
    }
    return this.deskCache.index;
  }

  // 标题优先级：桌面 App 标题 > 已登记标题 > 转录摘要 / 首条提问；都没有说明是空白会话
  titleOf(f: TranscriptFile): string | null {
    const desk = this.deskIndex().get(f.sessionId);
    if (desk) return desk;
    const row = this.d.reg.getSession(f.sessionId);
    if (row && !isBadTitle(row.title)) return row.title;
    return this.extractTitle(f.transcriptPath);
  }

  labelParts(id: string, row?: SessionRow, f?: TranscriptFile): { title: string; proj: string } {
    const title = this.deskIndex().get(id)
      ?? (row && !isBadTitle(row.title) ? row.title : null)
      ?? (f ? this.titleOf(f) : null)
      ?? PLACEHOLDER_TITLE;
    let proj = '';
    if (row && row.projectDir !== path.dirname(row.transcriptPath)) proj = path.basename(row.projectDir);
    else {
      const tp = row?.transcriptPath ?? f?.transcriptPath;
      const cwd = tp ? extractCwd(tp) : null;
      proj = cwd ? path.basename(cwd) : (tp ? path.basename(path.dirname(tp)).split('-').filter(Boolean).pop() ?? '' : '');
    }
    return { title, proj };
  }

  labelFor(id: string, row?: SessionRow, f?: TranscriptFile): string {
    const { title, proj } = this.labelParts(id, row, f);
    return proj ? `[${proj}] ${oneLine(title, 40)}` : oneLine(title, 40);
  }

  label(id: string): string {
    return this.labelFor(id, this.d.reg.getSession(id));
  }

  // 话题标题：事情放最前面，项目名放后面（话题列表会截断，前缀会把要紧的部分挤掉）
  topicTitle(id: string): string {
    const { title, proj } = this.labelParts(id, this.d.reg.getSession(id));
    return proj ? `${oneLine(title, 30)} · ${proj}` : oneLine(title, 30);
  }

  // 最近会话里出现过的真实项目目录（新会话选目录用）
  recentDirs(): string[] {
    const dirs: string[] = [];
    for (const f of this.scan().slice(0, RECENT_MAX)) {
      const cwd = this.projectDirOf(f, this.d.reg.getSession(f.sessionId));
      if (cwd && !dirs.includes(cwd) && fs.existsSync(cwd)) dirs.push(cwd);
      if (dirs.length >= 10) break;
    }
    return dirs;
  }

  // 会话的真实项目目录：登记过就用登记的，否则读转录里的 cwd（不会变，读到后缓存）
  projectDirOf(f: TranscriptFile, row?: SessionRow): string | null {
    if (row && row.projectDir !== path.dirname(row.transcriptPath)) return row.projectDir;
    const hit = this.cwdCache.get(f.transcriptPath);
    if (hit) return hit;
    const cwd = extractCwd(f.transcriptPath);
    if (cwd) this.cwdCache.set(f.transcriptPath, cwd);
    return cwd;
  }

  // 列表里的一行预览：最后一条助手消息的首行，没有就用最后一条用户消息；按文件修改时间缓存
  preview(f: TranscriptFile): string {
    const c = this.previewCache.get(f.transcriptPath);
    if (c && c.mtimeMs === f.mtimeMs) return c.text;
    const turns = readTailTurns(f.transcriptPath).filter(t => !(t.type === 'user' && isSyntheticText(t.text)));
    const last = [...turns].reverse().find(t => t.type === 'assistant') ?? turns[turns.length - 1];
    const text = last ? oneLine(last.text.trim().split('\n')[0], 80) : '';
    this.previewCache.set(f.transcriptPath, { mtimeMs: f.mtimeMs, text });
    return text;
  }
}
```

- [ ] **Step 4: 让 daemon 改用 catalog**

在 `src/daemon.ts` 里：

1. 删除这些顶层定义（已搬到 catalog）：常量 `DESK_INDEX_TTL_MS`、`RECENT_MAX`、`PLACEHOLDER_TITLE`；函数 `isSyntheticText`、`isBadTitle`、`oneLine`；接口 `TranscriptFile`。
2. `./transcript.js` 的 import 里去掉不再直接使用的 `extractFirstUserText`、`extractSummary`、`lastTurnAt`（保留 `extractCwd`、`firstLineKey`、`readIncremental`、`readTailTurns`）。新增：

```ts
import {
  PLACEHOLDER_TITLE, RECENT_MAX, SessionCatalog, isBadTitle, isSyntheticText, oneLine, type TranscriptFile,
} from './catalog.js';
```

3. 类里删除字段 `deskCache`、`turnAtCache`，新增字段 `private catalog: SessionCatalog;`，在构造函数里（`this.titleFn = …` 那行之后）初始化：

```ts
    this.catalog = new SessionCatalog({ projectsDir: d.cfg.projectsDir, reg: d.registry, desktop: this.desktop, now: this.now });
```

4. 删除这些方法的定义：`extractTitle`、`recentDirs`、`scanTranscripts`、`lastTalkAt`、`deskIndex`、`titleOf`、`labelFor`、`topicTitle`、`labelParts`、`label`。
5. 把剩余的调用改到 catalog 上：

```bash
sed -i '' -E 's/this\.(extractTitle|titleOf|lastTalkAt|labelFor|label|topicTitle|recentDirs)\(/this.catalog.\1(/g; s/this\.scanTranscripts\(/this.catalog.scan(/g' src/daemon.ts
```

然后确认没有残留：

Run: `grep -nE "scanTranscripts|deskIndex|turnAtCache|deskCache" src/daemon.ts`
Expected: 无输出。

- [ ] **Step 5: 运行，确认通过**

Run: `npm test && npm run build`
Expected: 全部 PASS（包括原有的 `daemon.test.ts`），`tsc` 无报错。

- [ ] **Step 6: 提交**

```bash
git add src/catalog.ts src/daemon.ts tests/catalog.test.ts
git commit -m "refactor: 会话目录逻辑从 daemon 抽到 catalog，供网页列表复用" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 3: 转录历史 `history.ts`

**Files:**
- Create: `src/history.ts`
- Test: `tests/history.test.ts`

**Interfaces:**
- Consumes: `isSyntheticText`（`src/catalog.ts`）、`describeTool(name, input)`（`src/progress.ts`）
- Produces：
  - `type HistoryItem = { kind: 'user'; text: string; at: number | null } | { kind: 'assistant'; text: string; at: number | null } | { kind: 'tools'; steps: string[]; at: number | null }`
  - `interface HistoryPage { items: HistoryItem[]; startCursor: number; endCursor: number }`
  - `parseItems(text: string): HistoryItem[]`
  - `readHistory(filePath: string, q?: { before?: number; after?: number }, chunk?: number): HistoryPage`
    - 不带参数：文件尾部一块；`before`：该游标之前的一块；`after`：该游标之后到最后一个完整行。
    - 游标是字节偏移，都对齐到整行。`startCursor === 0` 表示已到文件开头。文件不存在返回空页。

- [ ] **Step 1: 写失败的测试**

新建 `tests/history.test.ts`：

```ts
import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseItems, readHistory } from '../src/history.js';

const user = (text: string, extra: object = {}) => JSON.stringify({ type: 'user', timestamp: '2026-12-25T06:00:00Z', ...extra, message: { role: 'user', content: text } });
const asst = (content: object[]) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-25T06:00:05Z', message: { role: 'assistant', content } });
const text = (t: string) => ({ type: 'text', text: t });
const tool = (name: string, input: object) => ({ type: 'tool_use', name, input });
const toolResult = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } });

function file(lines: string[], tail = ''): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-h-')), 't.jsonl');
  fs.writeFileSync(p, lines.map(l => l + '\n').join('') + tail);
  return p;
}

test('parseItems keeps real turns, merges consecutive tool calls, drops synthetic and tool-result lines', () => {
  const items = parseItems([
    user('<command-message>x</command-message>'),
    user('注入', { isMeta: true }),
    user('修复登录超时'),
    asst([text('我先看下代码。')]),
    asst([tool('Read', { file_path: '/p/src/auth.ts' })]),
    toolResult,
    asst([tool('Bash', { command: 'npm test', description: '跑测试' })]),
    toolResult,
    asst([{ type: 'thinking', thinking: '…' }, text('改好了。')]),
    'not json',
  ].join('\n'));
  expect(items.map(i => i.kind)).toEqual(['user', 'assistant', 'tools', 'assistant']);
  expect(items[0]).toMatchObject({ kind: 'user', text: '修复登录超时', at: Date.parse('2026-12-25T06:00:00Z') });
  expect((items[2] as any).steps).toEqual(['📖 Read：auth.ts', '💻 Bash：跑测试']);
  expect(items[3]).toMatchObject({ text: '改好了。' });
});

test('tail page, then older pages by cursor until the start of the file', () => {
  const lines = Array.from({ length: 6 }, (_, i) => user(`消息 ${i}`));
  const p = file(lines);
  const lineLen = Buffer.byteLength(lines[0]) + 1;
  const chunk = lineLen * 2 + 5; // 每页能容纳 2 个完整行
  const tail = readHistory(p, {}, chunk);
  expect(tail.items.map(i => (i as any).text)).toEqual(['消息 4', '消息 5']);
  expect(tail.endCursor).toBe(fs.statSync(p).size);
  const older = readHistory(p, { before: tail.startCursor }, chunk);
  expect(older.items.map(i => (i as any).text)).toEqual(['消息 2', '消息 3']);
  const oldest = readHistory(p, { before: older.startCursor }, chunk);
  expect(oldest.items.map(i => (i as any).text)).toEqual(['消息 0', '消息 1']);
  expect(oldest.startCursor).toBe(0);
});

test('after cursor returns only complete new lines and advances the cursor', () => {
  const p = file([user('第一条')]);
  const first = readHistory(p);
  expect(first.items.length).toBe(1);
  fs.appendFileSync(p, user('第二条') + '\n' + '{"type":"user","mess');
  const next = readHistory(p, { after: first.endCursor });
  expect(next.items.map(i => (i as any).text)).toEqual(['第二条']);
  const again = readHistory(p, { after: next.endCursor });
  expect(again.items).toEqual([]);
  expect(again.endCursor).toBe(next.endCursor);
});

test('a line longer than the chunk is still returned whole; a missing file is an empty page', () => {
  const p = file([user('短'), user('长'.repeat(500))]);
  const page = readHistory(p, {}, 64); // 块比最后一行小：自动加倍，直到拿到完整的行
  expect(page.items.map(i => (i as any).text.length)).toEqual([1, 500]);
  expect(page.startCursor).toBe(0);
  expect(readHistory('/nope/x.jsonl')).toEqual({ items: [], startCursor: 0, endCursor: 0 });
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/history.test.ts`
Expected: FAIL，`Cannot find module '../src/history.js'`。

- [ ] **Step 3: 新建 `src/history.ts`**

```ts
// 手机网页的聊天内容：把转录解析成条目，按字节游标翻页。
// 转录是唯一来源，电脑、飞书、网页驱动的轮次因此显示一致。
import fs from 'node:fs';
import { isSyntheticText } from './catalog.js';
import { describeTool } from './progress.js';

export type HistoryItem =
  | { kind: 'user'; text: string; at: number | null }
  | { kind: 'assistant'; text: string; at: number | null }
  | { kind: 'tools'; steps: string[]; at: number | null };

export interface HistoryPage { items: HistoryItem[]; startCursor: number; endCursor: number }

const CHUNK = 262_144;

export function parseItems(text: string): HistoryItem[] {
  const items: HistoryItem[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let j: any;
    try { j = JSON.parse(line); } catch { continue; } // 坏行、半行
    if (j.isMeta || j.isSidechain || !j.message) continue;
    const t = typeof j.timestamp === 'string' ? Date.parse(j.timestamp) : NaN;
    const at = Number.isNaN(t) ? null : t;
    const content = j.message.content;
    if (j.type === 'user') {
      // 工具结果也是 user 行，但没有文字块，这里自然被跳过
      const body = typeof content === 'string' ? content
        : Array.isArray(content) ? content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('') : '';
      if (body.trim() && !isSyntheticText(body)) items.push({ kind: 'user', text: body, at });
    } else if (j.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          items.push({ kind: 'assistant', text: b.text, at });
        } else if (b?.type === 'tool_use' && b.name) {
          const step = describeTool(String(b.name), b.input ?? {});
          const last = items[items.length - 1];
          if (last?.kind === 'tools') last.steps.push(step); // 连续的工具调用合并成一条
          else items.push({ kind: 'tools', steps: [step], at });
        }
      }
    }
  }
  return items;
}

function readRange(fd: number, from: number, to: number): Buffer {
  const buf = Buffer.alloc(Math.max(0, to - from));
  if (buf.length) fs.readSync(fd, buf, 0, buf.length, from);
  return buf;
}

export function readHistory(filePath: string, q: { before?: number; after?: number } = {}, chunk = CHUNK): HistoryPage {
  let size: number;
  try { size = fs.statSync(filePath).size; } catch { return { items: [], startCursor: 0, endCursor: 0 }; }
  const clamp = (n: number) => Math.min(Math.max(0, Math.floor(n)), size);
  const fd = fs.openSync(filePath, 'r');
  try {
    if (q.after != null) {
      const from = clamp(q.after);
      const buf = readRange(fd, from, size);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl < 0) return { items: [], startCursor: from, endCursor: from }; // 只有写到一半的行
      return { items: parseItems(buf.subarray(0, lastNl + 1).toString('utf8')), startCursor: from, endCursor: from + lastNl + 1 };
    }
    const tail = q.before == null;
    const end = tail ? size : clamp(q.before!);
    for (let len = chunk; ; len *= 2) {
      const start = Math.max(0, end - len);
      let buf = readRange(fd, start, end);
      if (tail) buf = buf.subarray(0, buf.lastIndexOf(0x0a) + 1); // 丢掉末尾写到一半的行
      const realEnd = start + buf.length;
      if (start === 0) return { items: parseItems(buf.toString('utf8')), startCursor: 0, endCursor: realEnd };
      const firstNl = buf.indexOf(0x0a);
      if (firstNl >= 0 && firstNl < buf.length - 1) { // 丢掉被截断的首行
        return { items: parseItems(buf.subarray(firstNl + 1).toString('utf8')), startCursor: start + firstNl + 1, endCursor: realEnd };
      }
      // 这一块里没有完整的行（单行比块还长）：加倍重读
    }
  } finally { fs.closeSync(fd); }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `npx vitest run tests/history.test.ts && npm run build`
Expected: 4 个测试 PASS，`tsc` 无报错。

- [ ] **Step 5: 提交**

```bash
git add src/history.ts tests/history.test.ts
git commit -m "feat: 转录解析成聊天条目并按游标翻页" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 4: 接口类型与登录鉴权

**Files:**
- Create: `src/web/backend.ts`、`src/web/auth.ts`
- Test: `tests/web-auth.test.ts`

**Interfaces:**
- Consumes: `Registry` 的设备方法（Task 1）、`HistoryPage`（Task 3）
- Produces：
  - `src/web/backend.ts`：`SessionStatus`、`Driver`、`PendingView`、`SessionView`、`SessionGroups`、`ProjectItem`、`HistoryResponse`、`SendResult`、`PermissionAnswer`、`WebEvent`、`NotFoundError`、`BadRequestError`、`WebBackend`（完整定义见 Step 3）
  - `src/web/auth.ts`：
    - `DEVICE_MAX_AGE_S = 2592000`
    - `type LoginResult = { ok: true; cookie: string } | { ok: false; reason: 'invalid' | 'locked' }`
    - `class WebAuth`，构造 `(reg: Registry, now?: () => number)`，方法 `issueLoginToken(): string`、`login(token, userAgent): LoginResult`、`verify(cookie: string | undefined): boolean`、`logout(cookie)`、`logoutAll()`、`devices(currentCookie?): Array<{ userAgent: string; createdAt: number; lastSeenAt: number; current: boolean }>`

- [ ] **Step 1: 写失败的测试**

新建 `tests/web-auth.test.ts`：

```ts
import { beforeEach, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';
import { WebAuth } from '../src/web/auth.js';

let reg: Registry, auth: WebAuth, clock: { t: number };
beforeEach(() => {
  reg = new Registry(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-auth-')), 'db.sqlite'));
  clock = { t: 1_000_000 };
  auth = new WebAuth(reg, () => clock.t);
});
const ok = (r: any): string => { expect(r.ok).toBe(true); return r.cookie; };

test('a login token works exactly once and expires after 5 minutes', () => {
  const t = auth.issueLoginToken();
  const cookie = ok(auth.login(t, 'iPhone'));
  expect(auth.verify(cookie)).toBe(true);
  expect(auth.login(t, 'iPhone')).toEqual({ ok: false, reason: 'invalid' });
  const t2 = auth.issueLoginToken();
  clock.t += 300_001;
  expect(auth.login(t2, 'iPhone')).toEqual({ ok: false, reason: 'invalid' });
});

test('only the hash of the cookie is stored', () => {
  const cookie = ok(auth.login(auth.issueLoginToken(), 'iPhone'));
  const stored = reg.listWebDevices();
  expect(stored.length).toBe(1);
  expect(stored[0].tokenHash).toBe(createHash('sha256').update(cookie).digest('hex'));
  expect(JSON.stringify(stored)).not.toContain(cookie);
});

test('device login slides: valid within 30 days of last use, gone after', () => {
  const cookie = ok(auth.login(auth.issueLoginToken(), 'iPhone'));
  clock.t += 29 * 86_400_000;
  expect(auth.verify(cookie)).toBe(true);
  clock.t += 29 * 86_400_000;
  expect(auth.verify(cookie)).toBe(true);
  clock.t += 31 * 86_400_000;
  expect(auth.verify(cookie)).toBe(false);
  expect(reg.listWebDevices()).toEqual([]);
  expect(auth.verify(undefined)).toBe(false);
  expect(auth.verify('garbage')).toBe(false);
});

test('at most 5 outstanding tokens: the oldest is dropped', () => {
  const first = auth.issueLoginToken();
  for (let i = 0; i < 5; i++) auth.issueLoginToken();
  expect(auth.login(first, 'x')).toEqual({ ok: false, reason: 'invalid' });
});

test('10 failures within 10 minutes lock login for 10 minutes', () => {
  for (let i = 0; i < 10; i++) expect(auth.login('bad', 'x')).toEqual({ ok: false, reason: 'invalid' });
  const t = auth.issueLoginToken();
  expect(auth.login(t, 'x')).toEqual({ ok: false, reason: 'locked' });
  clock.t += 600_001;
  ok(auth.login(auth.issueLoginToken(), 'x')); // 锁定期过后，新令牌可以正常登录
});

test('logout removes one device, logoutAll removes all; devices marks the current one', () => {
  const a = ok(auth.login(auth.issueLoginToken(), 'iPhone'));
  clock.t += 1000;
  const b = ok(auth.login(auth.issueLoginToken(), 'iPad'));
  expect(auth.devices(b).map(d => [d.userAgent, d.current])).toEqual([['iPad', true], ['iPhone', false]]);
  auth.logout(a);
  expect(auth.verify(a)).toBe(false);
  expect(auth.verify(b)).toBe(true);
  auth.logoutAll();
  expect(auth.verify(b)).toBe(false);
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/web-auth.test.ts`
Expected: FAIL，`Cannot find module '../src/web/auth.js'`。

- [ ] **Step 3: 新建 `src/web/backend.ts`**

```ts
// 手机网页服务看到的全部能力。daemon 实现它，测试里用假实现替换。
import type { HistoryPage } from '../history.js';

export type SessionStatus = 'pending' | 'running' | 'open' | 'idle';
export type Driver = 'web' | 'feishu' | 'desktop';

/** 挂起的审批或选择题 */
export interface PendingView {
  requestId: string;
  kind: 'permission' | 'choice';
  toolName: string;
  preview: string;   // 列表和卡片上显示的内容。审批：工具输入；选择题：问题
  question?: string; // 仅选择题
  options?: Array<{ label: string; description?: string }>;
}

export interface SessionView {
  id: string;
  title: string;
  project: string;           // 项目名（目录名）
  projectDir: string | null; // 真实项目目录
  status: SessionStatus;
  driver: Driver | null;     // 谁在驱动正在跑的这一轮
  preview: string;
  lastAt: number;            // 最后一次对话时间（epoch ms）
  queued: number;
  pending: PendingView | null;
}

export interface SessionGroups {
  attention: SessionView[];
  running: SessionView[];
  pinned: SessionView[];
  recent: SessionView[];
}

export interface ProjectItem { dir: string; name: string; sessions: number; running: number; pending: number }

export interface HistoryResponse extends HistoryPage { queued: string[]; session: SessionView }

export type SendResult =
  | { status: 'started' | 'answered' }
  | { status: 'queued'; reason: 'desktop-busy' | 'busy' | 'concurrency' };

export type PermissionAnswer = { decision: 'allow' | 'deny'; message?: string } | { choice: string };

/** 事件只做通知，不带对话内容；页面收到后自己拉增量 */
export type WebEvent =
  | { type: 'activity'; sessionId: string }
  | { type: 'session'; sessionId: string }
  | { type: 'permission'; sessionId: string; requestId: string; state: 'pending' | 'resolved' }
  | { type: 'notice'; sessionId: string; text: string };

export class NotFoundError extends Error {}
export class BadRequestError extends Error {}

export interface WebBackend {
  listSessions(project?: string): SessionGroups;
  listProjects(): ProjectItem[];
  getSession(sessionId: string): SessionView | null;
  /** 会话不存在抛 NotFoundError */
  history(sessionId: string, q: { before?: number; after?: number }): HistoryResponse;
  /** 会话不存在抛 NotFoundError */
  sendMessage(sessionId: string, text: string): Promise<SendResult>;
  /** 目录不合法抛 BadRequestError */
  newSession(projectDir: string, text: string): Promise<{ sessionId: string }>;
  stop(sessionId: string): string;
  /** 请求已被处理返回 false */
  answerPermission(requestId: string, answer: PermissionAnswer): boolean;
  subscribe(listener: (ev: WebEvent) => void): () => void;
  setPageVisible(visible: boolean): void;
  onDeviceLogin(userAgent: string): void;
}
```

- [ ] **Step 4: 新建 `src/web/auth.ts`**

```ts
// 手机网页的登录：飞书发来的一次性令牌换设备 Cookie。
import { createHash, randomBytes } from 'node:crypto';
import type { Registry } from '../db.js';

const TOKEN_TTL_MS = 300_000;          // 登录令牌 5 分钟有效
const MAX_TOKENS = 5;                  // 同时最多几个未使用的令牌
const DEVICE_TTL_MS = 30 * 86_400_000; // 设备登录态：最后一次使用起 30 天
const TOUCH_EVERY_MS = 60_000;         // 最后使用时间最多每分钟写一次库
const FAIL_WINDOW_MS = 600_000;
const MAX_FAILS = 10;
const LOCK_MS = 600_000;

export const DEVICE_MAX_AGE_S = 30 * 86_400;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export type LoginResult = { ok: true; cookie: string } | { ok: false; reason: 'invalid' | 'locked' };

export class WebAuth {
  private tokens = new Map<string, number>(); // 令牌哈希 -> 过期时间；插入顺序即新旧
  private fails: number[] = [];
  private lockedUntil = 0;

  constructor(private reg: Registry, private now: () => number = Date.now) {}

  issueLoginToken(): string {
    const token = randomBytes(32).toString('base64url');
    this.tokens.set(sha(token), this.now() + TOKEN_TTL_MS);
    while (this.tokens.size > MAX_TOKENS) this.tokens.delete(this.tokens.keys().next().value!);
    return token;
  }

  login(token: string, userAgent: string): LoginResult {
    const now = this.now();
    if (now < this.lockedUntil) return { ok: false, reason: 'locked' };
    const h = sha(token);
    const expiresAt = this.tokens.get(h);
    this.tokens.delete(h); // 不管成不成，用过就作废
    if (expiresAt == null || expiresAt < now) {
      this.fails = this.fails.filter(t => now - t < FAIL_WINDOW_MS);
      this.fails.push(now);
      if (this.fails.length >= MAX_FAILS) { this.lockedUntil = now + LOCK_MS; this.fails = []; }
      return { ok: false, reason: 'invalid' };
    }
    const cookie = randomBytes(32).toString('base64url');
    this.reg.addWebDevice(sha(cookie), userAgent.slice(0, 200), now);
    return { ok: true, cookie };
  }

  verify(cookie: string | undefined): boolean {
    if (!cookie) return false;
    const h = sha(cookie);
    const d = this.reg.getWebDevice(h);
    if (!d) return false;
    const now = this.now();
    if (now - d.lastSeenAt > DEVICE_TTL_MS) { this.reg.deleteWebDevice(h); return false; }
    if (now - d.lastSeenAt > TOUCH_EVERY_MS) this.reg.touchWebDevice(h, now);
    return true;
  }

  logout(cookie: string): void { this.reg.deleteWebDevice(sha(cookie)); }

  logoutAll(): void { this.reg.clearWebDevices(); }

  devices(currentCookie?: string): Array<{ userAgent: string; createdAt: number; lastSeenAt: number; current: boolean }> {
    const cur = currentCookie ? sha(currentCookie) : null;
    return this.reg.listWebDevices().map(d => ({
      userAgent: d.userAgent, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, current: d.tokenHash === cur,
    }));
  }
}
```

- [ ] **Step 5: 运行，确认通过**

Run: `npx vitest run tests/web-auth.test.ts && npm run build`
Expected: 6 个测试 PASS，`tsc` 无报错。

- [ ] **Step 6: 提交**

```bash
git add src/web/backend.ts src/web/auth.ts tests/web-auth.test.ts
git commit -m "feat: 网页接口类型与一次性令牌登录" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 5: 网页服务 `web/server.ts`

**Files:**
- Create: `src/web/server.ts`
- Test: `tests/web-server.test.ts`

**Interfaces:**
- Consumes: `WebAuth`、`DEVICE_MAX_AGE_S`（Task 4）；`WebBackend`、`WebEvent`、`NotFoundError`、`BadRequestError`、`PermissionAnswer`（Task 4）
- Produces：
  - `interface WebServerOpts { backend: WebBackend; auth: WebAuth; publicUrl: string; staticDir: string; vendor: Record<string, string>; log?: (s: string) => void; heartbeatMs?: number }`
    - `vendor` 把 URL 路径映射到磁盘文件，如 `{ '/vendor/marked.js': '/abs/node_modules/marked/lib/marked.esm.js' }`
  - `class WebServer`：`constructor(o: WebServerOpts)`、`listen(port: number): Promise<number>`（返回实际端口，传 0 取随机端口）、`close(): Promise<void>`
  - `vendorFiles(root: string): Record<string, string>`：`/vendor/marked.js`、`/vendor/purify.js` 到 `<root>/node_modules` 里对应 ES 模块文件的映射（这两个包在 Task 9 安装，这里只定义路径）
  - 路由（都返回 JSON）：
    - `POST /api/login {token}` → 200 `{ok:true}` + Set-Cookie；失败 401 `{error:'invalid'}`；锁定 429 `{error:'locked'}`
    - `POST /api/logout`、`POST /api/logout-all` → 200 `{ok:true}`
    - `GET /api/devices`、`GET /api/sessions?project=`、`GET /api/projects`、`GET /api/sessions/:id`（不存在 404）
    - `GET /api/sessions/:id/history?before=&after=`
    - `POST /api/sessions {projectDir, text}`、`POST /api/sessions/:id/messages {text}`、`POST /api/sessions/:id/stop` → `{message}`
    - `POST /api/permissions/:requestId` → 200 `{ok:true}`；已处理 409
    - `POST /api/visibility {visible}`
    - `GET /api/events`：SSE，每个事件一行 `data: <WebEvent 的 JSON>`
  - 「页面在前台」= 存在这样一台设备：它最近一次 `/api/visibility` 上报为 `true`，并且它的事件流连接还在。多台设备里任意一台满足就算在前台；结果变化时调用 `backend.setPageVisible`。

- [ ] **Step 1: 写失败的测试**

新建 `tests/web-server.test.ts`：

```ts
import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';
import { WebAuth } from '../src/web/auth.js';
import { NotFoundError, type SessionView, type WebBackend, type WebEvent } from '../src/web/backend.js';
import { WebServer } from '../src/web/server.js';

const view: SessionView = {
  id: 's1', title: '修复登录超时', project: 'api-server', projectDir: '/w/api-server',
  status: 'idle', driver: null, preview: '改好了', lastAt: 1, queued: 0, pending: null,
};

let server: WebServer, auth: WebAuth, port: number, calls: any[], visible: boolean[], listeners: Set<(ev: WebEvent) => void>;
let answerOk = true;

function fakeBackend(): WebBackend {
  return {
    listSessions: project => { calls.push(['listSessions', project]); return { attention: [], running: [], pinned: [], recent: [view] }; },
    listProjects: () => [{ dir: '/w/api-server', name: 'api-server', sessions: 1, running: 0, pending: 0 }],
    getSession: id => (id === 's1' ? view : null),
    history: (id, q) => {
      if (id !== 's1') throw new NotFoundError('no session');
      calls.push(['history', id, q]);
      return { items: [], startCursor: 0, endCursor: 10, queued: [], session: view };
    },
    sendMessage: async (id, text) => { calls.push(['sendMessage', id, text]); return { status: 'started' }; },
    newSession: async (dir, text) => { calls.push(['newSession', dir, text]); return { sessionId: 'new1' }; },
    stop: id => { calls.push(['stop', id]); return '已请求终止'; },
    answerPermission: (id, a) => { calls.push(['answer', id, a]); return answerOk; },
    subscribe: l => { listeners.add(l); return () => listeners.delete(l); },
    setPageVisible: v => { visible.push(v); },
    onDeviceLogin: ua => { calls.push(['deviceLogin', ua]); },
  };
}

type Res = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any };
function call(method: string, p: string, o: { body?: unknown; cookie?: string; origin?: string | null; host?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}` };
    if (data !== undefined) headers['content-type'] = 'application/json';
    if (method === 'POST' && o.origin !== null) headers.origin = o.origin ?? `http://127.0.0.1:${port}`;
    if (o.cookie) headers.cookie = o.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => {
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function login(host?: string): Promise<{ cookie: string; setCookie: string }> {
  const r = await call('POST', '/api/login', { body: { token: auth.issueLoginToken() }, host, origin: host ? `https://${host}` : undefined });
  expect(r.status).toBe(200);
  const setCookie = String(r.headers['set-cookie']?.[0]);
  return { cookie: setCookie.split(';')[0], setCookie };
}

beforeEach(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-web-'));
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(path.join(dir, 'web', 'index.html'), '<!doctype html><title>Bridge</title>');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'top secret');
  fs.writeFileSync(path.join(dir, 'lib.js'), 'export const x = 1;');
  calls = []; visible = []; listeners = new Set(); answerOk = true;
  auth = new WebAuth(new Registry(path.join(dir, 'db.sqlite')));
  server = new WebServer({
    backend: fakeBackend(), auth, publicUrl: 'https://bridge.example.com',
    staticDir: path.join(dir, 'web'), vendor: { '/vendor/lib.js': path.join(dir, 'lib.js') }, heartbeatMs: 20,
  });
  port = await server.listen(0);
});
afterEach(async () => { await server.close(); });

test('static files are public with security headers; the API needs a login', async () => {
  const page = await call('GET', '/');
  expect(page.status).toBe(200);
  expect(page.text).toContain('<title>Bridge</title>');
  expect(page.headers['content-security-policy']).toContain("default-src 'self'");
  expect(page.headers['x-content-type-options']).toBe('nosniff');
  expect((await call('GET', '/vendor/lib.js')).text).toContain('export const x');
  expect((await call('GET', '/..%2fsecret.txt')).status).toBe(404);
  expect((await call('GET', '/api/sessions')).status).toBe(401);
});

test('login with a one-time token sets an HttpOnly cookie; the token cannot be reused', async () => {
  const token = auth.issueLoginToken();
  const r = await call('POST', '/api/login', { body: { token } });
  expect(r.status).toBe(200);
  const setCookie = String(r.headers['set-cookie']?.[0]);
  expect(setCookie).toMatch(/^bridge_device=[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  expect(calls).toContainEqual(['deviceLogin', expect.any(String)]);
  const cookie = setCookie.split(';')[0];
  expect((await call('GET', '/api/sessions?project=%2Fw%2Fapi-server', { cookie })).json.recent[0].id).toBe('s1');
  expect(calls).toContainEqual(['listSessions', '/w/api-server']);
  expect((await call('POST', '/api/login', { body: { token } })).status).toBe(401);
});

test('every authenticated request re-issues the cookie, so the 30 days slide in the browser too', async () => {
  const { cookie } = await login();
  const r = await call('GET', '/api/sessions', { cookie });
  expect(String(r.headers['set-cookie']?.[0])).toBe(`${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
  expect((await call('GET', '/api/sessions', {})).headers['set-cookie']).toBeUndefined();
});

test('through the public host the cookie is Secure; unknown hosts and foreign origins are rejected', async () => {
  const { setCookie, cookie } = await login('bridge.example.com');
  expect(setCookie).toContain('; Secure');
  expect((await call('GET', '/', { host: 'evil.example.com' })).status).toBe(403);
  expect((await call('POST', '/api/sessions/s1/stop', { cookie, body: {}, origin: 'https://evil.example.com' })).status).toBe(403);
  expect((await call('POST', '/api/sessions/s1/stop', { cookie, body: {}, origin: null })).status).toBe(403);
  expect(calls.some(c => c[0] === 'stop')).toBe(false);
});

test('routes map onto the backend; errors become 400 / 404 / 409', async () => {
  const { cookie } = await login();
  expect((await call('POST', '/api/sessions/s1/messages', { cookie, body: { text: '继续' } })).json).toEqual({ status: 'started' });
  expect(calls).toContainEqual(['sendMessage', 's1', '继续']);
  expect((await call('POST', '/api/sessions/s1/messages', { cookie, body: { text: '  ' } })).status).toBe(400);
  expect((await call('POST', '/api/sessions', { cookie, body: { projectDir: '/w/x', text: '开始' } })).json).toEqual({ sessionId: 'new1' });
  expect((await call('POST', '/api/sessions/s1/stop', { cookie, body: {} })).json).toEqual({ message: '已请求终止' });
  expect((await call('GET', '/api/sessions/s1/history?after=10', { cookie })).json.endCursor).toBe(10);
  expect(calls).toContainEqual(['history', 's1', { before: undefined, after: 10 }]);
  expect((await call('GET', '/api/sessions/nope/history', { cookie })).status).toBe(404);
  expect((await call('GET', '/api/sessions/nope', { cookie })).status).toBe(404);
  expect((await call('GET', '/api/sessions/s1', { cookie })).json.title).toBe('修复登录超时');
  expect((await call('GET', '/api/projects', { cookie })).json[0].name).toBe('api-server');
  expect((await call('GET', '/api/devices', { cookie })).json[0].current).toBe(true);

  expect((await call('POST', '/api/permissions/r1', { cookie, body: { decision: 'allow' } })).status).toBe(200);
  expect(calls).toContainEqual(['answer', 'r1', { decision: 'allow' }]);
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { choice: '方案 A' } })).status).toBe(200);
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { decision: 'maybe' } })).status).toBe(400);
  answerOk = false;
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { decision: 'deny' } })).status).toBe(409);
});

test('logout clears this device; logout-all clears every device', async () => {
  const a = await login();
  const b = await login();
  expect((await call('POST', '/api/logout', { cookie: a.cookie, body: {} })).status).toBe(200);
  expect((await call('GET', '/api/sessions', { cookie: a.cookie })).status).toBe(401);
  expect((await call('GET', '/api/sessions', { cookie: b.cookie })).status).toBe(200);
  expect((await call('POST', '/api/logout-all', { cookie: b.cookie, body: {} })).status).toBe(200);
  expect((await call('GET', '/api/sessions', { cookie: b.cookie })).status).toBe(401);
});

test('event stream delivers backend events; foreground follows visibility and the open stream', async () => {
  const { cookie } = await login();
  const chunks: string[] = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { cookie } }, res => {
    expect(res.headers['content-type']).toContain('text/event-stream');
    res.on('data', c => chunks.push(String(c)));
  });
  await new Promise(r => setTimeout(r, 50));
  expect(visible).toEqual([]); // 还没上报可见
  await call('POST', '/api/visibility', { cookie, body: { visible: true } });
  expect(visible).toEqual([true]);
  const other = await login();
  await call('POST', '/api/visibility', { cookie: other.cookie, body: { visible: false } });
  expect(visible).toEqual([true]); // 另一台设备在后台，不影响这台在前台的结论
  for (const l of listeners) l({ type: 'activity', sessionId: 's1' });
  await new Promise(r => setTimeout(r, 60));
  expect(chunks.join('')).toContain('data: {"type":"activity","sessionId":"s1"}\n\n');
  expect(chunks.join('')).toContain(': ping'); // 保活
  req.destroy();
  await new Promise(r => setTimeout(r, 50));
  expect(visible).toEqual([true, false]); // 连接断开即不在前台
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/web-server.test.ts`
Expected: FAIL，`Cannot find module '../src/web/server.js'`。

- [ ] **Step 3: 新建 `src/web/server.ts`**

```ts
// 手机网页服务：静态页面 + JSON 接口 + SSE 事件流。只监听 127.0.0.1，由公网隧道指向它。
// 与 8747 上的 hook/权限接口严格分开：那边没有鉴权，绝不能暴露。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DEVICE_MAX_AGE_S, type WebAuth } from './auth.js';
import { BadRequestError, NotFoundError, type PermissionAnswer, type WebBackend, type WebEvent } from './backend.js';

const COOKIE = 'bridge_device';
const MAX_BODY = 1_000_000;
const MAX_TEXT = 20_000;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export interface WebServerOpts {
  backend: WebBackend; auth: WebAuth; publicUrl: string; staticDir: string;
  vendor: Record<string, string>; log?: (s: string) => void; heartbeatMs?: number;
}

// 前端用到的两个库，直接从 node_modules 里的 ES 模块文件提供，不引入打包工具
export function vendorFiles(root: string): Record<string, string> {
  const nm = path.join(root, 'node_modules');
  return {
    '/vendor/marked.js': path.join(nm, 'marked', 'lib', 'marked.esm.js'),
    '/vendor/purify.js': path.join(nm, 'dompurify', 'dist', 'purify.es.mjs'),
  };
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = ''; let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new BadRequestError('请求体过大')); req.destroy(); return; }
      data += c.toString('utf8');
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new BadRequestError('不是合法的 JSON')); }
    });
    req.on('error', reject);
  });
}

function parseAnswer(body: any): PermissionAnswer | null {
  if (typeof body?.choice === 'string' && body.choice.trim()) return { choice: body.choice };
  if (body?.decision === 'allow' || body?.decision === 'deny') {
    return { decision: body.decision, ...(typeof body.message === 'string' && body.message.trim() ? { message: body.message } : {}) };
  }
  return null;
}

function requireText(body: any): string {
  if (typeof body?.text !== 'string' || !body.text.trim()) throw new BadRequestError('消息不能为空');
  if (body.text.length > MAX_TEXT) throw new BadRequestError('消息过长');
  return body.text.trim();
}

export class WebServer {
  private server: http.Server;
  private streams = new Map<http.ServerResponse, string>(); // 事件流连接 -> 所属设备的 Cookie
  private visible = new Set<string>();                        // 最近一次上报为可见的设备
  private foreground = false;
  private unsubscribe: () => void;
  private heartbeat: NodeJS.Timeout;
  private publicHost: string | null = null;
  private staticDir: string;

  constructor(private o: WebServerOpts) {
    this.staticDir = path.resolve(o.staticDir);
    try { if (o.publicUrl) this.publicHost = new URL(o.publicUrl).host; } catch { /* 配置有误：只允许本机访问 */ }
    this.unsubscribe = o.backend.subscribe(ev => this.broadcast(ev));
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(e => {
        if (e instanceof NotFoundError) return this.json(res, 404, { error: e.message || 'not found' });
        if (e instanceof BadRequestError) return this.json(res, 400, { error: e.message || 'bad request' });
        this.o.log?.(`web error ${req.method} ${req.url}: ${(e as Error)?.stack ?? e}`);
        if (!res.headersSent) this.json(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    this.heartbeat = setInterval(() => { for (const s of this.streams.keys()) s.write(': ping\n\n'); }, o.heartbeatMs ?? 25_000);
    this.heartbeat.unref?.();
  }

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => resolve((this.server.address() as AddressInfo).port));
    });
  }

  close(): Promise<void> {
    clearInterval(this.heartbeat);
    this.unsubscribe();
    for (const s of this.streams.keys()) s.end();
    this.streams.clear();
    return new Promise(r => { this.server.close(() => r()); this.server.closeAllConnections?.(); });
  }

  private isLocal(host: string): boolean { return LOCAL_HOSTS.has(host.replace(/:\d+$/, '')); }
  private allowedHost(host: string): boolean { return !!host && (host === this.publicHost || this.isLocal(host)); }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  private broadcast(ev: WebEvent): void {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const s of this.streams.keys()) s.write(line);
  }

  // 在前台 = 有设备最近一次上报为可见，并且它的事件流还连着。多台设备里任意一台在前台就算
  private recompute(): void {
    const fg = [...this.streams.values()].some(c => this.visible.has(c));
    if (fg === this.foreground) return;
    this.foreground = fg;
    this.o.backend.setPageVisible(fg);
  }

  private serveStatic(res: http.ServerResponse, p: string): void {
    let file = this.o.vendor[p];
    if (!file) {
      let rel: string;
      try { rel = decodeURIComponent(p); } catch { return this.json(res, 404, { error: 'not found' }); }
      if (rel === '/') rel = '/index.html';
      const abs = path.resolve(this.staticDir, '.' + rel);
      if (!abs.startsWith(this.staticDir + path.sep)) return this.json(res, 404, { error: 'not found' }); // 目录穿越
      file = abs;
    }
    let data: Buffer;
    try { data = fs.readFileSync(file); } catch { return this.json(res, 404, { error: 'not found' }); }
    res.writeHead(200, {
      ...SECURITY_HEADERS, 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache',
    });
    res.end(data);
  }

  private openStream(req: http.IncomingMessage, res: http.ServerResponse, cookie: string): void {
    res.writeHead(200, {
      ...SECURITY_HEADERS, 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    res.write(': ok\n\n');
    this.streams.set(res, cookie);
    req.on('close', () => { this.streams.delete(res); this.recompute(); });
    this.recompute();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = req.headers.host ?? '';
    if (!this.allowedHost(host)) return this.json(res, 403, { error: 'forbidden host' }); // 防 DNS 重绑定
    const url = new URL(req.url ?? '/', 'http://local');
    const p = url.pathname;
    const method = req.method ?? 'GET';

    if (!p.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') return this.json(res, 405, { error: 'method not allowed' });
      return this.serveStatic(res, p);
    }
    if (method !== 'GET' && method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });

    let body: any = {};
    if (method === 'POST') {
      let originHost = '';
      try { originHost = new URL(String(req.headers.origin)).host; } catch { /* 缺失或非法 */ }
      if (!this.allowedHost(originHost)) return this.json(res, 403, { error: 'bad origin' });
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return this.json(res, 415, { error: 'json only' });
      body = await readJson(req);
    }

    const cookie = parseCookies(req.headers.cookie)[COOKIE];
    const ua = String(req.headers['user-agent'] ?? '未知设备');
    const secure = this.isLocal(host) ? '' : '; Secure';
    const auth = this.o.auth;
    const b = this.o.backend;

    if (method === 'POST' && p === '/api/login') {
      const r = auth.login(String(body.token ?? ''), ua);
      if (!r.ok) return this.json(res, r.reason === 'locked' ? 429 : 401, { error: r.reason });
      res.setHeader('Set-Cookie', `${COOKIE}=${r.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DEVICE_MAX_AGE_S}${secure}`);
      this.o.log?.(`web login: ${ua}`);
      b.onDeviceLogin(ua);
      return this.json(res, 200, { ok: true });
    }
    if (!auth.verify(cookie)) return this.json(res, 401, { error: 'unauthorized' });
    // 每次请求都重发 Cookie：浏览器里的 30 天也跟着顺延，和服务端的滑动过期一致（登出接口随后会覆盖成清除）
    res.setHeader('Set-Cookie', `${COOKIE}=${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DEVICE_MAX_AGE_S}${secure}`);

    if (method === 'GET') {
      if (p === '/api/events') return this.openStream(req, res, cookie!);
      if (p === '/api/sessions') return this.json(res, 200, b.listSessions(url.searchParams.get('project') || undefined));
      if (p === '/api/projects') return this.json(res, 200, b.listProjects());
      if (p === '/api/devices') return this.json(res, 200, auth.devices(cookie));
      const m = /^\/api\/sessions\/([^/]+)(\/history)?$/.exec(p);
      if (m) {
        const id = decodeURIComponent(m[1]);
        if (!m[2]) {
          const v = b.getSession(id);
          return v ? this.json(res, 200, v) : this.json(res, 404, { error: 'not found' });
        }
        const num = (k: string) => {
          const v = url.searchParams.get(k);
          if (v == null) return undefined;
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0) throw new BadRequestError(`${k} 不合法`);
          return n;
        };
        return this.json(res, 200, b.history(id, { before: num('before'), after: num('after') }));
      }
      return this.json(res, 404, { error: 'not found' });
    }

    const clear = `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
    if (p === '/api/logout') {
      auth.logout(cookie!);
      this.visible.delete(cookie!);
      this.recompute();
      res.setHeader('Set-Cookie', clear);
      return this.json(res, 200, { ok: true });
    }
    if (p === '/api/logout-all') {
      auth.logoutAll();
      this.visible.clear();
      this.recompute();
      res.setHeader('Set-Cookie', clear);
      return this.json(res, 200, { ok: true });
    }
    if (p === '/api/visibility') {
      if (body.visible === true) this.visible.add(cookie!); else this.visible.delete(cookie!);
      this.recompute();
      return this.json(res, 200, { ok: true });
    }
    if (p === '/api/sessions') {
      if (typeof body.projectDir !== 'string' || !body.projectDir.trim()) throw new BadRequestError('缺少项目目录');
      return this.json(res, 200, await b.newSession(body.projectDir.trim(), requireText(body)));
    }
    const sm = /^\/api\/sessions\/([^/]+)\/(messages|stop)$/.exec(p);
    if (sm) {
      const id = decodeURIComponent(sm[1]);
      if (sm[2] === 'stop') return this.json(res, 200, { message: b.stop(id) });
      return this.json(res, 200, await b.sendMessage(id, requireText(body)));
    }
    const pm = /^\/api\/permissions\/([^/]+)$/.exec(p);
    if (pm) {
      const answer = parseAnswer(body);
      if (!answer) throw new BadRequestError('回答不合法');
      return b.answerPermission(decodeURIComponent(pm[1]), answer)
        ? this.json(res, 200, { ok: true })
        : this.json(res, 409, { error: 'already resolved' });
    }
    return this.json(res, 404, { error: 'not found' });
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `npx vitest run tests/web-server.test.ts && npm run build`
Expected: 6 个测试 PASS，`tsc` 无报错。

- [ ] **Step 5: 提交**

```bash
git add src/web/server.ts tests/web-server.test.ts
git commit -m "feat: 手机网页服务（静态文件、接口路由、鉴权、事件流）" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 6: daemon — 消息来源、事件与提醒规则

**Files:**
- Modify: `src/daemon.ts`
- Test: `tests/daemon.test.ts`

**Interfaces:**
- Consumes: `Registry.enqueue(…, origin)`、`Registry.queueOrigin`（Task 1）；`oneLine`（Task 2）；`SendResult`、`WebEvent`、`NotFoundError`、`BadRequestError`（Task 4）
- Produces（`BridgeDaemon` 的公开方法）：
  - `subscribe(listener: (ev: WebEvent) => void): () => void`
  - `setPageVisible(visible: boolean): void`
  - `webSend(sessionId: string, text: string): Promise<SendResult>`（会话不存在抛 `NotFoundError`）
  - `webNewSession(projectDir: string, text: string): Promise<{ sessionId: string }>`（目录不合法抛 `BadRequestError`）
  - `webStop(sessionId: string): string`
  - 私有：`emit(ev)`、`emitActivity(sessionId)`、`turnOrigin: Map<string, MessageOrigin>`、`pageVisible: boolean`（Task 7、8 会用）

规则回顾：一轮开始时合并的排队消息全部来自网页，才算网页发起。网页发起的轮次不往飞书推正文和进度；轮次结束时页面不在前台，才往飞书推一条提醒。

- [ ] **Step 1: 写失败的测试**

在 `tests/daemon.test.ts` 末尾追加：

```ts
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
  const proj = path.join(dir, 'proj');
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
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/daemon.test.ts -t "web"`
Expected: FAIL，`daemon.subscribe is not a function`、`daemon.webSend is not a function`。

- [ ] **Step 3: 加 import、常量、字段和事件方法**

`src/daemon.ts` 顶部：

```ts
import type { HookEvent, MessageOrigin, PermissionDecision, SessionRow } from './types.js';
import { BadRequestError, NotFoundError, type SendResult, type WebEvent } from './web/backend.js';
```

（第一行替换原来的 `./types.js` import。）常量区加：

```ts
const ACTIVITY_DEBOUNCE_MS = 300;      // 转录变化通知网页的合并窗口
```

类字段区（`turnAtCache` 原来所在的位置附近）加：

```ts
  private listeners = new Set<(ev: WebEvent) => void>();   // 手机网页的事件订阅者
  private activityTimers = new Map<string, NodeJS.Timeout>();
  private turnOrigin = new Map<string, MessageOrigin>();   // 正在跑的这一轮是谁发起的
  private pageVisible = false;                             // 手机网页是否在前台
```

在「当前会话 / 看进度」一节之前加一节：

```ts
  // ---- 手机网页：事件 ----

  subscribe(listener: (ev: WebEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  setPageVisible(visible: boolean): void { this.pageVisible = visible; }

  private emit(ev: WebEvent): void {
    for (const l of this.listeners) {
      try { l(ev); } catch (e) { this.log(`web listener failed: ${(e as Error)?.message ?? e}`); }
    }
  }

  // 转录有新内容：合并一小段时间后通知网页去拉增量
  private emitActivity(sessionId: string): void {
    if (this.activityTimers.has(sessionId)) return;
    const t = setTimeout(() => {
      this.activityTimers.delete(sessionId);
      this.emit({ type: 'activity', sessionId });
    }, ACTIVITY_DEBOUNCE_MS);
    t.unref?.();
    this.activityTimers.set(sessionId, t);
  }
```

`stop()` 里清定时器的那行改为：

```ts
    for (const t of [...this.retryTimers.values(), ...this.pushTimers.values(), ...this.activityTimers.values()]) clearTimeout(t);
    this.retryTimers.clear(); this.pushTimers.clear(); this.activityTimers.clear();
```

- [ ] **Step 4: 在事件入口发通知**

`handleTranscriptChange` 的第一行加：

```ts
    this.emitActivity(p.sessionId); // 网页看的是全部会话，不只是飞书关注的
```

`doRegister` 里 `if (!isNew) return;` 这一行改为：

```ts
    if (!isNew) return;
    this.emit({ type: 'session', sessionId });
```

`stopRun` 里 `this.expirePending(id);` 之后加：

```ts
    this.emit({ type: 'session', sessionId: id });
```

`recover()` 里发「daemon 重启」提示的那行之后加：

```ts
      this.emit({ type: 'notice', sessionId: s.sessionId, text: '⚠️ daemon 重启，上一轮已中断，可重发消息' });
```

- [ ] **Step 5: `deliverText` 带来源并返回投递结果**

整个替换 `deliverText`：

```ts
  private async deliverText(row: SessionRow, text: string, origin: MessageOrigin = 'feishu'): Promise<SendResult> {
    const id = row.sessionId;
    if (row.state === 'archived') this.reg.updateSession(id, { state: 'idle' }); // 用户主动选的旧会话，恢复接收
    this.reg.enqueue(id, text, this.now(), origin);
    this.emit({ type: 'session', sessionId: id });
    // 排队提示：网页总能收到；飞书只在消息来自飞书时才回
    const say = (t: string) => {
      this.emit({ type: 'notice', sessionId: id, text: t });
      if (origin !== 'web') this.out(id, t);
    };
    const decision = decideDelivery(this.reg.getSession(id)!, this.now(), this.probes);
    if (decision === 'deliver' || (decision === 'queue-local-active' && !this.cfg.queueWhenActive)) {
      // 默认直投：本地活跃也立即续跑
      const started = await this.tryDeliver(id, decision === 'queue-local-active');
      if (started || this.reg.queueLength(id) === 0) return { status: 'started' };
      // 并发已满或会话刚有活动：不能静默排队，用户会以为消息丢了
      const deskBusy = this.blocked.get(id) === 'desktop-busy';
      say(deskBusy
        ? '🖥️ 这个会话正在电脑上运行，已排队，等它跑完自动投递'
        : '⏳ 已排队（并发已满或会话刚有活动），空闲后自动投递；/now 可强制投递');
      return { status: 'queued', reason: deskBusy ? 'desktop-busy' : 'concurrency' };
    }
    if (decision === 'queue-local-active') {
      say('🖥️ 会话正在电脑上活跃，已排队（发送 /now 强制投递）');
      return { status: 'queued', reason: 'desktop-busy' };
    }
    say('⏳ 会话忙碌中，已排队');
    return { status: 'queued', reason: 'busy' };
  }
```

`handleIncomingMessage` 里原有的 `await this.deliverText(row, prompt);` 不用改。

- [ ] **Step 6: `startNewSession` 支持网页来源**

整个替换 `startNewSession`（它的两处原有调用 `startNewSession(newTopicDir, prompt, m.rootId)` 和 `startNewSession(newDir, prompt)` 不用改）：

```ts
  // 新开会话：指定 id 让 claude 用它建会话，之后与其他会话一样续跑。返回会话 id。
  // 在话题里开（topicRoot）则绑定到话题、不动当前会话；网页开的不动飞书的任何状态；否则（老流程）成为当前会话
  private async startNewSession(dir: string, text: string, topicRoot?: string, origin: MessageOrigin = 'feishu'): Promise<string> {
    const id = randomUUID();
    const transcriptPath = path.join(transcriptDirFor(this.cfg.projectsDir, dir), `${id}.jsonl`);
    this.reg.upsertSession({ sessionId: id, projectDir: dir, transcriptPath, now: this.now() });
    this.reg.updateSession(id, { title: oneLine(text.split('\n')[0]), state: 'idle' });
    if (topicRoot) {
      this.reg.setMeta(metaNewTopic(topicRoot), null);
      this.reg.setTopic(id, topicRoot);
      // 话题卡片标题从「新会话」先换成首条消息，再换成起好的短标题
      this.send('topic root title', this.feishu.updateCard(topicRoot, this.topicCard(this.reg.getSession(id)!)));
    } else if (origin !== 'web') {
      this.reg.setMeta(META_CURRENT, id);
      this.reg.setMeta(META_NEW_DIR, null);
      this.out(id, '🆕 已新开会话，之后直接发消息即可继续');
    }
    if (topicRoot || origin === 'web') {
      void this.titleFn(text).then(title => {
        if (!title) return;
        this.reg.updateSession(id, { title });
        this.emit({ type: 'session', sessionId: id });
        const row = this.reg.getSession(id);
        if (row?.topicRoot) this.send('topic root title', this.feishu.updateCard(row.topicRoot, this.topicCard(row)));
      });
    }
    this.fresh.add(id);
    this.reg.enqueue(id, text, this.now(), origin);
    this.emit({ type: 'session', sessionId: id });
    await this.tryDeliver(id, true);
    return id;
  }
```

- [ ] **Step 7: `doDeliver` 按来源决定推不推飞书**

在 `doDeliver` 里，把

```ts
    const prompt = this.reg.dequeueAllMerged(sessionId);
    if (!prompt) return false;
```

改为

```ts
    const origin: MessageOrigin = this.reg.queueOrigin(sessionId) ?? 'feishu';
    const prompt = this.reg.dequeueAllMerged(sessionId);
    if (!prompt) return false;
    const web = origin === 'web'; // 网页发起的轮次：正文和进度不推飞书，页面自己从转录读
    this.turnOrigin.set(sessionId, origin);
```

把传给 `this.runFn` 的回调对象（第三个参数）整个替换为：

```ts
      {
        onAssistantText: t => {
          endProgress(true);
          lastStreamed = t;
          this.emitActivity(sessionId);
          if (web) return;
          this.out(sessionId, truncate(t));
          this.sendImagesIn(sessionId, t);
        },
        onToolUse: (name, input) => {
          this.emitActivity(sessionId);
          if (web) return;
          progress ??= new ProgressCard(this.feishu, this.to(sessionId), this.catalog.label(sessionId), this.log);
          progress.add(describeTool(name, input));
        },
        onResult: r => {
          endProgress(r.ok);
          this.log(`result ${sessionId.slice(0, 8)}: ok=${r.ok} len=${r.text.length}`);
          this.emitActivity(sessionId);
          // 失败的结果不一定写进转录，网页靠这条提示才看得到
          if (!r.ok) this.emit({ type: 'notice', sessionId, text: `⚠️ ${oneLine(r.text || '执行失败且无输出', 200)}` });
          if (web) { this.remind(sessionId, r.ok, r.text); return; }
          if (r.ok && r.text && r.text === lastStreamed) return; // 正文刚推过，不重复
          const text = r.text || (r.ok ? '完成（无文字输出）' : '执行失败且无输出，常见原因：会话无法从项目目录恢复');
          this.out(sessionId, truncate(`${r.ok ? '✅' : '⚠️'} ${text}`));
          this.sendImagesIn(sessionId, text);
        },
        onError: e => {
          endProgress(false);
          this.log(`error ${sessionId.slice(0, 8)}: ${e.slice(0, 300)}`);
          const [summary, ...rest] = e.split('\n');
          this.emit({ type: 'notice', sessionId, text: `❌ ${summary}` });
          if (web && this.pageVisible) return; // 页面在前台已经看到了
          this.send('error card', this.feishu.sendCard(this.to(sessionId),
            errorCard({ summary: `${this.catalog.label(sessionId)}\n${summary}`, stderrTail: rest.join('\n') })));
        },
      },
```

`this.handles.set(sessionId, handle);` 之后加一行：

```ts
    this.emit({ type: 'session', sessionId });
```

`handle.done.then(() => {` 回调里，在 `void this.tryDeliver(sessionId);` 之前加：

```ts
      this.turnOrigin.delete(sessionId);
      this.emit({ type: 'session', sessionId });
      this.emitActivity(sessionId);
```

在 `scheduleRetry` 之前加提醒方法：

```ts
  // 网页发起的轮次结束：页面不在前台才往飞书推一条提醒（带直达链接）
  private remind(sessionId: string, ok: boolean, text: string): void {
    if (this.pageVisible) return;
    const link = this.cfg.publicUrl
      ? `\n[在手机网页中打开](${this.cfg.publicUrl.replace(/\/$/, '')}/#/s/${sessionId})` : '';
    this.out(sessionId, `📱 网页发起的轮次${ok ? '已完成' : '未完成'}\n${oneLine(text || '（无文字输出）', 120)}${link}`);
  }
```

- [ ] **Step 8: 网页的发送、新会话、停止**

在类的末尾（「发送」一节之前）加一节：

```ts
  // ---- 手机网页：操作 ----

  async webSend(sessionId: string, text: string): Promise<SendResult> {
    await this.settled();
    if (!this.ensureRegistered(sessionId)) throw new NotFoundError('会话不存在');
    // 会话正挂着选择/审批卡片：这段文字就是回答
    if (this.answerPendingWithText(sessionId, text)) return { status: 'answered' };
    return this.deliverText(this.reg.getSession(sessionId)!, text, 'web');
  }

  async webNewSession(projectDir: string, text: string): Promise<{ sessionId: string }> {
    if (!path.isAbsolute(projectDir)) throw new BadRequestError('项目目录必须是绝对路径');
    let isDir = false;
    try { isDir = fs.statSync(projectDir).isDirectory(); } catch { /* 不存在 */ }
    if (!isDir) throw new BadRequestError('项目目录不存在');
    return { sessionId: await this.startNewSession(projectDir, text, undefined, 'web') };
  }

  // 只有 bridge 驱动的轮次能远程停；电脑上跑的要在电脑上停
  webStop(sessionId: string): string {
    return this.handles.has(sessionId) ? this.stopRun(sessionId) : '这个会话没有可以远程停止的轮次';
  }
```

- [ ] **Step 9: 运行，确认通过**

Run: `npm test && npm run build`
Expected: 全部 PASS（含原有的飞书用例），`tsc` 无报错。

- [ ] **Step 10: 提交**

```bash
git add src/daemon.ts tests/daemon.test.ts
git commit -m "feat: 消息带来源，网页发起的轮次不推飞书正文，结束时按需提醒" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 7: daemon — 审批与选择在网页上处理

**Files:**
- Modify: `src/daemon.ts`
- Test: `tests/daemon.test.ts`

**Interfaces:**
- Consumes: `turnOrigin`、`pageVisible`、`emit`（Task 6）；`PendingView`、`PermissionAnswer`（Task 4）；`ChoiceOption`（`src/feishu/cards.ts`，已导出）
- Produces：
  - `DaemonDeps.permissionCardDelayMs?: number`（默认 20000；测试里传小值）
  - `pendingOf(sessionId: string): PendingView | null`（该会话最新的挂起请求）
  - `webAnswer(requestId: string, answer: PermissionAnswer): boolean`（已被处理返回 false）

规则：页面在前台且这一轮是网页发起时，飞书的审批卡片延迟发；到时间还没处理才发。其余情况立即发。在哪一边处理，另一边同步。

- [ ] **Step 1: 写失败的测试**

`tests/daemon.test.ts` 里 `makeDaemon` 的参数类型加一个字段 `permissionCardDelayMs?: number`（它会随 `...rest` 传进去）。然后在文件末尾追加：

```ts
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
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/daemon.test.ts -t "permission"`
Expected: 新增的 3 个 FAIL（`daemon.pendingOf is not a function`），原有的审批用例仍 PASS。

- [ ] **Step 3: 实现**

`src/daemon.ts` 的 import：`./feishu/cards.js` 那条里加 `type ChoiceOption`；`./web/backend.js` 那条改为

```ts
import {
  BadRequestError, NotFoundError, type PendingView, type PermissionAnswer, type SendResult, type WebEvent,
} from './web/backend.js';
```

常量区加：

```ts
const PERMISSION_CARD_DELAY_MS = 20_000; // 页面在前台时，飞书审批卡片晚多久再发
```

`DaemonDeps` 加字段 `permissionCardDelayMs?: number;`。类里加字段 `private permissionCardDelayMs: number;`，构造函数里加 `this.permissionCardDelayMs = d.permissionCardDelayMs ?? PERMISSION_CARD_DELAY_MS;`。

`pendingPerms` 的值类型加两个字段：

```ts
    view: PendingView;            // 给手机网页展示用
    feishuTimer?: NodeJS.Timeout; // 延迟发飞书卡片的定时器
```

整个替换 `handlePermissionRequest`：

```ts
  async handlePermissionRequest(req: { sessionId: string; toolName: string; input: unknown }): Promise<PermissionDecision> {
    await this.settled();
    const row = this.reg.getSession(req.sessionId);
    if (!row) return { behavior: 'deny', message: 'unknown session' };
    const requestId = `r${this.bootId}_${++this.permSeq}`;
    this.handles.get(req.sessionId)?.pauseTimeout();
    this.log(`permission ${req.sessionId.slice(0, 8)}: ${req.toolName} -> ${requestId}`);
    const label = this.catalog.label(req.sessionId);

    // AskUserQuestion：选项渲染成按钮卡片，点选即回答；其余走通用审批卡片
    const q = req.toolName === 'AskUserQuestion' ? (req.input as any)?.questions?.[0] : null;
    const isChoice = !!(q?.question && Array.isArray(q.options) && q.options.length);
    const options: ChoiceOption[] = isChoice
      ? q.options.map((o: any) => ({ label: String(o.label), description: o.description ? String(o.description) : undefined }))
      : [];
    const inputPreview = typeof req.input === 'string' ? req.input : JSON.stringify(req.input ?? {}, null, 0);
    const command = (req.input as any)?.command;
    const card = isChoice
      ? choiceCard({ requestId, sessionId: req.sessionId, question: q.question, label, options })
      : decisionCard({ requestId, toolName: req.toolName, sessionId: req.sessionId, label, inputPreview });
    const view: PendingView = isChoice
      ? { requestId, kind: 'choice', toolName: req.toolName, preview: truncate(String(q.question), 800), question: String(q.question), options }
      : { requestId, kind: 'permission', toolName: req.toolName, preview: truncate(typeof command === 'string' ? command : inputPreview, 500) };

    return new Promise<PermissionDecision>(resolve => {
      const timer = setTimeout(() => {
        const cardId = this.pendingPerms.get(requestId)?.cardMessageId;
        if (this.resolvePermission(requestId, { behavior: 'deny', message: '审批超时（30 分钟）' }) && cardId) {
          this.send('timeout card update', this.feishu.updateCard(cardId, resolvedCard({ title: '⌛ 审批超时（30 分钟），已拒绝', ok: false })));
        }
      }, PERMISSION_TIMEOUT_MS);
      timer.unref?.();
      const sendCard = () => this.send('permission card', this.feishu.sendCard(this.to(req.sessionId), card)
        .then(({ messageId }) => { const p = this.pendingPerms.get(requestId); if (p) p.cardMessageId = messageId; }));
      // 页面在前台且这一轮是网页发起的：用户大概率直接在网页上点，飞书卡片晚一点再发，到时还没处理才发
      let feishuTimer: NodeJS.Timeout | undefined;
      if (this.turnOrigin.get(req.sessionId) === 'web' && this.pageVisible) {
        feishuTimer = setTimeout(() => { if (this.pendingPerms.has(requestId)) sendCard(); }, this.permissionCardDelayMs);
        feishuTimer.unref?.();
      }
      this.pendingPerms.set(requestId, {
        resolve, sessionId: req.sessionId, timer, kind: isChoice ? 'choice' : 'permission', view, feishuTimer,
      });
      if (!feishuTimer) sendCard();
      this.emit({ type: 'permission', sessionId: req.sessionId, requestId, state: 'pending' });
      this.emit({ type: 'session', sessionId: req.sessionId });
    });
  }
```

整个替换 `resolvePermission`：

```ts
  resolvePermission(requestId: string, d: PermissionDecision): boolean {
    const pending = this.pendingPerms.get(requestId);
    if (!pending) return false; // 幂等：重复点击/超时后点击均忽略
    clearTimeout(pending.timer);
    if (pending.feishuTimer) clearTimeout(pending.feishuTimer);
    this.pendingPerms.delete(requestId);
    this.handles.get(pending.sessionId)?.resumeTimeout();
    pending.resolve(d);
    this.emit({ type: 'permission', sessionId: pending.sessionId, requestId, state: 'resolved' });
    this.emit({ type: 'session', sessionId: pending.sessionId });
    return true;
  }
```

在「手机网页：操作」一节里加：

```ts
  // 会话最新的挂起请求（同时挂多张时，和「直接发文字回答」回答的是同一张）
  pendingOf(sessionId: string): PendingView | null {
    return [...this.pendingPerms.values()].filter(p => p.sessionId === sessionId).pop()?.view ?? null;
  }

  // 在网页上处理审批/选择；飞书卡片已经发出的话，同步刷成终态
  webAnswer(requestId: string, answer: PermissionAnswer): boolean {
    const p = this.pendingPerms.get(requestId);
    if (!p) return false;
    const cardId = p.cardMessageId;
    let decision: PermissionDecision; let title: string; let ok = true;
    if ('choice' in answer) {
      decision = { behavior: 'deny', message: `用户已在手机网页上选择：「${answer.choice}」。请按该选择继续执行，不要重复询问。` };
      title = `✅ 已选择：${answer.choice}`;
    } else if (answer.decision === 'allow') {
      decision = { behavior: 'allow' };
      title = '✅ 已允许（手机网页）';
    } else {
      decision = {
        behavior: 'deny',
        message: answer.message ? `用户拒绝了这次操作，并补充说明：「${answer.message}」。请按说明调整后继续。` : '用户拒绝',
      };
      title = '⛔ 已拒绝（手机网页）'; ok = false;
    }
    this.resolvePermission(requestId, decision);
    if (cardId) this.send('web answered card', this.feishu.updateCard(cardId, resolvedCard({ title, ok })));
    return true;
  }
```

- [ ] **Step 4: 运行，确认通过**

Run: `npm test && npm run build`
Expected: 全部 PASS，`tsc` 无报错。

- [ ] **Step 5: 提交**

```bash
git add src/daemon.ts tests/daemon.test.ts
git commit -m "feat: 审批与选择可在网页处理，飞书卡片按需延迟并同步终态" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 8: daemon — 会话列表、项目、历史与 `webBackend()`

**Files:**
- Modify: `src/desktop.ts`、`src/daemon.ts`
- Test: `tests/desktop.test.ts`、`tests/daemon.test.ts`

**Interfaces:**
- Consumes: `SessionCatalog`（Task 2）、`readHistory`（Task 3）、Task 6/7 的公开方法、Task 4 的类型
- Produces：
  - `DesktopOps.allProcs(): ClaudeProc[]`（所有存活的 claude 进程，一次扫描）
  - `BridgeDaemon.webListSessions(project?: string): SessionGroups`
  - `BridgeDaemon.webListProjects(): ProjectItem[]`
  - `BridgeDaemon.webGetSession(sessionId): SessionView | null`
  - `BridgeDaemon.webHistory(sessionId, q): HistoryResponse`（不存在抛 `NotFoundError`）
  - `BridgeDaemon.onDeviceLogin(userAgent: string): void`
  - `BridgeDaemon.webBackend(): WebBackend`

分组规则：同一个会话只出现在优先级最高的一组（需要你处理 > 运行中 > 置顶 > 最近）；项目筛选只作用于「置顶」和「最近」。

- [ ] **Step 1: 写失败的测试**

`tests/desktop.test.ts` 末尾追加（顶部缺的 import 补上：`fs`、`os`、`path`、`realDesktopOps`）：

```ts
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
```

`tests/daemon.test.ts` 末尾追加：

```ts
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

test('web history carries the restart notice on the first page only', async () => {
  const tp = transcript('s1', [userLine('a'), asstLine('b')]);
  await startSession('s1', tp, '/p/app');
  expect(daemon.webHistory('s1', {}).notices).toEqual([]);
  reg.updateSession('s1', { state: 'bridge-running' });
  await daemon.recover();
  const h = daemon.webHistory('s1', {});
  expect(h.notices).toEqual(['⚠️ daemon 重启，上一轮已中断，可重发消息']);
  expect(daemon.webHistory('s1', { after: h.endCursor }).notices).toEqual([]);
});

test('a new device login is announced in Feishu; webBackend exposes the web operations', async () => {
  daemon.onDeviceLogin('Mozilla/5.0 (iPhone)');
  await tick();
  expect(feishu.dump()).toContain('新设备已登录');
  const b = daemon.webBackend();
  expect(b.listSessions().recent).toEqual([]);
  expect(b.stop('nope')).toContain('没有');
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/desktop.test.ts tests/daemon.test.ts -t "web|allProcs|device"`
Expected: FAIL，`ops.allProcs is not a function`、`daemon.webListSessions is not a function`。

- [ ] **Step 3: `DesktopOps.allProcs`**

`src/desktop.ts`：`DesktopOps` 接口里 `findProcs` 之后加：

```ts
  /** 所有存活的 claude 进程（一次扫描；列表页批量判断状态用） */
  allProcs(): ClaudeProc[];
```

`realDesktopOps` 里，把 `findProcs(sessionId) { … }` 整个方法替换为下面两行，并在 `return {` 之前加 `readProcs`：

```ts
  // 读 ~/.claude/sessions 下的进程登记；only 给了就只看那个会话
  const readProcs = (only?: string): ClaudeProc[] => {
    let files: string[] = [];
    try { files = fs.readdirSync(sessionsDir).filter(f => /^\d+\.json$/.test(f)); } catch { return []; }
    const out: ClaudeProc[] = [];
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
        if (typeof j?.sessionId !== 'string' || (only && j.sessionId !== only)) continue;
        const pid = Number(j.pid ?? f.slice(0, -5));
        if (!Number.isInteger(pid) || !isAlive(pid)) continue;
        out.push({ pid, sessionId: j.sessionId, status: j.status, entrypoint: j.entrypoint });
      } catch { /* 写入中/损坏的登记跳过 */ }
    }
    return out;
  };
```

```ts
    findProcs: sessionId => readProcs(sessionId),
    allProcs: () => readProcs(),
```

`noopDesktopOps` 里加 `allProcs: () => [],`。

测试里有两处手写的 `DesktopOps` 对象（不是从 `noopDesktopOps` 展开的），各补一行，和它们的 `findProcs` 保持一致：

- `tests/daemon.test.ts` 的 `desktopOps()`，在 `findProcs` 那行之后加：

```ts
    allProcs: () => [...alive].map(pid => ({ pid, sessionId: 's1', status: ops.status, entrypoint: 'claude-desktop' })),
```

- `tests/desktop.test.ts` 里 `findProcs: () => procs.filter(p => alive.has(p.pid)),` 那行之后加：

```ts
    allProcs: () => procs.filter(p => alive.has(p.pid)),
```

- [ ] **Step 4: daemon 的列表、项目、历史和 `webBackend()`**

`src/daemon.ts` 的 import：

```ts
import { readHistory } from './history.js';
import {
  DESKTOP_ENTRYPOINT, prepareForHeadless, realDesktopOps, suppressRespawn, type ClaudeProc, type DesktopOps,
} from './desktop.js';
import {
  BadRequestError, NotFoundError, type Driver, type HistoryResponse, type PendingView, type PermissionAnswer,
  type ProjectItem, type SendResult, type SessionGroups, type SessionStatus, type SessionView, type WebBackend, type WebEvent,
} from './web/backend.js';
```

（后两条替换原有的同名 import。）在「手机网页：操作」一节里加：

```ts
  // 一个会话在网页上的样子。procs 给了就用它（列表页一次扫描），否则单独查这个会话
  private viewOf(id: string, f?: TranscriptFile, procs?: Map<string, ClaudeProc[]>): SessionView | null {
    const row = this.reg.getSession(id);
    const tp = f?.transcriptPath ?? row?.transcriptPath;
    if (!tp) return null;
    let file = f;
    if (!file) {
      let mtimeMs = row!.lastActivityAt;
      try { mtimeMs = fs.statSync(tp).mtimeMs; } catch { /* 新会话还没有转录 */ }
      file = { sessionId: id, transcriptPath: tp, mtimeMs };
    }
    const { title, proj } = this.catalog.labelParts(id, row, file);
    const pending = this.pendingOf(id);
    const ps = procs ? procs.get(id) ?? [] : this.desktop.findProcs(id);
    const bridgeRunning = this.handles.has(id) || row?.state === 'bridge-running';
    const deskRunning = ps.some(p => p.status && p.status !== 'idle');
    const status: SessionStatus = pending ? 'pending' : bridgeRunning || deskRunning ? 'running' : ps.length ? 'open' : 'idle';
    const driver: Driver | null = bridgeRunning ? this.turnOrigin.get(id) ?? 'feishu' : deskRunning ? 'desktop' : null;
    return {
      id, title: oneLine(title, 60), project: proj, projectDir: this.catalog.projectDirOf(file, row),
      status, driver, preview: this.catalog.preview(file), lastAt: this.catalog.lastTalkAt(file),
      queued: this.reg.queueLength(id), pending,
    };
  }

  // 四组，同一个会话只出现在优先级最高的一组；项目筛选只作用于「置顶」和「最近」
  webListSessions(project?: string): SessionGroups {
    const files = this.catalog.scan();
    const byId = new Map(files.map(f => [f.sessionId, f]));
    const procs = new Map<string, ClaudeProc[]>();
    for (const p of this.desktop.allProcs()) procs.set(p.sessionId, [...(procs.get(p.sessionId) ?? []), p]);
    const seen = new Set<string>();
    const take = (ids: string[], filtered: boolean): SessionView[] => {
      const out: SessionView[] = [];
      for (const id of ids) {
        if (seen.has(id)) continue;
        const v = this.viewOf(id, byId.get(id), procs);
        if (!v || (filtered && project && v.projectDir !== project)) continue;
        seen.add(id);
        out.push(v);
      }
      return out;
    };
    const attention = take([...new Set([...this.pendingPerms.values()].map(p => p.sessionId))], false);
    const running = take([...new Set([
      ...this.handles.keys(),
      ...this.reg.listSessions(['bridge-running']).map(s => s.sessionId),
      ...[...procs].filter(([, ps]) => ps.some(p => p.status && p.status !== 'idle')).map(([id]) => id),
    ])], false);
    const pinned = take(this.desktop.pinnedSessionIds(), true);
    // 没有任何真实对话的空白会话不列出；按最后一次对话时间排序
    const recent = take(files.slice(0, RECENT_MAX).filter(f => this.catalog.titleOf(f) != null)
      .sort((a, b) => this.catalog.lastTalkAt(b) - this.catalog.lastTalkAt(a)).map(f => f.sessionId), true);
    return { attention, running, pinned, recent };
  }

  webListProjects(): ProjectItem[] {
    const g = this.webListSessions();
    const map = new Map<string, ProjectItem>();
    for (const v of [...g.attention, ...g.running, ...g.pinned, ...g.recent]) {
      if (!v.projectDir) continue;
      const it = map.get(v.projectDir)
        ?? { dir: v.projectDir, name: path.basename(v.projectDir) || v.projectDir, sessions: 0, running: 0, pending: 0 };
      it.sessions++;
      if (v.status === 'running') it.running++;
      if (v.status === 'pending') it.pending++;
      map.set(v.projectDir, it);
    }
    return [...map.values()];
  }

  webGetSession(sessionId: string): SessionView | null {
    return this.ensureRegistered(sessionId) ? this.viewOf(sessionId) : null;
  }

  webHistory(sessionId: string, q: { before?: number; after?: number }): HistoryResponse {
    if (!this.ensureRegistered(sessionId)) throw new NotFoundError('会话不存在');
    const row = this.reg.getSession(sessionId)!;
    // 系统提示只跟首屏走：增量和往前翻页不重复带
    const notice = q.before == null && q.after == null ? this.interruptedNotice(sessionId) : null;
    return {
      ...readHistory(row.transcriptPath, q), queued: this.reg.queuedTexts(sessionId),
      notices: notice ? [notice] : [], session: this.viewOf(sessionId)!,
    };
  }

  // 有设备登录了手机网页：在飞书里告诉 owner，不是本人操作能及时发现
  onDeviceLogin(userAgent: string): void {
    if (!this.cfg.ownerOpenId) return;
    this.text(`📱 新设备已登录手机网页：${oneLine(userAgent, 80)}\n不是你本人操作？在网页「设置」里注销全部设备。`);
  }

  webBackend(): WebBackend {
    return {
      listSessions: project => this.webListSessions(project),
      listProjects: () => this.webListProjects(),
      getSession: id => this.webGetSession(id),
      history: (id, q) => this.webHistory(id, q),
      sendMessage: (id, text) => this.webSend(id, text),
      newSession: (dir, text) => this.webNewSession(dir, text),
      stop: id => this.webStop(id),
      answerPermission: (requestId, answer) => this.webAnswer(requestId, answer),
      subscribe: listener => this.subscribe(listener),
      setPageVisible: visible => this.setPageVisible(visible),
      onDeviceLogin: ua => this.onDeviceLogin(ua),
    };
  }
```

- [ ] **Step 5: 运行，确认通过**

Run: `npm test && npm run build`
Expected: 全部 PASS，`tsc` 无报错。

- [ ] **Step 6: 提交**

```bash
git add src/desktop.ts src/daemon.ts tests/desktop.test.ts tests/daemon.test.ts
git commit -m "feat: 网页的会话列表、项目、历史与 WebBackend 实现" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 9: 「网页」命令、登录链接与启动接线

**Files:**
- Modify: `src/feishu/commands.ts`、`src/feishu/cards.ts`、`src/hooks/endpoint.ts`、`src/daemon.ts`、`src/cli.ts`、`package.json`
- Test: `tests/commands.test.ts`、`tests/endpoint.test.ts`、`tests/daemon.test.ts`

**Interfaces:**
- Consumes: `WebAuth`（Task 4）、`WebServer`（Task 5）、`BridgeDaemon.webBackend()`（Task 8）
- Produces：
  - `parseIncoming('网页' | '/web' | '手机网页')` → `{ kind: 'web' }`
  - `webLinkCard(url: string): object`（`src/feishu/cards.ts`）
  - `DaemonDeps.loginLink?: () => string | null`（公网登录链接，飞书「网页」命令用）
  - `DaemonDeps.localLoginLink?: () => string | null`（本机登录链接，`bridge web-link` 用）
  - `EndpointHandlers.getLoginLink?(): string | null`；`GET /web/login-link` → 200 `{url}`，没有则 404
  - CLI：`bridge web-link` 打印本机登录链接；`bridge start` 同时启动网页服务
  - 登录链接格式：`<地址>/#/login?t=<令牌>`

- [ ] **Step 1: 安装前端依赖并确认文件路径**

```bash
npm install marked@^15 dompurify@^3
```

Run: `ls node_modules/marked/lib/marked.esm.js node_modules/dompurify/dist/purify.es.mjs`
Expected: 两个文件都存在。如果某个不存在，`ls node_modules/marked/lib node_modules/dompurify/dist` 找到对应的 ES 模块文件，并把 `src/web/server.ts` 里 `vendorFiles()` 的文件名改成实际的。

- [ ] **Step 2: 写失败的测试**

`tests/commands.test.ts` 末尾追加：

```ts
test('「网页」 and /web open the mobile web login', () => {
  expect(parseIncoming('网页')).toEqual({ kind: 'web' });
  expect(parseIncoming(' /web ')).toEqual({ kind: 'web' });
  expect(parseIncoming('网页怎么用')).toEqual({ kind: 'text', text: '网页怎么用' });
});
```

`tests/endpoint.test.ts` 末尾追加：

```ts
test('GET /web/login-link returns the local login link, 404 when unavailable', async () => {
  let link: string | null = 'http://127.0.0.1:8748/#/login?t=abc';
  server = new BridgeServer({
    onHookEvent: () => {}, onPermissionRequest: async () => ({ behavior: 'allow' }), getStatus: () => ({}),
    getLoginLink: () => link,
  });
  await server.listen(18748);
  expect(await (await fetch('http://127.0.0.1:18748/web/login-link')).json()).toEqual({ url: link });
  link = null;
  expect((await fetch('http://127.0.0.1:18748/web/login-link')).status).toBe(404);
});
```

`tests/daemon.test.ts`：`makeDaemon` 的参数类型再加 `loginLink?: () => string | null`。末尾追加：

```ts
test('「网页」 replies with a one-time login card; without publicUrl it explains how to set it up', async () => {
  await msg('网页');
  expect(feishu.dump()).toContain('publicUrl');
  daemon = makeDaemon({ cfg: { publicUrl: 'https://b.example.com' }, loginLink: () => 'https://b.example.com/#/login?t=abc' });
  await msg('/web');
  expect(str(lastOf('card')!.content)).toContain('https://b.example.com/#/login?t=abc');
  expect(runs.length).toBe(0); // 不会被当成发给会话的消息
});
```

- [ ] **Step 3: 运行，确认失败**

Run: `npx vitest run tests/commands.test.ts tests/endpoint.test.ts tests/daemon.test.ts -t "网页|login-link"`
Expected: 3 个 FAIL。

- [ ] **Step 4: 命令、卡片、本机接口、daemon**

`src/feishu/commands.ts`：`Command` 联合类型加 `| { kind: 'web' }`；加常量和判断：

```ts
const WEB = new Set(['网页', '/web', '手机网页']);
```

```ts
  if (WEB.has(t.toLowerCase())) return { kind: 'web' };
```

（放在 `RELEASE` 判断之后、`return { kind: 'text', … }` 之前。）

`src/feishu/cards.ts` 在 `noticeCard` 之后加：

```ts
// 手机网页的一次性登录链接。链接也用文字给出：飞书内置浏览器和系统浏览器的登录态不通，方便复制到浏览器里打开
export function webLinkCard(url: string): object {
  return {
    header: { title: { tag: 'plain_text', content: '📱 手机网页登录' }, template: 'blue' },
    elements: [
      md('点按钮登录这台设备。链接 5 分钟内有效，只能使用一次；登录后 30 天内免登录。'),
      { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '登录此设备' }, type: 'primary', url }] },
      md(`<font color='grey'>想加到主屏幕或在系统浏览器里用：复制下面的链接到浏览器打开。\n${url}</font>`),
    ],
  };
}
```

`src/hooks/endpoint.ts`：`EndpointHandlers` 加 `getLoginLink?(): string | null;`，在 `/status` 分支之后加：

```ts
        } else if (req.method === 'GET' && req.url === '/web/login-link') {
          // 只有本机能访问这个端口，本来就是受信任的：给本机调试发一个登录链接
          const url = this.handlers.getLoginLink?.() ?? null;
          if (url) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url }));
          else res.writeHead(404).end();
```

`src/daemon.ts`：
- `./feishu/cards.js` 的 import 加 `webLinkCard`。
- `DaemonDeps` 加 `loginLink?: () => string | null;` 和 `localLoginLink?: () => string | null;`；类里加同名私有字段，构造函数里赋值 `this.loginLink = d.loginLink; this.localLoginLink = d.localLoginLink;`。
- `start()` 里构造 `BridgeServer` 的参数加一项：`getLoginLink: () => this.localLoginLink?.() ?? null,`。
- `handleIncomingMessage` 里，在 `if (cmd.kind === 'menu') { … }` 那行之后加：

```ts
    if (cmd.kind === 'web') { this.sendWebLink(); return; }
```

- 在 `tryPair` 之后加：

```ts
  // 「网页」：发一张带一次性登录链接的卡片
  private sendWebLink(): void {
    const link = this.cfg.publicUrl ? this.loginLink?.() ?? null : null;
    if (!link) {
      this.text('还没有配置手机网页的公网地址。\n'
        + `在 ~/.bridge/config.json 里把 publicUrl 设成隧道地址（隧道指向 127.0.0.1:${this.cfg.webPort ?? 8748}），重启 daemon 后再发「网页」。\n`
        + '步骤见 README「手机网页」。');
      return;
    }
    this.send('web link', this.feishu.sendCard(this.cfg.ownerOpenId, webLinkCard(link)));
  }
```

- [ ] **Step 5: CLI 接线**

`src/cli.ts`：import 加

```ts
import { WebAuth } from './web/auth.js';
import { WebServer, vendorFiles } from './web/server.js';
```

把 `start()` 里从 `const daemon = new BridgeDaemon({` 到 `log(\`bridged 已启动，端口 ${cfg.port}\`);` 这一段替换为：

```ts
  const registry = new Registry(path.join(bridgeDir, 'bridge.db'));
  const auth = new WebAuth(registry);
  const loginPath = () => `/#/login?t=${auth.issueLoginToken()}`;
  const daemon = new BridgeDaemon({
    cfg, registry,
    feishu: new FeishuClient(cfg),
    mcpEntry: path.join(here, 'permission-mcp.js'),
    log,
    loginLink: () => (cfg.publicUrl ? cfg.publicUrl.replace(/\/$/, '') + loginPath() : null),
    localLoginLink: () => `http://127.0.0.1:${cfg.webPort}${loginPath()}`,
  });
  await daemon.start();
  log(`bridged 已启动，端口 ${cfg.port}`);
  const web = new WebServer({
    backend: daemon.webBackend(), auth, publicUrl: cfg.publicUrl,
    staticDir: path.join(here, '..', 'web'), vendor: vendorFiles(path.join(here, '..')), log,
  });
  try {
    await web.listen(cfg.webPort);
    log(`手机网页服务已启动：127.0.0.1:${cfg.webPort}${cfg.publicUrl ? `，公网地址 ${cfg.publicUrl}` : '（还没配置 publicUrl）'}`);
  } catch (e) {
    // 端口被占用等：不影响飞书功能
    log(`手机网页服务启动失败，已跳过：${(e as Error)?.message ?? e}`);
  }
```

`SIGINT` / `SIGTERM` 的两行改为先关网页服务：

```ts
  const shutdown = async () => { await web.close().catch(() => {}); await daemon.stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
```

在 `logs()` 之后加：

```ts
// 本机调试用：不经过飞书，直接向正在运行的 daemon 要一个登录链接
async function webLink() {
  const cfg = loadConfig(bridgeDir);
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/web/login-link`);
    if (!res.ok) { console.log('daemon 没有提供登录链接（版本过旧？）'); return; }
    console.log(((await res.json()) as { url: string }).url);
    console.log('链接 5 分钟内有效，只能使用一次。只能在这台 Mac 上打开。');
  } catch { console.log('daemon 未运行'); }
}
```

`commands` 表加 `'web-link': webLink,`，用法提示改为 `'用法: bridge <setup|install-hooks|start|status|logs|web-link>'`。

- [ ] **Step 6: 运行，确认通过**

Run: `npm test && npm run build`
Expected: 全部 PASS，`tsc` 无报错。

- [ ] **Step 7: 提交**

```bash
git add package.json package-lock.json src/feishu/commands.ts src/feishu/cards.ts src/hooks/endpoint.ts src/daemon.ts src/cli.ts tests/commands.test.ts tests/endpoint.test.ts tests/daemon.test.ts
git commit -m "feat: 飞书「网页」命令、登录链接与网页服务启动接线" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 10: 前端页面

前端没有打包步骤：`web/` 下的文件由网页服务原样提供。联调用一个带假数据的演示服务，不碰真实的 daemon。

**Files:**
- Create: `web/index.html`、`web/style.css`、`web/app.js`、`web/manifest.webmanifest`、`web/icon.svg`、`web/icon-180.png`
- Create: `tests/helpers/web-demo.ts`
- Test: `tests/web-static.test.ts`

**Interfaces:**
- Consumes: Task 5 的全部接口和 `vendorFiles(root)`；Task 4 的 `SessionView`、`SessionGroups`、`ProjectItem`、`HistoryResponse`、`SendResult`、`WebEvent`
- Produces: 页面路由 `#/`（会话列表）、`#/s/<会话 id>`（聊天）、`#/login?t=<令牌>`（登录）

视觉规格（来自视觉稿）：页面底色 `#F3F4F7`，卡片 `#FFFFFF`，文字 `#12151C`，次要文字 `#596070`，主色 `#3355F0`，琥珀色 `#FFF4DB` / `#8A4B00` 只用于「需要你处理」。字体用系统字体栈（不从外部加载字体，CSP 也不允许）。

- [ ] **Step 1: 写失败的测试**

新建 `tests/web-static.test.ts`：

```ts
import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';
import { WebAuth } from '../src/web/auth.js';
import type { WebBackend } from '../src/web/backend.js';
import { WebServer, vendorFiles } from '../src/web/server.js';

const root = path.resolve(__dirname, '..');
let server: WebServer;
afterEach(async () => { await server?.close(); });

test('the real web/ directory and vendored libraries are served with the right types', async () => {
  const reg = new Registry(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-static-')), 'db.sqlite'));
  const backend = { subscribe: () => () => {} } as unknown as WebBackend; // 静态文件用不到别的方法
  server = new WebServer({
    backend, auth: new WebAuth(reg), publicUrl: '', staticDir: path.join(root, 'web'), vendor: vendorFiles(root),
  });
  const port = await server.listen(0);
  const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`);
  const types: Record<string, string> = {
    '/': 'text/html', '/app.js': 'text/javascript', '/style.css': 'text/css',
    '/manifest.webmanifest': 'application/manifest+json', '/icon.svg': 'image/svg+xml', '/icon-180.png': 'image/png',
    '/vendor/marked.js': 'text/javascript', '/vendor/purify.js': 'text/javascript',
  };
  for (const [p, type] of Object.entries(types)) {
    const res = await get(p);
    expect(res.status, p).toBe(200);
    expect(res.headers.get('content-type'), p).toContain(type);
  }
  const html = await (await get('/')).text();
  expect(html).toContain('<script type="module" src="/app.js">');
  expect(html).not.toMatch(/<script(?![^>]*src=)/); // CSP 不允许内联脚本
  const app = await (await get('/app.js')).text();
  const imports = [...app.matchAll(/^import .* from '(.+)';$/gm)].map(m => m[1]);
  expect(imports).toEqual(['/vendor/marked.js', '/vendor/purify.js']);
  expect((await (await get('/vendor/marked.js')).text())).toContain('export');
  expect(JSON.parse(await (await get('/manifest.webmanifest')).text()).display).toBe('standalone');
});
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/web-static.test.ts`
Expected: FAIL，`/` 返回 404（`web/` 还不存在）。

- [ ] **Step 3: 页面骨架、清单和图标**

新建 `web/index.html`：

```html
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="theme-color" content="#F3F4F7">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Bridge">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icon-180.png">
<link rel="stylesheet" href="/style.css">
<title>Bridge</title>
</head>
<body>
<div id="offline" role="status">连接中断，正在重连…</div>
<div id="app"></div>
<div id="sheet-root"></div>
<div id="toast" role="status"></div>
<script type="module" src="/app.js"></script>
</body>
</html>
```

新建 `web/manifest.webmanifest`：

```json
{
  "name": "Bridge",
  "short_name": "Bridge",
  "start_url": "/",
  "display": "standalone",
  "background_color": "#F3F4F7",
  "theme_color": "#F3F4F7",
  "icons": [
    { "src": "/icon-180.png", "sizes": "180x180", "type": "image/png" },
    { "src": "/icon.svg", "sizes": "any", "type": "image/svg+xml" }
  ]
}
```

新建 `web/icon.svg`：

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180">
  <rect width="180" height="180" rx="40" fill="#3355F0"/>
  <rect x="40" y="52" width="100" height="60" rx="18" fill="#fff"/>
  <rect x="40" y="124" width="64" height="16" rx="8" fill="#fff"/>
</svg>
```

生成 `web/icon-180.png`（iOS 主屏幕图标不认 SVG；图案与 `icon.svg` 相同，四角由系统裁圆）：

```bash
node --input-type=module <<'EOF'
import fs from 'node:fs';
import zlib from 'node:zlib';
const N = 180, row = N * 4 + 1, px = Buffer.alloc(N * row);
// 点 (x, y) 是否落在圆角矩形内
const inside = (x, y, x0, y0, x1, y1, r) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r), cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
  const white = inside(x, y, 40, 52, 140, 112, 18) || inside(x, y, 40, 124, 104, 140, 8);
  px.set(white ? [255, 255, 255, 255] : [0x33, 0x55, 0xF0, 255], y * row + 1 + x * 4);
}
const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = b => { let c = ~0; for (const v of b) c = table[(c ^ v) & 255] ^ (c >>> 8); return ~c >>> 0; };
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
};
const head = Buffer.alloc(13); head.writeUInt32BE(N, 0); head.writeUInt32BE(N, 4); head.set([8, 6, 0, 0, 0], 8);
fs.writeFileSync('web/icon-180.png', Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
  chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(px)), chunk('IEND', Buffer.alloc(0)),
]));
EOF
```

Run: `file web/icon-180.png`
Expected: `PNG image data, 180 x 180, 8-bit/color RGBA, non-interlaced`

- [ ] **Step 4: 样式**

新建 `web/style.css`：

```css
:root {
  --bg: #F3F4F7; --card: #FFFFFF; --text: #12151C; --muted: #596070; --line: #E4E7EE;
  --primary: #3355F0; --primary-soft: #E8ECFE; --amber-bg: #FFF4DB; --amber: #8A4B00;
  --green: #1F9D55; --red: #D13438; --radius: 14px;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
  background: var(--bg); color: var(--text);
  font: 15px/1.5 Inter, -apple-system, "PingFang SC", "Helvetica Neue", "Microsoft YaHei", sans-serif;
  -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent;
}
button, textarea, input { font: inherit; color: inherit; }
button { cursor: pointer; }
a { color: inherit; text-decoration: none; }
h1, h2, p { margin: 0; }
[hidden] { display: none !important; }
#app { max-width: 560px; margin: 0 auto; min-height: 100%; }
.muted { color: var(--muted); }
.center { text-align: center; }
.empty { padding: 64px 16px; text-align: center; color: var(--muted); }
.hint { color: var(--muted); font-size: 13px; }
.warn { color: var(--amber); background: var(--amber-bg); padding: 10px 12px; border-radius: 10px; font-size: 14px; }

/* 按钮 */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; padding: 0 18px;
  border: 1px solid var(--line); border-radius: 12px; background: var(--card); font-weight: 600;
}
.btn.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
.btn.danger { color: var(--red); }
.btn.ghost { background: transparent; border-color: transparent; color: var(--primary); }
.btn.block { width: 100%; }
.btn.small { min-height: 32px; padding: 0 12px; font-size: 13px; border-radius: 9px; }
.btn:disabled { opacity: .5; }
.icon-btn {
  width: 44px; height: 44px; display: inline-flex; align-items: center; justify-content: center; flex: none;
  border: 0; border-radius: 12px; background: transparent; font-size: 22px; color: var(--muted);
}
.field {
  width: 100%; min-height: 44px; margin: 8px 0; padding: 0 14px; border: 1px solid var(--line); border-radius: 12px;
  background: var(--card); font-size: 16px; outline: none;
}
.field:focus { border-color: var(--primary); }
.tag { margin-left: 8px; padding: 1px 7px; border-radius: 6px; background: var(--primary-soft); color: var(--primary); font-size: 12px; font-weight: 500; }

/* 状态点 */
.dot { display: inline-block; flex: none; width: 8px; height: 8px; border-radius: 50%; background: #C4C9D4; }
.dot.running { background: var(--green); }
.dot.pending { background: #E8A100; }
.dot.open { background: var(--primary); }

/* 会话列表 */
.page { padding: calc(8px + env(safe-area-inset-top)) 16px calc(96px + env(safe-area-inset-bottom)); }
.top { display: flex; align-items: center; gap: 4px; padding: 8px 0 0; }
/* 大标题就是项目切换器 */
.switcher {
  display: inline-flex; align-items: center; gap: 6px; flex: 1; min-width: 0; min-height: 44px; padding: 0; border: 0;
  background: none; font-size: 26px; font-weight: 700; letter-spacing: -.01em; text-align: left;
}
.switcher-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.caret { font-size: 13px; color: var(--muted); }
.sub { display: flex; align-items: center; gap: 6px; margin: 0 2px 4px; font-size: 13px; color: var(--muted); }
.group { margin-top: 18px; }
.group h2 { margin: 0 4px 8px; font-size: 13px; font-weight: 600; color: var(--muted); }
.count { margin-left: 6px; font-weight: 500; }
.card { background: var(--card); border-radius: var(--radius); overflow: hidden; }
.row { display: flex; gap: 10px; padding: 12px 14px; }
.row + .row { border-top: 1px solid var(--line); }
.row > .dot { margin-top: 8px; }
.row-main { min-width: 0; flex: 1; }
.row-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-meta { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-preview { margin-top: 2px; font-size: 14px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fab {
  position: fixed; left: 50%; bottom: calc(20px + env(safe-area-inset-bottom)); transform: translateX(-50%);
  min-height: 48px; padding: 0 22px; border: 0; border-radius: 24px; background: var(--primary); color: #fff;
  font-weight: 600; box-shadow: 0 6px 20px rgba(51, 85, 240, .35);
}

/* 需要你处理 */
.attn { background: var(--amber-bg); border-radius: var(--radius); padding: 12px 14px; color: var(--amber); }
.attn + .attn { margin-top: 8px; }
.attn .row-meta { color: var(--amber); opacity: .8; }
.attn-head { display: block; }
.attn-body {
  margin: 8px 0; padding: 8px 10px; max-height: 120px; overflow: auto; border-radius: 8px; background: rgba(255, 255, 255, .7);
  font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-word; color: var(--text);
}
.actions { display: flex; gap: 8px; }
.actions .btn { flex: 1; }
.options { display: flex; flex-direction: column; gap: 8px; }
.option { flex-direction: column; align-items: flex-start; height: auto; padding: 10px 14px; text-align: left; color: var(--text); }
.option span { font-size: 13px; font-weight: 400; color: var(--muted); }
.attn .hint { margin-top: 8px; color: var(--amber); opacity: .8; }
.attn.in-chat { margin: 8px 0; }

/* 聊天页 */
.chat { position: relative; display: flex; flex-direction: column; height: 100dvh; }
.chat-top { display: flex; align-items: center; gap: 4px; padding: calc(6px + env(safe-area-inset-top)) 12px 6px 4px; }
.chat-head { min-width: 0; flex: 1; }
#stop { flex: none; }
.banner { margin: 0 12px 8px; padding: 8px 12px; border-radius: 10px; background: var(--primary-soft); color: var(--primary); font-size: 13px; }
.strip { display: flex; gap: 8px; padding: 2px 12px 8px; overflow-x: auto; scrollbar-width: none; }
.strip::-webkit-scrollbar { display: none; }
.pill {
  display: inline-flex; align-items: center; gap: 6px; flex: none; max-width: 160px; height: 32px; padding: 0 10px;
  border-radius: 16px; background: var(--card); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.pill.pending { background: var(--amber-bg); color: var(--amber); }
.msgs { flex: 1; overflow-y: auto; padding: 4px 14px 8px; overscroll-behavior: contain; }
.msg { display: flex; flex-direction: column; margin: 10px 0; }
.msg.user { align-items: flex-end; }
.bubble { max-width: 86%; padding: 9px 13px; border-radius: 16px 16px 4px 16px; background: var(--primary); color: #fff; white-space: pre-wrap; word-break: break-word; }
.msg.waiting .bubble { background: #AEB8DC; }
.msg.waiting .tag { margin: 4px 0 0; background: transparent; color: var(--muted); padding: 0; }
button.msg { width: 100%; padding: 0; border: 0; background: none; }
.msg.failed .bubble { background: var(--red); text-align: left; }
.msg.failed .tag { margin: 4px 0 0; padding: 0; background: transparent; color: var(--red); }
.note { margin: 8px 0; text-align: center; font-size: 13px; color: var(--muted); }
.fresh {
  position: absolute; left: 50%; bottom: calc(76px + env(safe-area-inset-bottom)); transform: translateX(-50%);
  min-height: 34px; padding: 0 14px; border: 0; border-radius: 17px; background: var(--text); color: #fff; font-size: 13px;
  box-shadow: 0 4px 14px rgba(18, 21, 28, .25);
}
.msg.assistant { background: var(--card); border-radius: 4px 16px 16px 16px; padding: 10px 14px; }
.md { word-break: break-word; }
.md > :first-child { margin-top: 0; }
.md > :last-child { margin-bottom: 0; }
.md p, .md ul, .md ol, .md pre, .md table, .md blockquote { margin: 8px 0; }
.md h1, .md h2, .md h3, .md h4 { margin: 14px 0 6px; font-size: 16px; }
.md ul, .md ol { padding-left: 22px; }
.md a { color: var(--primary); text-decoration: underline; }
.md code { padding: 1px 5px; border-radius: 5px; background: var(--bg); font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
.md pre { padding: 10px 12px; border-radius: 10px; background: #12151C; color: #E8EAF0; overflow-x: auto; }
.md pre code { padding: 0; background: transparent; color: inherit; }
.md table { display: block; overflow-x: auto; border-collapse: collapse; font-size: 14px; }
.md th, .md td { padding: 5px 9px; border: 1px solid var(--line); white-space: nowrap; }
.md blockquote { padding-left: 10px; border-left: 3px solid var(--line); color: var(--muted); }
.md img { max-width: 100%; }
.tools { margin: 6px 0; font-size: 13px; color: var(--muted); }
.tools summary { padding: 6px 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tools ul { margin: 0 0 4px; padding: 0 0 0 18px; list-style: none; }
.tools li { padding: 2px 0; word-break: break-word; }
.running { display: flex; align-items: center; gap: 8px; margin: 10px 0; font-size: 13px; color: var(--muted); }
.spinner { width: 14px; height: 14px; border: 2px solid var(--line); border-top-color: var(--primary); border-radius: 50%; animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
.composer { display: flex; align-items: flex-end; gap: 8px; padding: 8px 12px calc(8px + env(safe-area-inset-bottom)); background: var(--bg); }
.composer textarea, .new textarea {
  flex: 1; width: 100%; min-height: 44px; padding: 10px 14px; border: 1px solid var(--line); border-radius: 14px;
  background: var(--card); resize: none; font-size: 16px; line-height: 1.4; outline: none;
}
.composer textarea:focus, .new textarea:focus { border-color: var(--primary); }
.send { flex: none; }

/* 底部弹层 */
.overlay { position: fixed; inset: 0; z-index: 10; display: flex; align-items: flex-end; justify-content: center; background: rgba(18, 21, 28, .4); }
.sheet {
  width: 100%; max-width: 560px; max-height: 82dvh; overflow-y: auto; padding: 8px 16px calc(20px + env(safe-area-inset-bottom));
  border-radius: 20px 20px 0 0; background: var(--bg);
}
.sheet-head { display: flex; align-items: center; justify-content: space-between; padding: 6px 0 6px 4px; }
.sheet-head h2 { font-size: 18px; }
.picks { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
.pick { width: 100%; padding: 11px 14px; border: 1.5px solid transparent; border-radius: 12px; background: var(--card); text-align: left; }
.pick.on { border-color: var(--primary); }
.pick .row-meta { display: block; }
.sheet label { display: block; margin: 10px 4px 6px; font-size: 13px; font-weight: 600; color: var(--muted); }
.new textarea { margin-bottom: 14px; }
.add { display: flex; align-items: center; gap: 8px; }
.add .field { flex: 1; margin: 0; }
.settings .btn + .btn { margin-top: 8px; }

/* 登录 */
.login { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 22dvh 28px 0; text-align: center; }
.logo { width: 72px; height: 72px; border-radius: 18px; }
.login h1 { font-size: 28px; }
.login .btn { margin-top: 12px; }

/* 提示条 */
#toast {
  position: fixed; left: 50%; bottom: calc(92px + env(safe-area-inset-bottom)); z-index: 20; transform: translateX(-50%);
  max-width: 86%; padding: 9px 14px; border-radius: 12px; background: rgba(18, 21, 28, .92); color: #fff; font-size: 14px;
  opacity: 0; pointer-events: none; transition: opacity .2s;
}
#toast.show { opacity: 1; }
#offline { display: none; position: fixed; top: 0; left: 0; right: 0; z-index: 30; padding: calc(4px + env(safe-area-inset-top)) 12px 4px; background: var(--amber-bg); color: var(--amber); font-size: 13px; text-align: center; }
body.offline #offline { display: block; }
```

- [ ] **Step 5: 页面逻辑**

新建 `web/app.js`：

```js
// 手机网页客户端：原生 ES 模块，不打包。
// 聊天内容都从接口拉（转录是唯一来源），事件流只是「有变化」的通知。
import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';

const $app = document.getElementById('app');
const $sheet = document.getElementById('sheet-root');
const $toast = document.getElementById('toast');
const $ = id => document.getElementById(id);

const state = {
  project: localStorage.getItem('bridge.project') || '',             // 项目筛选（目录）；空串是全部
  extraDirs: JSON.parse(localStorage.getItem('bridge.dirs') || '[]'), // 手动添加、还没有会话的项目目录
  groups: null,   // 会话列表的四组
  projects: [],
  query: '', searching: false,
  chat: null,     // 打开着的会话，见 openChat
  es: null, retry: 0, retryTimer: null,
};

// ---- 小工具 ----

// 建 DOM 节点。文字一律当文本插入、不拼 HTML：来自转录的内容不会被当成标签执行
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false && c !== '') el.append(c);
  return el;
}

const enc = encodeURIComponent;
const onLoginPage = () => location.hash.startsWith('#/login');

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login' && !onLoginPage()) showLogin('', '需要先登录');
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

let toastTimer;
function toast(text) {
  $toast.textContent = text;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 3200);
}

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} 天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

// Markdown 先渲染再消毒；链接一律新窗口打开
DOMPurify.addHook('afterSanitizeAttributes', node => {
  if (node.tagName === 'A') { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
});
function mdNode(text) {
  const el = h('div', { class: 'md' });
  el.innerHTML = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }));
  return el;
}

const DRIVER = { web: '手机', feishu: '飞书', desktop: '电脑' };
function statusText(s) {
  if (s.status === 'pending') return '需要你处理';
  if (s.status === 'running') return s.driver ? `运行中 · ${DRIVER[s.driver]}` : '运行中';
  return s.status === 'open' ? '电脑上已打开' : '';
}

function openSheet(title, body) {
  closeSheet();
  $sheet.append(h('div', { class: 'overlay', onclick: e => { if (e.target === e.currentTarget) closeSheet(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-label': title },
      h('div', { class: 'sheet-head' }, h('h2', {}, title),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': '关闭', onclick: closeSheet }, '✕')),
      body)));
}
function closeSheet() { $sheet.replaceChildren(); }

// 服务端给的项目，加上手动添加、还没有会话的目录
function allProjects() {
  const known = new Set(state.projects.map(p => p.dir));
  return [...state.projects, ...state.extraDirs.filter(d => !known.has(d))
    .map(d => ({ dir: d, name: d.split('/').filter(Boolean).pop() || d, sessions: 0, running: 0, pending: 0 }))];
}

// ---- 登录 ----

function showLogin(token, message) {
  stopStream();
  state.chat = null; state.groups = null;
  closeSheet();
  history.replaceState(null, '', '#/login'); // 令牌不留在地址栏和历史记录里
  document.title = 'Bridge';
  const btn = h('button', { class: 'btn primary block', onclick: async () => {
    btn.disabled = true; btn.textContent = '登录中…';
    try {
      await api('/api/login', { token });
      history.replaceState(null, '', '#/');
      route();
    } catch (e) {
      showLogin('', e.status === 429 ? '尝试次数过多，请 10 分钟后再试' : '链接已失效或已被使用');
    }
  } }, '登录此设备');
  $app.replaceChildren(h('main', { class: 'login' },
    h('img', { class: 'logo', src: '/icon.svg', alt: '' }),
    h('h1', {}, 'Bridge'),
    h('p', { class: 'muted' }, '在手机上操作电脑里的 Claude Code 会话'),
    message && h('p', { class: 'warn' }, message),
    token ? btn : h('p', { class: 'hint' }, '在飞书给机器人发「网页」，点卡片上的按钮登录。'),
    token && h('p', { class: 'hint' }, '登录后 30 天内这台设备免登录。链接只能使用一次。')));
}

// ---- 路由 ----

function route() {
  const hash = location.hash || '#/';
  if (hash.startsWith('#/login')) return showLogin(new URLSearchParams(hash.split('?')[1] || '').get('t') || '');
  closeSheet();
  startStream();
  const m = /^#\/s\/([^/?]+)/.exec(hash);
  return m ? openChat(decodeURIComponent(m[1])) : openList();
}

// ---- 事件流 ----

const BACKOFF = [1000, 2000, 5000, 10000];

function setOffline(offline) {
  document.body.classList.toggle('offline', offline);
  renderSub();
}

function startStream() {
  if (state.es) return;
  clearTimeout(state.retryTimer);
  const es = new EventSource('/api/events');
  state.es = es;
  es.onopen = () => {
    state.retry = 0;
    setOffline(false);
    reportVisible();
    if (state.chat) pullNew(); // 断线期间可能漏了通知，重连后补拉
    scheduleListRefresh(0);
  };
  es.onmessage = e => { try { onEvent(JSON.parse(e.data)); } catch { /* 忽略坏数据 */ } };
  es.onerror = () => {
    es.close();
    state.es = null;
    setOffline(true);
    const wait = BACKOFF[Math.min(state.retry++, BACKOFF.length - 1)];
    state.retryTimer = setTimeout(async () => {
      // 先用普通接口确认登录还有效：失效会跳登录页；网络不通则继续退避重连
      try { await api('/api/projects'); } catch (e) { if (e.status === 401) return; }
      if (!onLoginPage() && document.visibilityState === 'visible') startStream();
    }, wait);
  };
}

function stopStream() {
  clearTimeout(state.retryTimer);
  state.es?.close();
  state.es = null;
  setOffline(false);
}

function onEvent(ev) {
  const c = state.chat;
  const mine = c && c.id === ev.sessionId;
  if (ev.type === 'notice') { if (mine) addNote(ev.text); return; }
  if (mine) pullNew();
  scheduleListRefresh(ev.type === 'activity' ? 1500 : 300);
}

let listTimer = null;
function scheduleListRefresh(delay) {
  if (listTimer) return;
  listTimer = setTimeout(() => { listTimer = null; refreshList().catch(() => {}); }, delay);
}

// 告诉服务端页面是否在前台：它据此决定要不要往飞书发提醒
function reportVisible() {
  fetch('/api/visibility', {
    method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ visible: document.visibilityState === 'visible' }),
  }).catch(() => {});
}

document.addEventListener('visibilitychange', () => {
  if (onLoginPage()) return;
  if (document.visibilityState === 'visible') { startStream(); return; } // 连上后会上报可见并补拉数据
  reportVisible();
  stopStream(); // 手机浏览器在后台时连接不可靠：主动断开，回到前台再连
});

// 兜底轮询：事件流经过隧道可能被缓冲或中断。有轮次在跑的会话每 4 秒拉一次增量，列表每 30 秒刷新一次
setInterval(() => {
  const c = state.chat;
  if (document.visibilityState === 'visible' && !onLoginPage() && c && ['running', 'pending'].includes(c.session?.status)) pullNew();
}, 4000);
setInterval(() => {
  if (document.visibilityState === 'visible' && !onLoginPage() && !state.chat) scheduleListRefresh(0);
}, 30000);

// ---- 会话列表 ----

async function refreshList() {
  const q = state.project ? `?project=${enc(state.project)}` : '';
  const [groups, projects] = await Promise.all([api('/api/sessions' + q), api('/api/projects')]);
  state.projects = projects;
  if (state.project && !allProjects().some(p => p.dir === state.project)) {
    // 筛选的项目已经不存在了：退回全部
    state.project = '';
    localStorage.setItem('bridge.project', '');
    return refreshList();
  }
  state.groups = groups;
  if (onLoginPage()) return;
  if (state.chat) renderStrip(); else renderList();
}

function setProject(dir) {
  state.project = dir;
  localStorage.setItem('bridge.project', dir);
  closeSheet();
  refreshList().catch(e => toast('加载失败：' + e.message));
}

function openList() {
  state.chat = null;
  document.title = 'Bridge';
  if (state.groups) renderList();
  else $app.replaceChildren(h('main', { class: 'page' }, h('p', { class: 'empty' }, '加载中…')));
  refreshList().catch(e => { if (e.status !== 401) toast('加载失败：' + e.message); });
}

// 页面骨架只建一次，之后只重画会变的部分：搜索框不会因为列表刷新而丢掉焦点
function renderList() {
  if (!$('groups')) {
    $app.replaceChildren(h('main', { class: 'page' },
      h('header', { class: 'top' },
        h('button', { id: 'switcher', class: 'switcher', 'aria-label': '切换项目', onclick: openProjects }),
        h('button', { class: 'icon-btn', 'aria-label': '搜索', onclick: toggleSearch }, '⌕'),
        h('button', { class: 'icon-btn', 'aria-label': '设置', onclick: openSettings }, '⚙')),
      h('p', { id: 'sub', class: 'sub' }),
      h('input', {
        id: 'search', class: 'field', type: 'search', placeholder: '搜索标题或项目', 'aria-label': '搜索会话',
        hidden: !state.searching, value: state.query, oninput: e => { state.query = e.target.value; renderGroups(); },
      }),
      h('div', { id: 'groups' }),
      h('button', { class: 'fab', onclick: openNewSession }, '＋ 新会话')));
  }
  const proj = allProjects().find(p => p.dir === state.project);
  $('switcher').replaceChildren(h('span', { class: 'switcher-name' }, proj ? proj.name : '全部项目'), h('span', { class: 'caret' }, '▾'));
  renderSub();
  renderGroups();
}

function renderSub() {
  const el = $('sub');
  if (!el || !state.groups) return;
  const offline = document.body.classList.contains('offline');
  const n = state.groups.running.length;
  el.replaceChildren(h('span', { class: 'dot ' + (offline ? 'pending' : 'running') }),
    (offline ? 'Mac 连接中断' : 'Mac 在线') + (n ? ` · ${n} 个会话运行中` : ''));
}

function toggleSearch() {
  state.searching = !state.searching;
  const el = $('search');
  el.hidden = !state.searching;
  if (state.searching) { el.focus(); return; }
  state.query = ''; el.value = '';
  renderGroups();
}

function sessionRow(s) {
  return h('a', { class: 'row', href: `#/s/${enc(s.id)}` },
    h('span', { class: 'dot ' + s.status }),
    h('div', { class: 'row-main' },
      h('div', { class: 'row-title' }, s.title),
      h('div', { class: 'row-meta' }, [s.project, statusText(s), ago(s.lastAt), s.queued ? `排队 ${s.queued}` : ''].filter(Boolean).join(' · ')),
      s.preview && h('div', { class: 'row-preview' }, s.preview)));
}

// 挂起请求的操作按钮：审批是「拒绝 / 允许」，选择题是一排选项
function pendingActions(p) {
  if (p.kind === 'choice') {
    return h('div', { class: 'options' }, p.options.map(o => h('button', { class: 'btn option', onclick: () => answer(p.requestId, { choice: o.label }) },
      h('strong', {}, o.label), o.description && h('span', {}, o.description))));
  }
  return h('div', { class: 'actions' },
    h('button', { class: 'btn', onclick: () => answer(p.requestId, { decision: 'deny' }) }, '拒绝'),
    h('button', { class: 'btn primary', onclick: () => answer(p.requestId, { decision: 'allow' }) }, '允许'));
}

function attentionCard(s) {
  const p = s.pending;
  return h('div', { class: 'attn' },
    h('a', { class: 'attn-head', href: `#/s/${enc(s.id)}` },
      h('div', { class: 'row-title' }, s.title),
      h('div', { class: 'row-meta' }, [s.project, p.kind === 'choice' ? '等你选择' : `请求执行 ${p.toolName}`].filter(Boolean).join(' · '))),
    h('pre', { class: 'attn-body' }, p.preview),
    pendingActions(p));
}

function renderGroups() {
  const g = state.groups;
  const q = state.query.trim().toLowerCase();
  const pick = list => (q ? list.filter(s => s.title.toLowerCase().includes(q) || s.project.toLowerCase().includes(q)) : list);
  const section = (title, list, body) => list.length > 0 && h('section', { class: 'group' },
    h('h2', {}, title, h('span', { class: 'count' }, String(list.length))), body(list));
  const card = list => h('div', { class: 'card' }, list.map(sessionRow));
  const parts = [
    section('需要你处理', pick(g.attention), list => list.map(attentionCard)),
    section('运行中', pick(g.running), card),
    section('置顶', pick(g.pinned), card),
    section('最近', pick(g.recent), card),
  ].filter(Boolean);
  $('groups').replaceChildren(...(parts.length ? parts
    : [h('p', { class: 'empty' }, q ? '没有匹配的会话' : state.project ? '这个项目下还没有会话' : '还没有会话')]));
}

async function answer(requestId, body) {
  try { await api(`/api/permissions/${enc(requestId)}`, body); }
  catch (e) { toast(e.status === 409 ? '这个请求已经处理过了' : '提交失败：' + e.message); }
  if (state.chat) pullNew();
  scheduleListRefresh(0);
}

// ---- 聊天页 ----

async function openChat(id) {
  const c = {
    id, items: [], startCursor: 0, endCursor: 0, queued: [], session: null,
    sending: [], failed: [],             // 已发出还没落地的消息、发送失败的消息
    pulling: false, again: false, loadingOlder: false,
  };
  state.chat = c;
  $app.replaceChildren(h('main', { class: 'chat' }, h('p', { class: 'empty' }, '加载中…')));
  try {
    const r = await api(`/api/sessions/${enc(id)}/history`);
    if (state.chat !== c) return;
    Object.assign(c, { items: r.items, startCursor: r.startCursor, endCursor: r.endCursor, queued: r.queued, session: r.session });
    c.notices = r.notices ?? []; // 首屏带回来的系统提示（如 daemon 重启导致上一轮中断）
  } catch (e) {
    if (state.chat !== c || e.status === 401) return;
    toast(e.status === 404 ? '这个会话不存在了' : '加载失败：' + e.message);
    location.hash = '#/';
    return;
  }
  renderChat();
  c.notices.forEach(addNote);
  if (!state.groups) refreshList().catch(() => {});
}

function itemNode(it) {
  if (it.kind === 'user') return h('div', { class: 'msg user' }, h('div', { class: 'bubble' }, it.text));
  if (it.kind === 'assistant') return h('div', { class: 'msg assistant' }, mdNode(it.text));
  return h('details', { class: 'tools' },
    h('summary', {}, `已完成 ${it.steps.length} 步 · ${it.steps[it.steps.length - 1]}`),
    h('ul', {}, it.steps.map(s => h('li', {}, s))));
}

function renderChat() {
  const c = state.chat;
  const ta = h('textarea', { rows: '1', placeholder: '发消息…', 'aria-label': '消息', oninput: () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
  } });
  $app.replaceChildren(h('main', { class: 'chat' },
    h('header', { class: 'chat-top' },
      h('a', { class: 'icon-btn', href: '#/', 'aria-label': '返回会话列表' }, '‹'),
      h('div', { id: 'chat-head', class: 'chat-head' }),
      h('button', { id: 'stop', class: 'btn small danger', type: 'button', hidden: true, onclick: stopTurn }, '停止')),
    h('p', { id: 'desk-note', class: 'banner', hidden: true }, '这个会话正在电脑上运行：现在发的消息会排队，电脑上跑完后自动发送'),
    h('nav', { id: 'strip', class: 'strip', 'aria-label': '其他会话' }),
    h('div', { id: 'msgs', class: 'msgs', onscroll: onMsgsScroll }, h('div', { id: 'older' }), h('div', { id: 'items' }), h('div', { id: 'tail' })),
    h('button', { id: 'fresh', class: 'fresh', type: 'button', hidden: true, onclick: scrollBottom }, '有新消息 ↓'),
    h('form', { class: 'composer', onsubmit: e => {
      e.preventDefault();
      const text = ta.value.trim();
      if (!text) return;
      ta.value = ''; ta.style.height = 'auto';
      sendText(text);
    } }, ta, h('button', { class: 'btn primary send', type: 'submit' }, '发送'))));
  $('items').append(...c.items.map(itemNode));
  renderHead(); renderStrip(); renderOlder(); renderTail();
  scrollBottom();
}

function renderHead() {
  const s = state.chat.session;
  $('chat-head').replaceChildren(
    h('div', { class: 'row-title' }, s.title),
    h('div', { class: 'row-meta' }, h('span', { class: 'dot ' + s.status }), [s.project, statusText(s)].filter(Boolean).join(' · ')));
  $('stop').hidden = !(s.driver === 'web' || s.driver === 'feishu'); // 电脑上跑的轮次不能远程停
  $('desk-note').hidden = s.driver !== 'desktop';
  document.title = `${s.title} · Bridge`;
}

// 快捷切换条：别的会话里需要处理的、正在跑的，点一下就切过去
function renderStrip() {
  const el = $('strip');
  const g = state.groups;
  if (!el || !g) return;
  const others = [...g.attention, ...g.running].filter(s => s.id !== state.chat.id);
  el.hidden = others.length === 0;
  el.replaceChildren(...others.map(s => h('a', { class: 'pill ' + s.status, href: `#/s/${enc(s.id)}` },
    h('span', { class: 'dot ' + s.status }), s.title)));
}

function renderOlder() {
  const c = state.chat;
  $('older').replaceChildren(...(c.startCursor > 0
    ? [h('button', { class: 'btn ghost block', onclick: loadOlder }, '加载更早的消息')] : []));
}

async function loadOlder() {
  const c = state.chat;
  if (c.loadingOlder || c.startCursor === 0) return;
  c.loadingOlder = true;
  try {
    const r = await api(`/api/sessions/${enc(c.id)}/history?before=${c.startCursor}`);
    if (state.chat !== c) return;
    const box = $('msgs');
    const prevHeight = box.scrollHeight;
    c.items.unshift(...r.items);
    c.startCursor = r.startCursor;
    $('items').prepend(...r.items.map(itemNode));
    renderOlder();
    box.scrollTop += box.scrollHeight - prevHeight; // 保持正在看的位置不跳
  } catch (e) {
    toast('加载失败：' + e.message);
  } finally {
    c.loadingOlder = false;
  }
}

// 滚到顶部自动加载更早的；回到底部就收起「有新消息」
function onMsgsScroll() {
  if (nearBottom()) $('fresh').hidden = true;
  if ($('msgs').scrollTop < 80) loadOlder();
}

function pendingCard(p) {
  return h('div', { class: 'attn in-chat' },
    h('div', { class: 'row-title' }, p.kind === 'choice' ? '需要你选择' : `请求执行 ${p.toolName}`),
    h('pre', { class: 'attn-body' }, p.preview),
    pendingActions(p),
    h('p', { class: 'hint' }, p.kind === 'choice' ? '也可以直接在下面输入你的回答' : '在下面输入文字 = 拒绝并补充说明'));
}

// 消息列表的尾巴：排队、发送中、发送失败的消息，待处理的请求，运行状态
function renderTail() {
  const c = state.chat;
  const s = c.session;
  const waiting = [...c.queued.map(t => [t, '排队中']), ...c.sending.map(t => [t, '发送中'])];
  $('tail').replaceChildren(...[
    ...waiting.map(([t, tag]) => h('div', { class: 'msg user waiting' }, h('div', { class: 'bubble' }, t), h('span', { class: 'tag' }, tag))),
    ...c.failed.map(t => h('button', { class: 'msg user failed', type: 'button', onclick: () => {
      c.failed = c.failed.filter(x => x !== t);
      sendText(t);
    } }, h('div', { class: 'bubble' }, t), h('span', { class: 'tag' }, '发送失败，点一下重试'))),
    s.pending && pendingCard(s.pending),
    s.status === 'running' && h('div', { class: 'running' },
      h('span', { class: 'spinner' }), s.driver === 'desktop' ? '电脑上正在运行…' : '正在运行…'),
  ].filter(Boolean));
}

function nearBottom() {
  const b = $('msgs');
  return !b || b.scrollHeight - b.scrollTop - b.clientHeight < 120;
}
function scrollBottom() {
  const b = $('msgs');
  if (!b) return;
  b.scrollTop = b.scrollHeight;
  $('fresh').hidden = true;
}

// 系统提示（排队原因、出错、daemon 重启等）：聊天里的一行灰字，不属于会话内容
function addNote(text) {
  const box = $('items');
  if (!box) return;
  const stick = nearBottom();
  box.append(h('p', { class: 'note' }, text));
  if (stick) scrollBottom();
}

function appendItems(items) {
  const c = state.chat;
  const box = $('items');
  for (const it of items) {
    const last = c.items[c.items.length - 1];
    const lastNode = box.lastElementChild;
    if (it.kind === 'tools' && last?.kind === 'tools' && lastNode?.classList.contains('tools')) {
      // 上一批的最后也是工具调用：并进同一条
      last.steps.push(...it.steps);
      const node = itemNode(last);
      node.open = lastNode.open;
      lastNode.replaceWith(node);
    } else {
      c.items.push(it);
      box.append(itemNode(it));
    }
  }
}

// 拉取游标之后的新内容，顺带更新会话状态和排队消息
async function pullNew() {
  const c = state.chat;
  if (!c || !c.session) return;
  if (c.pulling) { c.again = true; return; }
  c.pulling = true;
  try {
    const r = await api(`/api/sessions/${enc(c.id)}/history?after=${c.endCursor}`);
    if (state.chat !== c) return;
    const stick = nearBottom();
    c.endCursor = r.endCursor; c.queued = r.queued; c.session = r.session;
    // 已经出现在转录或队列里的消息，不再显示「发送中」
    const landed = [...r.items.filter(i => i.kind === 'user').map(i => i.text), ...r.queued];
    c.sending = c.sending.filter(t => !landed.some(x => x.includes(t)));
    appendItems(r.items);
    renderHead(); renderTail();
    if (stick) scrollBottom();
    else if (r.items.length) $('fresh').hidden = false; // 往上翻着的时候不强制滚动
  } catch (e) {
    if (e.status === 404 && state.chat === c) { toast('这个会话不存在了'); location.hash = '#/'; }
  } finally {
    c.pulling = false;
    if (c.again && state.chat === c) { c.again = false; pullNew(); }
  }
}

// 发送后立刻显示自己的气泡；排队的原因由服务端的 notice 事件给出
async function sendText(text) {
  const c = state.chat;
  c.sending.push(text);
  renderTail(); scrollBottom();
  try {
    const r = await api(`/api/sessions/${enc(c.id)}/messages`, { text });
    if (r.status === 'answered') c.sending = c.sending.filter(t => t !== text); // 当作挂起请求的回答，不会进转录
  } catch (e) {
    c.sending = c.sending.filter(t => t !== text);
    if (e.status !== 401) c.failed.push(text);
  }
  if (state.chat === c) { renderTail(); scrollBottom(); pullNew(); }
}

async function stopTurn() {
  try { toast((await api(`/api/sessions/${enc(state.chat.id)}/stop`, {})).message); }
  catch (e) { toast('停止失败：' + e.message); }
  pullNew();
}

// ---- 弹层：切换项目、新会话、设置 ----

function openProjects() {
  const sub = p => (p.sessions
    ? [`${p.sessions} 个会话`, p.running ? `${p.running} 个运行中` : '', p.pending ? `${p.pending} 个待处理` : ''].filter(Boolean).join(' · ')
    : '还没有会话');
  const item = (dir, name, meta) => h('button', { class: 'pick' + (state.project === dir ? ' on' : ''), onclick: () => setProject(dir) },
    h('div', { class: 'row-title' }, name), h('div', { class: 'row-meta' }, meta));
  const list = h('div', { class: 'picks' });
  const draw = q => list.replaceChildren(...[
    !q && item('', '全部项目', '不筛选'),
    ...allProjects().filter(p => !q || p.name.toLowerCase().includes(q) || p.dir.toLowerCase().includes(q)).map(p => item(p.dir, p.name, sub(p))),
  ].filter(Boolean));
  draw('');
  const dirInput = h('input', {
    class: 'field', placeholder: '/绝对路径/到/项目目录', 'aria-label': '项目目录',
    autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
  });
  openSheet('切换项目', h('div', {},
    h('input', { class: 'field', type: 'search', placeholder: '搜索项目', 'aria-label': '搜索项目', oninput: e => draw(e.target.value.trim().toLowerCase()) }),
    list,
    h('label', {}, '输入路径，添加其他项目'),
    h('form', { class: 'add', onsubmit: e => {
      e.preventDefault();
      const dir = dirInput.value.trim().replace(/\/+$/, '');
      if (!dir.startsWith('/')) { toast('请输入绝对路径'); return; }
      if (!state.extraDirs.includes(dir)) {
        state.extraDirs.push(dir);
        localStorage.setItem('bridge.dirs', JSON.stringify(state.extraDirs));
      }
      setProject(dir);
    } }, dirInput, h('button', { class: 'btn', type: 'submit' }, '添加'))));
}

// 已经筛选了某个项目就直接输入第一句话；在「全部项目」下先选项目
function openNewSession() {
  const projects = allProjects();
  if (!projects.length) { toast('还没有项目：先在「切换项目」里添加一个目录'); return; }
  let dir = state.project;
  const picks = h('div', { class: 'picks' });
  const draw = () => picks.replaceChildren(...projects.map(p => h('button', {
    type: 'button', class: 'pick' + (p.dir === dir ? ' on' : ''), onclick: () => { dir = p.dir; draw(); },
  }, h('div', { class: 'row-title' }, p.name), h('div', { class: 'row-meta' }, p.dir))));
  draw();
  const ta = h('textarea', { rows: '3', placeholder: '第一条消息，说说要做什么', 'aria-label': '开场消息' });
  const go = h('button', { class: 'btn primary block', type: 'submit' }, '开始');
  openSheet('新会话', h('form', { class: 'new', onsubmit: async e => {
    e.preventDefault();
    const text = ta.value.trim();
    if (!dir) { toast('先选一个项目'); return; }
    if (!text) return;
    go.disabled = true;
    try {
      const r = await api('/api/sessions', { projectDir: dir, text });
      location.hash = `#/s/${enc(r.sessionId)}`;
    } catch (err) {
      go.disabled = false;
      toast('创建失败：' + err.message);
    }
  } },
    state.project ? h('p', { class: 'hint' }, `项目：${state.project}`) : [h('label', {}, '选择项目'), picks],
    h('label', {}, '开场消息'), ta, go));
}

function uaName(ua) {
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : '未知设备';
  const browser = /Lark|Feishu/i.test(ua) ? '飞书' : /MicroMessenger/.test(ua) ? '微信' : /Edg\//.test(ua) ? 'Edge'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${device} · ${browser}` : device;
}

// 危险操作点两次才执行（不用浏览器自带的确认框）
function confirmButton(label, cls, action) {
  let armed = false;
  const b = h('button', { class: 'btn block ' + cls, type: 'button', onclick: () => {
    if (armed) { action(); return; }
    armed = true;
    b.textContent = '再点一次确认';
    setTimeout(() => { armed = false; b.textContent = label; }, 4000);
  } }, label);
  return b;
}

async function openSettings() {
  const list = h('div', { class: 'picks' }, h('p', { class: 'muted' }, '加载中…'));
  const logout = async path => {
    try { await api(path, {}); } catch { /* 已经失效也算注销了 */ }
    showLogin('', '已注销');
  };
  openSheet('设置', h('div', { class: 'settings' },
    h('label', {}, '已登录的设备'), list,
    confirmButton('注销此设备', '', () => logout('/api/logout')),
    confirmButton('注销全部设备', 'danger', () => logout('/api/logout-all'))));
  try {
    const devices = await api('/api/devices');
    list.replaceChildren(...devices.map(d => h('div', { class: 'pick' },
      h('div', { class: 'row-title' }, uaName(d.userAgent), d.current && h('span', { class: 'tag' }, '当前设备')),
      h('div', { class: 'row-meta' }, `最近使用 ${ago(d.lastSeenAt)} · 登录于 ${new Date(d.createdAt).toLocaleDateString('zh-CN')}`))));
  } catch {
    list.replaceChildren(h('p', { class: 'warn' }, '加载失败'));
  }
}

// ---- 启动 ----

window.addEventListener('hashchange', route);
route();
```

- [ ] **Step 6: 运行测试，确认通过**

Run: `npx vitest run tests/web-static.test.ts`
Expected: PASS。

- [ ] **Step 7: 演示服务**

新建 `tests/helpers/web-demo.ts`：

```ts
// 前端联调用：带假数据的网页服务。不碰真实的 daemon、飞书和 ~/.claude。
// 运行：npx tsx tests/helpers/web-demo.ts，然后打开打印出来的登录链接。
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Registry } from '../../src/db.js';
import type { HistoryItem } from '../../src/history.js';
import { WebAuth } from '../../src/web/auth.js';
import {
  BadRequestError, NotFoundError, type PendingView, type ProjectItem, type SessionGroups, type SessionView,
  type WebBackend, type WebEvent,
} from '../../src/web/backend.js';
import { WebServer, vendorFiles } from '../../src/web/server.js';

const PORT = 8749;
const PAGE = 30;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const now = Date.now();

interface Demo { view: SessionView; items: HistoryItem[]; queued: string[]; pinned?: boolean }
const sessions = new Map<string, Demo>();
const listeners = new Set<(ev: WebEvent) => void>();
const emit = (ev: WebEvent) => { for (const l of listeners) l(ev); };

function add(id: string, title: string, projectDir: string, minutesAgo: number, items: HistoryItem[],
  extra: Partial<SessionView> & { pinned?: boolean } = {}) {
  const { pinned, ...view } = extra;
  const last = [...items].reverse().find(i => i.kind === 'assistant') as { text: string } | undefined;
  sessions.set(id, {
    pinned, items, queued: [],
    view: {
      id, title, project: path.basename(projectDir), projectDir, status: 'idle', driver: null,
      preview: (last?.text ?? '').replace(/\s+/g, ' ').slice(0, 80), lastAt: now - minutesAgo * 60_000,
      queued: 0, pending: null, ...view,
    },
  });
}

const u = (text: string): HistoryItem => ({ kind: 'user', text, at: now });
const a = (text: string): HistoryItem => ({ kind: 'assistant', text, at: now });
const t = (...steps: string[]): HistoryItem => ({ kind: 'tools', steps, at: now });

const permission: PendingView = { requestId: 'r_demo_1', kind: 'permission', toolName: 'Bash', preview: 'rm -rf dist && npm run build' };
const choice: PendingView = {
  requestId: 'r_demo_2', kind: 'choice', toolName: 'AskUserQuestion', preview: '缓存放在哪一层？',
  options: [{ label: '网关层', description: '改动小，命中率一般' }, { label: '服务层', description: '命中率高，要处理失效' }, { label: '先不加' }],
};

add('s-perm', '修复登录超时', '/Users/demo/code/api-server', 2, [
  u('登录接口偶尔超时，帮我查一下'),
  t('🔍 Grep：login', '📖 Read：auth.ts', '📖 Read：session.ts'),
  a('问题在 `session.ts`：每次登录都同步刷新全部会话。\n\n我准备：\n\n1. 改成懒刷新\n2. 重新构建验证\n\n```ts\nif (session.expiresAt < now) await refresh(session);\n```'),
], { status: 'pending', driver: 'web', pending: permission });
add('s-choice', '给商品列表加缓存', '/Users/demo/code/api-server', 6, [
  u('商品列表接口太慢了，加个缓存'), a('加之前需要你定一下缓存放在哪一层。'),
], { status: 'pending', driver: 'feishu', pending: choice });
add('s-run', '手机端页面设计', '/Users/demo/code/bridge', 1, [
  u('做一个手机端页面'), t('📖 Read：daemon.ts'), a('我先看一下现有的飞书交互。'),
], { status: 'running', driver: 'desktop' });
add('s-pin', '重构支付回调', '/Users/demo/code/api-server', 180, [
  u('支付回调的重试逻辑太乱了'),
  a('整理成了三步：\n\n| 步骤 | 说明 |\n|---|---|\n| 验签 | 失败直接拒绝 |\n| 幂等 | 按订单号去重 |\n| 入账 | 失败进重试队列 |\n\n> 重试最多 5 次，间隔指数退避。'),
], { pinned: true, status: 'open' });
add('s-long', '梳理发布流程文档', '/Users/demo/code/docs-site', 1500,
  Array.from({ length: 80 }, (_, i) => (i % 2 ? a(`第 ${i} 条：这一步已经整理好了。`) : u(`第 ${i} 条：继续下一步`))));
add('s-old', '升级依赖版本', '/Users/demo/code/docs-site', 4000, [u('把依赖升到最新'), a('已升级 12 个依赖，测试全部通过。')]);

const touch = (id: string, type: 'session' | 'activity' = 'session') => emit({ type, sessionId: id });

function reply(id: string, text: string, delay = 1500) {
  const s = sessions.get(id)!;
  s.view.status = 'running'; s.view.driver = 'web';
  touch(id);
  setTimeout(() => {
    if (s.view.status !== 'running') return; // 被停掉了
    s.items.push(t('📖 Read：README.md', '💻 Bash：npm test'), a(text));
    s.view.preview = text.slice(0, 80); s.view.lastAt = Date.now();
    touch(id, 'activity');
    const next = s.queued.shift();
    s.view.queued = s.queued.length;
    if (next) { s.items.push(u(next)); reply(id, `收到：${next}（演示回复）`); return; }
    s.view.status = 'idle'; s.view.driver = null;
    touch(id);
  }, delay);
}

const get = (id: string) => {
  const s = sessions.get(id);
  if (!s) throw new NotFoundError('会话不存在');
  return s;
};

const backend: WebBackend = {
  listSessions(project): SessionGroups {
    const all = [...sessions.values()].sort((x, y) => y.view.lastAt - x.view.lastAt);
    const inProject = (s: Demo) => !project || s.view.projectDir === project;
    const attention = all.filter(s => s.view.status === 'pending');
    const running = all.filter(s => s.view.status === 'running');
    const rest = all.filter(s => !attention.includes(s) && !running.includes(s) && inProject(s));
    return {
      attention: attention.map(s => s.view), running: running.map(s => s.view),
      pinned: rest.filter(s => s.pinned).map(s => s.view), recent: rest.filter(s => !s.pinned).map(s => s.view),
    };
  },
  listProjects(): ProjectItem[] {
    const map = new Map<string, ProjectItem>();
    for (const { view: v } of sessions.values()) {
      const it = map.get(v.projectDir!) ?? { dir: v.projectDir!, name: v.project, sessions: 0, running: 0, pending: 0 };
      it.sessions++;
      if (v.status === 'running') it.running++;
      if (v.status === 'pending') it.pending++;
      map.set(v.projectDir!, it);
    }
    return [...map.values()];
  },
  getSession: id => sessions.get(id)?.view ?? null,
  // 演示里的游标就是条目下标
  history(id, q) {
    const s = get(id);
    const n = s.items.length;
    if (q.after != null) return { items: s.items.slice(q.after), startCursor: q.after, endCursor: n, queued: s.queued, notices: [], session: s.view };
    const end = q.before ?? n;
    const start = Math.max(0, end - PAGE);
    // 演示：s-long 首屏带一条「重启中断」提示，用来检查页面会把 notices 显示成灰字
    const notices = q.before == null && id === 's-long' ? ['⚠️ daemon 重启，上一轮已中断，可重发消息'] : [];
    return { items: s.items.slice(start, end), startCursor: start, endCursor: end, queued: s.queued, notices, session: s.view };
  },
  async sendMessage(id, text) {
    const s = get(id);
    if (s.view.pending) { backend.answerPermission(s.view.pending.requestId, { decision: 'deny', message: text }); return { status: 'answered' }; }
    if (s.view.status === 'running') {
      s.queued.push(text); s.view.queued = s.queued.length;
      const desk = s.view.driver === 'desktop';
      emit({ type: 'notice', sessionId: id, text: desk ? '🖥️ 这个会话正在电脑上运行，已排队，等它跑完自动投递' : '⏳ 会话忙碌中，已排队' });
      touch(id);
      return { status: 'queued', reason: desk ? 'desktop-busy' : 'busy' };
    }
    s.items.push(u(text));
    touch(id, 'activity');
    reply(id, `收到：${text}（演示回复）`);
    return { status: 'started' };
  },
  async newSession(projectDir, text) {
    if (!path.isAbsolute(projectDir)) throw new BadRequestError('项目目录必须是绝对路径');
    const id = `s-new-${sessions.size}`;
    add(id, text.split('\n')[0].slice(0, 30), projectDir, 0, [u(text)]);
    reply(id, '新会话已经开始（演示回复）');
    return { sessionId: id };
  },
  stop(id) {
    const s = get(id);
    if (s.view.status !== 'running' || s.view.driver === 'desktop') return '这个会话没有可以远程停止的轮次';
    s.view.status = 'idle'; s.view.driver = null;
    touch(id);
    return '🛑 已请求终止当前轮次';
  },
  answerPermission(requestId, answer) {
    const s = [...sessions.values()].find(x => x.view.pending?.requestId === requestId);
    if (!s) return false;
    s.view.pending = null;
    emit({ type: 'permission', sessionId: s.view.id, requestId, state: 'resolved' });
    const said = 'choice' in answer ? `已选择「${answer.choice}」` : answer.decision === 'allow' ? '已允许' : `已拒绝${answer.message ? `：${answer.message}` : ''}`;
    reply(s.view.id, `${said}，按你的决定继续（演示回复）`);
    return true;
  },
  subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  setPageVisible(visible) { console.log(`页面在前台：${visible}`); },
  onDeviceLogin(ua) { console.log(`新设备登录：${ua}`); },
};

// 库文件位置固定：演示服务重启后登录态还在（会话数据是内存里的，重启即重置）
const auth = new WebAuth(new Registry(path.join(os.tmpdir(), 'bridge-web-demo.sqlite')));
const server = new WebServer({
  backend, auth, publicUrl: '', staticDir: path.join(root, 'web'), vendor: vendorFiles(root), log: s => console.log(s),
});
await server.listen(PORT);
console.log('演示服务已启动（假数据）。登录链接（每个只能用一次，5 分钟内有效）：');
for (let i = 0; i < 3; i++) console.log(`  http://127.0.0.1:${PORT}/#/login?t=${auth.issueLoginToken()}`);
```

- [ ] **Step 8: 在手机视口里实际走一遍**

后台启动演示服务：

```bash
npx tsx tests/helpers/web-demo.ts
```

用浏览器工具打开打印出来的第一个登录链接，视口设为手机尺寸（390×844），逐项确认。每一项都要实际操作并看到结果；哪一项不对就修代码、刷新页面重看。

- [ ] 登录页显示「登录此设备」按钮；地址栏里已经没有令牌。点按钮后进入会话列表。
- [ ] 列表的大标题是「全部项目 ▾」，下面一行是「Mac 在线 · 1 个会话运行中」。有四组：「需要你处理」2 个（琥珀色卡片：审批卡片带「拒绝 / 允许」，选择卡片带三个选项按钮）、「运行中」1 个、「置顶」1 个、「最近」2 个；同一个会话只出现一次。
- [ ] 标题和预览过长时单行省略，不撑破卡片；页面没有横向滚动。
- [ ] 点大标题 → 底部弹层列出 3 个项目和各自的会话数，搜索框能过滤；选 `docs-site` 后大标题变成 `docs-site`，「最近」只剩这个项目的会话，「需要你处理」和「运行中」不变；再选「全部项目」恢复。
- [ ] 点搜索图标 → 出现搜索框；输入「支付」只剩匹配的会话，连续输入时焦点不丢；再点一次搜索图标收起并恢复。
- [ ] 在列表上直接点「修复登录超时」卡片的「允许」→ 卡片消失，这个会话进入「运行中」，约 2 秒后回到「最近」。
- [ ] 点进「给商品列表加缓存」→ 聊天页有选择卡片；点一个选项后卡片消失，出现「正在运行…」，随后出现助手回复。
- [ ] 点进「重构支付回调」→ 表格、引用正常渲染，表格过宽时在气泡内横向滚动。发一条消息 → 立刻出现在右侧并标「发送中」，随后出现「已完成 2 步」（可展开）和回复；运行期间顶部有「停止」按钮。运行中再发一条 → 聊天里出现一行灰色提示「会话忙碌中，已排队」，气泡标「排队中」，上一轮结束后自动执行。
- [ ] 运行中点顶部的「停止」→ 提示已请求终止，「正在运行…」和「停止」按钮都消失。
- [ ] 点进「手机端页面设计」（电脑上运行）→ 顶部有一行蓝色提示说明消息会排队，没有「停止」按钮。
- [ ] 点进「梳理发布流程文档」→ 停在最底部，最后有一行灰色提示「⚠️ daemon 重启，上一轮已中断，可重发消息」；往上滚到顶会自动加载更早的消息，加载时正在看的位置不跳；全部加载完后顶部不再有「加载更早的消息」。
- [ ] 还在这个会话里：发一条消息后立刻往上翻 → 回复到达时不强制滚动，出现「有新消息 ↓」，点一下回到底部。
- [ ] 聊天页标题下方的快捷切换条列出其他待处理和运行中的会话，点一下直接切过去。
- [ ] 回到列表，点大标题，在弹层底部输入 `/tmp/demo-new` 点「添加」→ 大标题变成 `demo-new`，列表显示「这个项目下还没有会话」。点「＋ 新会话」→ 不用再选项目，输入开场消息点「开始」→ 进入新会话的聊天页并收到回复。把筛选切回「全部项目」后点「＋ 新会话」→ 这次要先选项目。
- [ ] 停掉演示服务 → 页面顶部出现「连接中断，正在重连…」，列表副标题变成「Mac 连接中断」。在某个会话里发一条消息 → 气泡变红并标「发送失败，点一下重试」。重新启动演示服务 → 几秒内提示条消失（登录态还在，不用重新登录）；点红色气泡 → 发送成功。
- [ ] 设置里能看到当前设备。「注销此设备」点一次变成「再点一次确认」，再点回到登录页；这时直接访问 `http://127.0.0.1:8749/#/` 仍然停在登录页，并提示在飞书发「网页」。
- [ ] 全程浏览器控制台没有报错，没有被 CSP 拦截的请求。

确认完后停掉演示服务（只停自己启动的这个进程）。

- [ ] **Step 9: 全量测试并提交**

Run: `npm test && npm run build`
Expected: 全部 PASS，`tsc` 无报错。

```bash
git add web tests/web-static.test.ts tests/helpers/web-demo.ts
git commit -m "feat: 手机网页前端（会话列表、项目筛选、聊天、审批、新会话、设置）" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

### Task 11: 文档与真机验收清单

**Files:**
- Modify: `README.md`、`docs/manual-acceptance.md`

**Interfaces:**
- Consumes: 前面所有任务的用户可见行为（配置项 `webPort` / `publicUrl`、命令「网页」/ `/web`、`bridge web-link`）
- Produces: 无代码接口

- [ ] **Step 1: README — 代码结构表**

在「代码结构」表里，`src/title.ts` 那一行之后加四行：

```markdown
| `src/catalog.ts` | 会话目录：扫描转录，给出标题、项目、最后对话时间和预览；飞书列表和手机网页共用 |
| `src/history.ts` | 把转录解析成聊天条目，按游标翻页，供手机网页显示 |
| `src/web/` | 手机网页服务：一次性令牌登录与设备登录态（`auth.ts`）、静态文件 + 接口 + 事件流（`server.ts`）、daemon 对网页暴露的能力（`backend.ts`） |
| `web/` | 手机网页前端：原生 JS 模块，不打包 |
```

把同一张表里 `src/cli.ts` 那行的命令列表改为 `setup / install-hooks / start / status / logs / web-link`。

- [ ] **Step 2: README — 可选配置**

在「可选配置」表的 `port` 那一行之后加两行：

```markdown
| `webPort` | `8748` | 手机网页服务的端口（只监听 127.0.0.1），隧道指向它 |
| `publicUrl` | 空 | 手机网页的公网地址（隧道地址，如 `https://bridge.example.com`）。不填时飞书发「网页」会提示先配置 |
```

- [ ] **Step 3: README — 「手机网页」一节**

在「消息命令」小节之后、「已知边界」之前，加一节：

````markdown
## 手机网页

飞书适合收通知，切换会话、看长回复、同时盯几个会话就不太顺手。手机网页是一个完整的客户端：会话列表、按项目筛选、聊天、审批、停止、新会话都在一个页面里。飞书的全部功能照旧，两边可以混着用。

### 开通

1. **建一条隧道**，把一个公网 HTTPS 地址指向本机的 `127.0.0.1:8748`。以 Cloudflare Tunnel 为例：

   ```bash
   cloudflared tunnel --url http://127.0.0.1:8748
   ```

   这条命令给的是临时地址，每次重启都会变；长期使用请建命名隧道并绑定自己的域名。

   > **隧道只能指向 8748。** `8747` 是给本机 hooks 和权限审批用的端口，没有任何鉴权，暴露出去等于把电脑交给别人。

2. **填公网地址**：在 `~/.bridge/config.json` 里加上 `"publicUrl": "https://你的隧道地址"`，重启 daemon。
3. **登录手机**：在飞书给机器人发 **「网页」**（或 `/web`），点卡片上的「登录此设备」。链接 5 分钟内有效、只能用一次；登录后这台设备 30 天内免登录。

想加到手机主屏幕：飞书内置浏览器和系统浏览器的登录态不通，把卡片里的链接复制到 Safari / Chrome 打开登录，再用浏览器的「添加到主屏幕」。

只在这台 Mac 上看页面（不经过隧道）：`bridge web-link` 会打印一个本机登录链接。

### 用法

- **会话列表**分四组：需要你处理 → 运行中 → 置顶 → 最近。右上角可以按项目筛选；「需要你处理」和「运行中」不受筛选影响，不会被藏起来。
- **审批和选择**可以直接在列表或聊天页里点。也可以在输入框里直接打字：对选择题是自定义回答，对权限审批是「拒绝并补充说明」。
- **聊天页**显示会话的完整历史，电脑上、飞书上聊的内容也在里面。顶部一排是其他正在跑或等你处理的会话，点一下就切过去。
- **新会话**：选一个已有会话用过的项目目录，输入开场消息。

### 和飞书怎么配合

- 在网页上发的消息，回复只显示在网页上，不往飞书刷屏。
- 一轮跑完时如果页面不在前台（切到了别的 App 或锁屏），飞书会收到一条带链接的提醒。
- 需要审批时：页面在前台且这一轮是网页发起的，先只在网页上提示，20 秒没处理再发飞书卡片；其他情况飞书卡片立即发。在哪边处理都行，另一边会同步成已处理。
- 一轮合并了飞书和网页两边发的消息时，按飞书发起处理（回复会推到飞书）。

### 安全

- 网页服务只监听本机，对外完全靠你的隧道。建议在隧道一侧再加一层访问控制（如 Cloudflare Access）。
- 登录链接是一次性的，不会出现在服务器日志里（令牌在 `#` 后面，并且要点按钮才生效，聊天软件的链接预览不会把它用掉）。
- 每次有设备登录，飞书会收到一条「新设备已登录」。不是你本人操作时，在网页「设置」里点「注销全部设备」。
- 第一版不支持在网页上发图片，发图片请用飞书。
````

- [ ] **Step 4: README — 消息命令表**

在「消息命令」表的最后加一行：

```markdown
| `网页` `/web` | 发一张手机网页的一次性登录卡片（需要先配置 `publicUrl`） |
```

- [ ] **Step 5: 真机验收清单**

在 `docs/manual-acceptance.md` 末尾追加：

```markdown

## 手机网页

前置：隧道已指向 `127.0.0.1:8748`，`publicUrl` 已配置，daemon 已重启（日志里有「手机网页服务已启动」）。

- [ ] 23. 飞书发「网页」→ 收到登录卡片；点「登录此设备」→ 进入会话列表；飞书收到「新设备已登录」。同一个链接再打开一次 → 提示链接已失效
- [ ] 24. 没配置 `publicUrl` 时发「网页」→ 收到配置说明，不发登录链接
- [ ] 25. 用隧道地址访问 `/hook`、`/status`、`/permission/request` → 都是 404（8747 上的接口没有暴露）
- [ ] 26. 未登录的浏览器直接访问 `<隧道地址>/api/sessions` → 401
- [ ] 27. 会话列表的置顶与桌面 App 侧边栏一致；切换项目后只筛选「置顶」和「最近」
- [ ] 28. 在网页上给一个空闲会话发消息 → 回复逐步出现在网页上，飞书**不**收到这一轮的正文和进度卡片
- [ ] 29. **实测显示延迟**：让它跑一个多步任务（如「读三个文件再总结」），工具步骤和中间回复应在产生后几秒内出现在网页上，而不是整轮结束才一起出现。如果是后者，记录下来：说明无头运行时转录不是逐条写入的，需要按设计文档 4.1 的退回方案让事件携带内容
- [ ] 30. 发完消息后把浏览器切到后台 → 这一轮结束时飞书收到「网页发起的轮次已完成」和直达链接，点链接回到这个会话
- [ ] 31. 页面在前台时触发权限审批（`permissionMode` 为 `manual`，或让它执行高风险命令）→ 网页出现审批卡片，飞书暂时没有；在网页点「允许」→ 继续执行，飞书始终没有收到卡片
- [ ] 32. 同样触发审批但不处理 → 约 20 秒后飞书收到审批卡片；在飞书点「允许」→ 网页上的卡片消失
- [ ] 33. 飞书驱动的轮次触发审批 → 飞书立即收到卡片；在网页上处理 → 飞书卡片变成「已允许（手机网页）」
- [ ] 34. 运行中在网页连发两条 → 显示「排队中」，上一轮结束后合并成一轮执行
- [ ] 35. 运行中点「停止」→ 本轮终止，没有「claude 退出码」错误卡片
- [ ] 36. 桌面 App 里正在跑的会话 → 网页显示「电脑上运行」，没有停止按钮；这时发消息提示已排队，电脑上跑完后自动投递
- [ ] 37. 「＋ 新会话」选项目、发开场消息 → 新会话开始运行；飞书的「当前会话」没有变
- [ ] 38. 电脑上和某个会话聊一轮 → 网页打开这个会话能看到新内容，不用手动刷新
- [ ] 39. 设置里「注销全部设备」→ 回到登录页；之前的设备再访问也要重新登录
- [ ] 40. 重启 daemon → 网页顶部短暂显示「连接中断，正在重连」，恢复后列表和聊天内容正常；登录态还在
- [ ] 41. 用系统浏览器登录后「添加到主屏幕」→ 从主屏幕图标打开是独立窗口，图标是蓝底白色气泡
```

- [ ] **Step 6: 全量检查并提交**

Run: `npm test && npm run build`
Expected: 全部 PASS，`tsc` 无报错。

```bash
git add README.md docs/manual-acceptance.md
git commit -m "docs: 手机网页的使用说明与真机验收清单" -m "Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>"
```

---

## 交付前要告诉用户的事

实现完成后，下面几项只能由用户本人做，汇报时要明确列出来，不要说成已经验证：

1. **重启 daemon 才生效。** 这次改动要 `npm run build` 后重启 launchd 里的 daemon；计划执行过程中没有重启过它。
2. **隧道和 `publicUrl` 需要用户自己配置**（README「手机网页」→「开通」）。
3. **真机验收第 23–41 项没有执行过。** 自动化测试覆盖了接口、鉴权、来源规则和审批流程；前端只在演示服务（假数据）上走过。
4. **验收第 29 项是设计文档 4.1 里那个待验证的假设。** 页面有 4 秒一次的兜底轮询，所以最坏情况是内容出现得晚，不会丢；但如果实测是整轮结束才出现，需要再做退回方案。

## 计划自检记录（2026-12-25）

写完后，把 Task 1–9 的代码按步骤套用到仓库的一份临时副本上跑过一遍（没有改动工作区，也没有启动 daemon）：

- `tsc --noEmit` 无报错。
- 原有 134 个测试全部通过；新增 38 个测试里 37 个通过。
- 没通过的 1 个是 `tests/web-static.test.ts`：它要读 `node_modules` 里的 `marked` 和 `dompurify`，这两个包要到 Task 9 Step 1 才安装，临时副本里没有装。已向 npm 查过入口文件名：`marked@15` 是 `lib/marked.esm.js`，`dompurify@3.5.2` 是 `dist/purify.es.mjs`，与 `vendorFiles()` 里写的一致。
- 演示服务 `tests/helpers/web-demo.ts` 启动过，用 curl 走通了登录、会话列表、历史翻页和审批接口。
- 图标生成脚本运行过，产出 180×180 的 RGBA PNG。
- **前端页面没有在浏览器里运行过**：`web/app.js` 只做了语法检查，并核对过用到的样式类名和元素 id 都有定义。Task 10 Step 8 的浏览器检查必须实际执行，样式和交互问题预计会在那一步暴露。
