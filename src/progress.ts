// 进度卡片：飞书驱动的轮次里，把工具调用实时刷新到一张卡片上，
// 免得模型一路调工具不说话时飞书那边长时间没动静。
// 一段正文推出去后当前卡片收尾，之后再调工具开新卡片，保证卡片与正文按时间先后排列。
import path from 'node:path';
import type { FeishuPort } from './feishu/port.js';

const MAX_SHOWN = 12;

const oneLine = (s: string, max = 60) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : t.slice(0, max - 1) + '…';
};
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** 工具调用的一行描述，如「💻 跑测试」「📖 daemon.ts」 */
export function describeTool(name: string, input: Record<string, unknown>): string {
  const file = str(input.file_path) || str(input.notebook_path);
  const pick = (icon: string, detail: string) => (detail ? `${icon} ${name}：${oneLine(detail)}` : `${icon} ${name}`);
  switch (name) {
    case 'Bash': return pick('💻', str(input.description) || str(input.command));
    case 'Read': return pick('📖', file && path.basename(file));
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit': return pick('✏️', file && path.basename(file));
    case 'Grep': case 'Glob': return pick('🔍', str(input.pattern));
    case 'WebFetch': return pick('🌐', str(input.url));
    case 'WebSearch': return pick('🌐', str(input.query));
    case 'Skill': return pick('🧩', str(input.skill));
    case 'Agent': case 'Task': return pick('🤖', str(input.description));
    case 'ToolSearch': return pick('🔎', str(input.query));
    case 'TodoWrite': return '📝 更新待办';
    case 'AskUserQuestion': return '❓ 向你提问';
  }
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m) return `🔌 ${m[1]} · ${oneLine(m[2], 50)}`;
  return `🔧 ${name}`;
}

export function progressCard(p: { label: string; steps: string[]; state: 'running' | 'done' | 'failed'; elapsedSec: number }): object {
  const n = p.steps.length;
  const title = p.state === 'running' ? `⏳ 进行中 · ${n} 步`
    : p.state === 'done' ? `🔧 执行了 ${n} 步 · ${p.elapsedSec}s` : `⚠️ 已中断 · ${n} 步`;
  const shown = p.steps.slice(-MAX_SHOWN);
  const lines = shown.map(s => `- ${s.replace(/`/g, "'")}`);
  if (n > shown.length) lines.unshift(`<font color='grey'>…前面还有 ${n - shown.length} 步</font>`);
  return {
    config: { update_multi: true, wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: title }, template: p.state === 'running' ? 'blue' : p.state === 'done' ? 'grey' : 'orange' },
    elements: [{ tag: 'markdown', content: `<font color='grey'>${p.label}</font>\n${lines.join('\n')}` }],
  };
}

export class ProgressCard {
  private steps: string[] = [];
  private msgId: Promise<string | null> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private startedAt = 0;
  private lastSent = 0;
  private closed = false;

  constructor(
    private feishu: FeishuPort, private openId: string, private label: string,
    private log: (s: string) => void,
    private opts: { throttleMs?: number; now?: () => number } = {},
  ) {}

  private now() { return (this.opts.now ?? Date.now)(); }
  private card(state: 'running' | 'done' | 'failed') {
    return progressCard({ label: this.label, steps: this.steps, state, elapsedSec: Math.round((this.now() - this.startedAt) / 1000) });
  }

  add(step: string): void {
    if (this.closed) return;
    this.steps.push(step);
    if (!this.msgId) {
      this.startedAt = this.lastSent = this.now();
      this.msgId = this.feishu.sendCard(this.openId, this.card('running'))
        .then(r => r.messageId)
        .catch(e => { this.log(`progress card failed: ${(e as Error)?.message ?? e}`); return null; });
      return;
    }
    if (this.timer) return; // 已排了刷新，到点会带上新步骤
    const wait = Math.max(0, (this.opts.throttleMs ?? 1500) - (this.now() - this.lastSent));
    this.timer = setTimeout(() => { this.timer = null; this.flush('running'); }, wait);
    this.timer.unref?.();
  }

  /** 收尾：没开过卡片则什么都不做 */
  finish(ok: boolean): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.msgId) this.flush(ok ? 'done' : 'failed');
  }

  private flush(state: 'running' | 'done' | 'failed'): void {
    this.lastSent = this.now();
    const card = this.card(state);
    const msgId = this.msgId!;
    // 串行更新，保证收尾那次不会被更早的刷新覆盖
    this.chain = this.chain.then(async () => {
      const id = await msgId;
      if (!id) return;
      try { await this.feishu.updateCard(id, card); }
      catch (e) { this.log(`progress update failed: ${(e as Error)?.message ?? e}`); }
    });
  }
}
