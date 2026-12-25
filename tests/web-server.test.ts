import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';
import { WebAuth } from '../src/web/auth.js';
import { BadRequestError, NotFoundError, type SessionView, type WebBackend, type WebEvent } from '../src/web/backend.js';
import { WebServer } from '../src/web/server.js';

const view: SessionView = {
  id: 's1', title: '修复登录超时', project: 'api-server', projectDir: '/w/api-server',
  status: 'idle', driver: null, preview: '改好了', lastAt: 1, queued: 0, pending: null, archived: false,
};

let server: WebServer, auth: WebAuth, port: number, calls: any[], visible: boolean[], listeners: Set<(ev: WebEvent) => void>;
let answerOk = true;
let logs: string[] = [];
let staticRoot = '';

function fakeBackend(): WebBackend {
  return {
    listSessions: project => { calls.push(['listSessions', project]); return { attention: [], running: [], pinned: [], recent: [view], archived: 1 }; },
    listArchived: () => [{ ...view, id: 'old', archived: true }],
    browseDirs: dir => {
      calls.push(['browseDirs', dir]);
      if (dir === '/etc') throw new BadRequestError('只能选主目录里的文件夹');
      return { dir: dir ?? '/home/me', parent: dir ? '/home/me' : null, dirs: [{ name: 'code', dir: '/home/me/code' }], more: false };
    },
    archive: (id, archived) => { calls.push(['archive', id, archived]); return id === 's1'; },
    listProjects: () => [{ dir: '/w/api-server', name: 'api-server', sessions: 1, running: 0, pending: 0 }],
    getSession: id => (id === 's1' ? view : null),
    history: (id, q) => {
      if (id !== 's1') throw new NotFoundError('no session');
      calls.push(['history', id, q]);
      return { items: [], startCursor: 0, endCursor: 10, queued: [], session: view };
    },
    sendMessage: async (id, text) => { calls.push(['sendMessage', id, text]); return { status: 'started' }; },
    newSession: async (dir, text) => { calls.push(['newSession', dir, text]); return { sessionId: 'new1' }; },
    stop: id => { calls.push(['stop', id]); return '已请求终止'; },
    answerPermission: (id, a) => { calls.push(['answer', id, a]); return answerOk; },
    subscribe: l => { listeners.add(l); return () => listeners.delete(l); },
    setPageVisible: v => { visible.push(v); },
    onDeviceLogin: ua => { calls.push(['deviceLogin', ua]); },
    saveUpload: data => {
      calls.push(['saveUpload', data.length]);
      if (data.length < 4) throw new BadRequestError('只能发图片');
      return '/bridge/images/web-1.png';
    },
    image: (id, file) => {
      calls.push(['image', id, file]);
      if (id !== 's1' || !file.endsWith('chart.png')) throw new NotFoundError('no image');
      return file;
    },
  };
}

type Res = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any };
function call(method: string, p: string, o: { body?: unknown; raw?: Buffer; cookie?: string; origin?: string | null; host?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}`, ...o.headers };
    if (data !== undefined) headers['content-type'] = 'application/json';
    if (method === 'POST' && o.origin !== null) headers.origin = o.origin ?? `http://127.0.0.1:${port}`;
    if (o.cookie) headers.cookie = o.cookie;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => {
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    if (o.raw) req.write(o.raw);
    req.end();
  });
}

async function login(host?: string): Promise<{ cookie: string; setCookie: string }> {
  const r = await call('POST', '/api/login', { body: { token: auth.issueLoginToken() }, host, origin: host ? `https://${host}` : undefined });
  expect(r.status).toBe(200);
  const setCookie = String(r.headers['set-cookie']?.[0]);
  return { cookie: setCookie.split(';')[0], setCookie };
}

beforeEach(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-web-'));
  staticRoot = dir;
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(path.join(dir, 'web', 'index.html'), '<!doctype html><title>Bridge</title>');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'top secret');
  fs.writeFileSync(path.join(dir, 'lib.js'), 'export const x = 1;');
  calls = []; visible = []; listeners = new Set(); answerOk = true; logs = [];
  auth = new WebAuth(new Registry(path.join(dir, 'db.sqlite')));
  server = new WebServer({
    backend: fakeBackend(), auth, publicUrl: 'https://bridge.example.com',
    staticDir: path.join(dir, 'web'), vendor: { '/vendor/lib.js': path.join(dir, 'lib.js') }, heartbeatMs: 20, log: s => logs.push(s),
  });
  port = await server.listen(0);
});
afterEach(async () => { await server.close(); });

test('static files are public with security headers; the API needs a login', async () => {
  const page = await call('GET', '/');
  expect(page.status).toBe(200);
  expect(page.text).toContain('<title>Bridge</title>');
  expect(page.headers['content-security-policy']).toBe(
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  expect(page.headers['x-content-type-options']).toBe('nosniff');
  expect((await call('GET', '/vendor/lib.js')).text).toContain('export const x');
  expect((await call('GET', '/..%2fsecret.txt')).status).toBe(404);
  expect((await call('GET', '/api/sessions')).status).toBe(401);
});

test('an unchanged static file is answered with 304; a changed one is sent again', async () => {
  const first = await call('GET', '/vendor/lib.js');
  const etag = String(first.headers.etag);
  expect(etag).toMatch(/^"[\w-]+"$/);
  expect(first.headers['cache-control']).toBe('no-cache'); // 可以存，但每次都要来问一声
  expect((await call('GET', '/')).headers.etag).not.toBe(etag);

  const same = await call('GET', '/vendor/lib.js', { headers: { 'if-none-match': etag } });
  expect(same.status).toBe(304);
  expect(same.text).toBe('');
  expect(same.headers.etag).toBe(etag);
  expect(same.headers['x-content-type-options']).toBe('nosniff');
  // 中间的代理压缩后会把指纹改成弱校验的写法，也可能一次带好几个
  expect((await call('GET', '/vendor/lib.js', { headers: { 'if-none-match': `"other", W/${etag}` } })).status).toBe(304);
  expect((await call('GET', '/vendor/lib.js', { headers: { 'if-none-match': '"other"' } })).status).toBe(200);

  fs.writeFileSync(path.join(staticRoot, 'lib.js'), 'export const x = 2;');
  const changed = await call('GET', '/vendor/lib.js', { headers: { 'if-none-match': etag } });
  expect(changed.status).toBe(200);
  expect(changed.text).toContain('x = 2');
  expect(changed.headers.etag).not.toBe(etag);
});

test('the page points at versioned file addresses that can be cached for good; a change gives new addresses', async () => {
  const page = '<!doctype html><link rel="stylesheet" href="/style.css"><script type="module" src="/vendor/lib.js"></script><link rel="icon" href="/icon.svg">';
  fs.writeFileSync(path.join(staticRoot, 'web', 'index.html'), page);
  fs.writeFileSync(path.join(staticRoot, 'web', 'style.css'), 'body{}');
  const html = await call('GET', '/');
  const id = /src="\/v\/([\w-]+)\/vendor\/lib\.js"/.exec(html.text)?.[1];
  expect(id).toBeTruthy();
  expect(html.text).toContain(`href="/v/${id}/style.css"`);
  expect(html.text).toContain('href="/icon.svg"'); // 图标不带版本：地址写在主屏幕图标里，不能变
  expect(html.headers['cache-control']).toBe('no-cache'); // 页面本身每次都来问，才能拿到新地址

  // 带版本的地址内容永远不变，让浏览器和中间的代理放心长期缓存，连问都不用问
  const lib = await call('GET', `/v/${id}/vendor/lib.js`);
  expect(lib.status).toBe(200);
  expect(lib.text).toContain('x = 1');
  expect(lib.headers['content-type']).toContain('text/javascript');
  expect(lib.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  expect((await call('GET', `/v/${id}/style.css`)).headers['cache-control']).toContain('immutable');
  expect((await call('GET', `/v/${id}/..%2f..%2fsecret.txt`)).status).toBe(404);
  expect((await call('GET', `/v/${id}/nope.js`)).status).toBe(404);

  fs.writeFileSync(path.join(staticRoot, 'lib.js'), 'export const x = 2;');
  const next = /src="\/v\/([\w-]+)\/vendor\/lib\.js"/.exec((await call('GET', '/')).text)?.[1];
  expect(next).toBeTruthy();
  expect(next).not.toBe(id);
  expect((await call('GET', `/v/${next}/vendor/lib.js`)).text).toContain('x = 2');
  // 旧地址还能用（开着的旧页面可能晚一步才来取），但给的是现在的内容，所以不许缓存
  const stale = await call('GET', `/v/${id}/vendor/lib.js`);
  expect(stale.text).toContain('x = 2');
  expect(stale.headers['cache-control']).toBe('no-store');
});

test('the event stream says which version of the page is current, and again when it changes', async () => {
  fs.writeFileSync(path.join(staticRoot, 'web', 'index.html'), '<!doctype html><script type="module" src="/vendor/lib.js"></script>');
  const idOf = async () => /src="\/v\/([\w-]+)\//.exec((await call('GET', '/')).text)![1];
  const first = await idOf();
  const { cookie } = await login();
  const chunks: string[] = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { cookie } }, res => { res.on('data', c => chunks.push(String(c))); });
  await new Promise(r => setTimeout(r, 50));
  expect(chunks.join('')).toContain(`data: {"type":"hello","build":"${first}"}\n\n`);
  fs.writeFileSync(path.join(staticRoot, 'lib.js'), 'export const x = 3;');
  const second = await idOf();
  expect(second).not.toBe(first);
  await new Promise(r => setTimeout(r, 80)); // 不用重连：开着的页面也会收到
  expect(chunks.join('')).toContain(`data: {"type":"hello","build":"${second}"}\n\n`);
  req.destroy();
});

test('a session image is served to a logged-in device only, with an image content type', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-img-'));
  const img = path.join(dir, 'chart.png');
  fs.writeFileSync(img, 'PNGDATA');
  const url = `/api/sessions/s1/image?p=${encodeURIComponent(img)}`;
  expect((await call('GET', url)).status).toBe(401);
  expect(calls.filter(c => c[0] === 'image')).toEqual([]);

  const { cookie } = await login();
  const ok = await call('GET', url, { cookie });
  expect(ok.status).toBe(200);
  expect(ok.headers['content-type']).toBe('image/png');
  expect(ok.headers['x-content-type-options']).toBe('nosniff');
  expect(ok.headers['cache-control']).toContain('private');
  expect(ok.text).toBe('PNGDATA');
  expect(calls).toContainEqual(['image', 's1', img]);

  expect((await call('GET', `/api/sessions/s1/image?p=${encodeURIComponent(path.join(dir, 'secret.txt'))}`, { cookie })).status).toBe(404);
  expect((await call('GET', '/api/sessions/s1/image', { cookie })).status).toBe(400);
  fs.rmSync(img); // 后端放行了但文件已经不在
  expect((await call('GET', url, { cookie })).status).toBe(404);
});

test('login with a one-time token sets an HttpOnly cookie; the token cannot be reused', async () => {
  const token = auth.issueLoginToken();
  const r = await call('POST', '/api/login', { body: { token } });
  expect(r.status).toBe(200);
  const setCookie = String(r.headers['set-cookie']?.[0]);
  expect(setCookie).toMatch(/^bridge_device=[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  expect(calls).toContainEqual(['deviceLogin', expect.any(String)]);
  const cookie = setCookie.split(';')[0];
  expect((await call('GET', '/api/sessions?project=%2Fw%2Fapi-server', { cookie })).json.recent[0].id).toBe('s1');
  expect(calls).toContainEqual(['listSessions', '/w/api-server']);
  expect((await call('POST', '/api/login', { body: { token } })).status).toBe(401);
});

test('every authenticated request re-issues the cookie, so the 30 days slide in the browser too', async () => {
  const { cookie } = await login();
  const r = await call('GET', '/api/sessions', { cookie });
  expect(String(r.headers['set-cookie']?.[0])).toBe(`${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
  expect((await call('GET', '/api/sessions', {})).headers['set-cookie']).toBeUndefined();
});

test('through the public host the cookie is Secure; unknown hosts and foreign origins are rejected', async () => {
  const { setCookie, cookie } = await login('bridge.example.com');
  expect(setCookie).toContain('; Secure');
  expect((await call('GET', '/', { host: 'evil.example.com' })).status).toBe(403);
  expect((await call('POST', '/api/sessions/s1/stop', { cookie, body: {}, origin: 'https://evil.example.com' })).status).toBe(403);
  expect((await call('POST', '/api/sessions/s1/stop', { cookie, body: {}, origin: null })).status).toBe(403);
  expect(calls.some(c => c[0] === 'stop')).toBe(false);
});

test('routes map onto the backend; errors become 400 / 404 / 409', async () => {
  const { cookie } = await login();
  expect((await call('POST', '/api/sessions/s1/messages', { cookie, body: { text: '继续' } })).json).toEqual({ status: 'started' });
  expect(calls).toContainEqual(['sendMessage', 's1', '继续']);
  expect((await call('POST', '/api/sessions/s1/messages', { cookie, body: { text: '  ' } })).status).toBe(400);
  expect((await call('POST', '/api/sessions', { cookie, body: { projectDir: '/w/x', text: '开始' } })).json).toEqual({ sessionId: 'new1' });
  expect((await call('POST', '/api/sessions/s1/stop', { cookie, body: {} })).json).toEqual({ message: '已请求终止' });
  expect((await call('POST', '/api/sessions/s1/archive', { cookie, body: { archived: true } })).json).toEqual({ ok: true });
  expect((await call('POST', '/api/sessions/s1/archive', { cookie, body: { archived: false } })).status).toBe(200);
  expect(calls).toContainEqual(['archive', 's1', true]);
  expect(calls).toContainEqual(['archive', 's1', false]);
  expect((await call('POST', '/api/sessions/s1/archive', { cookie, body: {} })).status).toBe(400); // 要明说是归档还是恢复
  expect((await call('POST', '/api/sessions/nope/archive', { cookie, body: { archived: true } })).status).toBe(404);
  expect((await call('GET', '/api/archived', { cookie })).json.map((s: any) => s.id)).toEqual(['old']);
  expect((await call('GET', '/api/archived')).status).toBe(401);
  expect((await call('GET', '/api/dirs', { cookie })).json).toMatchObject({ dir: '/home/me', parent: null, dirs: [{ name: 'code' }] });
  expect((await call('GET', '/api/dirs?dir=' + encodeURIComponent('/home/me/code'), { cookie })).json.dir).toBe('/home/me/code');
  expect(calls).toContainEqual(['browseDirs', '/home/me/code']);
  expect((await call('GET', '/api/dirs?dir=/etc', { cookie })).status).toBe(400); // 主目录以外的不给看
  expect((await call('GET', '/api/dirs')).status).toBe(401);
  expect((await call('GET', '/api/sessions/s1/history?after=10', { cookie })).json.endCursor).toBe(10);
  expect(calls).toContainEqual(['history', 's1', { before: undefined, after: 10 }]);
  await call('GET', '/api/sessions/s1/history?after=10&notices=1', { cookie }); // 从缓存重新打开会话：增量之外还要当前的系统提示
  expect(calls).toContainEqual(['history', 's1', { before: undefined, after: 10, notices: true }]);
  expect((await call('GET', '/api/sessions/nope/history', { cookie })).status).toBe(404);
  expect((await call('GET', '/api/sessions/nope', { cookie })).status).toBe(404);
  expect((await call('GET', '/api/sessions/s1', { cookie })).json.title).toBe('修复登录超时');
  expect((await call('GET', '/api/projects', { cookie })).json[0].name).toBe('api-server');
  expect((await call('GET', '/api/devices', { cookie })).json[0].current).toBe(true);

  expect((await call('POST', '/api/permissions/r1', { cookie, body: { decision: 'allow' } })).status).toBe(200);
  expect(calls).toContainEqual(['answer', 'r1', { decision: 'allow' }]);
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { choice: '方案 A' } })).status).toBe(200);
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { decision: 'maybe' } })).status).toBe(400);
  answerOk = false;
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { decision: 'deny' } })).status).toBe(409);
});

test('logout clears this device; logout-all clears every device', async () => {
  const a = await login();
  const b = await login();
  expect((await call('POST', '/api/logout', { cookie: a.cookie, body: {} })).status).toBe(200);
  expect((await call('GET', '/api/sessions', { cookie: a.cookie })).status).toBe(401);
  expect((await call('GET', '/api/sessions', { cookie: b.cookie })).status).toBe(200);
  expect((await call('POST', '/api/logout-all', { cookie: b.cookie, body: {} })).status).toBe(200);
  expect((await call('GET', '/api/sessions', { cookie: b.cookie })).status).toBe(401);
});

test('event stream delivers backend events; foreground follows visibility and the open stream', async () => {
  const { cookie } = await login();
  const chunks: string[] = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { cookie } }, res => {
    expect(res.headers['content-type']).toContain('text/event-stream');
    res.on('data', c => chunks.push(String(c)));
  });
  await new Promise(r => setTimeout(r, 50));
  expect(visible).toEqual([]); // 还没上报可见
  await call('POST', '/api/visibility', { cookie, body: { visible: true } });
  expect(visible).toEqual([true]);
  const other = await login();
  await call('POST', '/api/visibility', { cookie: other.cookie, body: { visible: false } });
  expect(visible).toEqual([true]); // 另一台设备在后台，不影响这台在前台的结论
  for (const l of listeners) l({ type: 'activity', sessionId: 's1' });
  await new Promise(r => setTimeout(r, 60));
  expect(chunks.join('')).toContain('data: {"type":"activity","sessionId":"s1"}\n\n');
  expect(chunks.join('')).toContain(': ping'); // 保活
  req.destroy();
  await new Promise(r => setTimeout(r, 50));
  expect(visible).toEqual([true, false]); // 连接断开即不在前台
});

test('a multi-byte character split across body chunks arrives intact', async () => {
  const { cookie } = await login();
  const data = Buffer.from(JSON.stringify({ text: '继续修复' }));
  const cut = data.indexOf(Buffer.from('续')) + 1; // 切在一个汉字的 UTF-8 字节中间
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/api/sessions/s1/messages',
      headers: { cookie, 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, 'content-length': data.length },
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
    req.on('error', reject);
    req.write(data.subarray(0, cut));
    setTimeout(() => req.end(data.subarray(cut)), 30);
  });
  expect(status).toBe(200);
  expect(calls).toContainEqual(['sendMessage', 's1', '继续修复']);
});

function openEvents(cookie: string): { ended: () => boolean; destroy: () => void } {
  let ended = false;
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { cookie } }, res => {
    res.resume();
    res.on('end', () => { ended = true; });
  });
  return { ended: () => ended, destroy: () => req.destroy() };
}
const tick = () => new Promise(r => setTimeout(r, 50));

test('logout ends the event streams of this device only; logout-all ends every stream', async () => {
  const a = await login();
  const b = await login();
  const a1 = openEvents(a.cookie);
  const a2 = openEvents(a.cookie);
  const other = openEvents(b.cookie);
  await tick();
  await call('POST', '/api/visibility', { cookie: a.cookie, body: { visible: true } });
  expect(visible).toEqual([true]);

  await call('POST', '/api/logout', { cookie: a.cookie, body: {} });
  await tick();
  expect([a1.ended(), a2.ended(), other.ended()]).toEqual([true, true, false]);
  expect(visible).toEqual([true, false]);

  await call('POST', '/api/visibility', { cookie: b.cookie, body: { visible: true } });
  await call('POST', '/api/logout-all', { cookie: b.cookie, body: {} });
  await tick();
  expect(other.ended()).toBe(true);
  expect(visible).toEqual([true, false, true, false]);
  for (const s of [a1, a2, other]) s.destroy();
});

test('an image upload goes to the backend as raw bytes; it needs a login, an image content type and a sane size', async () => {
  const { cookie } = await login();
  const png = { 'content-type': 'image/png' };
  const ok = await call('POST', '/api/uploads', { cookie, raw: Buffer.alloc(2000, 1), headers: png });
  expect(ok.status).toBe(200);
  expect(ok.json).toEqual({ path: '/bridge/images/web-1.png' });
  expect(calls).toContainEqual(['saveUpload', 2000]);
  expect((await call('POST', '/api/uploads', { cookie, raw: Buffer.alloc(2), headers: png })).status).toBe(400); // 后端说不是图片
  expect((await call('POST', '/api/uploads', { cookie, raw: Buffer.alloc(2000), headers: { 'content-type': 'text/plain' } })).status).toBe(415);
  expect((await call('POST', '/api/uploads', { raw: Buffer.alloc(2000), headers: png })).status).toBe(401);
  expect((await call('POST', '/api/uploads', { cookie, raw: Buffer.alloc(2000), headers: png, origin: 'https://evil.example.com' })).status).toBe(403);
  const n = calls.length;
  expect((await call('POST', '/api/uploads', { cookie, raw: Buffer.alloc(11 * 1024 * 1024), headers: png })).status).toBe(413);
  expect(calls.length).toBe(n);
});

test('a body over the size limit gets a 413 JSON error', async () => {
  const { cookie } = await login();
  const r = await call('POST', '/api/sessions/s1/messages', { cookie, body: { text: 'x'.repeat(1_100_000) } });
  expect(r.status).toBe(413);
  expect(r.json).toEqual({ error: 'too large' });
  expect(calls.some(c => c[0] === 'sendMessage')).toBe(false);
});

test('a malformed percent-escape in a path is a 400', async () => {
  const { cookie } = await login();
  expect((await call('GET', '/api/sessions/%E0%A4%A/history', { cookie })).status).toBe(400);
  expect((await call('POST', '/api/sessions/%E0%A4%A/stop', { cookie, body: {} })).status).toBe(400);
  expect((await call('POST', '/api/permissions/%E0%A4%A', { cookie, body: { decision: 'allow' } })).status).toBe(400);
});

// ---- 未登录就能碰到的路径 ----

test('a JSON body that is not an object is a 400, with or without a login, and logs nothing', async () => {
  const { cookie } = await login();
  logs = [];
  for (const body of [null, 1, 'x', true, []]) {
    expect((await call('POST', '/api/login', { body })).status).toBe(400);
    expect((await call('POST', '/api/visibility', { cookie, body })).status).toBe(400);
  }
  expect((await call('POST', '/api/login', { body: { token: { toString: 1 } } })).status).toBe(401);
  expect(logs).toEqual([]);
});

test('an unparseable request target is a 400 and logs nothing', async () => {
  expect((await call('GET', '//')).status).toBe(400);
  expect((await call('POST', '//', { body: {} })).status).toBe(400);
  expect(logs).toEqual([]);
});

test('without a login every API route answers 401 before looking at the body; login keeps its size limit', async () => {
  const big = { text: 'x'.repeat(1_200_000) };
  for (const p of ['/api/sessions/x/messages', '/api/sessions', '/api/visibility', '/api/logout-all', '/api/permissions/r1']) {
    expect((await call('POST', p, { body: big })).status).toBe(401);
    expect((await call('POST', p, { body: null })).status).toBe(401);
  }
  expect((await call('POST', '/api/sessions/x/messages')).status).toBe(401); // 连 Content-Type 都没有
  expect((await call('POST', '/api/login', { body: big })).status).toBe(413);
  expect(logs).toEqual([]);
});

test('an unauthenticated request is answered 401 even if its body never arrives', async () => {
  const status = await new Promise<string>((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(
      `POST /api/sessions/x/messages HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\n`
      + 'Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"te'));
    const timer = setTimeout(() => { s.destroy(); reject(new Error('no response')); }, 1000);
    s.on('data', d => { clearTimeout(timer); s.destroy(); resolve(String(d).split('\r\n')[0]); });
    s.on('error', reject);
  });
  expect(status).toBe('HTTP/1.1 401 Unauthorized');
});

test('an upload cut off halfway is not logged, before or after login', async () => {
  const { cookie } = await login();
  logs = [];
  for (const p of ['/api/login', '/api/sessions/s1/messages']) {
    await new Promise<void>((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write(`POST ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nCookie: ${cookie}\r\n`
          + 'Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"te');
        setTimeout(() => { s.destroy(); resolve(); }, 30);
      });
      s.on('error', reject);
    });
  }
  await tick();
  expect(logs).toEqual([]);
  expect(calls.some(c => c[0] === 'sendMessage')).toBe(false);
});

test('an internal failure logs a stack only for logged-in requests', async () => {
  const { cookie } = await login();
  logs = [];
  const verify = auth.verify.bind(auth);
  auth.verify = () => { throw new Error('db is locked'); };
  expect((await call('GET', '/api/sessions?x=attacker-controlled')).status).toBe(500);
  expect(logs.length).toBe(1);
  expect(logs[0]).toContain('db is locked');
  expect(logs[0]).not.toMatch(/\n|attacker-controlled/);
  auth.verify = verify;
  auth.devices = () => { throw new Error('boom'); };
  expect((await call('GET', '/api/devices', { cookie })).status).toBe(500);
  expect(logs[1]).toMatch(/boom\n\s+at /);
});

test('a local-only token is refused through the public host and accepted on a loopback host', async () => {
  const viaTunnel = { host: 'bridge.example.com', origin: 'https://bridge.example.com' };
  const refused = await call('POST', '/api/login', { body: { token: auth.issueLoginToken({ localOnly: true }) }, ...viaTunnel });
  expect([refused.status, refused.json]).toEqual([401, { error: 'invalid' }]);
  expect(refused.headers['set-cookie']).toBeUndefined();
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
    expect((await call('POST', '/api/login', { body: { token: auth.issueLoginToken({ localOnly: true }) }, host })).status).toBe(200);
  }
});

test('permission and choice answers share the message length limit', async () => {
  const { cookie } = await login();
  const long = 'x'.repeat(20_001);
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { decision: 'deny', message: long } })).status).toBe(400);
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { choice: long } })).status).toBe(400);
  expect(calls.some(c => c[0] === 'answer')).toBe(false);
  expect((await call('POST', '/api/permissions/r1', { cookie, body: { decision: 'deny', message: long.slice(1) } })).status).toBe(200);
});

test('a malformed publicUrl is reported at startup instead of silently allowing local access only', () => {
  const make = (publicUrl: string) => new WebServer({ backend: fakeBackend(), auth, publicUrl, staticDir: '/x', vendor: {}, log: s => logs.push(s) });
  void make('bridge.example.com').close();
  expect(logs.length).toBe(1);
  expect(logs[0]).toContain('publicUrl');
  expect(logs[0]).toContain('bridge.example.com');
  logs = [];
  void make('https://bridge.example.com/').close();
  void make('').close();
  expect(logs).toEqual([]);
});

test('a device logged out while its request body is still arriving is refused', async () => {
  const { cookie } = await login();
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/api/sessions/s1/messages',
      headers: { cookie, 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
    req.on('error', reject);
    req.write('{"text":');
    setTimeout(() => { auth.logoutAll(); req.end('"继续"}'); }, 30);
  });
  expect(status).toBe(401);
  expect(calls.some(c => c[0] === 'sendMessage')).toBe(false);
});
