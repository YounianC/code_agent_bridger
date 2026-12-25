// 桌面 App 会话协调：飞书续跑前停掉该会话在桌面上的常驻进程，避免桌面带着旧历史分叉。
//
// 依据（2026-12 实测）：
// - 桌面 App 每个打开过的会话常驻一个 `claude --input-format stream-json` 进程，历史在内存里；
//   headless `claude -p --resume` 只写转录，桌面之后再说话会从旧叶子分叉。
// - 每个 claude 进程会写 ~/.claude/sessions/<pid>.json（sessionId / status / entrypoint），
//   这是唯一可靠的「会话 → 进程」映射：新建会话的桌面进程参数里没有 --resume=<id>。
// - 停掉空闲的桌面进程后，桌面再发消息会重新拉起并从转录加载完整历史；
//   界面缓存在桌面按 Ctrl+R 刷新即可。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DESKTOP_ENTRYPOINT = 'claude-desktop';

export interface ClaudeProc {
  pid: number;
  sessionId: string;
  status?: string;      // idle / busy …
  entrypoint?: string;  // claude-desktop / cli / sdk-cli …
}

export interface DesktopOps {
  /** 该会话当前存活的 claude 进程（不含已退出的残留登记） */
  findProcs(sessionId: string): ClaudeProc[];
  /** 所有存活的 claude 进程（一次扫描；列表页批量判断状态用） */
  allProcs(): ClaudeProc[];
  /** 发 SIGTERM；返回是否发出 */
  kill(pid: number): boolean;
  isAlive(pid: number): boolean;
  /** 桌面 App 里该会话的标题；不是桌面会话返回 null */
  desktopTitle(sessionId: string): string | null;
  /** 全部桌面会话：cliSessionId → 标题（批量查标题用，避免逐个扫目录） */
  desktopIndex(): Map<string, string>;
  /** 桌面侧边栏置顶（加了星标）会话的 cliSessionId，按侧边栏顺序 */
  pinnedSessionIds(): string[];
  /** 在桌面 App 里归档了的会话的 cliSessionId（「最近」列表不列它们） */
  archivedSessionIds(): Set<string>;
  /** 转录里最近一条真实用户输入的 entrypoint */
  lastUserEntrypoint(transcriptPath: string): string | null;
}

export type PrepareResult =
  | { kind: 'clear' }                    // 没有存活进程，可直接续跑
  | { kind: 'killed'; pids: number[] }   // 停掉了空闲的桌面进程
  | { kind: 'desktop-busy' }             // 桌面上正在跑，不能动
  | { kind: 'terminal' };                // 终端交互会话开着，交给原有逻辑判断

export function classify(procs: ClaudeProc[]): PrepareResult | { kind: 'kill'; pids: number[] } {
  if (!procs.length) return { kind: 'clear' };
  if (procs.some(p => p.entrypoint !== DESKTOP_ENTRYPOINT)) return { kind: 'terminal' };
  if (procs.some(p => p.status !== 'idle')) return { kind: 'desktop-busy' };
  return { kind: 'kill', pids: procs.map(p => p.pid) };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** 续跑前调用：空闲的桌面进程会被停掉并等待退出（最多 waitMs） */
export async function prepareForHeadless(sessionId: string, ops: DesktopOps, waitMs = 3000): Promise<PrepareResult> {
  const c = classify(ops.findProcs(sessionId));
  if (c.kind !== 'kill') return c;
  const pids = c.pids.filter(pid => ops.kill(pid));
  const deadline = Date.now() + waitMs;
  while (pids.some(pid => ops.isAlive(pid)) && Date.now() < deadline) await sleep(100);
  return { kind: 'killed', pids };
}

/** 续跑期间调用：桌面若把进程又拉起来（且空闲），再停掉，防止它加载到写了一半的历史 */
export function suppressRespawn(sessionId: string, ops: DesktopOps): number[] {
  const c = classify(ops.findProcs(sessionId));
  if (c.kind !== 'kill') return [];
  return c.pids.filter(pid => ops.kill(pid));
}

// ---- 真实实现 ----

export function realDesktopOps(opts: { sessionsDir?: string; desktopSessionsDir?: string; desktopConfig?: string } = {}): DesktopOps {
  const sessionsDir = opts.sessionsDir ?? path.join(os.homedir(), '.claude', 'sessions');
  const appDir = path.join(os.homedir(), 'Library', 'Application Support', 'Claude');
  const desktopDir = opts.desktopSessionsDir ?? path.join(appDir, 'claude-code-sessions');
  const desktopConfig = opts.desktopConfig ?? path.join(appDir, 'claude_desktop_config.json');

  // 桌面会话记录：<账号>/<组织>/local_<id>.json，含 cliSessionId / title / isArchived / isStarred
  type DeskRec = { localId: string; cliSessionId: string; title: string; starred: boolean; archived: boolean };
  const readAllDesk = (): DeskRec[] => {
    const out: DeskRec[] = [];
    const ls = (p: string) => { try { return fs.readdirSync(p); } catch { return []; } };
    for (const a of ls(desktopDir)) for (const o of ls(path.join(desktopDir, a))) {
      for (const f of ls(path.join(desktopDir, a, o))) {
        if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
        try {
          const j = JSON.parse(fs.readFileSync(path.join(desktopDir, a, o, f), 'utf8'));
          if (j?.cliSessionId) {
            out.push({
              localId: f.slice(0, -5), cliSessionId: String(j.cliSessionId), title: String(j.title || '桌面会话'),
              starred: j.isStarred === true, archived: !!j.isArchived,
            });
          }
        } catch { /* 跳过 */ }
      }
    }
    return out;
  };

  // 归档了的不算桌面会话：标题、置顶都不看它
  const readDesk = (): DeskRec[] => readAllDesk().filter(r => !r.archived);

  const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // 防 PID 复用误杀：登记文件可能是残留，确认该 PID 当前确实是 claude 进程
  const isClaude = (pid: number) => {
    try {
      // comm 是可执行文件路径（可能含空格，如 Application Support），按整行取 basename
      const comm = execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 }).trim();
      return path.basename(comm) === 'claude';
    } catch { return false; }
  };

  // 读 ~/.claude/sessions 下的进程登记；only 给了就只看那个会话
  const readProcs = (only?: string): ClaudeProc[] => {
    let files: string[] = [];
    try { files = fs.readdirSync(sessionsDir).filter(f => /^\d+\.json$/.test(f)); } catch { return []; }
    const out: ClaudeProc[] = [];
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
        if (typeof j?.sessionId !== 'string' || (only !== undefined && j.sessionId !== only)) continue;
        const pid = Number(j.pid ?? f.slice(0, -5));
        if (!Number.isInteger(pid) || !isAlive(pid)) continue;
        out.push({ pid, sessionId: j.sessionId, status: j.status, entrypoint: j.entrypoint });
      } catch { /* 写入中/损坏的登记跳过 */ }
    }
    return out;
  };

  return {
    isAlive,
    findProcs: sessionId => readProcs(sessionId),
    allProcs: () => readProcs(),
    kill(pid) {
      if (!isClaude(pid)) return false;
      try { process.kill(pid, 'SIGTERM'); return true; } catch { return false; }
    },
    desktopTitle(sessionId) {
      return readDesk().find(r => r.cliSessionId === sessionId)?.title ?? null;
    },
    desktopIndex() {
      return new Map(readDesk().map(r => [r.cliSessionId, r.title]));
    },
    // 是否置顶看会话记录上的星标。配置里的 pinnedOrder 只是侧边栏的先后顺序：
    // 取消置顶后条目还留在里面，照它列出来会比桌面上多
    pinnedSessionIds() {
      let order: unknown[] = [];
      try {
        const cfg = JSON.parse(fs.readFileSync(desktopConfig, 'utf8'));
        const o = cfg?.preferences?.epitaxyPrefs?.['dframe-local-slice']?.pinnedOrder;
        if (Array.isArray(o)) order = o;
      } catch { /* 读不到顺序：星标的照样算，排在一起 */ }
      const rank = new Map(order.map((e, i) => [String(e).split(':').pop()!, i])); // "code:local_xxx" -> local_xxx
      const at = (r: DeskRec) => rank.get(r.localId) ?? Infinity; // 不在顺序里的排最后
      return readDesk().filter(r => r.starred).sort((a, b) => at(a) - at(b)).map(r => r.cliSessionId);
    },
    // 同一个会话有多条记录时，只要还有一条没归档，桌面上就还看得到它，不算已归档
    archivedSessionIds() {
      const all = readAllDesk();
      const live = new Set(all.filter(r => !r.archived).map(r => r.cliSessionId));
      return new Set(all.filter(r => r.archived && !live.has(r.cliSessionId)).map(r => r.cliSessionId));
    },
    lastUserEntrypoint(transcriptPath) {
      return lastUserEntrypoint(transcriptPath);
    },
  };
}

export function lastUserEntrypoint(transcriptPath: string, chunk = 1 << 20): string | null {
  let data: Buffer;
  try {
    const size = fs.statSync(transcriptPath).size;
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const len = Math.min(size, chunk);
      data = Buffer.alloc(len);
      fs.readSync(fd, data, 0, len, size - len);
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  const lines = data.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let d: any;
    try { d = JSON.parse(lines[i]); } catch { continue; }
    if (d?.type !== 'user' || d.isMeta) continue;
    const c = d.message?.content;
    if (Array.isArray(c) && c.length && c.every((x: any) => x?.type === 'tool_result')) continue;
    return typeof d.entrypoint === 'string' ? d.entrypoint : null;
  }
  return null;
}

export const noopDesktopOps: DesktopOps = {
  allProcs: () => [],
  findProcs: () => [], kill: () => false, isAlive: () => false,
  desktopTitle: () => null, lastUserEntrypoint: () => null,
  desktopIndex: () => new Map(), pinnedSessionIds: () => [], archivedSessionIds: () => new Set(),
};
