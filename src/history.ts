// 手机网页的聊天内容：把转录解析成条目，按字节游标翻页。
// 转录是唯一来源，电脑、飞书、网页驱动的轮次因此显示一致。
import fs from 'node:fs';
import { isSyntheticText } from './catalog.js';
import { describeTool } from './progress.js';

export type HistoryItem =
  | { kind: 'user'; text: string; at: number | null }
  | { kind: 'assistant'; text: string; at: number | null; images?: string[] } // images：回复里提到的本机图片（由 daemon 补上）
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
      if (j.isCompactSummary) continue; // 压缩上下文时自动写入的总结，不是用户说的话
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
