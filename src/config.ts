import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type PermissionMode = 'auto' | 'manual' | 'acceptEdits' | 'dontAsk' | 'bypassPermissions';

export interface BridgeConfig {
  appId: string; appSecret: string;
  ownerOpenId: string; // 空串表示还没配对
  pairingCode?: string; // setup 未填 open_id 时生成；在飞书单聊里发这个码即绑定发送者为 owner，用后清空
  port: number; maxConcurrent: number;
  projectsDir: string; claudeBin: string; bridgeDir: string;
  queueWhenActive: boolean; // true 时本地活跃会话的飞书消息先排队；默认 false 直接投递
  permissionMode: PermissionMode; // headless 续跑的权限模式，原样传给 claude --permission-mode
  chrome: boolean; // true 时给 claude 加 --chrome，接入 Claude in Chrome 浏览器扩展
  webPort: number;   // 手机网页服务端口，只监听 127.0.0.1
  publicUrl: string; // 公网隧道地址（如 https://bridge.example.com）；空串表示还没配置
}

export function defaultsFor(bridgeDir: string) {
  return {
    port: 8747, maxConcurrent: 4, // 话题模式下多个会话并行
    projectsDir: path.join(os.homedir(), '.claude', 'projects'),
    claudeBin: 'claude', bridgeDir,
    queueWhenActive: false,
    permissionMode: 'auto' as const, // CLI 原生 auto，对齐 GUI
    chrome: true, // headless 默认不加载浏览器工具，需显式 --chrome
    webPort: 8748,
    publicUrl: '',
  };
}

// publicUrl 的解析结果：没配置是 null；写错了给出原因，由调用方提示（不能悄悄当成没配置）
export type PublicUrl = { base: string; host: string } | { error: string } | null;

export function parsePublicUrl(raw: unknown): PublicUrl {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') return { error: `publicUrl 必须是字符串，现在是 ${JSON.stringify(raw)}` };
  let u: URL | null = null;
  try { u = new URL(raw); } catch { /* 下面统一提示 */ }
  if (!u || !/^https?:$/.test(u.protocol)) return { error: `publicUrl「${raw}」不是完整的网址，要以 https:// 开头，如 https://bridge.example.com` };
  if (u.pathname !== '/' || u.search || u.hash) return { error: `publicUrl「${raw}」只能写到域名，后面不能带路径或参数` };
  return { base: u.href.replace(/\/$/, ''), host: u.host };
}

const file = (dir: string) => path.join(dir, 'config.json');

export function loadConfig(bridgeDir = path.join(os.homedir(), '.bridge')): BridgeConfig {
  if (!fs.existsSync(file(bridgeDir))) throw new Error('config not found, run: bridge setup');
  const raw = JSON.parse(fs.readFileSync(file(bridgeDir), 'utf8'));
  return { ...defaultsFor(bridgeDir), ...raw };
}

export function saveConfig(cfg: Partial<BridgeConfig>, bridgeDir: string): void {
  fs.mkdirSync(bridgeDir, { recursive: true });
  const existing = fs.existsSync(file(bridgeDir))
    ? JSON.parse(fs.readFileSync(file(bridgeDir), 'utf8')) : {};
  fs.writeFileSync(file(bridgeDir), JSON.stringify({ ...existing, ...cfg }, null, 2));
  fs.chmodSync(file(bridgeDir), 0o600);
}
