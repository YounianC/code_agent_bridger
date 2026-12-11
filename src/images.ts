// 从 Claude 的回复里找出本机图片路径，用于上传到飞书作为图片消息发出。
// 只认绝对路径（或 ~/ 开头）且真实存在的图片文件；相对路径无法确定基准目录，不猜。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IMAGE_PATH = /(?:~|\/)[^\s`'"()<>\[\]{}，。；：！？、]*?\.(?:png|jpe?g|gif|webp|bmp)(?![\w.])/gi;

export interface FindImageOpts {
  excludeDirs?: string[]; // 不回传的目录（如用户自己发来的图片）
  maxBytes?: number;      // 飞书图片上限 10MB
  max?: number;           // 单条回复最多发几张
  home?: string;
}

export function findImagePaths(text: string, opts: FindImageOpts = {}): string[] {
  const { excludeDirs = [], maxBytes = 10 * 1024 * 1024, max = 9, home = os.homedir() } = opts;
  const out: string[] = [];
  for (const m of text.matchAll(IMAGE_PATH)) {
    const raw = m[0];
    if (raw.startsWith('~') && !raw.startsWith('~/')) continue;
    const p = path.resolve(raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw);
    if (out.includes(p)) continue;
    if (excludeDirs.some(d => p.startsWith(path.resolve(d) + path.sep))) continue;
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size === 0 || st.size > maxBytes) continue;
    } catch { continue; }
    out.push(p);
    if (out.length >= max) break;
  }
  return out;
}
