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

function headLines(filePath: string): string[] {
  const size = fs.statSync(filePath).size;
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(Math.min(size, 65536));
  fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  return buf.toString('utf8').split('\n');
}

// Claude 自动生成的会话摘要（summary 行），比首条提问更适合做标题
export function extractSummary(filePath: string): string | null {
  try {
    let last: string | null = null;
    for (const line of headLines(filePath)) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (j.type === 'summary' && typeof j.summary === 'string' && j.summary) last = j.summary;
      } catch { /* 半行或坏行 */ }
    }
    return last;
  } catch { return null; }
}

// 转录首行的消息 uuid：分叉出的转录完整拷贝原历史，首行 uuid 相同即可判定同源
export function firstLineKey(filePath: string): string | null {
  try {
    for (const line of headLines(filePath)) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        return (typeof j.uuid === 'string' && j.uuid) || (typeof j.leafUuid === 'string' && j.leafUuid) || null;
      } catch { return null; }
    }
  } catch { /* 文件不可读 */ }
  return null;
}

// 转录每行都带真实 cwd 字段；watcher 注册的会话拿不到 hook 的 cwd，从这里补
export function extractCwd(filePath: string): string | null {
  try {
    for (const line of headLines(filePath)) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (typeof j.cwd === 'string' && j.cwd) return j.cwd;
      } catch { /* 半行或坏行 */ }
    }
  } catch { /* 文件不可读 */ }
  return null;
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

// 首条真实用户提问（标题兜底用），只读文件头
export function extractFirstUserText(filePath: string, isSynthetic: (t: string) => boolean): string | null {
  try {
    const { turns } = parseLines(headLines(filePath).slice(0, -1).join('\n'));
    return turns.find(t => t.type === 'user' && !isSynthetic(t.text))?.text ?? null;
  } catch { return null; }
}

// 读文件尾部的对话轮次（切换会话时给个最近上下文快照），不整文件读
export function readTailTurns(filePath: string, bytes = 262_144): TranscriptTurn[] {
  try {
    const size = fs.statSync(filePath).size;
    const len = Math.min(size, bytes);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(len);
    try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1); // 丢掉被截断的首行
    return parseLines(text).turns;
  } catch { return []; }
}

// 最后一条真实对话（用户/助手消息，不含注入的合成消息）的时间：文件修改时间会被进程退出、元数据写入等刷新，不准
export function lastTurnAt(filePath: string, bytes = 262_144): number | null {
  try {
    const size = fs.statSync(filePath).size;
    const len = Math.min(size, bytes);
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(len);
    try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"timestamp"')) continue;
      let j: any;
      try { j = JSON.parse(line); } catch { continue; } // 被截断的首行/半行
      if (j.isMeta || (j.type !== 'user' && j.type !== 'assistant')) continue;
      const t = Date.parse(j.timestamp);
      if (!Number.isNaN(t)) return t;
    }
  } catch { /* 文件不可读 */ }
  return null;
}
