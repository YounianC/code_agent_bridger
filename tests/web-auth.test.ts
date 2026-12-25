import { beforeEach, expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';
import { WebAuth } from '../src/web/auth.js';

let reg: Registry, auth: WebAuth, clock: { t: number };
beforeEach(() => {
  reg = new Registry(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-auth-')), 'db.sqlite'));
  clock = { t: 1_000_000 };
  auth = new WebAuth(reg, () => clock.t);
});
const ok = (r: any): string => { expect(r.ok).toBe(true); return r.cookie; };

test('a login token works exactly once and expires after 5 minutes', () => {
  const t = auth.issueLoginToken();
  const cookie = ok(auth.login(t, 'iPhone'));
  expect(auth.verify(cookie)).toBe(true);
  expect(auth.login(t, 'iPhone')).toEqual({ ok: false, reason: 'invalid' });
  const t2 = auth.issueLoginToken();
  clock.t += 300_001;
  expect(auth.login(t2, 'iPhone')).toEqual({ ok: false, reason: 'invalid' });
});

test('only the hash of the cookie is stored', () => {
  const cookie = ok(auth.login(auth.issueLoginToken(), 'iPhone'));
  const stored = reg.listWebDevices();
  expect(stored.length).toBe(1);
  expect(stored[0].tokenHash).toBe(createHash('sha256').update(cookie).digest('hex'));
  expect(JSON.stringify(stored)).not.toContain(cookie);
});

test('device login slides: valid within 30 days of last use, gone after', () => {
  const cookie = ok(auth.login(auth.issueLoginToken(), 'iPhone'));
  clock.t += 29 * 86_400_000;
  expect(auth.verify(cookie)).toBe(true);
  clock.t += 29 * 86_400_000;
  expect(auth.verify(cookie)).toBe(true);
  clock.t += 31 * 86_400_000;
  expect(auth.verify(cookie)).toBe(false);
  expect(reg.listWebDevices()).toEqual([]);
  expect(auth.verify(undefined)).toBe(false);
  expect(auth.verify('garbage')).toBe(false);
});

test('at most 5 outstanding tokens: the oldest is dropped', () => {
  const first = auth.issueLoginToken();
  for (let i = 0; i < 5; i++) auth.issueLoginToken();
  expect(auth.login(first, 'x')).toEqual({ ok: false, reason: 'invalid' });
});

test('10 failures within 10 minutes lock login for 10 minutes', () => {
  for (let i = 0; i < 10; i++) expect(auth.login('bad', 'x')).toEqual({ ok: false, reason: 'invalid' });
  const t = auth.issueLoginToken();
  expect(auth.login(t, 'x')).toEqual({ ok: false, reason: 'locked' });
  clock.t += 600_001;
  ok(auth.login(auth.issueLoginToken(), 'x')); // 锁定期过后，新令牌可以正常登录
});

test('logout removes one device, logoutAll removes all; devices marks the current one', () => {
  const a = ok(auth.login(auth.issueLoginToken(), 'iPhone'));
  clock.t += 1000;
  const b = ok(auth.login(auth.issueLoginToken(), 'iPad'));
  expect(auth.devices(b).map(d => [d.userAgent, d.current])).toEqual([['iPad', true], ['iPhone', false]]);
  auth.logout(a);
  expect(auth.verify(a)).toBe(false);
  expect(auth.verify(b)).toBe(true);
  auth.logoutAll();
  expect(auth.verify(b)).toBe(false);
});

test('a local-only token logs in from this machine only; elsewhere it is just an invalid token', () => {
  const ok1 = auth.issueLoginToken({ localOnly: true });
  ok(auth.login(ok1, 'Mac', true));
  const t = auth.issueLoginToken({ localOnly: true });
  expect(auth.login(t, 'x', false)).toEqual({ ok: false, reason: 'invalid' });
  expect(auth.login(t, 'x', true)).toEqual({ ok: false, reason: 'invalid' }); // 和用过的令牌一样作废
  expect(auth.login(auth.issueLoginToken({ localOnly: true }), 'x')).toEqual({ ok: false, reason: 'invalid' }); // 没说明来源就不当本机
  for (let i = 0; i < 7; i++) auth.login(auth.issueLoginToken({ localOnly: true }), 'x', false);
  expect(auth.login(auth.issueLoginToken(), 'x')).toEqual({ ok: false, reason: 'locked' }); // 同样计入失败次数
});

test('local-only tokens never push a Feishu-issued token out of the pool; each kind keeps at most 5', () => {
  const feishu = auth.issueLoginToken();
  const local = Array.from({ length: 6 }, () => auth.issueLoginToken({ localOnly: true }));
  ok(auth.login(feishu, 'iPhone'));
  expect(auth.login(local[0], 'Mac', true)).toEqual({ ok: false, reason: 'invalid' });
  ok(auth.login(local[1], 'Mac', true));
});

test('login tokens are 256-bit hex: no characters that Feishu markdown treats as emphasis', () => {
  expect(auth.issueLoginToken()).toMatch(/^[0-9a-f]{64}$/);
});
