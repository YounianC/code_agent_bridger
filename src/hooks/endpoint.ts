import http from 'node:http';
import type { HookEvent, PermissionDecision } from '../types.js';

/** 登录链接；现在给不了时说明原因；null 表示没有这个功能或没配置 */
export type LoginLink = string | { error: string } | null;

export interface EndpointHandlers {
  onHookEvent(ev: HookEvent): void;
  onPermissionRequest(req: { sessionId: string; toolName: string; input: unknown }): Promise<PermissionDecision>;
  getStatus(): object;
  getLoginLink?(): LoginLink;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => d += c); req.on('end', () => resolve(d)); req.on('error', reject);
  });
}

export class BridgeServer {
  private server: http.Server;
  constructor(private handlers: EndpointHandlers) {
    this.server = http.createServer(async (req, res) => {
      try {
        if (req.method === 'POST' && req.url === '/hook') {
          this.handlers.onHookEvent(JSON.parse(await readBody(req)));
          res.writeHead(202).end();
        } else if (req.method === 'POST' && req.url === '/permission/request') {
          const decision = await this.handlers.onPermissionRequest(JSON.parse(await readBody(req)));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(decision));
        } else if (req.method === 'GET' && req.url === '/status') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(this.handlers.getStatus()));
        } else if (req.method === 'GET' && req.url === '/web/login-link') {
          // 给本机调试发一个登录链接，里面的令牌只在本机地址上有效。端口只监听本机还不够：
          // 浏览器里的网页能靠 DNS 重绑定读到响应，所以还要求 Host 是本机地址
          if (!LOCAL_HOSTS.has((req.headers.host ?? '').replace(/:\d+$/, ''))) { res.writeHead(403).end(); return; }
          const link = this.handlers.getLoginLink?.() ?? null;
          if (!link) res.writeHead(404).end();
          else if (typeof link === 'string') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: link }));
          else res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: link.error }));
        } else {
          res.writeHead(404).end();
        }
      } catch (e) {
        res.writeHead(400).end(String(e));
      }
    });
    this.server.requestTimeout = 0;       // 权限长轮询最长 30 分钟
    this.server.headersTimeout = 0;
  }
  listen(port: number): Promise<void> {
    return new Promise(r => this.server.listen(port, '127.0.0.1', () => r()));
  }
  close(): Promise<void> {
    return new Promise(r => this.server.close(() => r()));
  }
}
