// 手机网页的登录：飞书发来的一次性令牌换设备 Cookie。
import { createHash, randomBytes } from 'node:crypto';
import type { Registry } from '../db.js';

const TOKEN_TTL_MS = 300_000;          // 登录令牌 5 分钟有效
const MAX_TOKENS = 5;                  // 每一类令牌同时最多几个未使用的
const DEVICE_TTL_MS = 30 * 86_400_000; // 设备登录态：最后一次使用起 30 天
const TOUCH_EVERY_MS = 60_000;         // 最后使用时间最多每分钟写一次库
const FAIL_WINDOW_MS = 600_000;
const MAX_FAILS = 10;
const LOCK_MS = 600_000;

export const DEVICE_MAX_AGE_S = 30 * 86_400;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export type LoginResult = { ok: true; cookie: string } | { ok: false; reason: 'invalid' | 'locked' };

export class WebAuth {
  private tokens = new Map<string, { expiresAt: number; localOnly: boolean }>(); // 键是令牌哈希；插入顺序即新旧
  private fails: number[] = [];
  private lockedUntil = 0;

  constructor(private reg: Registry, private now: () => number = Date.now) {}

  // localOnly：只能在本机地址上用的令牌（bridge web-link）。8747 没有鉴权，能读到它的响应的程序都能拿到这种令牌，
  // 所以它在公网地址上无效，数量也单独计，不会把发给飞书的令牌挤掉。
  // 用十六进制：链接要放进飞书 Markdown，base64url 里的 _ 可能被当成强调符号
  issueLoginToken(o: { localOnly?: boolean } = {}): string {
    const localOnly = !!o.localOnly;
    const token = randomBytes(32).toString('hex');
    this.tokens.set(sha(token), { expiresAt: this.now() + TOKEN_TTL_MS, localOnly });
    const same = [...this.tokens].filter(([, t]) => t.localOnly === localOnly);
    for (const [h] of same.slice(0, -MAX_TOKENS)) this.tokens.delete(h);
    return token;
  }

  // fromLocalHost：请求的 Host 是不是本机地址
  login(token: string, userAgent: string, fromLocalHost = false): LoginResult {
    const now = this.now();
    if (now < this.lockedUntil) return { ok: false, reason: 'locked' };
    const h = sha(token);
    const t = this.tokens.get(h);
    this.tokens.delete(h); // 不管成不成，用过就作废
    if (!t || t.expiresAt < now || (t.localOnly && !fromLocalHost)) {
      this.fails = this.fails.filter(t => now - t < FAIL_WINDOW_MS);
      this.fails.push(now);
      if (this.fails.length >= MAX_FAILS) { this.lockedUntil = now + LOCK_MS; this.fails = []; }
      return { ok: false, reason: 'invalid' };
    }
    const cookie = randomBytes(32).toString('base64url');
    this.reg.addWebDevice(sha(cookie), userAgent.slice(0, 200), now);
    return { ok: true, cookie };
  }

  verify(cookie: string | undefined): boolean {
    if (!cookie) return false;
    const h = sha(cookie);
    const d = this.reg.getWebDevice(h);
    if (!d) return false;
    const now = this.now();
    if (now - d.lastSeenAt > DEVICE_TTL_MS) { this.reg.deleteWebDevice(h); return false; }
    if (now - d.lastSeenAt > TOUCH_EVERY_MS) this.reg.touchWebDevice(h, now);
    return true;
  }

  logout(cookie: string): void { this.reg.deleteWebDevice(sha(cookie)); }

  logoutAll(): void { this.reg.clearWebDevices(); }

  devices(currentCookie?: string): Array<{ userAgent: string; createdAt: number; lastSeenAt: number; current: boolean }> {
    const cur = currentCookie ? sha(currentCookie) : null;
    return this.reg.listWebDevices().map(d => ({
      userAgent: d.userAgent, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, current: d.tokenHash === cur,
    }));
  }
}
