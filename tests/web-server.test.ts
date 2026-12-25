import { afterEach, beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';
import { WebAuth } from '../src/web/auth.js';
import { NotFoundError, type SessionView, type WebBackend, type WebEvent } from '../src/web/backend.js';
import { WebServer } from '../src/web/server.js';

const view: SessionView = {
  id: 's1', title: '修复登录超时', project: 'api-server', projectDir: '/w/api-server',
  status: 'idle', driver: null, preview: '改好了', lastAt: 1, queued: 0, pending: null,
};

let server: WebServer, auth: WebAuth, port: number, calls: any[], visible: boolean[], listeners: Set<(ev: WebEvent) => void>;
let answerOk = true;
let logs: string[] = [];

function fakeBackend(): WebBackend {
  return {
    listSessions: project => { calls.push(['listSessions', project]); return { attention: [], running: [], pinned: [], recent: [view] }; },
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
    image: (id, file) => {
      calls.push(['image', id, file]);
      if (id !== 's1' || !file.endsWith('chart.png')) throw new NotFoundError('no image');
      return file;
    },
  };
}

type Res = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any };
function call(method: string, p: string, o: { body?: unknown; cookie?: string; origin?: string | null; host?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}` };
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
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  expect(page.headers['x-content-type-options']).toBe('nosniff');
  expect((await call('GET', '/vendor/lib.js')).text).toContain('export const x');
  expect((await call('GET', '/..%2fsecret.txt')).status).toBe(404);
  expect((await call('GET', '/api/sessions')).status).toBe(401);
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
  expect((await call('GET', '/api/sessions/s1/history?after=10', { cookie })).json.endCursor).toBe(10);
  expect(calls).toContainEqual(['history', 's1', { before: undefined, after: 10 }]);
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
