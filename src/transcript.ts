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
    if (j.isMeta) continue; // 注入的合成消息不算对话轮次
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
