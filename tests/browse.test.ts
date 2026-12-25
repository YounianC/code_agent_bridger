import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BadRequestError } from '../src/web/backend.js';
import { listDirs } from '../src/web/browse.js';

let base = '', home = '';
beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'browse-')));
  home = path.join(base, 'me');
  for (const d of ['me/code/b10', 'me/code/b2', 'me/code/.git', 'me/.ssh', 'me/docs', 'outside/secret']) fs.mkdirSync(path.join(base, d), { recursive: true });
  fs.writeFileSync(path.join(home, 'notes.txt'), 'x');
  fs.symlinkSync(path.join(home, 'code'), path.join(home, 'link-in'));
  fs.symlinkSync(path.join(base, 'outside'), path.join(home, 'link-out'));
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

test('不传目录列主目录：只有文件夹，隐藏的不列，没有上一级', () => {
  const r = listDirs(undefined, home);
  expect(r.dir).toBe(home);
  expect(r.parent).toBeNull();
  expect(r.dirs.map(d => d.name)).toEqual(['code', 'docs', 'link-in', 'link-out']);
  expect(r.dirs[0].dir).toBe(path.join(home, 'code'));
  expect(r.more).toBe(false);
});

test('子目录：带上一级，按名字里的数字大小排', () => {
  const r = listDirs(path.join(home, 'code'), home);
  expect(r.parent).toBe(home);
  expect(r.dirs.map(d => d.name)).toEqual(['b2', 'b10']);
});

test('指向主目录里的软链接换成真实路径', () => {
  expect(listDirs(path.join(home, 'link-in'), home).dir).toBe(path.join(home, 'code'));
});

test('主目录以外的一律不给看：上级目录、软链接绕出去、相对路径、不存在的、文件', () => {
  for (const dir of [base, path.join(base, 'outside'), path.join(home, '..', 'outside'), path.join(home, 'link-out'),
    'code', path.join(home, 'nope'), path.join(home, 'notes.txt'), home + '-other']) {
    expect(() => listDirs(dir, home), dir).toThrow(BadRequestError);
  }
});
