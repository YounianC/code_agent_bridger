// 手机网页选项目目录用：列出某个目录下的子文件夹。
// 只让看主目录以内的，隐藏目录不列：这个接口对外，不能变成翻看整台电脑的入口
import fs from 'node:fs';
import path from 'node:path';
import { BadRequestError, type DirListing } from './backend.js';

const MAX_DIRS = 300;

function real(p: string): string | null {
  try { return fs.realpathSync.native(p); } catch { return null; }
}

/** dir 不传就是主目录。不是主目录以内的现有目录抛 BadRequestError */
export function listDirs(dir: string | undefined, home: string): DirListing {
  const root = real(home);
  if (!root) throw new BadRequestError('找不到主目录');
  if (dir !== undefined && !path.isAbsolute(dir)) throw new BadRequestError('目录必须是绝对路径');
  // 软链接先换成真实路径再判断范围，免得用一个指到外面的链接绕出去
  const cur = dir === undefined ? root : real(dir);
  if (!cur || (cur !== root && !cur.startsWith(root + path.sep))) throw new BadRequestError('只能选主目录里的文件夹');
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { throw new BadRequestError('打不开这个文件夹'); }
  const names = entries.filter(e => {
    if (e.name.startsWith('.')) return false;
    if (e.isDirectory()) return true;
    if (!e.isSymbolicLink()) return false;
    try { return fs.statSync(path.join(cur, e.name)).isDirectory(); } catch { return false; }
  }).map(e => e.name).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }));
  return {
    dir: cur,
    parent: cur === root ? null : path.dirname(cur),
    dirs: names.slice(0, MAX_DIRS).map(name => ({ name, dir: path.join(cur, name) })),
    more: names.length > MAX_DIRS,
  };
}
