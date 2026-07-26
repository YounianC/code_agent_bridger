import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Tier } from './types.js';

export interface BridgeConfig {
  appId: string; appSecret: string; ownerOpenId: string;
  port: number; maxConcurrent: number; defaultTier: Tier;
  projectsDir: string; claudeBin: string; bridgeDir: string;
  queueWhenActive: boolean; // true 时本地活跃会话的飞书消息先排队；默认 false 直接投递
  permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions'; // headless 续跑的权限模式
}

export function defaultsFor(bridgeDir: string) {
  return {
    port: 8747, maxConcurrent: 2, defaultTier: 'normal' as Tier,
    projectsDir: path.join(os.homedir(), '.claude', 'projects'),
    claudeBin: 'claude', bridgeDir,
    queueWhenActive: false,
    permissionMode: 'acceptEdits' as const, // 文件编辑自动放行，Bash/危险操作仍走审批卡片
  };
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
