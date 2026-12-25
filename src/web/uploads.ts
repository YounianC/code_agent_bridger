// 手机网页发来的图片：存到 bridge 的图片目录，把路径写进消息里交给 Claude（它用 Read 看图），和飞书发图是同一个办法。
// 只收真的是图片的内容：按文件头认类型，不信请求里说的类型和文件名
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BadRequestError } from './backend.js';

function sniff(d: Buffer): string | null {
  if (d.length >= 8 && d.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (d.length >= 3 && d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff) return 'jpg';
  if (d.length >= 6 && ['GIF87a', 'GIF89a'].includes(d.toString('latin1', 0, 6))) return 'gif';
  if (d.length >= 12 && d.toString('latin1', 0, 4) === 'RIFF' && d.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** 存下来并返回绝对路径；不是图片抛 BadRequestError */
export function saveUpload(data: Buffer, dir: string): string {
  const ext = sniff(data);
  if (!ext) throw new BadRequestError('只能发图片（PNG、JPEG、GIF、WebP）');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `web-${randomUUID()}.${ext}`);
  fs.writeFileSync(p, data, { mode: 0o600 });
  return p;
}
