import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';
import { WebAuth } from '../src/web/auth.js';
import type { WebBackend } from '../src/web/backend.js';
import { WebServer, vendorFiles } from '../src/web/server.js';

const root = path.resolve(__dirname, '..');
let server: WebServer;
afterEach(async () => { await server?.close(); });

test('the real web/ directory and vendored libraries are served with the right types', async () => {
  const reg = new Registry(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-static-')), 'db.sqlite'));
  const backend = { subscribe: () => () => {} } as unknown as WebBackend; // 静态文件用不到别的方法
  server = new WebServer({
    backend, auth: new WebAuth(reg), publicUrl: '', staticDir: path.join(root, 'web'), vendor: vendorFiles(root),
  });
  const port = await server.listen(0);
  const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`);
  const types: Record<string, string> = {
    '/': 'text/html', '/app.js': 'text/javascript', '/style.css': 'text/css',
    '/manifest.webmanifest': 'application/manifest+json', '/icon.svg': 'image/svg+xml', '/icon-180.png': 'image/png',
    '/vendor/marked.js': 'text/javascript', '/vendor/purify.js': 'text/javascript',
  };
  for (const [p, type] of Object.entries(types)) {
    const res = await get(p);
    expect(res.status, p).toBe(200);
    expect(res.headers.get('content-type'), p).toContain(type);
  }
  const html = await (await get('/')).text();
  const v = /<script type="module" src="(\/v\/[\w-]+)\/app\.js">/.exec(html)?.[1]; // 服务端把引用改成了带版本的地址
  expect(v).toBeTruthy();
  expect(html).not.toMatch(/<script(?![^>]*src=)/); // CSP 不允许内联脚本
  const app = await (await get('/app.js')).text();
  const imports = [...app.matchAll(/^import .* from '(.+)';$/gm)].map(m => m[1]);
  // 相对地址：app.js 从带版本的地址加载时，它引用的模块也跟着落在同一个版本下面
  expect(imports).toEqual(['./vendor/marked.js', './vendor/purify.js', './stamp.js']);
  // 页面里先声明要用到的模块：不然要等 app.js 下完、解析完才知道去取，多等一个来回
  for (const m of ['./app.js', ...imports]) {
    const url = v + m.slice(1);
    expect(html, m).toContain(`<link rel="modulepreload" href="${url}">`);
    const res = await get(url);
    expect(res.headers.get('content-type'), m).toContain('text/javascript');
    expect(res.headers.get('cache-control'), m).toContain('immutable');
  }
  expect(html).toContain(`<link rel="stylesheet" href="${v}/style.css">`);
  expect((await (await get('/vendor/marked.js')).text())).toContain('export');
  expect(JSON.parse(await (await get('/manifest.webmanifest')).text()).display).toBe('standalone');
});
