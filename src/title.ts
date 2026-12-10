// 给飞书上新开的会话起个短标题（桌面 App 会自己起，飞书开的没有，只能拿首条消息截断，话题列表里看不出在聊什么）
import { execFile } from 'node:child_process';
import os from 'node:os';

export type TitleFn = (text: string) => Promise<string | null>;

const PROMPT = '为下面这条消息起一个不超过 12 个字的中文标题，概括要做的事。只输出标题本身，不要引号和标点。\n\n消息：';

/** 用 Haiku 起标题：不落盘会话、不带工具、不读设置；失败返回 null（调用方保留原标题） */
export function claudeTitleFn(claudeBin: string): TitleFn {
  return text => new Promise(resolve => {
    execFile(claudeBin, [
      '-p', PROMPT + text.slice(0, 2000),
      '--model', 'haiku', '--no-session-persistence', '--tools', '', '--setting-sources', '',
    ], { cwd: os.tmpdir(), timeout: 60_000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) { resolve(null); return; }
      resolve(cleanTitle(stdout));
    });
  });
}

export function cleanTitle(raw: string): string | null {
  const line = raw.split('\n').map(s => s.trim()).find(Boolean) ?? '';
  const t = line.replace(/^[#*\s"'“”「」《》]+|[#*\s"'“”「」《》。.!！]+$/g, '').trim();
  if (!t || t.length > 30) return null;
  return t;
}
