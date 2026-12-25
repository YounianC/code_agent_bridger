// 手机网页服务：静态页面 + JSON 接口 + SSE 事件流。只监听 127.0.0.1，由公网隧道指向它。
// 与 8747 上的 hook/权限接口严格分开：那边没有鉴权，绝不能暴露。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { parsePublicUrl } from '../config.js';
import { DEVICE_MAX_AGE_S, type WebAuth } from './auth.js';
import { BadRequestError, NotFoundError, type PermissionAnswer, type WebBackend, type WebEvent } from './backend.js';

const COOKIE = 'bridge_device';
const MAX_BODY = 1_000_000;
const MAX_UPLOAD = 10 * 1024 * 1024; // 一张图片的上限；页面发之前会先压小，正常远用不到
const MAX_TEXT = 20_000;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
};
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export interface WebServerOpts {
  backend: WebBackend; auth: WebAuth; publicUrl: string; staticDir: string;
  vendor: Record<string, string>; log?: (s: string) => void; heartbeatMs?: number;
}

// 前端用到的两个库，直接从 node_modules 里的 ES 模块文件提供，不引入打包工具
export function vendorFiles(root: string): Record<string, string> {
  const nm = path.join(root, 'node_modules');
  return {
    '/vendor/marked.js': path.join(nm, 'marked', 'lib', 'marked.esm.js'),
    '/vendor/purify.js': path.join(nm, 'dompurify', 'dist', 'purify.es.mjs'),
  };
}

// 浏览器带来的指纹里有没有这一个。可能一次带好几个；经过代理压缩后会变成弱校验的写法（W/ 开头），内容还是那份
function etagMatches(header: string | undefined, etag: string): boolean {
  return !!header && header.split(',').some(t => t.trim().replace(/^W\//, '') === etag);
}

class TooLargeError extends Error {}
class AbortedError extends Error {} // 客户端没传完请求体就断开了

function decodeSegment(s: string): string {
  try { return decodeURIComponent(s); } catch { throw new BadRequestError('路径编码不合法'); }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// 原样读完请求体（上传图片用）
function readRaw(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) { chunks.length = 0; reject(new TooLargeError()); return; } // 和 readJson 一样：丢弃但读完
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// 请求体必须是 JSON 对象；空的当作 {}
function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      // 超限后只丢弃不缓存，继续读完，客户端才收得到 413 而不是连接被重置
      if (size > MAX_BODY) { chunks.length = 0; reject(new TooLargeError()); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const data = Buffer.concat(chunks).toString('utf8'); // 整体解码，避免多字节字符被分块切坏
      let body: unknown;
      try { body = data ? JSON.parse(data) : {}; } catch { return reject(new BadRequestError('不是合法的 JSON')); }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return reject(new BadRequestError('请求体必须是 JSON 对象'));
      resolve(body);
    });
    req.on('error', () => reject(new AbortedError()));
  });
}

function checkLength(s: string): void {
  if (s.length > MAX_TEXT) throw new BadRequestError('消息过长');
}

function parseAnswer(body: any): PermissionAnswer | null {
  for (const s of [body?.choice, body?.message]) if (typeof s === 'string') checkLength(s);
  if (typeof body?.choice === 'string' && body.choice.trim()) return { choice: body.choice };
  if (body?.decision === 'allow' || body?.decision === 'deny') {
    return { decision: body.decision, ...(typeof body.message === 'string' && body.message.trim() ? { message: body.message } : {}) };
  }
  return null;
}

function requireText(body: any): string {
  if (typeof body?.text !== 'string' || !body.text.trim()) throw new BadRequestError('消息不能为空');
  checkLength(body.text);
  return body.text.trim();
}

export class WebServer {
  private server: http.Server;
  private streams = new Map<http.ServerResponse, string>(); // 事件流连接 -> 所属设备的 Cookie
  private visible = new Set<string>();                        // 最近一次上报为可见的设备
  private foreground = false;
  private unsubscribe: () => void;
  private heartbeat: NodeJS.Timeout;
  private publicHost: string | null = null;
  private staticDir: string;
  private build = { sig: '', id: '' }; // 页面文件的版本，见 buildId
  private announced: string;           // 最近一次告诉各个页面的版本

  constructor(private o: WebServerOpts) {
    this.staticDir = path.resolve(o.staticDir);
    const pub = parsePublicUrl(o.publicUrl);
    if (pub && 'host' in pub) this.publicHost = pub.host;
    else if (pub) o.log?.(`⚠️ ${pub.error}。改好之前经隧道的请求都会返回 403，只有本机能访问手机网页`);
    this.unsubscribe = o.backend.subscribe(ev => this.broadcast(ev));
    this.server = http.createServer((req, res) => {
      const ctx = { authed: false };
      this.handle(req, res, ctx).catch(e => {
        if (e instanceof AbortedError) return; // 连接已经断了，不用回；也不记日志，公网上谁都能反复触发
        if (e instanceof TooLargeError) return this.json(res, 413, { error: 'too large' });
        if (e instanceof NotFoundError) return this.json(res, 404, { error: e.message || 'not found' });
        if (e instanceof BadRequestError) return this.json(res, 400, { error: e.message || 'bad request' });
        // 日志不轮转：没登录的请求只记一行，不带调用栈和请求内容，免得被人从公网灌大
        this.o.log?.(ctx.authed
          ? `web error ${req.method} ${req.url}: ${(e as Error)?.stack ?? e}`
          : `web error before login: ${String((e as Error)?.message ?? e).split('\n')[0]}`);
        if (!res.headersSent) this.json(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    this.announced = this.buildId();
    this.heartbeat = setInterval(() => {
      for (const s of this.streams.keys()) s.write(': ping\n\n');
      // 页面文件换了（改 web/ 下的文件不用重启 daemon）：告诉开着的页面，它们会自己刷新
      const id = this.buildId();
      if (id !== this.announced) { this.announced = id; for (const s of this.streams.keys()) s.write(this.hello(id)); }
    }, o.heartbeatMs ?? 25_000);
    this.heartbeat.unref?.();
  }

  // 页面文件的版本：全部静态文件内容的指纹，任何一个文件变了它就变。
  // 每次只看文件的修改时间和大小，变了才重新读内容算指纹
  private buildId(): string {
    const files: [string, string][] = Object.entries(this.o.vendor);
    try { for (const n of fs.readdirSync(this.staticDir)) files.push([n, path.join(this.staticDir, n)]); } catch { /* 目录不在：只算库文件 */ }
    files.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const stats = files.map(([name, file]) => {
      try { const st = fs.statSync(file); return st.isFile() ? `${name}:${st.mtimeMs}:${st.size}` : ''; } catch { return ''; }
    });
    const sig = stats.join('|');
    if (sig !== this.build.sig) {
      const h = crypto.createHash('sha1');
      files.forEach(([name, file], i) => {
        if (!stats[i]) return;
        try { const data = fs.readFileSync(file); h.update(name + '\0'); h.update(data); } catch { /* 刚被删 */ }
      });
      this.build = { sig, id: h.digest('base64url').slice(0, 12) };
    }
    return this.build.id;
  }

  private hello(build: string): string { return `data: ${JSON.stringify({ type: 'hello', build })}\n\n`; }

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => resolve((this.server.address() as AddressInfo).port));
    });
  }

  close(): Promise<void> {
    clearInterval(this.heartbeat);
    this.unsubscribe();
    for (const s of this.streams.keys()) s.end();
    this.streams.clear();
    return new Promise(r => { this.server.close(() => r()); this.server.closeAllConnections?.(); });
  }

  private isLocal(host: string): boolean { return LOCAL_HOSTS.has(host.replace(/:\d+$/, '')); }
  private allowedHost(host: string): boolean { return !!host && (host === this.publicHost || this.isLocal(host)); }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  private broadcast(ev: WebEvent): void {
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const s of this.streams.keys()) s.write(line);
  }

  // 在前台 = 有设备最近一次上报为可见，并且它的事件流还连着。多台设备里任意一台在前台就算
  private recompute(): void {
    const fg = [...this.streams.values()].some(c => this.visible.has(c));
    if (fg === this.foreground) return;
    this.foreground = fg;
    this.o.backend.setPageVisible(fg);
  }

  // 断开一条事件流：客户端断开和登出都走这里
  private dropStream(res: http.ServerResponse): void {
    this.streams.delete(res);
    res.end();
    this.recompute();
  }

  // 两种地址：
  // /v/<版本>/app.js 这样带版本的，页面里的脚本和样式都走它。版本对得上时内容永远不变，可以一直缓存、连问都不用问；
  // 不带版本的（页面本身、图标等）每次都来问，内容指纹没变就只回 304。
  // 之所以要带版本：经过 Cloudflare 时，脚本和样式上「每次都来问」会被它改写成缓存 4 小时，更新后浏览器拿不到新文件
  private serveStatic(req: http.IncomingMessage, res: http.ServerResponse, p: string): void {
    const build = this.buildId();
    const vm = /^\/v\/([\w-]+)(\/.+)$/.exec(p);
    if (vm) p = vm[2];
    let file = this.o.vendor[p];
    if (!file) {
      let rel: string;
      try { rel = decodeURIComponent(p); } catch { return this.json(res, 404, { error: 'not found' }); }
      if (rel === '/') rel = '/index.html';
      const abs = path.resolve(this.staticDir, '.' + rel);
      if (!abs.startsWith(this.staticDir + path.sep)) return this.json(res, 404, { error: 'not found' }); // 目录穿越
      file = abs;
    }
    let data: Buffer;
    try { data = fs.readFileSync(file); } catch { return this.json(res, 404, { error: 'not found' }); }
    const type = MIME[path.extname(file)] ?? 'application/octet-stream';
    if (vm) {
      // 版本对不上的是旧页面晚一步来取：照样给，但给的是现在的内容，不许缓存
      const cache = vm[1] === build ? 'public, max-age=31536000, immutable' : 'no-store';
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': type, 'cache-control': cache });
      res.end(data);
      return;
    }
    // 页面里引用的脚本和样式改成带版本的地址
    if (path.extname(file) === '.html') {
      data = Buffer.from(data.toString('utf8').replace(/\b(href|src)="\/([^"]+\.(?:js|css))"/g, `$1="/v/${build}/$2"`));
    }
    const etag = `"${crypto.createHash('sha1').update(data).digest('base64url')}"`;
    const headers = { ...SECURITY_HEADERS, etag, 'cache-control': 'no-cache' };
    if (etagMatches(req.headers['if-none-match'], etag)) { res.writeHead(304, headers); res.end(); return; }
    res.writeHead(200, { ...headers, 'content-type': type });
    res.end(data);
  }

  // 回复里的本机图片。哪些路径可以发由后端把关，这里只管按图片类型发出去
  private sendImage(res: http.ServerResponse, file: string): void {
    const type = IMAGE_MIME[path.extname(file).toLowerCase()];
    let data: Buffer;
    try { if (!type) throw new Error('not an image'); data = fs.readFileSync(file); } catch { return this.json(res, 404, { error: 'not found' }); }
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': type, 'cache-control': 'private, max-age=3600' });
    res.end(data);
  }

  private openStream(req: http.IncomingMessage, res: http.ServerResponse, cookie: string): void {
    res.writeHead(200, {
      ...SECURITY_HEADERS, 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    res.write(': ok\n\n');
    res.write(this.hello(this.buildId())); // 页面拿它和自己的版本比，不一样就刷新
    this.streams.set(res, cookie);
    req.on('close', () => this.dropStream(res));
    this.recompute();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, ctx: { authed: boolean }): Promise<void> {
    const host = req.headers.host ?? '';
    if (!this.allowedHost(host)) return this.json(res, 403, { error: 'forbidden host' }); // 防 DNS 重绑定
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://local'); } catch { throw new BadRequestError('请求地址不合法'); } // 如 //
    const p = url.pathname;
    const method = req.method ?? 'GET';

    if (!p.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') return this.json(res, 405, { error: 'method not allowed' });
      return this.serveStatic(req, res, p);
    }
    if (method !== 'GET' && method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });

    if (method === 'POST') {
      let originHost = '';
      try { originHost = new URL(String(req.headers.origin)).host; } catch { /* 缺失或非法 */ }
      if (!this.allowedHost(originHost)) return this.json(res, 403, { error: 'bad origin' });
    }
    // 请求体只在确认身份之后读；登录接口例外，靠大小上限兜着
    const readBody = async (): Promise<any> => {
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) { this.json(res, 415, { error: 'json only' }); return null; }
      return readJson(req);
    };

    const cookie = parseCookies(req.headers.cookie)[COOKIE];
    const ua = String(req.headers['user-agent'] ?? '未知设备');
    const secure = this.isLocal(host) ? '' : '; Secure';
    const auth = this.o.auth;
    const b = this.o.backend;

    if (method === 'POST' && p === '/api/login') {
      const body = await readBody();
      if (!body) return;
      const r = auth.login(typeof body.token === 'string' ? body.token : '', ua, this.isLocal(host));
      if (!r.ok) return this.json(res, r.reason === 'locked' ? 429 : 401, { error: r.reason });
      ctx.authed = true;
      res.setHeader('Set-Cookie', `${COOKIE}=${r.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DEVICE_MAX_AGE_S}${secure}`);
      this.o.log?.(`web login: ${ua}`);
      b.onDeviceLogin(ua);
      return this.json(res, 200, { ok: true });
    }
    if (!auth.verify(cookie)) return this.json(res, 401, { error: 'unauthorized' });
    ctx.authed = true;
    // 每次请求都重发 Cookie：浏览器里的 30 天也跟着顺延，和服务端的滑动过期一致（登出接口随后会覆盖成清除）
    res.setHeader('Set-Cookie', `${COOKIE}=${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DEVICE_MAX_AGE_S}${secure}`);

    if (method === 'GET') {
      if (p === '/api/events') return this.openStream(req, res, cookie!);
      if (p === '/api/sessions') return this.json(res, 200, b.listSessions(url.searchParams.get('project') || undefined));
      if (p === '/api/projects') return this.json(res, 200, b.listProjects());
      if (p === '/api/dirs') return this.json(res, 200, b.browseDirs(url.searchParams.get('dir') || undefined));
      if (p === '/api/archived') return this.json(res, 200, b.listArchived());
      if (p === '/api/devices') return this.json(res, 200, auth.devices(cookie));
      const im = /^\/api\/sessions\/([^/]+)\/image$/.exec(p);
      if (im) {
        const file = url.searchParams.get('p');
        if (!file) throw new BadRequestError('缺少图片路径');
        return this.sendImage(res, b.image(decodeSegment(im[1]), file));
      }
      const m = /^\/api\/sessions\/([^/]+)(\/history)?$/.exec(p);
      if (m) {
        const id = decodeSegment(m[1]);
        if (!m[2]) {
          const v = b.getSession(id);
          return v ? this.json(res, 200, v) : this.json(res, 404, { error: 'not found' });
        }
        const num = (k: string) => {
          const v = url.searchParams.get(k);
          if (v == null) return undefined;
          const n = Number(v);
          if (!Number.isFinite(n) || n < 0) throw new BadRequestError(`${k} 不合法`);
          return n;
        };
        const notices = url.searchParams.get('notices') === '1' ? { notices: true } : {};
        return this.json(res, 200, b.history(id, { before: num('before'), after: num('after'), ...notices }));
      }
      return this.json(res, 404, { error: 'not found' });
    }

    if (p === '/api/uploads') {
      if (!String(req.headers['content-type'] ?? '').startsWith('image/')) return this.json(res, 415, { error: 'image only' });
      const data = await readRaw(req, MAX_UPLOAD);
      if (!auth.verify(cookie)) { res.removeHeader('Set-Cookie'); return this.json(res, 401, { error: 'unauthorized' }); }
      return this.json(res, 200, { path: b.saveUpload(data) });
    }
    const body = await readBody();
    if (!body) return;
    // 等请求体的时候设备可能已被注销，再确认一次：否则被注销的设备能靠事先挂着的请求继续操作
    if (!auth.verify(cookie)) { res.removeHeader('Set-Cookie'); return this.json(res, 401, { error: 'unauthorized' }); }
    const clear = `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
    if (p === '/api/logout') {
      auth.logout(cookie!);
      this.visible.delete(cookie!);
      for (const [s, c] of this.streams) if (c === cookie) this.dropStream(s);
      this.recompute();
      res.setHeader('Set-Cookie', clear);
      return this.json(res, 200, { ok: true });
    }
    if (p === '/api/logout-all') {
      auth.logoutAll();
      this.visible.clear();
      for (const s of this.streams.keys()) this.dropStream(s);
      this.recompute();
      res.setHeader('Set-Cookie', clear);
      return this.json(res, 200, { ok: true });
    }
    if (p === '/api/visibility') {
      if (body.visible === true) this.visible.add(cookie!); else this.visible.delete(cookie!);
      this.recompute();
      return this.json(res, 200, { ok: true });
    }
    if (p === '/api/sessions') {
      if (typeof body.projectDir !== 'string' || !body.projectDir.trim()) throw new BadRequestError('缺少项目目录');
      return this.json(res, 200, await b.newSession(body.projectDir.trim(), requireText(body)));
    }
    const sm = /^\/api\/sessions\/([^/]+)\/(messages|stop|archive)$/.exec(p);
    if (sm) {
      const id = decodeSegment(sm[1]);
      if (sm[2] === 'archive') {
        if (typeof body.archived !== 'boolean') throw new BadRequestError('缺少 archived');
        if (!b.archive(id, body.archived)) throw new NotFoundError('会话不存在');
        return this.json(res, 200, { ok: true });
      }
      if (sm[2] === 'stop') return this.json(res, 200, { message: b.stop(id) });
      return this.json(res, 200, await b.sendMessage(id, requireText(body)));
    }
    const pm = /^\/api\/permissions\/([^/]+)$/.exec(p);
    if (pm) {
      const answer = parseAnswer(body);
      if (!answer) throw new BadRequestError('回答不合法');
      return b.answerPermission(decodeSegment(pm[1]), answer)
        ? this.json(res, 200, { ok: true })
        : this.json(res, 409, { error: 'already resolved' });
    }
    return this.json(res, 404, { error: 'not found' });
  }
}
