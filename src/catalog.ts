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
const DESK_INDEX_TTL_MS = 30_000;   // 桌面会话标题索引、置顶列表、归档列表的缓存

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
  private pinnedCache?: { at: number; ids: string[] };
  private archivedCache?: { at: number; ids: Set<string> };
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

  // 置顶会话，短时间缓存：每次都要重读全部桌面会话文件，而手机网页在有轮次运行时一两秒就刷新一次列表。
  // 飞书的「置顶会话」是用户点一次读一次，不走这里
  pinnedIds(): string[] {
    if (!this.pinnedCache || this.d.now() - this.pinnedCache.at > DESK_INDEX_TTL_MS) {
      this.pinnedCache = { at: this.d.now(), ids: this.d.desktop.pinnedSessionIds() };
    }
    return this.pinnedCache.ids;
  }

  // 在桌面 App 里归档了的会话，同样短时间缓存
  private archivedIds(): Set<string> {
    if (!this.archivedCache || this.d.now() - this.archivedCache.at > DESK_INDEX_TTL_MS) {
      this.archivedCache = { at: this.d.now(), ids: this.d.desktop.archivedSessionIds() };
    }
    return this.archivedCache.ids;
  }

  // 「最近」里列哪些，飞书和手机网页共用：去掉归档了的（桌面 App 里归档的，和在 bridge 里归档的），取最近改过的 RECENT_MAX 个，
  // 再去掉没有任何真实对话的空白会话（新建 / 切换 tab 产生），按最后一次对话时间排序。
  // 归档了的只是不列在这里：正在跑或等处理的照样显示在各自的分组里，知道 id 也照样能打开
  recent(files: TranscriptFile[] = this.scan()): TranscriptFile[] {
    const archived = this.archivedIds();
    const hidden = this.d.reg.hiddenIds(); // bridge 自己的归档直接读库，不缓存：点了马上生效
    return files.filter(f => !archived.has(f.sessionId) && !hidden.has(f.sessionId)).slice(0, RECENT_MAX)
      .filter(f => this.titleOf(f) != null)
      .sort((a, b) => this.lastTalkAt(b) - this.lastTalkAt(a));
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
