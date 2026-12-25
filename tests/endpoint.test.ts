import { afterEach, expect, test } from 'vitest';
import http from 'node:http';
import { BridgeServer } from '../src/hooks/endpoint.js';
import type { HookEvent } from '../src/types.js';

let server: BridgeServer;
afterEach(async () => { await server?.close(); });

test('POST /hook dispatches, /permission/request blocks until decision, GET /status', async () => {
  const events: HookEvent[] = [];
  let resolveDecision!: (d: any) => void;
  server = new BridgeServer({
    onHookEvent: ev => events.push(ev),
    onPermissionRequest: () => new Promise(r => { resolveDecision = r; }),
    getStatus: () => ({ ok: true }),
  });
  await server.listen(18747);
  const base = 'http://127.0.0.1:18747';

  const r1 = await fetch(`${base}/hook`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' }),
  });
  expect(r1.status).toBe(202);
  expect(events[0]?.session_id).toBe('s1');

  const pending = fetch(`${base}/permission/request`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', toolName: 'Bash', input: { command: 'ls' } }),
  });
  await new Promise(r => setTimeout(r, 50));
  resolveDecision({ behavior: 'allow' });
  expect(await (await pending).json()).toEqual({ behavior: 'allow' });

  expect(await (await fetch(`${base}/status`)).json()).toEqual({ ok: true });
});

test('GET /web/login-link returns the local login link, 404 when unavailable', async () => {
  let link: string | null = 'http://127.0.0.1:8748/#/login?t=abc';
  server = new BridgeServer({
    onHookEvent: () => {}, onPermissionRequest: async () => ({ behavior: 'allow' }), getStatus: () => ({}),
    getLoginLink: () => link,
  });
  await server.listen(18752);
  expect(await (await fetch('http://127.0.0.1:18752/web/login-link')).json()).toEqual({ url: link });
  link = null;
  expect((await fetch('http://127.0.0.1:18752/web/login-link')).status).toBe(404);
});

test('GET /web/login-link rejects a foreign Host without issuing a link', async () => {
  let issued = 0;
  server = new BridgeServer({
    onHookEvent: () => {}, onPermissionRequest: async () => ({ behavior: 'allow' }), getStatus: () => ({}),
    getLoginLink: () => { issued++; return 'http://127.0.0.1:8748/#/login?t=abc'; },
  });
  await server.listen(18752);
  // fetch 不允许自定义 Host，用 http.request
  const statusFor = (host: string) => new Promise<number>((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: 18752, path: '/web/login-link', headers: { host } }, res => {
      res.resume(); resolve(res.statusCode!);
    }).on('error', reject).end();
  });
  expect(await statusFor('evil.example:18752')).toBe(403);
  expect(await statusFor('127.0.0.1.evil.example')).toBe(403);
  expect(issued).toBe(0);
  for (const host of ['127.0.0.1:18752', 'localhost:18752', '[::1]:18752']) expect(await statusFor(host)).toBe(200);
});

test('GET /web/login-link says why when the web service is not running', async () => {
  server = new BridgeServer({
    onHookEvent: () => {}, onPermissionRequest: async () => ({ behavior: 'allow' }), getStatus: () => ({}),
    getLoginLink: () => ({ error: '手机网页服务没有运行' }),
  });
  await server.listen(18752);
  const r = await fetch('http://127.0.0.1:18752/web/login-link');
  expect(r.status).toBe(503);
  expect(await r.json()).toEqual({ error: '手机网页服务没有运行' });
});
