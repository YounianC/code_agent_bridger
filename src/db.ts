import Database from 'better-sqlite3';
import type { SessionRow, SessionState } from './types.js';

const toRow = (r: any): SessionRow => ({
  sessionId: r.session_id, projectDir: r.project_dir, transcriptPath: r.transcript_path,
  state: r.state as SessionState, lastActivityAt: r.last_activity_at, pid: r.pid,
  readOffset: r.read_offset, title: r.title,
});

const COLS: Record<keyof SessionRow, string> = {
  sessionId: 'session_id', projectDir: 'project_dir', transcriptPath: 'transcript_path',
  state: 'state',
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
        state TEXT NOT NULL DEFAULT 'local-active', last_activity_at INTEGER NOT NULL,
        pid INTEGER, read_offset INTEGER NOT NULL DEFAULT 0, title TEXT);
      CREATE TABLE IF NOT EXISTS queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        text TEXT NOT NULL, created_at INTEGER NOT NULL);
      -- 老库里还留着 root_message_id / thread_id / tier 列（线程模式与推送档位已移除），代码不再读写
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);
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

  close(): void { this.db.close(); }
}
