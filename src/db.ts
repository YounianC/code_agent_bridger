import Database from 'better-sqlite3';
import type { MessageOrigin, SessionRow, SessionState, WebDeviceRow } from './types.js';

const toRow = (r: any): SessionRow => ({
  sessionId: r.session_id, projectDir: r.project_dir, transcriptPath: r.transcript_path,
  state: r.state as SessionState, lastActivityAt: r.last_activity_at, pid: r.pid,
  readOffset: r.read_offset, title: r.title, topicRoot: r.topic_root ?? null,
});

const COLS: Record<keyof SessionRow, string> = {
  sessionId: 'session_id', projectDir: 'project_dir', transcriptPath: 'transcript_path',
  state: 'state',
  lastActivityAt: 'last_activity_at', pid: 'pid', readOffset: 'read_offset', title: 'title',
  topicRoot: 'topic_root',
};

export class Registry {
  private db: Database.Database;
  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY, project_dir TEXT NOT NULL, transcript_path TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'local-active', last_activity_at INTEGER NOT NULL,
        pid INTEGER, read_offset INTEGER NOT NULL DEFAULT 0, title TEXT);
      CREATE TABLE IF NOT EXISTS queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        text TEXT NOT NULL, created_at INTEGER NOT NULL);
      -- 老库里还留着 root_message_id / thread_id / tier 列（线程模式与推送档位已移除），代码不再读写
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
    // 话题模式（手动开话题）：老库补列。不复用老的 root_message_id，免得旧线程被自动复活
    const cols = (this.db.prepare('PRAGMA table_info(sessions)').all() as any[]).map(c => c.name);
    if (!cols.includes('topic_root')) this.db.exec('ALTER TABLE sessions ADD COLUMN topic_root TEXT');
    // 一个会话的所有话题根（话题置底会开新话题，旧话题里回复仍发给它）；sessions.topic_root 是最新那个，输出发到那里
    this.db.exec('CREATE TABLE IF NOT EXISTS topic_roots (root_id TEXT PRIMARY KEY, session_id TEXT NOT NULL)');
    // 消息来源：网页发起的轮次不往飞书推正文。老库补列，老数据按飞书算
    const qcols = (this.db.prepare('PRAGMA table_info(queue)').all() as any[]).map(c => c.name);
    if (!qcols.includes('origin')) this.db.exec("ALTER TABLE queue ADD COLUMN origin TEXT NOT NULL DEFAULT 'feishu'");
    // 在 bridge 里归档（不列在「最近」里）的时间。和 state 的 archived 不是一回事：那个管收不收消息，这个只管列不列
    if (!cols.includes('hidden_at')) this.db.exec('ALTER TABLE sessions ADD COLUMN hidden_at INTEGER');
    // 手机网页的已登录设备：只存 Cookie 的哈希
    this.db.exec(`CREATE TABLE IF NOT EXISTS web_devices (
      token_hash TEXT PRIMARY KEY, user_agent TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL)`);
  }

  getSessionByTopic(rootId: string): SessionRow | undefined {
    const r = this.db.prepare(`SELECT s.* FROM sessions s WHERE s.topic_root IS NOT NULL AND (s.topic_root = ?
      OR s.session_id = (SELECT session_id FROM topic_roots WHERE root_id = ?))`).get(rootId, rootId);
    return r ? toRow(r) : undefined;
  }

  /** 设置会话的最新话题根（null 表示关闭话题，旧话题根一并失效） */
  setTopic(sessionId: string, rootId: string | null): void {
    if (rootId == null) {
      this.db.prepare('DELETE FROM topic_roots WHERE session_id = ?').run(sessionId);
    } else {
      this.db.prepare('INSERT OR REPLACE INTO topic_roots (root_id, session_id) VALUES (?, ?)').run(rootId, sessionId);
    }
    this.updateSession(sessionId, { topicRoot: rootId });
  }

  /** 分叉跟随：话题整体转给新会话 */
  moveTopic(from: string, to: string): void {
    const root = this.getSession(from)?.topicRoot ?? null;
    this.db.prepare('UPDATE topic_roots SET session_id = ? WHERE session_id = ?').run(to, from);
    this.updateSession(from, { topicRoot: null });
    this.updateSession(to, { topicRoot: root });
  }

  topicSessionIds(): string[] {
    return (this.db.prepare('SELECT session_id FROM sessions WHERE topic_root IS NOT NULL').all() as any[]).map(r => r.session_id);
  }

  // 全局键值（如单聊里的「当前会话」），重启后保留
  getMeta(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as any;
    return r?.value ?? null;
  }

  setMeta(key: string, value: string | null): void {
    if (value == null) this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  upsertSession(p: { sessionId: string; projectDir: string; transcriptPath: string; now: number }): SessionRow {
    const existing = this.getSession(p.sessionId);
    if (existing) return existing;
    this.db.prepare(`INSERT INTO sessions (session_id, project_dir, transcript_path, last_activity_at)
      VALUES (?, ?, ?, ?)`).run(p.sessionId, p.projectDir, p.transcriptPath, p.now);
    return this.getSession(p.sessionId)!;
  }

  getSession(id: string): SessionRow | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id);
    return r ? toRow(r) : undefined;
  }

  updateSession(id: string, patch: Partial<SessionRow>): void {
    const keys = Object.keys(patch) as (keyof SessionRow)[];
    if (!keys.length) return;
    const sets = keys.map(k => `${COLS[k]} = ?`).join(', ');
    this.db.prepare(`UPDATE sessions SET ${sets} WHERE session_id = ?`)
      .run(...keys.map(k => patch[k] as any), id);
  }

  /** 在 bridge 里归档 / 恢复一个会话（at 为 null 是恢复） */
  setHidden(id: string, at: number | null): void {
    this.db.prepare('UPDATE sessions SET hidden_at = ? WHERE session_id = ?').run(at, id);
  }

  hiddenIds(): Set<string> {
    return new Set((this.db.prepare('SELECT session_id FROM sessions WHERE hidden_at IS NOT NULL').all() as any[]).map(r => r.session_id));
  }

  listSessions(states?: SessionState[]): SessionRow[] {
    const rows = states?.length
      ? this.db.prepare(`SELECT * FROM sessions WHERE state IN (${states.map(() => '?').join(',')})`).all(...states)
      : this.db.prepare('SELECT * FROM sessions').all();
    return rows.map(toRow);
  }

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

  dequeueAllMerged(id: string): string | null {
    const rows = this.db.prepare('SELECT * FROM queue WHERE session_id = ? ORDER BY id').all(id) as any[];
    if (!rows.length) return null;
    this.db.prepare('DELETE FROM queue WHERE session_id = ?').run(id);
    return rows.map(r => r.text).join('\n\n');
  }

  requeue(fromSessionId: string, toSessionId: string): void {
    this.db.prepare('UPDATE queue SET session_id = ? WHERE session_id = ?').run(toSessionId, fromSessionId);
  }

  // 有积压消息的会话，按最早入队顺序（补投时先到先服务）
  queuedSessionIds(): string[] {
    const rows = this.db.prepare('SELECT session_id FROM queue GROUP BY session_id ORDER BY MIN(id)').all() as any[];
    return rows.map(r => r.session_id);
  }

  queueLength(id: string): number {
    return (this.db.prepare('SELECT COUNT(*) c FROM queue WHERE session_id = ?').get(id) as any).c;
  }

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

  close(): void { this.db.close(); }
}
