import { beforeEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Registry } from '../src/db.js';
import { WebAuth } from '../src/web/auth.js';
import { loginLinks } from '../src/web/login-link.js';

let auth: WebAuth;
beforeEach(() => { auth = new WebAuth(new Registry(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ll-')), 'db.sqlite'))); });
const tokenOf = (link: unknown) => String(link).split('?t=')[1];

test('the Feishu link uses the public address; the web-link one works on this machine only', () => {
  const l = loginLinks({ auth, publicUrl: 'https://b.example.com/', webPort: 18760, down: () => null });
  const pub = l.publicLink();
  expect(pub).toMatch(/^https:\/\/b\.example\.com\/#\/login\?t=[0-9a-f]{64}$/);
  expect(auth.login(tokenOf(pub), 'iPhone', false).ok).toBe(true);
  const local = l.localLink();
  expect(local).toMatch(/^http:\/\/127\.0\.0\.1:18760\/#\/login\?t=[0-9a-f]{64}$/);
  expect(auth.login(tokenOf(local), 'x', false).ok).toBe(false);
  expect(auth.login(tokenOf(l.localLink()), 'Mac', true).ok).toBe(true);
});

test('no link is issued while the web service is down', () => {
  let down: string | null = '端口被占用';
  let issued = 0;
  const issue = auth.issueLoginToken.bind(auth);
  auth.issueLoginToken = o => { issued++; return issue(o); };
  const l = loginLinks({ auth, publicUrl: 'https://b.example.com', webPort: 18760, down: () => down });
  for (const link of [l.publicLink(), l.localLink()]) {
    expect(link).toEqual({ error: expect.stringMatching(/没有运行.*端口被占用/) });
  }
  expect(issued).toBe(0);
  down = null;
  expect(typeof l.publicLink()).toBe('string');
});

test('without a usable publicUrl there is no public link, but the local one still works', () => {
  for (const publicUrl of ['', 'b.example.com']) {
    const l = loginLinks({ auth, publicUrl, webPort: 18760, down: () => null });
    expect(l.publicLink()).toBeNull();
    expect(typeof l.localLink()).toBe('string');
  }
});
