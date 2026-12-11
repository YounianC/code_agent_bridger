import { expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findImagePaths } from '../src/images.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-'));
  const a = path.join(dir, 'chart.png'); fs.writeFileSync(a, 'png');
  const b = path.join(dir, 'photo.JPG'); fs.writeFileSync(b, 'jpg');
  const own = path.join(dir, 'bridge', 'images'); fs.mkdirSync(own, { recursive: true });
  const c = path.join(own, 'om_1-1.png'); fs.writeFileSync(c, 'png');
  return { dir, a, b, c, own };
}

test('finds existing absolute image paths in plain text, backticks and markdown image syntax', () => {
  const { a, b } = setup();
  const text = `图已生成：${a}\n另一张 \`${b}\`，以及 ![x](${a})`;
  expect(findImagePaths(text)).toEqual([a, b]); // 去重、保持出现顺序
});

test('ignores missing files, relative paths, non-images and excluded dirs', () => {
  const { dir, a, c, own } = setup();
  const txt = path.join(dir, 'notes.txt'); fs.writeFileSync(txt, 'x');
  const text = [`${dir}/nope.png`, 'assets/logo.png', txt, c, a].join('\n');
  expect(findImagePaths(text, { excludeDirs: [own] })).toEqual([a]);
});

test('skips files over the size limit and caps the count', () => {
  const { dir } = setup();
  const big = path.join(dir, 'big.png'); fs.writeFileSync(big, Buffer.alloc(2048));
  expect(findImagePaths(big, { maxBytes: 1024 })).toEqual([]);
  const many = Array.from({ length: 12 }, (_, i) => { const p = path.join(dir, `p${i}.png`); fs.writeFileSync(p, 'x'); return p; });
  expect(findImagePaths(many.join(' '), { max: 9 })).toEqual(many.slice(0, 9));
});

test('expands ~ to the home directory', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  const p = path.join(home, 'shot.png'); fs.writeFileSync(p, 'x');
  expect(findImagePaths('看这张 ~/shot.png', { home })).toEqual([p]);
});
