import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePublicUrl, saveConfig, type BridgeConfig } from './config.js';
import { Registry } from './db.js';
import { threadTarget, type CardAction, type FeishuPort, type IncomingMessage } from './feishu/port.js';
import {
  choiceCard, decisionCard, errorCard, menuCard, noticeCard, topicMenuCard, projectPickCard, resolvedCard,
  sessionListCard, truncate, webLinkCard, type ChoiceOption, type SessionItem,
} from './feishu/cards.js';
import { parseIncoming } from './feishu/commands.js';
import { BridgeServer, type LoginLink } from './hooks/endpoint.js';
import {
  ARCHIVE_AFTER_MS, decideDelivery, finalCheck, livePidProbe, type Probes,
} from './state.js';
import {
  extractCwd, firstLineKey, readIncremental, readTailTurns,
} from './transcript.js';
import { findImagePaths } from './images.js';
import { readHistory } from './history.js';
import { listDirs } from './web/browse.js';
import { saveUpload } from './web/uploads.js';
import { ProgressCard, describeTool } from './progress.js';
import { runResume, type RunHandle } from './runner.js';
import { startWatcher } from './watcher.js';
import { claudeTitleFn, type TitleFn } from './title.js';
import {
  DESKTOP_ENTRYPOINT, prepareForHeadless, realDesktopOps, suppressRespawn, type ClaudeProc, type DesktopOps,
} from './desktop.js';
import {
  PLACEHOLDER_TITLE, SessionCatalog, isBadTitle, isSyntheticText, oneLine, type TranscriptFile,
} from './catalog.js';
import type { HookEvent, MessageOrigin, PermissionDecision, SessionRow } from './types.js';
import {
  BadRequestError, NotFoundError, type Driver, type HistoryResponse, type PendingView, type PermissionAnswer,
  type ProjectItem, type SendResult, type SessionGroups, type SessionStatus, type SessionView, type WebBackend, type WebEvent,
} from './web/backend.js';

const PERMISSION_TIMEOUT_MS = 1_800_000;
const IMAGE_SEND_DELAY_MS = 300; // 图片排在正文之后
const DESKTOP_BUSY_RETRY_MS = 15_000;  // 桌面上正在跑/刚有活动时，隔多久再试投递
const RESPAWN_CHECK_MS = 5_000;        // 续跑期间检查桌面是否把进程拉回来的间隔
const PUSH_DEBOUNCE_MS = 2_000;        // 本地活动推送的合并窗口
const ACTIVITY_DEBOUNCE_MS = 300;      // 转录变化通知网页的合并窗口
const PAGE_SIZE = 8;
const PERMISSION_CARD_DELAY_MS = 20_000; // 页面在前台时，飞书审批卡片晚多久再发
const RESTART_NOTICE = '⚠️ daemon 重启，上一轮已中断，可重发消息';

// meta 表键：单聊里的「当前会话」「看进度的会话」「下一条消息新开会话的目录」
const META_CURRENT = 'current';
const META_WATCHING = 'watching';
const META_NEW_DIR = 'newDir';
const metaNewTopic = (rootId: string) => `newTopic:${rootId}`; // 还没发开场消息的新会话话题 -> 项目目录

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

// Claude 转录目录名：cwd 里非字母数字的字符都换成 '-'
export function transcriptDirFor(projectsDir: string, cwd: string): string {
  return path.join(projectsDir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

// 解析软链接后的真实路径；不存在返回 null。用 native 版本：它还会把大小写还原成磁盘上的写法，和子进程的 cwd 一致
function realDir(p: string): string | null {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

export interface DaemonDeps {
  cfg: BridgeConfig; registry: Registry; feishu: FeishuPort; probes?: Probes;
  now?: () => number; runFn?: typeof runResume; mcpEntry: string;
  log?: (s: string) => void;
  desktop?: DesktopOps;
  titleFn?: TitleFn; // 飞书新开会话的标题生成，默认调 claude haiku
  permissionCardDelayMs?: number;
  loginLink?: () => LoginLink;      // 公网登录链接，飞书「网页」命令用
  localLoginLink?: () => LoginLink; // 本机登录链接，bridge web-link 用
}

export class BridgeDaemon {
  private cfg: BridgeConfig; private reg: Registry; private feishu: FeishuPort;
  private probes: Probes; private now: () => number; private runFn: typeof runResume;
  private mcpEntry: string; private log: (s: string) => void;
  private handles = new Map<string, RunHandle>();
  private pendingPerms = new Map<string, {
    resolve: (d: PermissionDecision) => void; sessionId: string; timer: NodeJS.Timeout;
    kind: 'choice' | 'permission'; // 选择卡片（AskUserQuestion）还是通用审批卡片
    cardSent?: Promise<string>; // 审批卡片的消息 id（发送中或已发出），回答后用来刷成终态
    view: PendingView;            // 给手机网页展示用
    feishuTimer?: NodeJS.Timeout; // 延迟发飞书卡片的定时器
  }>();
  // requestId 带每次启动的随机前缀：daemon 重启后遗留卡片的点击不会命中新进程里的同序号请求
  private bootId = randomUUID().replace(/-/g, '').slice(0, 8);
  private permSeq = 0;
  private registrations = new Set<Promise<void>>();
  private regInFlight = new Map<string, Promise<void>>();
  private server?: BridgeServer;
  private watcher?: { close(): Promise<void> };
  private sweepTimer?: NodeJS.Timeout;
  private desktop: DesktopOps;
  private titleFn: TitleFn;
  private permissionCardDelayMs: number;
  private loginLink?: () => LoginLink;
  private localLoginLink?: () => LoginLink;
  private starting = new Set<string>();                 // tryDeliver 异步准备中的会话，防并发重复启动
  private blocked = new Map<string, 'desktop-busy'>();  // 最近一次未能投递的原因（用于给飞书提示）
  private retryTimers = new Map<string, NodeJS.Timeout>();
  private pushTimers = new Map<string, NodeJS.Timeout>();
  private fresh = new Set<string>();                    // 飞书上新开、还没有转录的会话（首轮用 --session-id）
  private catalog: SessionCatalog;
  private listeners = new Set<(ev: WebEvent) => void>();   // 手机网页的事件订阅者
  private activityTimers = new Map<string, NodeJS.Timeout>();
  private turnOrigin = new Map<string, MessageOrigin>();   // 正在跑的这一轮是谁发起的
  private pageVisible = false;                             // 手机网页是否在前台
  private interrupted = new Set<string>();                 // 上一轮被 daemon 重启中断、还没开始新一轮的会话
  private shownImages = new Map<string, Set<string>>();    // 会话 -> 历史接口给网页列出过的本机图片（图片接口放行的依据之一）

  constructor(d: DaemonDeps) {
    this.cfg = d.cfg; this.reg = d.registry; this.feishu = d.feishu;
    this.probes = d.probes ?? livePidProbe; this.now = d.now ?? Date.now;
    this.runFn = d.runFn ?? runResume; this.mcpEntry = d.mcpEntry;
    this.log = d.log ?? (() => {});
    this.desktop = d.desktop ?? realDesktopOps();
    this.titleFn = d.titleFn ?? claudeTitleFn(d.cfg.claudeBin);
    this.permissionCardDelayMs = d.permissionCardDelayMs ?? PERMISSION_CARD_DELAY_MS;
    this.loginLink = d.loginLink; this.localLoginLink = d.localLoginLink;
    this.catalog = new SessionCatalog({ projectsDir: d.cfg.projectsDir, reg: d.registry, desktop: this.desktop, now: this.now });
    this.feishu.onMessage(m => { void this.handleIncomingMessage(m); });
    this.feishu.onCardAction(a => { void this.handleCardAction(a); });
  }

  // ---- 生命周期 ----

  async start(): Promise<void> {
    await this.feishu.start();
    this.server = new BridgeServer({
      onHookEvent: ev => this.handleHookEvent(ev),
      onPermissionRequest: req => this.handlePermissionRequest(req),
      getLoginLink: () => this.localLoginLink?.() ?? null,
      getStatus: () => ({
        sessions: this.reg.listSessions().length,
        running: this.handles.size,
        pendingPermissions: this.pendingPerms.size,
        current: this.currentId(),
        paired: !!this.cfg.ownerOpenId,
      }),
    });
    await this.server.listen(this.cfg.port);
    this.recover();
    this.watcher = startWatcher(this.cfg.projectsDir, {
      onNewTranscript: p => this.registerSession(p.sessionId, p.transcriptPath, p.projectDir),
      onTranscriptChange: p => this.handleTranscriptChange(p),
    });
    this.sweepTimer = setInterval(() => this.sweep(), 3_600_000);
    this.sweepTimer.unref?.();
    this.log(`daemon started on 127.0.0.1:${this.cfg.port}`);
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const t of [...this.retryTimers.values(), ...this.pushTimers.values(), ...this.activityTimers.values()]) clearTimeout(t);
    this.retryTimers.clear(); this.pushTimers.clear(); this.activityTimers.clear();
    await this.watcher?.close();
    await this.server?.close();
    for (const h of this.handles.values()) h.stop();
  }

  recover(): void {
    for (const f of this.catalog.scan()) {
      if (!this.reg.getSession(f.sessionId) && this.now() - f.mtimeMs < ARCHIVE_AFTER_MS) {
        this.registerSession(f.sessionId, f.transcriptPath, path.dirname(f.transcriptPath));
      }
    }
    for (const id of this.reg.topicSessionIds()) {
      const row = this.reg.getSession(id)!;
      this.send('topic root refresh', this.feishu.updateCard(row.topicRoot!, this.topicCard(row)));
    }
    for (const s of this.reg.listSessions(['bridge-running'])) {
      this.reg.updateSession(s.sessionId, { state: 'idle' });
      this.out(s.sessionId, RESTART_NOTICE);
      this.interrupted.add(s.sessionId);
      void this.tryDeliver(s.sessionId);
    }
    for (const s of this.reg.listSessions(['idle', 'local-active'])) {
      if (this.reg.queueLength(s.sessionId) > 0) void this.tryDeliver(s.sessionId);
    }
  }

  // ---- 会话注册（异步，带屏障） ----

  private registerSession(sessionId: string, transcriptPath: string, projectDir: string, pid?: number): void {
    if (this.regInFlight.has(sessionId)) return; // 每会话注册互斥
    const p = this.doRegister(sessionId, transcriptPath, projectDir, pid)
      .catch(e => this.log(`register ${sessionId} failed: ${e}`));
    this.regInFlight.set(sessionId, p);
    this.registrations.add(p);
    void p.finally(() => { this.regInFlight.delete(sessionId); this.registrations.delete(p); });
  }

  private async doRegister(sessionId: string, transcriptPath: string, projectDir: string, pid?: number): Promise<void> {
    const now = this.now();
    const isNew = !this.reg.getSession(sessionId);
    const row = this.reg.upsertSession({ sessionId, projectDir, transcriptPath, now });
    const patch: Partial<SessionRow> = { lastActivityAt: now };
    if (pid != null) patch.pid = pid;
    if (isBadTitle(row.title)) {
      const t = this.catalog.extractTitle(transcriptPath);
      patch.title = t ?? row.title ?? PLACEHOLDER_TITLE;
    }
    this.reg.updateSession(sessionId, patch);
    if (!isNew) return;
    this.emit({ type: 'session', sessionId });
    // 分叉跟随：桌面端在双写后会把会话另存为新 id（完整拷贝历史），当前/看进度的指针跟随新分支
    const origin = this.findForkOrigin(sessionId, transcriptPath);
    if (!origin) return;
    this.log(`fork-follow: ${origin.sessionId.slice(0, 8)} -> ${sessionId.slice(0, 8)}`);
    this.reg.updateSession(origin.sessionId, { state: 'archived' });
    this.reg.requeue(origin.sessionId, sessionId);
    let size = 0;
    try { size = fs.statSync(transcriptPath).size; } catch { /* 保持 0 */ }
    this.reg.updateSession(sessionId, { readOffset: size }); // 历史已推过，不重复
    if (this.currentId() === origin.sessionId) this.reg.setMeta(META_CURRENT, sessionId);
    if (origin.topicRoot) this.reg.moveTopic(origin.sessionId, sessionId); // 话题跟着新分支走
    const w = this.watching();
    if (w.includes(origin.sessionId)) this.setWatching(w.map(x => x === origin.sessionId ? sessionId : x));
    this.out(sessionId, '🔀 会话在本地分叉延续，已自动跟随新分支');
  }

  // 在同一转录目录下找首行 uuid 相同、文件不大于新转录、且被关注（当前/看进度/有积压）的会话
  private findForkOrigin(sessionId: string, transcriptPath: string): SessionRow | null {
    const followed = new Set([this.currentId(), ...this.watching(), ...this.reg.topicSessionIds(), ...this.reg.queuedSessionIds()]);
    const candidates = this.reg.listSessions()
      .filter(s => s.sessionId !== sessionId && followed.has(s.sessionId)
        && path.dirname(s.transcriptPath) === path.dirname(transcriptPath));
    if (!candidates.length) return null;
    const key = firstLineKey(transcriptPath);
    if (!key) return null;
    let newSize = 0;
    try { newSize = fs.statSync(transcriptPath).size; } catch { return null; }
    const hits = candidates.filter(s => {
      try { return fs.statSync(s.transcriptPath).size <= newSize && firstLineKey(s.transcriptPath) === key; }
      catch { return false; }
    });
    return hits.sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0] ?? null;
  }

  private settled(): Promise<void> {
    return Promise.all([...this.registrations]).then(() => {});
  }

  // ---- 手机网页：事件 ----

  subscribe(listener: (ev: WebEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  setPageVisible(visible: boolean): void { this.pageVisible = visible; }

  // 页面打开时要显示的重启中断提示：recover() 时还没有订阅者，事件发了也没人收到，所以存成可取的状态
  interruptedNotice(sessionId: string): string | null {
    return this.interrupted.has(sessionId) ? RESTART_NOTICE : null;
  }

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

  // ---- 当前会话 / 看进度 ----

  private currentId(): string | null { return this.reg.getMeta(META_CURRENT); }

  private watching(): string[] {
    try { return JSON.parse(this.reg.getMeta(META_WATCHING) ?? '[]'); } catch { return []; }
  }

  private setWatching(ids: string[]): void {
    this.reg.setMeta(META_WATCHING, ids.length ? JSON.stringify([...new Set(ids)]) : null);
  }

  // 当前会话、看进度的会话、开了话题的会话：电脑上的进展会推到飞书
  private isFollowed(id: string): boolean {
    return this.currentId() === id || this.watching().includes(id) || !!this.reg.getSession(id)?.topicRoot;
  }

  // 开始关注时从文件末尾读起：历史不补推，只推之后的新进展
  private syncOffset(id: string): void {
    const row = this.reg.getSession(id);
    if (!row) return;
    try { this.reg.updateSession(id, { readOffset: fs.statSync(row.transcriptPath).size }); } catch { /* 新会话还没有转录 */ }
  }

  // ---- 事件入口 ----

  handleHookEvent(ev: HookEvent): void {
    const row = this.reg.getSession(ev.session_id);
    switch (ev.hook_event_name) {
      case 'SessionStart': {
        const tp = ev.transcript_path ?? row?.transcriptPath;
        if (!tp) return;
        this.registerSession(ev.session_id, tp, ev.cwd ?? path.dirname(tp), ev.ppid);
        return;
      }
      case 'Stop': {
        if (!row) {
          if (ev.transcript_path) this.registerSession(ev.session_id, ev.transcript_path, ev.cwd ?? path.dirname(ev.transcript_path), ev.ppid);
          return;
        }
        const patch: Partial<SessionRow> = { lastActivityAt: this.now() };
        if (ev.ppid != null) patch.pid = ev.ppid;
        this.reg.updateSession(ev.session_id, patch);
        if (this.isFollowed(ev.session_id)) this.flushPush(ev.session_id); // 一轮结束，立即推
        return;
      }
      case 'Notification': {
        if (!row || row.state === 'bridge-running' || !this.isFollowed(row.sessionId)) return;
        const suffix = ev.message ? `：${ev.message}` : '';
        this.out(row.sessionId, `⏳ 会话正在等待你的输入/授权，请回到电脑处理${suffix}`);
        return;
      }
      case 'SessionEnd': {
        if (!row) return;
        this.reg.updateSession(ev.session_id, { pid: null, lastActivityAt: this.now() });
        void this.tryDeliver(ev.session_id);
        return;
      }
    }
  }

  handleTranscriptChange(p: { sessionId: string; transcriptPath: string }): void {
    this.emitActivity(p.sessionId); // 网页看的是全部会话，不只是飞书关注的
    const row = this.reg.getSession(p.sessionId);
    if (!row) {
      this.registerSession(p.sessionId, p.transcriptPath, path.dirname(p.transcriptPath));
      return;
    }
    if (isBadTitle(row.title) && row.state !== 'archived') {
      this.registerSession(p.sessionId, row.transcriptPath, row.projectDir); // 补占位标题
    }
    this.reg.updateSession(p.sessionId, { lastActivityAt: this.now() });
    if (row.state === 'bridge-running' || !this.isFollowed(p.sessionId)) return;
    this.schedulePush(p.sessionId);
  }

  // 本地（电脑上）的进展：合并一小段时间后推送新增的对话
  private schedulePush(id: string): void {
    if (this.pushTimers.has(id)) return;
    const t = setTimeout(() => { this.pushTimers.delete(id); this.flushPush(id); }, PUSH_DEBOUNCE_MS);
    t.unref?.();
    this.pushTimers.set(id, t);
  }

  private flushPush(id: string): void {
    const pending = this.pushTimers.get(id);
    if (pending) { clearTimeout(pending); this.pushTimers.delete(id); }
    const row = this.reg.getSession(id);
    if (!row || row.state === 'bridge-running' || !this.isFollowed(id)) return;
    let turns; let newOffset;
    try { ({ turns, newOffset } = readIncremental(row.transcriptPath, row.readOffset)); } catch { return; }
    this.reg.updateSession(id, { readOffset: newOffset });
    const parts = turns
      .filter(t => !(t.type === 'user' && isSyntheticText(t.text)))
      .map(t => t.type === 'user' ? `🧑 ${truncate(t.text, 300)}` : t.text);
    if (!parts.length) return;
    this.out(id, truncate(`🖥️ 电脑上的进展\n\n${parts.join('\n\n---\n\n')}`, 3000));
  }

  async handleIncomingMessage(m: IncomingMessage): Promise<void> {
    await this.settled();
    if (!this.cfg.ownerOpenId) { this.tryPair(m); return; }
    if (m.openId !== this.cfg.ownerOpenId) return;
    const cmd = parseIncoming(m.text);

    // 在某个会话的话题里发的消息：发给那个会话，不看「当前会话」
    const topic = m.rootId ? this.reg.getSessionByTopic(m.rootId) : undefined;
    if (cmd.kind === 'menu') { this.sendMenu(m.rootId, topic); return; }
    if (cmd.kind === 'web') { this.sendWebLink(); return; }
    if (cmd.kind === 'stop' && m.rootId && !topic) {
      // 不能落到「当前会话」上：用户想停的是这个话题，停掉别的会话就错了
      this.send('stop in unbound topic', this.feishu.sendText(threadTarget(m.rootId), '这个话题没有绑定会话，没有可停止的轮次'));
      return;
    }
    if (topic && cmd.kind === 'release') { this.closeTopic(topic.sessionId); return; }
    if (cmd.kind === 'release') { this.text(this.release()); return; }

    const cur = topic?.sessionId ?? this.currentId();
    const row = cur ? this.reg.getSession(cur) : undefined;
    if (cmd.kind !== 'text' && !row) { this.text('还没有选中会话，发「菜单」选择一个'); return; }

    switch (cmd.kind) {
      case 'status': {
        const r = this.reg.getSession(row!.sessionId)!;
        this.out(r.sessionId, `状态：${this.statusText(r) || '空闲'}\n队列：${this.reg.queueLength(r.sessionId)} 条\n最近活动：${new Date(r.lastActivityAt).toLocaleString()}`);
        return;
      }
      case 'stop': { this.out(row!.sessionId, this.stopRun(row!.sessionId)); return; }
      case 'now': {
        const started = await this.tryDeliver(row!.sessionId, true);
        if (!started && this.blocked.get(row!.sessionId) === 'desktop-busy') {
          this.out(row!.sessionId, '🖥️ 会话正在电脑上运行，/now 不会打断它；跑完后自动投递');
        }
        return;
      }
      case 'text': {
        this.send(`addReaction(${m.messageId})`, this.feishu.addReaction(m.messageId, 'Get')); // 回执：了解
        const reply = (t: string) => topic ? this.out(topic.sessionId, t) : this.text(t);
        const prompt = await this.withImages(m, cmd.text, reply);
        if (prompt == null) return;
        if (!prompt.trim()) { reply('🫥 收到的是空内容，没有可发送的文字或图片'); return; }
        // 新会话话题里的第一条消息：就是新会话的开场
        const newTopicDir = m.rootId && !topic ? this.reg.getMeta(metaNewTopic(m.rootId)) : null;
        if (newTopicDir) { await this.startNewSession(newTopicDir, prompt, m.rootId); return; }
        const newDir = this.reg.getMeta(META_NEW_DIR);
        if (!row && newDir) { await this.startNewSession(newDir, prompt); return; }
        if (!row) {
          this.send('menu', this.feishu.sendCard(this.cfg.ownerOpenId, this.buildMenu('先选一个会话，再发消息给它')));
          return;
        }
        // 会话正挂着选择/审批卡片：这一轮在等卡片结果，文字进队列会互相等死，直接当作卡片的回答
        if (this.answerPendingWithText(row.sessionId, prompt, 'feishu')) return;
        await this.deliverText(row, prompt);
        return;
      }
    }
  }

  // 还没有 owner：只认配对码，发对了就把发送者绑定为 owner 并写回配置；其他消息一律不回（不向陌生人暴露存在）
  private tryPair(m: IncomingMessage): void {
    const code = this.cfg.pairingCode;
    if (!code || m.text.trim() !== code) {
      this.log(`unpaired: ignored message from ${m.openId}`);
      return;
    }
    this.cfg.ownerOpenId = m.openId;
    this.cfg.pairingCode = '';
    saveConfig({ ownerOpenId: m.openId, pairingCode: '' }, this.cfg.bridgeDir);
    this.log(`paired with owner ${m.openId}`);
    this.send('pair ok', this.feishu.sendCard(m.openId, noticeCard('✅ 配对成功',
      '以后只有你能使用这个机器人。发「菜单」开始使用。')));
  }

  // 「网页」：发一张带一次性登录链接的卡片，再单独发一条只有网址的消息（长按整条复制，不用从卡片文字里挑）
  private sendWebLink(): void {
    const pub = parsePublicUrl(this.cfg.publicUrl);
    const link = pub && 'base' in pub ? this.loginLink?.() ?? null : null;
    if (link && typeof link !== 'string') { this.text(link.error); return; }
    if (!link) {
      this.text((pub && 'error' in pub ? `publicUrl 配置有误：${pub.error}。\n` : '还没有配置手机网页的公网地址。\n')
        + `在 ~/.bridge/config.json 里把 publicUrl 设成隧道地址（隧道指向 127.0.0.1:${this.cfg.webPort ?? 8748}），重启 daemon 后再发「网页」。\n`
        + '步骤见 README「手机网页」。');
      return;
    }
    const to = this.cfg.ownerOpenId;
    this.send('web link', this.feishu.sendCard(to, webLinkCard(link)).then(() => this.feishu.sendText(to, link)));
  }

  // 消息里的图片下载到本地，路径附在文字后面交给 Claude（它会用 Read 看图）。下载失败返回 null 并告知用户
  private async withImages(m: IncomingMessage, text: string, reply: (t: string) => void): Promise<string | null> {
    const keys = m.imageKeys ?? [];
    if (!keys.length) return text;
    const dir = this.uploadDir();
    const paths: string[] = [];
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const [i, key] of keys.entries()) {
        const p = path.join(dir, `${m.messageId}-${i + 1}.png`);
        await this.feishu.downloadImage(m.messageId, key, p);
        paths.push(p);
      }
    } catch (e) {
      this.log(`download image ${m.messageId} failed: ${(e as Error)?.message ?? e}`);
      reply('🖼️ 图片下载失败（飞书应用可能还没开通 im:resource 权限），这条消息没有发送；可以先用文字描述');
      return null;
    }
    const list = paths.map(p => `- ${p}`).join('\n');
    return `${text.trim() ? text.trim() + '\n\n' : ''}[我在飞书上发了 ${paths.length} 张图片，请用 Read 工具查看]\n${list}`;
  }

  private async deliverText(row: SessionRow, text: string, origin: MessageOrigin = 'feishu'): Promise<SendResult> {
    const id = row.sessionId;
    if (row.state === 'archived') this.reg.updateSession(id, { state: 'idle' }); // 用户主动选的旧会话，恢复接收
    this.reg.setHidden(id, null); // 归档了的会话又用起来了：回到「最近」里
    this.reg.enqueue(id, text, this.now(), origin);
    this.emit({ type: 'session', sessionId: id });
    // 排队提示：网页总能收到；飞书只在消息来自飞书时才回
    const say = (t: string, webText = t) => {
      this.emit({ type: 'notice', sessionId: id, text: webText });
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
        : '⏳ 已排队（并发已满或会话刚有活动），空闲后自动投递；/now 可强制投递',
        deskBusy ? undefined : '⏳ 已排队（并发已满或会话刚有活动），空闲后自动投递'); // 网页上没有 /now
      return { status: 'queued', reason: deskBusy ? 'desktop-busy' : 'concurrency' };
    }
    if (decision === 'queue-local-active') {
      say('🖥️ 会话正在电脑上活跃，已排队（发送 /now 强制投递）', '🖥️ 会话正在电脑上活跃，已排队，空闲后自动投递');
      return { status: 'queued', reason: 'desktop-busy' };
    }
    say('⏳ 会话忙碌中，已排队');
    return { status: 'queued', reason: 'busy' };
  }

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

  // 选完目录：在单聊底部开一个新会话话题，话题里的第一条消息就是开场。返回错误文案或 null
  private async openNewSessionTopic(dir: string): Promise<string | null> {
    const name = path.basename(dir) || dir;
    try {
      const { messageId } = await this.feishu.sendCard(this.cfg.ownerOpenId, noticeCard(`新会话 · ${name}`,
        `👇 点下面的回复进入话题，第一条消息就是新会话的开场\n<font color='grey'>${dir}</font>`, false));
      this.reg.setMeta(metaNewTopic(messageId), dir);
      this.send('topic intro', this.feishu.sendText(threadTarget(messageId), '💬 在这里发第一条消息开始新会话，之后的对话也都在这里'));
      return null;
    } catch (e) {
      this.log(`new session topic failed: ${(e as Error)?.message ?? e}`);
      return '发送话题卡片失败，稍后再试';
    }
  }

  async handleCardAction(a: CardAction): Promise<void> {
    await this.settled();
    if (a.openId !== this.cfg.ownerOpenId) return;
    const v = a.value ?? {};
    const update = (card: object) => this.send(`card ${v.action}`, this.feishu.updateCard(a.messageId, card));
    switch (v.action) {
      case 'menu': update(this.buildMenu()); return;
      case 'list': update(this.buildList('recent', Number(v.page) || 0)); return;
      case 'pinned': update(this.buildList('pinned', 0)); return;
      case 'switch': {
        if (!v.sessionId) return;
        update(this.switchTo(v.sessionId));
        return;
      }
      case 'watch':
      case 'unwatch': {
        if (!v.sessionId) return;
        if (v.action === 'watch') {
          if (!this.ensureRegistered(v.sessionId)) return;
          this.syncOffset(v.sessionId);
          this.setWatching([...this.watching(), v.sessionId]);
        } else {
          this.setWatching(this.watching().filter(x => x !== v.sessionId));
        }
        const kind = v.kind === 'pinned' ? 'pinned' : 'recent';
        update(this.buildList(kind, Number(v.page) || 0));
        return;
      }
      case 'topic': {
        if (!v.sessionId) return;
        const err = await this.openTopic(v.sessionId);
        update(err ? noticeCard('⚠️ 开话题失败', err) : this.buildList(v.kind === 'pinned' ? 'pinned' : 'recent', Number(v.page) || 0));
        return;
      }
      case 'new': update(projectPickCard(this.catalog.recentDirs())); return;
      case 'newdir': {
        if (!v.dir) return;
        const err = await this.openNewSessionTopic(v.dir);
        update(err ? noticeCard('⚠️ 新会话失败', err) : noticeCard('🆕 新会话', `已在单聊最底部开了「${path.basename(v.dir)}」的新会话话题，进去发第一条消息即可开始`));
        return;
      }
      case 'stop': {
        const id = v.sessionId ?? this.currentId(); // 旧版卡片没带 sessionId
        update(noticeCard('⏹ 停止', id ? `**${this.catalog.label(id)}**\n${this.stopRun(id)}` : '当前没有选中的会话'));
        return;
      }
      case 'topic-menu':
      case 'topic-stop':
      case 'topic-now':
      case 'topic-close': {
        if (!v.root) return;
        update(await this.topicMenuAction(v.action, v.root));
        return;
      }
      case 'release': update(noticeCard('↩️ 交还电脑', this.release())); return;
      case 'choice': {
        if (!v.requestId || !v.label) return;
        // 点选选项：以带消息的 deny 把选择传回 agent（headless 下无法真正填充交互式问答）
        const applied = this.resolvePermission(v.requestId, {
          behavior: 'deny',
          message: `用户已在飞书上选择：「${v.label}」。请按该选择继续执行，不要重复询问。`,
        });
        if (applied) update(resolvedCard({ title: `✅ 已选择：${v.label}`, ok: true }));
        else this.expireStaleCard(v.requestId, a.messageId);
        return;
      }
      case 'permission': {
        if (!v.requestId) return;
        let applied = false; let title = '';
        if (v.decision === 'allow') {
          applied = this.resolvePermission(v.requestId, { behavior: 'allow' });
          title = '✅ 已允许';
        } else if (v.decision === 'deny-explain') {
          applied = this.resolvePermission(v.requestId, { behavior: 'deny', message: '用户拒绝，请等待其补充说明后再继续' });
          title = '✏️ 已拒绝（可直接发消息补充说明）';
        } else {
          applied = this.resolvePermission(v.requestId, { behavior: 'deny', message: '用户拒绝' });
          title = '⛔ 已拒绝';
        }
        if (applied) update(resolvedCard({ title, ok: v.decision === 'allow' }));
        else this.expireStaleCard(v.requestId, a.messageId);
        return;
      }
    }
  }

  // 点击落空的卡片：本次生命周期内的说明已处理过（重复点击/已超时），卡片已是终态；
  // 前缀对不上则是 daemon 重启前遗留的卡片，刷成失效终态，避免用户以为点了没反应
  private expireStaleCard(requestId: string, messageId: string): void {
    if (requestId.startsWith(`r${this.bootId}_`)) return;
    this.send('stale card update', this.feishu.updateCard(messageId, resolvedCard({ title: '⚠️ 该请求已失效（daemon 已重启），请让 agent 重新发起', ok: false })));
  }

  private switchTo(id: string): object {
    if (!this.ensureRegistered(id)) return noticeCard('⚠️ 切换失败', '找不到这个会话的转录文件');
    const prev = this.currentId();
    const wasFollowed = this.isFollowed(id); // 已在推进展的会话不重置偏移，免得漏推
    this.reg.setMeta(META_CURRENT, id);
    this.reg.setMeta(META_NEW_DIR, null);
    const row = this.reg.getSession(id)!;
    if (row.state === 'archived') this.reg.updateSession(id, { state: 'idle' });
    if (!wasFollowed) this.syncOffset(id);
    const lines = this.summaryLines(row);
    const hint = prev && prev !== id ? this.refreshHint(prev) : null;
    if (hint) lines.push('---', hint);
    return noticeCard('▶️ 已切换会话', lines.join('\n\n'));
  }

  // 会话名、状态、最近一轮对话（切换/开话题时展示）
  private summaryLines(row: SessionRow): string[] {
    const lines = [`**${this.catalog.label(row.sessionId)}**`, this.statusText(row) || '空闲，直接发消息即可继续'];
    const turns = readTailTurns(row.transcriptPath).filter(t => !(t.type === 'user' && isSyntheticText(t.text)));
    const lastUser = [...turns].reverse().find(t => t.type === 'user');
    const lastAsst = [...turns].reverse().find(t => t.type === 'assistant');
    if (lastUser || lastAsst) {
      lines.push('---', '**最近一轮**');
      if (lastUser) lines.push(`🧑 ${truncate(lastUser.text, 300)}`);
      if (lastAsst) lines.push(truncate(lastAsst.text, 1200));
    }
    return lines;
  }

  // 开话题：在单聊里发一张会话卡片当话题根，之后在这个话题里回复就发给这个会话，
  // 它的输出/进度/审批也都回到话题里。已开过则「置底」：在最底部开个新话题（入口被聊天顶上去后找不到）。返回错误文案或 null
  private async openTopic(id: string): Promise<string | null> {
    if (!this.ensureRegistered(id)) return '找不到这个会话的转录文件';
    const row = this.reg.getSession(id)!;
    const prevRoot = row.topicRoot;
    if (row.state === 'archived') this.reg.updateSession(id, { state: 'idle' });
    if (!this.isFollowed(id)) this.syncOffset(id);
    try {
      const { messageId } = await this.feishu.sendCard(this.cfg.ownerOpenId, this.topicCard(row));
      this.reg.setTopic(id, messageId);
      // 话题置底：旧话题里留个指路，旧话题里回复仍然发给这个会话
      if (prevRoot) this.send('topic moved', this.feishu.sendText(threadTarget(prevRoot), '⬇️ 话题已移到最新位置，之后的输出发到那边；这里回复仍然有效'));
      // 立刻在话题里发第一条：卡片下面马上出现「回复」入口，之后的输出都在话题里，不点进去容易漏看
      // 第一条带上最近一轮的一句话摘要（飞书会把话题最新回复当预览，长了反而看不出是什么事）
      this.out(id, [this.recentBrief(row), '💬 在这里回复就是发给这个会话。发「交还」关闭话题'].filter(Boolean).join('\n\n'));
      return null;
    } catch (e) {
      this.log(`topic root failed: ${(e as Error)?.message ?? e}`);
      return '发送话题卡片失败，稍后再试';
    }
  }

  // 话题根卡片：标题就是会话名，聊天列表/话题里一眼看出是哪个会话
  // 最近一轮的简短摘要：提问一行、回答开头一小段
  private recentBrief(row: SessionRow): string {
    const turns = readTailTurns(row.transcriptPath).filter(t => !(t.type === 'user' && isSyntheticText(t.text)));
    const lastUser = [...turns].reverse().find(t => t.type === 'user');
    const lastAsst = [...turns].reverse().find(t => t.type === 'assistant');
    const lines: string[] = [];
    if (lastUser) lines.push(`🧑 ${oneLine(lastUser.text, 60)}`);
    if (lastAsst) lines.push(`🤖 ${oneLine(lastAsst.text, 100)}`);
    return lines.length ? `**上次聊到**\n${lines.join('\n')}` : '';
  }

  // 只放会话名和一行提示，保持短小：话题列表/聊天里一眼看出是哪件事；最近一轮的上下文放进话题里的第一条
  private topicCard(row: SessionRow): object {
    return noticeCard(this.catalog.topicTitle(row.sessionId), '👇 点下面的回复进入话题，在话题里发消息就是发给这个会话', false);
  }

  // 关闭话题：解绑，之后这个话题里的消息不再转给会话
  private closeTopic(id: string): void {
    const hint = this.refreshHint(id);
    // 先在话题里回执，再解绑（out 按 topicRoot 决定发到哪里）
    this.out(id, `🧵 话题已关闭，这里的消息不再发给会话（发「菜单」可重新开）\n\n${hint ?? '回电脑直接继续即可'}`);
    this.reg.setTopic(id, null);
  }

  // 交还电脑：不再把飞书消息发给它，并提示回电脑如何刷新界面
  private release(): string {
    const cur = this.currentId();
    if (!cur) return '当前没有选中的会话';
    this.reg.setMeta(META_CURRENT, null);
    this.setWatching(this.watching().filter(x => x !== cur));
    const hint = this.refreshHint(cur);
    return `已交还：${this.catalog.label(cur)}\n\n${hint ?? '回电脑直接继续即可'}`;
  }

  private stopRun(id: string): string {
    const h = this.handles.get(id);
    if (!h) return '这个会话没有飞书驱动的轮次';
    h.stop();
    this.expirePending(id);
    this.emit({ type: 'session', sessionId: id });
    const q = this.reg.queueLength(id);
    return '🛑 已请求终止当前轮次' + (q ? `，${q} 条排队消息会在停止后自动执行` : '');
  }

  // 轮次被停掉后，它挂着的选择/审批卡片不再有人等；不清掉的话，用户接着发的新指令会被当成卡片的回答吞掉
  private expirePending(sessionId: string): void {
    for (const [requestId, p] of [...this.pendingPerms]) {
      if (p.sessionId !== sessionId) continue;
      this.resolvePermission(requestId, { behavior: 'deny', message: '用户已停止当前轮次' },
        { label: 'pending card stopped', card: resolvedCard({ title: '🛑 轮次已停止', ok: false }) });
    }
  }

  // ---- 话题内菜单 ----

  // 在会话话题里发「菜单」就回在话题里，只管这个会话；其余情况发单聊主菜单
  private sendMenu(rootId?: string, topic?: SessionRow): void {
    if (rootId && topic) {
      this.send('topic menu', this.feishu.sendCard(threadTarget(rootId), this.buildTopicMenu(rootId, topic)));
    } else if (rootId && this.reg.getMeta(metaNewTopic(rootId))) {
      this.send('topic menu', this.feishu.sendCard(threadTarget(rootId),
        noticeCard('🧵 会话菜单', '会话还没开始，在这里发第一条消息即可开始', false)));
    } else {
      this.send('menu', this.feishu.sendCard(this.cfg.ownerOpenId, this.buildMenu()));
    }
  }

  private buildTopicMenu(root: string, row: SessionRow, notice?: string, stopping = false): object {
    const id = row.sessionId;
    const running = this.handles.has(id);
    const q = this.reg.queueLength(id);
    const status = !running ? this.statusText(row) || '空闲'
      : [stopping ? '🛑 停止中' : '⚙️ 飞书运行中', q ? `📥 排队 ${q} 条` : ''].filter(Boolean).join(' · ');
    return topicMenuCard({
      root, title: this.catalog.topicTitle(id), status, notice,
      canStop: running && !stopping, canDeliver: !running && q > 0,
    });
  }

  private async topicMenuAction(action: string, root: string): Promise<object> {
    const closed = noticeCard('🧵 话题已关闭', '这里的消息不再发给会话。在单聊里发「菜单」可重新开话题', false);
    const row = this.reg.getSessionByTopic(root);
    if (!row) return closed;
    const id = row.sessionId;
    if (action === 'topic-close') { this.closeTopic(id); return closed; }
    if (action === 'topic-stop') return this.buildTopicMenu(root, row, this.stopRun(id), true);
    if (action === 'topic-now') {
      const empty = this.reg.queueLength(id) === 0;
      const started = !empty && await this.tryDeliver(id, true);
      const notice = started ? '⚡ 已投递'
        : empty ? '没有排队的消息'
        : this.blocked.get(id) === 'desktop-busy' ? '🖥️ 会话正在电脑上运行，跑完后自动投递'
        : '⏳ 暂时无法投递（并发已满或正在启动），空闲后自动投递';
      return this.buildTopicMenu(root, this.reg.getSession(id) ?? row, notice);
    }
    return this.buildTopicMenu(root, row);
  }

  // 桌面会话最后一次用户输入来自飞书时，回电脑需要刷新界面才看得到
  private refreshHint(id: string): string | null {
    const title = this.desktop.desktopTitle(id);
    const row = this.reg.getSession(id);
    if (!title || !row) return null;
    if (this.desktop.lastUserEntrypoint(row.transcriptPath) === DESKTOP_ENTRYPOINT) return null;
    return `💡 回电脑后，在桌面按 Ctrl+R 刷新，「${title}」里就能看到飞书这几轮；`
      + '不刷新直接在原会话发消息也能接上（记忆已同步，只是界面不显示）';
  }

  // 列表里的会话可能还没登记（很久没活动），切换/关注前补登记
  private ensureRegistered(id: string): boolean {
    if (this.reg.getSession(id)) return true;
    const f = this.catalog.scan().find(x => x.sessionId === id);
    if (!f) return false;
    const projectDir = extractCwd(f.transcriptPath) ?? path.dirname(f.transcriptPath);
    this.reg.upsertSession({ sessionId: id, projectDir, transcriptPath: f.transcriptPath, now: f.mtimeMs });
    this.reg.updateSession(id, { title: this.catalog.extractTitle(f.transcriptPath) ?? PLACEHOLDER_TITLE, state: 'idle' });
    return true;
  }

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
        this.resolvePermission(requestId, { behavior: 'deny', message: '审批超时（30 分钟）' },
          { label: 'timeout card update', card: resolvedCard({ title: '⌛ 审批超时（30 分钟），已拒绝', ok: false }) });
      }, PERMISSION_TIMEOUT_MS);
      timer.unref?.();
      const sendCard = () => {
        const sent = this.feishu.sendCard(this.to(req.sessionId), card).then(r => r.messageId);
        const p = this.pendingPerms.get(requestId);
        if (p) p.cardSent = sent;
        this.send('permission card', sent);
      };
      // 页面在前台且这一轮是网页发起的：用户大概率直接在网页上点，飞书卡片晚一点再发，到时还没处理才发
      let feishuTimer: NodeJS.Timeout | undefined;
      if (this.turnOrigin.get(req.sessionId) === 'web' && this.pageVisible) {
        feishuTimer = setTimeout(() => { if (this.pendingPerms.has(requestId)) sendCard(); }, this.permissionCardDelayMs);
        feishuTimer.unref?.();
      }
      this.pendingPerms.set(requestId, {
        resolve, sessionId: req.sessionId, timer, kind: q ? 'choice' : 'permission', view, feishuTimer,
      });
      if (!feishuTimer) sendCard();
      this.emit({ type: 'permission', sessionId: req.sessionId, requestId, state: 'pending' });
      this.emit({ type: 'session', sessionId: req.sessionId });
    });
  }

  // 用户没点卡片而是直接发了文字：选择卡片当作自定义回答，审批卡片当作拒绝并附说明。
  // 同一会话挂着多张卡片时回答最新的一张。返回是否消费了这条文字
  private answerPendingWithText(sessionId: string, text: string, from: MessageOrigin): boolean {
    const latest = [...this.pendingPerms.entries()].filter(([, p]) => p.sessionId === sessionId).pop();
    if (!latest) return false;
    const [requestId, p] = latest;
    const choice = p.kind === 'choice';
    const where = from === 'web' ? '手机网页' : '飞书';
    this.resolvePermission(requestId, {
      behavior: 'deny',
      message: choice
        ? `用户没有选择给出的选项，而是在${where}上直接回复：「${text}」。请按这个回复继续执行，不要重复询问。`
        : `用户拒绝了这次操作，并在${where}上补充说明：「${text}」。请按说明调整后继续。`,
    }, {
      label: 'pending card answered',
      card: resolvedCard({ title: choice ? '✍️ 已直接回答' : '✏️ 已拒绝并补充说明', ok: choice, detail: text }),
    });
    return true;
  }

  // final：不是点飞书卡片回答时，要把那张卡片刷成的终态；卡片还在发送途中就等拿到消息 id 再刷
  resolvePermission(requestId: string, d: PermissionDecision, final?: { label: string; card: object }): boolean {
    const pending = this.pendingPerms.get(requestId);
    if (!pending) return false; // 幂等：重复点击/超时后点击均忽略
    clearTimeout(pending.timer);
    if (pending.feishuTimer) clearTimeout(pending.feishuTimer);
    this.pendingPerms.delete(requestId);
    this.handles.get(pending.sessionId)?.resumeTimeout();
    pending.resolve(d);
    if (final) {
      // 卡片发送失败已在发送处记日志，这里不用再处理
      void pending.cardSent?.then(id => this.send(final.label, this.feishu.updateCard(id, final.card)), () => {});
    }
    this.emit({ type: 'permission', sessionId: pending.sessionId, requestId, state: 'resolved' });
    this.emit({ type: 'session', sessionId: pending.sessionId });
    return true;
  }

  // ---- 投递 ----

  // 返回是否真正启动了一轮投递（false 表示消息仍留在队列里）
  async tryDeliver(sessionId: string, force = false): Promise<boolean> {
    if (this.starting.has(sessionId)) return false;
    this.starting.add(sessionId);
    try {
      return await this.doDeliver(sessionId, force);
    } finally {
      this.starting.delete(sessionId);
    }
  }

  private async doDeliver(sessionId: string, force: boolean): Promise<boolean> {
    let row = this.reg.getSession(sessionId);
    if (!row || row.state === 'archived') return false;
    if (this.handles.has(sessionId)) return false;
    if (this.handles.size >= this.cfg.maxConcurrent) return false;
    if (this.reg.queueLength(sessionId) === 0) return false;

    // 桌面会话：续跑前停掉空闲的常驻进程（它内存里是旧历史，之后再说话会分叉）；
    // 桌面上正在跑则不动，稍后重试（/now 也不打断桌面上的运行）
    const prep = await prepareForHeadless(sessionId, this.desktop);
    if (prep.kind === 'desktop-busy') {
      this.blocked.set(sessionId, 'desktop-busy');
      this.scheduleRetry(sessionId);
      return false;
    }
    this.blocked.delete(sessionId);
    if (prep.kind === 'killed') {
      this.log(`deliver ${sessionId.slice(0, 8)}: 已停掉桌面空闲进程 ${prep.pids.join(',')}`);
    }
    // 等待桌面进程退出期间状态可能变化，重新确认
    row = this.reg.getSession(sessionId);
    if (!row || row.state === 'archived' || this.handles.size >= this.cfg.maxConcurrent) return false;
    // 刚停掉的桌面进程退出时会往转录补写一行（cost-state），会骗过「最近 5 秒无写入」检查；
    // 停掉的正是本地唯一持有者，可以直接续跑
    if (!force && prep.kind !== 'killed' && !finalCheck(row, this.now(), this.probes)) {
      this.scheduleRetry(sessionId); // 不能让消息静默躺在队列里
      return false;
    }
    const origin: MessageOrigin = this.reg.queueOrigin(sessionId) ?? 'feishu';
    const prompt = this.reg.dequeueAllMerged(sessionId);
    if (!prompt) return false;
    const web = origin === 'web'; // 网页发起的轮次：正文和进度不推飞书，页面自己从转录读
    this.turnOrigin.set(sessionId, origin);
    const isNew = this.fresh.has(sessionId) && !fs.existsSync(row.transcriptPath);
    this.fresh.delete(sessionId);
    this.log(`deliver ${sessionId.slice(0, 8)}: force=${force} new=${isNew} prompt="${prompt.slice(0, 60)}"`);

    // 自愈：watcher/恢复路径注册的会话 projectDir 是转录存储目录，resume 需要真实项目目录
    let projectDir = row.projectDir;
    if (projectDir === path.dirname(row.transcriptPath)) {
      const real = extractCwd(row.transcriptPath);
      if (real && real !== projectDir) {
        this.log(`deliver ${sessionId.slice(0, 8)}: projectDir 自愈 -> ${real}`);
        this.reg.updateSession(sessionId, { projectDir: real });
        projectDir = real;
      }
    }

    this.reg.updateSession(sessionId, { state: 'bridge-running' });
    let lastStreamed = ''; // 已流式推送的最后一段正文，避免 result 重复推同样内容
    // 工具调用实时刷到进度卡片；推出一段正文就收尾，之后的工具调用开新卡片
    let progress: ProgressCard | null = null;
    const endProgress = (ok: boolean) => { progress?.finish(ok); progress = null; };

    const handle = this.runFn(
      { sessionId, projectDir, isNew },
      prompt,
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
          if (web) { this.remind(sessionId, false, e); return; }
          this.send('error card', this.feishu.sendCard(this.to(sessionId),
            errorCard({ summary: `${this.catalog.label(sessionId)}\n${summary}`, stderrTail: rest.join('\n') })));
        },
      },
      { claudeBin: this.cfg.claudeBin, bridgePort: this.cfg.port, mcpEntry: this.mcpEntry, permissionMode: this.cfg.permissionMode, chrome: this.cfg.chrome },
    );
    this.handles.set(sessionId, handle);
    this.interrupted.delete(sessionId);
    this.emit({ type: 'session', sessionId });
    // 续跑期间桌面可能把进程拉回来（用户点开了会话），空闲就再停掉，免得它加载写了一半的历史
    const respawnTimer = setInterval(() => {
      const pids = suppressRespawn(sessionId, this.desktop);
      if (pids.length) this.log(`run ${sessionId.slice(0, 8)}: 桌面重新拉起进程，已再次停掉 ${pids.join(',')}`);
    }, RESPAWN_CHECK_MS);
    respawnTimer.unref?.();
    void handle.done.then(() => {
      endProgress(false); // 被停止等没走到 result 的情况
      clearInterval(respawnTimer);
      this.handles.delete(sessionId);
      this.expirePending(sessionId); // 进程崩溃/被杀时挂着的审批没人等了；须在补投下一条之前清掉
      const cur = this.reg.getSession(sessionId);
      if (cur && cur.state === 'bridge-running') {
        // 飞书驱动的轮次已经实时推过，消费掉偏移避免本地进展推送重复
        let readOffset = cur.readOffset;
        try { readOffset = fs.statSync(cur.transcriptPath).size; } catch {}
        this.reg.updateSession(sessionId, { state: 'idle', lastActivityAt: this.now(), readOffset });
      }
      this.turnOrigin.delete(sessionId);
      this.emit({ type: 'session', sessionId });
      this.emitActivity(sessionId);
      void this.tryDeliver(sessionId);
      this.drainQueued(); // 并发释放了，补投其他会话积压的消息
    });
    return true;
  }

  // 网页发起的轮次结束（跑完或出错）：页面不在前台才往飞书推一条提醒（带直达链接）
  private remind(sessionId: string, ok: boolean, text: string): void {
    if (this.pageVisible) return;
    const pub = parsePublicUrl(this.cfg.publicUrl);
    const link = pub && 'base' in pub ? `\n[在手机网页中打开](${pub.base}/#/s/${sessionId})` : '';
    this.out(sessionId, `📱 网页发起的轮次${ok ? '已完成' : '未完成'}\n${oneLine(text || '（无文字输出）', 120)}${link}`);
  }

  // 桌面上正在跑的会话没有事件会唤醒投递（未装 hooks 时尤其如此），定时重试直到投出或队列清空
  private scheduleRetry(sessionId: string): void {
    if (this.retryTimers.has(sessionId)) return;
    const t = setTimeout(() => {
      this.retryTimers.delete(sessionId);
      if (this.reg.queueLength(sessionId) > 0) void this.tryDeliver(sessionId);
    }, DESKTOP_BUSY_RETRY_MS);
    t.unref?.();
    this.retryTimers.set(sessionId, t);
  }

  // 满载期间排队的消息不会自己醒来：每当有并发释放就按先来先服务补投
  private drainQueued(): void {
    for (const id of this.reg.queuedSessionIds()) {
      if (this.handles.size >= this.cfg.maxConcurrent) return;
      if (!this.handles.has(id)) void this.tryDeliver(id);
    }
  }

  // ---- 维护 ----

  sweep(): void {
    const keep = new Set([this.currentId(), ...this.watching(), ...this.reg.topicSessionIds()]);
    for (const s of this.reg.listSessions(['local-active', 'idle'])) {
      if (!keep.has(s.sessionId) && this.now() - s.lastActivityAt > ARCHIVE_AFTER_MS) {
        this.reg.updateSession(s.sessionId, { state: 'archived' });
      }
    }
  }

  // ---- 卡片与展示 ----

  private buildMenu(prefix?: string): object {
    const cur = this.currentId();
    const row = cur ? this.reg.getSession(cur) : undefined;
    const card = menuCard({
      current: row ? { sessionId: row.sessionId, label: this.catalog.label(row.sessionId), status: this.statusText(row) || '空闲' } : null,
      pendingNewDir: this.reg.getMeta(META_NEW_DIR),
      watching: this.watching().filter(id => id !== cur).map(id => this.catalog.label(id)),
    }) as any;
    if (prefix) card.elements.unshift({ tag: 'markdown', content: `**${prefix}**` });
    return card;
  }

  private buildList(kind: 'recent' | 'pinned', page: number): object {
    const files = this.catalog.scan();
    const byId = new Map(files.map(f => [f.sessionId, f]));
    let pool: TranscriptFile[];
    if (kind === 'pinned') {
      pool = this.desktop.pinnedSessionIds().map(id => byId.get(id)).filter((f): f is TranscriptFile => !!f);
    } else {
      pool = this.catalog.recent(files);
    }
    const start = kind === 'recent' ? page * PAGE_SIZE : 0;
    const slice = kind === 'recent' ? pool.slice(start, start + PAGE_SIZE) : pool;
    const cur = this.currentId();
    const watching = new Set(this.watching());
    const items: SessionItem[] = slice.map(f => {
      const row = this.reg.getSession(f.sessionId);
      return {
        sessionId: f.sessionId,
        label: this.catalog.labelFor(f.sessionId, row, f),
        ago: ago(this.now() - this.catalog.lastTalkAt(f)),
        status: row ? this.statusText(row) : this.procStatus(f.sessionId),
        isCurrent: f.sessionId === cur,
        watched: watching.has(f.sessionId),
        hasTopic: !!row?.topicRoot,
      };
    });
    return sessionListCard({ kind, items, page: kind === 'recent' ? page : 0, hasMore: kind === 'recent' && pool.length > start + PAGE_SIZE });
  }

  private statusText(row: SessionRow): string {
    if (this.handles.has(row.sessionId) || row.state === 'bridge-running') return '⚙️ 飞书运行中';
    const q = this.reg.queueLength(row.sessionId);
    const s = this.procStatus(row.sessionId);
    return [s, q ? `📥 排队 ${q} 条` : ''].filter(Boolean).join(' · ');
  }

  private procStatus(id: string): string {
    const procs = this.desktop.findProcs(id);
    if (!procs.length) return '';
    if (procs.some(p => p.status && p.status !== 'idle')) return '🖥️ 电脑上运行中';
    return '🟢 电脑上已打开';
  }

  // ---- 手机网页：操作 ----

  async webSend(sessionId: string, text: string): Promise<SendResult> {
    await this.settled();
    if (!this.ensureRegistered(sessionId)) throw new NotFoundError('会话不存在');
    // 会话正挂着选择/审批卡片：这段文字就是回答
    if (this.answerPendingWithText(sessionId, text, 'web')) return { status: 'answered' };
    return this.deliverText(this.reg.getSession(sessionId)!, text, 'web');
  }

  async webNewSession(projectDir: string, text: string): Promise<{ sessionId: string }> {
    if (!path.isAbsolute(projectDir)) throw new BadRequestError('项目目录必须是绝对路径');
    // 转录目录是 claude 按解析后的 cwd 起名的，软链接（和大小写不一致的写法）要先换成真实路径，否则永远读不到转录
    const dir = realDir(projectDir);
    let isDir = false;
    try { isDir = !!dir && fs.statSync(dir).isDirectory(); } catch { /* 刚被删 */ }
    if (!dir || !isDir) throw new BadRequestError('项目目录不存在');
    return { sessionId: await this.startNewSession(dir, text, undefined, 'web') };
  }

  // 只有 bridge 驱动的轮次能远程停；电脑上跑的要在电脑上停
  webStop(sessionId: string): string {
    return this.handles.has(sessionId) ? this.stopRun(sessionId) : '这个会话没有可以远程停止的轮次';
  }

  // 会话最新的挂起请求（同时挂多张时，和「直接发文字回答」回答的是同一张）
  pendingOf(sessionId: string): PendingView | null {
    return [...this.pendingPerms.values()].filter(p => p.sessionId === sessionId).pop()?.view ?? null;
  }

  // 在网页上处理审批/选择；飞书卡片已经发出的话，同步刷成终态
  webAnswer(requestId: string, answer: PermissionAnswer): boolean {
    const p = this.pendingPerms.get(requestId);
    if (!p) return false;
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
    this.resolvePermission(requestId, decision, { label: 'web answered card', card: resolvedCard({ title, ok }) });
    return true;
  }

  // 一个会话在网页上的样子。procs 给了就用它（列表页一次扫描），否则单独查这个会话
  private viewOf(id: string, f?: TranscriptFile, procs?: Map<string, ClaudeProc[]>, hidden?: Set<string>): SessionView | null {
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
      queued: this.reg.queueLength(id), pending, archived: hidden ? hidden.has(id) : this.reg.hiddenIds().has(id),
    };
  }

  // 四组，同一个会话只出现在优先级最高的一组；项目筛选只作用于「置顶」和「最近」
  webListSessions(project?: string): SessionGroups {
    // 筛选的目录可能是手动输入的软链接路径，而会话登记的是真实路径，两种写法都认
    const dirs = project ? [project, realDir(project) ?? project] : null;
    const files = this.catalog.scan();
    const byId = new Map(files.map(f => [f.sessionId, f]));
    const procs = new Map<string, ClaudeProc[]>();
    for (const p of this.desktop.allProcs()) procs.set(p.sessionId, [...(procs.get(p.sessionId) ?? []), p]);
    const hidden = this.reg.hiddenIds();
    const seen = new Set<string>();
    const take = (ids: string[], filtered: boolean): SessionView[] => {
      const out: SessionView[] = [];
      for (const id of ids) {
        if (seen.has(id)) continue;
        const v = this.viewOf(id, byId.get(id), procs, hidden);
        if (!v || (filtered && dirs && !(v.projectDir && dirs.includes(v.projectDir)))) continue;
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
    const pinned = take(this.catalog.pinnedIds(), true);
    const recent = take(this.catalog.recent(files).map(f => f.sessionId), true);
    return { attention, running, pinned, recent, archived: [...hidden].filter(id => byId.has(id)).length };
  }

  // 在 bridge 里归档了的会话（转录还在的），最近聊过的在前
  webListArchived(): SessionView[] {
    const byId = new Map(this.catalog.scan().map(f => [f.sessionId, f]));
    const hidden = this.reg.hiddenIds();
    return [...hidden].filter(id => byId.has(id)).map(id => this.viewOf(id, byId.get(id), undefined, hidden))
      .filter((v): v is SessionView => !!v).sort((a, b) => b.lastAt - a.lastAt);
  }

  // 归档只是不再列在「最近」里：正在跑或等处理的照样显示，知道地址也照样能打开；再发消息就自己回来。
  // 桌面 App 里看不到 bridge 创建的会话，没法在那边归档，所以 bridge 自己记一份
  webArchive(sessionId: string, archived: boolean): boolean {
    if (!this.ensureRegistered(sessionId)) return false;
    this.reg.setHidden(sessionId, archived ? this.now() : null);
    this.emit({ type: 'session', sessionId });
    return true;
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

  webHistory(sessionId: string, q: { before?: number; after?: number; notices?: boolean }): HistoryResponse {
    if (!this.ensureRegistered(sessionId)) throw new NotFoundError('会话不存在');
    const row = this.reg.getSession(sessionId)!;
    // 系统提示跟着「打开会话」走：首屏，或页面留着旧内容、重新打开时拉的那次增量。平常的增量和往前翻页不重复带
    const notice = q.before == null && (q.after == null || q.notices) ? this.interruptedNotice(sessionId) : null;
    const page = readHistory(row.transcriptPath, q);
    for (const it of page.items) {
      if (it.kind !== 'assistant') continue;
      const images = this.imagesIn(it.text);
      if (!images.length) continue;
      it.images = images;
      let shown = this.shownImages.get(sessionId);
      if (!shown) this.shownImages.set(sessionId, shown = new Set());
      for (const p of images) shown.add(p);
    }
    return {
      ...page, queued: this.reg.queuedTexts(sessionId),
      notices: notice ? [notice] : [], session: this.viewOf(sessionId)!,
    };
  }

  // 网页要显示回复里的本机图片。只放行「是图片、大小合规、并且这个会话的转录里出现过」的路径，
  // 免得这个接口变成任意读本机文件的入口
  webImage(sessionId: string, file: string): string {
    if (!this.ensureRegistered(sessionId)) throw new NotFoundError('会话不存在');
    // 用户自己发来的图片（网页或飞书）存在 bridge 的图片目录里，回复里的图片不会从那儿取，所以单独认
    const p = !path.isAbsolute(file) ? undefined
      : this.imagesIn(file)[0] ?? findImagePaths(file).find(x => x.startsWith(this.uploadDir() + path.sep));
    if (!p || p !== path.resolve(file)) throw new NotFoundError('图片不存在');
    if (this.shownImages.get(sessionId)?.has(p) || this.transcriptMentions(sessionId, p)) return p;
    // 带图的消息还在排队、没进转录：页面上那条「排队中」也要能显示图片
    if (this.reg.queuedTexts(sessionId).some(t => t.includes(p))) return p;
    throw new NotFoundError('图片不存在');
  }

  // 没拉过历史（比如 daemon 刚重启、页面还开着）时的依据：转录原文里有这个路径，写成 ~/ 开头的也算
  private transcriptMentions(sessionId: string, p: string): boolean {
    let raw: Buffer;
    try { raw = fs.readFileSync(this.reg.getSession(sessionId)!.transcriptPath); } catch { return false; }
    const home = os.homedir();
    const forms = p.startsWith(home + path.sep) ? [p, '~' + p.slice(home.length)] : [p];
    return forms.some(f => raw.includes(JSON.stringify(f).slice(1, -1))); // 转录是 JSON，路径按 JSON 转义后的样子找
  }

  // 一段文字里提到的本机图片（用户自己发来的那些不算）
  private imagesIn(text: string): string[] {
    return findImagePaths(text, { excludeDirs: [this.uploadDir()] });
  }

  // 用户发来的图片存在这里
  private uploadDir(): string {
    return path.join(this.cfg.bridgeDir, 'images');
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
      browseDirs: dir => listDirs(dir, os.homedir()),
      listArchived: () => this.webListArchived(),
      archive: (id, archived) => this.webArchive(id, archived),
      getSession: id => this.webGetSession(id),
      history: (id, q) => this.webHistory(id, q),
      sendMessage: (id, text) => this.webSend(id, text),
      newSession: (dir, text) => this.webNewSession(dir, text),
      stop: id => this.webStop(id),
      answerPermission: (requestId, answer) => this.webAnswer(requestId, answer),
      subscribe: listener => this.subscribe(listener),
      setPageVisible: visible => this.setPageVisible(visible),
      onDeviceLogin: ua => this.onDeviceLogin(ua),
      saveUpload: data => saveUpload(data, this.uploadDir()),
      image: (id, file) => this.webImage(id, file),
    };
  }

  // ---- 发送 ----

  // 尽力而为的飞书发送统一走这里：失败记日志，不静默吞掉
  private send(label: string, p: Promise<unknown>): void {
    void p.catch(e => this.log(`${label} failed: ${(e as Error)?.message ?? e}`));
  }

  private text(t: string): void {
    this.send('text', this.feishu.sendText(this.cfg.ownerOpenId, t));
  }

  // 回复里提到的本机图片：上传后作为图片消息发出（用户自己发来的图片不回传）。
  // 稍等片刻再发，让图片排在正文后面；失败时告知用户，正文不受影响
  private sendImagesIn(sessionId: string, text: string): void {
    const paths = this.imagesIn(text);
    if (!paths.length) return;
    const to = this.to(sessionId);
    void (async () => {
      await new Promise(r => setTimeout(r, IMAGE_SEND_DELAY_MS));
      for (const p of paths) {
        try {
          const key = await this.feishu.uploadImage(p);
          await this.feishu.sendImage(to, key);
        } catch (e) {
          this.log(`send image ${p} failed: ${(e as Error)?.message ?? e}`);
          this.send('image fail notice', this.feishu.sendText(to, `🖼️ 图片发送失败：${path.basename(p)}（需要飞书应用开通 im:resource 权限；详情见 bridge 日志）`));
        }
      }
    })();
  }

  // 会话的发送目标：开了话题就回到话题里，否则直接发单聊
  private to(sessionId: string): string {
    const root = this.reg.getSession(sessionId)?.topicRoot;
    return root ? threadTarget(root) : this.cfg.ownerOpenId;
  }

  // 会话相关的输出：单聊里顶部灰色标出是哪个会话（多个会话混在一起才分得清）；话题里不用标
  private out(sessionId: string, md: string): void {
    const to = this.to(sessionId);
    const body = to === this.cfg.ownerOpenId ? `<font color='grey'>${this.catalog.label(sessionId)}</font>\n${md}` : md;
    // 卡片被飞书拒收（内容不合法等）时退回纯文本：宁可显示原始 Markdown，也不能让回复静默消失
    void this.feishu.sendMd(to, body).catch(e => {
      this.log(`out card rejected, falling back to text: ${(e as Error)?.message ?? e}`);
      this.send('out text fallback', this.feishu.sendText(to, md));
    });
  }
}
