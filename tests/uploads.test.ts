import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BadRequestError } from '../src/web/backend.js';
import { saveUpload } from '../src/web/uploads.js';

let dir = '';
beforeEach(() => { dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'uploads-')), 'images'); });
afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

const pad = (head: number[] | string) => Buffer.concat([typeof head === 'string' ? Buffer.from(head, 'latin1') : Buffer.from(head), Buffer.alloc(16)]);

test('按文件头认类型，存成对应的扩展名，目录不存在就建', () => {
  const cases: Array<[Buffer, string]> = [
    [pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), '.png'],
    [pad([0xff, 0xd8, 0xff, 0xe0]), '.jpg'],
    [pad('GIF89a'), '.gif'],
    [pad('RIFF\0\0\0\0WEBP'), '.webp'],
  ];
  for (const [data, ext] of cases) {
    const p = saveUpload(data, dir);
    expect(path.dirname(p)).toBe(dir);
    expect(path.basename(p)).toMatch(/^web-[0-9a-f-]{36}\.\w+$/);
    expect(path.extname(p)).toBe(ext);
    expect(fs.readFileSync(p).equals(data)).toBe(true);
  }
  expect(new Set(fs.readdirSync(dir)).size).toBe(4); // 名字不重复
});

test('不是图片的一律不存', () => {
  for (const data of [Buffer.alloc(0), Buffer.from('hello'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), pad('RIFF\0\0\0\0WAVE'), pad('%PDF-1.7')]) {
    expect(() => saveUpload(data, dir)).toThrow(BadRequestError);
  }
  expect(fs.existsSync(dir)).toBe(false);
});
