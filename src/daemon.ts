import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BridgeConfig } from './config.js';
import { Registry } from './db.js';
import type { CardAction, FeishuPort, IncomingMessage } from './feishu/port.js';
import { choiceCard, decisionCard, errorCard, resolvedCard, rootCard, truncate } from './feishu/cards.js';
import { parseIncoming } from './feishu/commands.js';
import { BridgeServer } from './hooks/endpoint.js';
import {
  ARCHIVE_AFTER_MS, decideDelivery, effectiveState, finalCheck, livePidProbe, type Probes,
} from './state.js';
import { extractCwd, extractSummary, firstLineKey, readIncremental } from './transcript.js';
import { runResume, type RunHandle } from './runner.js';
import { startWatcher } from './watcher.js';
import type { HookEvent, PermissionDecision, SessionRow } from './types.js';

const PERMISSION_TIMEOUT_MS = 1_800_000;
const PLACEHOLDER_TITLE = '新会话';

// 合成消息（命令注入/skill 注入/系统提示）不适合做标题
function isSyntheticText(t: string): boolean {
  return t.startsWith('<') || t.startsWith('Caveat:') || t.startsWith('Base directory for this skill');
}

// 占位或从合成消息误抓的标题，允许后续活动时重新提取
function isBadTitle(t: string | null): boolean {
  return !t || t === PLACEHOLDER_TITLE || isSyntheticText(t);
}

export interface DaemonDeps {
  cfg: BridgeConfig; registry: Registry; feishu: FeishuPort; probes?: Probes;
  now?: () => number; runFn?: typeof runResume; mcpEntry: string;
  log?: (s: string) => void;
}

export class BridgeDaemon {
  private cfg: BridgeConfig; private reg: Registry; private feishu: FeishuPort;
  private probes: Probes; private now: () => number; private runFn: typeof runResume;
  private mcpEntry: string; private log: (s: string) => void;
  private handles = new Map<string, RunHandle>();
  private pendingPerms = new Map<string, {
    resolve: (d: PermissionDecision) => void; sessionId: string; timer: NodeJS.Timeout;
    cardMessageId?: string; // 审批卡片自身的消息 id，超时后用来刷成终态
  }>();
  // requestId 带每次启动的随机前缀：daemon 重启后遗留卡片的点击不会命中新进程里的同序号请求
  private bootId = randomUUID().replace(/-/g, '').slice(0, 8);
  private permSeq = 0;
  private registrations = new Set<Promise<void>>();
  private regInFlight = new Map<string, Promise<void>>();
  private server?: BridgeServer;
  private watcher?: { close(): Promise<void> };
  private sweepTimer?: NodeJS.Timeout;

  constructor(d: DaemonDeps) {
    this.cfg = d.cfg; this.reg = d.registry; this.feishu = d.feishu;
    this.probes = d.probes ?? livePidProbe; this.now = d.now ?? Date.now;
    this.runFn = d.runFn ?? runResume; this.mcpEntry = d.mcpEntry;
    this.log = d.log ?? (() => {});
    this.feishu.onMessage(m => { void this.handleIncomingMessage(m); });
    this.feishu.onCardAction(a => { void this.handleCardAction(a); });
  }

  // ---- 生命周期 ----

  async start(): Promise<void> {
    await this.feishu.start();
    this.server = new BridgeServer({
      onHookEvent: ev => this.handleHookEvent(ev),
      onPermissionRequest: req => this.handlePermissionRequest(req),
      getStatus: () => ({
        sessions: this.reg.listSessions().length,
        running: this.handles.size,
        pendingPermissions: this.pendingPerms.size,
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
    await this.watcher?.close();
    await this.server?.close();
    for (const h of this.handles.values()) h.stop();
  }

  recover(): void {
    try {
      for (const projDir of fs.readdirSync(this.cfg.projectsDir)) {
        const abs = path.join(this.cfg.projectsDir, projDir);
        try { if (!fs.statSync(abs).isDirectory()) continue; } catch { continue; }
        for (const f of fs.readdirSync(abs)) {
          if (!f.endsWith('.jsonl')) continue;
          const tp = path.join(abs, f);
          const sessionId = path.basename(f, '.jsonl');
          try {
            if (!this.reg.getSession(sessionId) && this.now() - fs.statSync(tp).mtimeMs < ARCHIVE_AFTER_MS) {
              // 存量会话只登记不发卡片，等下次真实活动再懒发，避免首次启动刷屏
              this.registerSession(sessionId, tp, abs, undefined, false);
            }
          } catch { /* 单个文件异常不阻塞恢复 */ }
        }
      }
    } catch { /* projectsDir 不存在则跳过 */ }
    for (const s of this.reg.listSessions(['bridge-running'])) {
      this.reg.updateSession(s.sessionId, { state: 'idle' });
      if (s.rootMessageId) this.send('recover notice', this.feishu.replyText(s.rootMessageId, '⚠️ daemon 重启，上一轮已中断，可重发消息'));
      void this.tryDeliver(s.sessionId);
    }
    for (const s of this.reg.listSessions(['idle', 'local-active'])) {
      if (this.reg.queueLength(s.sessionId) > 0) void this.tryDeliver(s.sessionId);
    }
  }

  // ---- 会话注册（异步，带屏障） ----

  private registerSession(sessionId: string, transcriptPath: string, projectDir: string, pid?: number, sendCard = true): void {
    if (this.regInFlight.has(sessionId)) return; // 每会话注册互斥，防止并发重复发卡片
    const p = this.doRegister(sessionId, transcriptPath, projectDir, pid, sendCard)
      .catch(e => this.log(`register ${sessionId} failed: ${e}`));
    this.regInFlight.set(sessionId, p);
    this.registrations.add(p);
    void p.finally(() => { this.regInFlight.delete(sessionId); this.registrations.delete(p); });
  }

  private async doRegister(sessionId: string, transcriptPath: string, projectDir: string, pid?: number, sendCard = true): Promise<void> {
    const now = this.now();
    let row = this.reg.upsertSession({ sessionId, projectDir, transcriptPath, tier: this.cfg.defaultTier, now });
    const patch: Partial<SessionRow> = { lastActivityAt: now };
    if (pid != null) patch.pid = pid;
    const prevTitle = row.title;
    if (isBadTitle(prevTitle)) {
      // 占位标题允许重试；优先用 Claude 自动生成的会话摘要（与桌面 App 标题一致），退化到首条提问
      let title = PLACEHOLDER_TITLE;
      const summary = extractSummary(transcriptPath);
      if (summary) title = summary.slice(0, 60);
      else {
        try {
          const { turns } = readIncremental(transcriptPath, 0);
          const first = turns.find(t => t.type === 'user' && !isSyntheticText(t.text));
          if (first) title = first.text.slice(0, 60);
        } catch { /* 转录暂不可读 */ }
      }
      patch.title = title;
    }
    this.reg.updateSession(sessionId, patch);
    row = this.reg.getSession(sessionId)!;
    if (!row.rootMessageId) {
      // 分叉跟随：桌面端在双写后会把会话另存为新 id（完整拷贝历史），线程应跟随新分支而不是新建卡片
      const origin = this.findForkOrigin(sessionId, transcriptPath);
      if (origin) {
        this.log(`fork-follow: ${origin.sessionId.slice(0, 8)} -> ${sessionId.slice(0, 8)}`);
        this.reg.updateSession(origin.sessionId, { rootMessageId: null, threadId: null, state: 'archived' });
        this.reg.requeue(origin.sessionId, sessionId);
        let size = 0;
        try { size = fs.statSync(transcriptPath).size; } catch { /* 保持 0 */ }
        this.reg.updateSession(sessionId, {
          rootMessageId: origin.rootMessageId, threadId: origin.threadId,
          tier: origin.tier, readOffset: size, // 历史内容已在线程里，不重复推送
        });
        this.refreshRootCard(this.reg.getSession(sessionId)!);
        this.send('fork-follow notice', this.feishu.replyText(origin.rootMessageId!, '🔀 会话在本地分叉延续，线程已自动跟随新分支'));
        return;
      }
      if (sendCard && !isBadTitle(row.title)) {
        // 只给有真实用户消息的会话发卡片——空白会话（切换/新建 tab 产生）不打扰
        const { messageId } = await this.feishu.sendRootCard(this.cfg.ownerOpenId, this.buildRootCard(row));
        this.reg.updateSession(sessionId, { rootMessageId: messageId, threadId: messageId });
      }
    } else if (patch.title && patch.title !== PLACEHOLDER_TITLE && patch.title !== prevTitle) {
      this.refreshRootCard(row); // 占位标题补齐后刷新卡片
    }
  }

  // 在同一转录目录下找首行 uuid 相同且文件不大于新转录的已绑定会话（分叉源）
  private findForkOrigin(sessionId: string, transcriptPath: string): SessionRow | null {
    const key = firstLineKey(transcriptPath);
    if (!key) return null;
    let newSize = 0;
    try { newSize = fs.statSync(transcriptPath).size; } catch { return null; }
    const candidates = this.reg.listSessions()
      .filter(s => s.sessionId !== sessionId && s.rootMessageId
        && path.dirname(s.transcriptPath) === path.dirname(transcriptPath))
      .filter(s => {
        try { return fs.statSync(s.transcriptPath).size <= newSize && firstLineKey(s.transcriptPath) === key; }
        catch { return false; }
      });
    if (!candidates.length) return null;
    return candidates.sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
  }

  private settled(): Promise<void> {
    return Promise.all([...this.registrations]).then(() => {});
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
          if (ev.transcript_path) this.registerSession(ev.session_id, ev.transcript_path, path.dirname(ev.transcript_path), ev.ppid);
          return;
        }
        const patch: Partial<SessionRow> = { lastActivityAt: this.now() };
        if (ev.ppid != null) patch.pid = ev.ppid;
        try {
          const { turns, newOffset } = readIncremental(row.transcriptPath, row.readOffset);
          patch.readOffset = newOffset;
          const lastAssistant = [...turns].reverse().find(t => t.type === 'assistant');
          if (lastAssistant && row.tier !== 'quiet' && row.rootMessageId && row.state !== 'bridge-running') {
            // 把本轮的用户提问一并带上，线程里才有完整上下文
            const userTurns = turns.filter(t => t.type === 'user' && !isSyntheticText(t.text));
            const lastUser = userTurns[userTurns.length - 1];
            const parts = lastUser ? [`🧑 ${truncate(lastUser.text, 300)}`, '---', truncate(lastAssistant.text)] : [truncate(lastAssistant.text)];
            this.send('stop push', this.feishu.replyMd(row.rootMessageId, parts.join('\n\n')));
          }
        } catch { /* 转录读取失败不阻塞 */ }
        this.reg.updateSession(ev.session_id, patch);
        return;
      }
      case 'Notification': {
        if (!row?.rootMessageId || row.state === 'bridge-running') return;
        const suffix = ev.message ? `：${ev.message}` : '';
        this.send('notification push', this.feishu.replyText(row.rootMessageId, `⏳ 会话正在等待你的输入/授权，请回到电脑处理${suffix}`));
        return;
      }
      case 'SessionEnd': {
        if (!row) return;
        this.reg.updateSession(ev.session_id, { pid: null, lastActivityAt: this.now() });
        this.refreshRootCard(this.reg.getSession(ev.session_id)!);
        void this.tryDeliver(ev.session_id);
        return;
      }
    }
  }

  async handleIncomingMessage(m: IncomingMessage): Promise<void> {
    await this.settled();
    if (m.openId !== this.cfg.ownerOpenId) return;
    const key = m.rootId ?? m.threadId;
    if (!key) {
      this.send('no-thread hint', this.feishu.replyText(m.messageId, '请在某个会话的线程内回复（对会话根卡片点“回复”）'));
      return;
    }
    const row = this.reg.getByThread(key) ?? (m.threadId ? this.reg.getByThread(m.threadId) : undefined);
    if (!row) return;
    if (m.threadId && row.threadId !== m.threadId) this.reg.updateSession(row.sessionId, { threadId: m.threadId });
    const root = row.rootMessageId!;
    const cmd = parseIncoming(m.text);

    switch (cmd.kind) {
      case 'tier': {
        this.reg.updateSession(row.sessionId, { tier: cmd.tier });
        this.refreshRootCard(this.reg.getSession(row.sessionId)!);
        this.send('tier reply', this.feishu.replyText(root, `已切换档位：${cmd.tier}`));
        return;
      }
      case 'status': {
        const cur = this.reg.getSession(row.sessionId)!;
        const eff = cur.state === 'bridge-running' || cur.state === 'archived'
          ? cur.state : effectiveState(cur, this.now(), this.probes);
        this.send('status reply', this.feishu.replyText(root,
          `状态：${eff}\n档位：${cur.tier}\n队列：${this.reg.queueLength(cur.sessionId)} 条\n最近活动：${new Date(cur.lastActivityAt).toLocaleString()}`,
        ));
        return;
      }
      case 'stop': {
        const h = this.handles.get(row.sessionId);
        if (h) { h.stop(); this.send('stop reply', this.feishu.replyText(root, '🛑 已请求终止当前轮次')); }
        else this.send('stop reply', this.feishu.replyText(root, '当前没有飞书驱动的轮次'));
        return;
      }
      case 'now': {
        await this.tryDeliver(row.sessionId, true);
        return;
      }
      case 'text': {
        this.send(`addReaction(${m.messageId})`, this.feishu.addReaction(m.messageId, 'Get')); // 回执：了解
        if (!cmd.text.trim()) {
          // 纯图片/空内容：post 提取不到文字时不静默丢弃
          this.send('image-only hint', this.feishu.replyText(root, '🖼️ 只收到图片或空内容——图片暂不支持，请用文字描述（可以图文一起发，我会读文字部分）'));
          return;
        }
        this.reg.enqueue(row.sessionId, cmd.text, this.now());
        const decision = decideDelivery(this.reg.getSession(row.sessionId)!, this.now(), this.probes);
        if (decision === 'deliver' || (decision === 'queue-local-active' && !this.cfg.queueWhenActive)) {
          // 默认直投：本地活跃也立即续跑（回电脑先切换会话刷新）
          const started = await this.tryDeliver(row.sessionId, decision === 'queue-local-active');
          if (!started && this.reg.queueLength(row.sessionId) > 0) {
            // 并发已满或会话刚有活动：不能静默排队，用户会以为消息丢了
            this.send('queue notice', this.feishu.replyText(root, '⏳ 已排队（并发已满或会话刚有活动），空闲后自动投递；/now 可强制投递'));
          }
        }
        else if (decision === 'queue-local-active') this.send('queue notice', this.feishu.replyText(root, '🖥️ 会话正在电脑上活跃，已排队（发送 /now 强制投递）'));
        else if (decision === 'queue-busy') this.send('queue notice', this.feishu.replyText(root, '⏳ 会话忙碌中，已排队'));
        else this.send('queue notice', this.feishu.replyText(root, '⚪ 会话已归档，不再接收消息'));
        return;
      }
    }
  }

  async handleCardAction(a: CardAction): Promise<void> {
    await this.settled();
    if (a.openId !== this.cfg.ownerOpenId) return;
    const v = a.value ?? {};
    if (v.action === 'tier' && v.sessionId && v.tier) {
      this.reg.updateSession(v.sessionId, { tier: v.tier as SessionRow['tier'] });
      const row = this.reg.getSession(v.sessionId);
      if (row) this.refreshRootCard(row);
      return;
    }
    if (v.action === 'choice' && v.requestId && v.label) {
      // 点选选项：以带消息的 deny 把选择传回 agent（headless 下无法真正填充交互式问答）
      const applied = this.resolvePermission(v.requestId, {
        behavior: 'deny',
        message: `用户已在飞书上选择：「${v.label}」。请按该选择继续执行，不要重复询问。`,
      });
      if (applied) this.send('choice card update', this.feishu.updateCard(a.messageId, resolvedCard({ title: `✅ 已选择：${v.label}`, ok: true })));
      else this.expireStaleCard(v.requestId, a.messageId);
      return;
    }
    if (v.action === 'permission' && v.requestId) {
      let applied = false; let title = '';
      if (v.decision === 'allow') {
        applied = this.resolvePermission(v.requestId, { behavior: 'allow' });
        title = '✅ 已允许';
      } else if (v.decision === 'deny-explain') {
        applied = this.resolvePermission(v.requestId, { behavior: 'deny', message: '用户拒绝，请等待其在线程中的补充说明后再继续' });
        title = '✏️ 已拒绝（可在线程补充说明）';
      } else {
        applied = this.resolvePermission(v.requestId, { behavior: 'deny', message: '用户拒绝' });
        title = '⛔ 已拒绝';
      }
      if (applied) this.send('permission card update', this.feishu.updateCard(a.messageId, resolvedCard({ title, ok: v.decision === 'allow' })));
      else this.expireStaleCard(v.requestId, a.messageId);
    }
  }

  // 点击落空的卡片：本次生命周期内的说明已处理过（重复点击/已超时），卡片已是终态；
  // 前缀对不上则是 daemon 重启前遗留的卡片，刷成失效终态，避免用户以为点了没反应
  private expireStaleCard(requestId: string, messageId: string): void {
    if (requestId.startsWith(`r${this.bootId}_`)) return;
    this.send('stale card update', this.feishu.updateCard(messageId, resolvedCard({ title: '⚠️ 该请求已失效（daemon 已重启），请让 agent 重新发起', ok: false })));
  }

  handleTranscriptChange(p: { sessionId: string; transcriptPath: string }): void {
    const row = this.reg.getSession(p.sessionId);
    if (!row) return;
    if ((!row.rootMessageId || isBadTitle(row.title)) && row.state !== 'archived') {
      // 懒发卡片 / 补占位标题：第一次真实活动时处理
      this.registerSession(p.sessionId, row.transcriptPath, row.projectDir);
    }
    const wasIdle = row.state !== 'bridge-running' && row.state !== 'archived'
      && effectiveState(row, this.now(), this.probes) === 'idle';
    this.reg.updateSession(p.sessionId, { lastActivityAt: this.now() });
    if (row.state === 'bridge-running') return;
    if (wasIdle) this.refreshRootCard(this.reg.getSession(p.sessionId)!);
  }

  async handlePermissionRequest(req: { sessionId: string; toolName: string; input: unknown }): Promise<PermissionDecision> {
    await this.settled();
    const row = this.reg.getSession(req.sessionId);
    if (!row?.rootMessageId) return { behavior: 'deny', message: 'unknown session' };
    const requestId = `r${this.bootId}_${++this.permSeq}`;
    this.handles.get(req.sessionId)?.pauseTimeout();
    this.log(`permission ${req.sessionId.slice(0, 8)}: ${req.toolName} -> ${requestId}`);

    // AskUserQuestion：选项渲染成按钮卡片，点选即回答；其余走通用审批卡片
    const q = req.toolName === 'AskUserQuestion' ? (req.input as any)?.questions?.[0] : null;
    const card = q?.question && Array.isArray(q.options) && q.options.length
      ? choiceCard({
          requestId, sessionId: req.sessionId, question: q.question,
          options: q.options.map((o: any) => ({ label: String(o.label), description: o.description ? String(o.description) : undefined })),
        })
      : decisionCard({
          requestId, toolName: req.toolName, sessionId: req.sessionId,
          inputPreview: typeof req.input === 'string' ? req.input : JSON.stringify(req.input ?? {}, null, 0),
        });
    return new Promise<PermissionDecision>(resolve => {
      const timer = setTimeout(() => {
        const cardId = this.pendingPerms.get(requestId)?.cardMessageId;
        if (this.resolvePermission(requestId, { behavior: 'deny', message: '审批超时（30 分钟）' }) && cardId) {
          this.send('timeout card update', this.feishu.updateCard(cardId, resolvedCard({ title: '⌛ 审批超时（30 分钟），已拒绝', ok: false })));
        }
      }, PERMISSION_TIMEOUT_MS);
      timer.unref?.();
      this.pendingPerms.set(requestId, { resolve, sessionId: req.sessionId, timer });
      this.send('permission card', this.feishu.replyCard(row.rootMessageId!, card)
        .then(({ messageId }) => { const p = this.pendingPerms.get(requestId); if (p) p.cardMessageId = messageId; }));
    });
  }

  resolvePermission(requestId: string, d: PermissionDecision): boolean {
    const pending = this.pendingPerms.get(requestId);
    if (!pending) return false; // 幂等：重复点击/超时后点击均忽略
    clearTimeout(pending.timer);
    this.pendingPerms.delete(requestId);
    this.handles.get(pending.sessionId)?.resumeTimeout();
    pending.resolve(d);
    return true;
  }

  // ---- 投递 ----

  // 返回是否真正启动了一轮投递（false 表示消息仍留在队列里）
  async tryDeliver(sessionId: string, force = false): Promise<boolean> {
    const row = this.reg.getSession(sessionId);
    if (!row || row.state === 'archived') return false;
    if (this.handles.has(sessionId)) return false;
    if (this.handles.size >= this.cfg.maxConcurrent) return false;
    if (!force && !finalCheck(row, this.now(), this.probes)) return false;
    const prompt = this.reg.dequeueAllMerged(sessionId);
    if (!prompt) return false;
    this.log(`deliver ${sessionId.slice(0, 8)}: force=${force} prompt="${prompt.slice(0, 60)}"`);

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
    this.refreshRootCard(this.reg.getSession(sessionId)!);
    const root = row.rootMessageId!;
    const tier = () => this.reg.getSession(sessionId)?.tier ?? 'normal';
    let lastStreamed = ''; // 已流式推送的最后一段正文，避免 result 重复推同样内容

    const handle = this.runFn(
      { sessionId, projectDir },
      prompt,
      {
        onAssistantText: t => {
          if (tier() !== 'quiet') {
            lastStreamed = t;
            this.send('stream push', this.feishu.replyMd(root, truncate(t)));
          }
        },
        onToolActivity: d => {
          if (tier() === 'verbose') this.send('tool activity push', this.feishu.replyText(root, `🔧 ${d}`));
        },
        onResult: r => {
          this.log(`result ${sessionId.slice(0, 8)}: ok=${r.ok} len=${r.text.length}`);
          if (r.ok && r.text && r.text === lastStreamed) return; // 正文刚推过，不重复
          const text = r.text || (r.ok ? '完成（无文字输出）' : '执行失败且无输出，常见原因：会话无法从项目目录恢复');
          this.send('result push', this.feishu.replyMd(root, truncate(`${r.ok ? '✅' : '⚠️'} ${text}`)));
        },
        onError: e => {
          this.log(`error ${sessionId.slice(0, 8)}: ${e.slice(0, 300)}`);
          const [summary, ...rest] = e.split('\n');
          this.send('error card', this.feishu.replyCard(root, errorCard({ summary, stderrTail: rest.join('\n') })));
        },
      },
      { claudeBin: this.cfg.claudeBin, bridgePort: this.cfg.port, mcpEntry: this.mcpEntry, permissionMode: this.cfg.permissionMode },
    );
    this.handles.set(sessionId, handle);
    void handle.done.then(() => {
      this.handles.delete(sessionId);
      const cur = this.reg.getSession(sessionId);
      if (cur && cur.state === 'bridge-running') {
        // 飞书驱动的轮次写过转录，消费掉偏移避免 Stop 逻辑重复推送
        let readOffset = cur.readOffset;
        try { readOffset = readIncremental(cur.transcriptPath, cur.readOffset).newOffset; } catch {}
        this.reg.updateSession(sessionId, { state: 'idle', lastActivityAt: this.now(), readOffset });
        this.refreshRootCard(this.reg.getSession(sessionId)!);
      }
      void this.tryDeliver(sessionId);
      this.drainQueued(); // 并发释放了，补投其他会话积压的消息
    });
    return true;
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
    for (const s of this.reg.listSessions(['local-active', 'idle'])) {
      if (this.now() - s.lastActivityAt > ARCHIVE_AFTER_MS) {
        this.reg.updateSession(s.sessionId, { state: 'archived' });
        this.refreshRootCard(this.reg.getSession(s.sessionId)!);
      }
    }
  }

  // ---- 内部 ----

  // 尽力而为的飞书发送统一走这里：失败记日志，不静默吞掉
  private send(label: string, p: Promise<unknown>): void {
    void p.catch(e => this.log(`${label} failed: ${(e as Error)?.message ?? e}`));
  }

  private buildRootCard(row: SessionRow): object {
    const state = row.state === 'bridge-running' || row.state === 'archived'
      ? row.state : effectiveState(row, this.now(), this.probes);
    const base = path.basename(row.projectDir);
    const projectName = base.includes('-') ? base.split('-').filter(Boolean).pop()! : base;
    return rootCard({
      title: row.title ?? '新会话', projectName, state, tier: row.tier, sessionId: row.sessionId,
    });
  }

  private refreshRootCard(row: SessionRow): void {
    if (!row.rootMessageId) return;
    this.send('root card refresh', this.feishu.updateCard(row.rootMessageId, this.buildRootCard(row)));
  }
}
