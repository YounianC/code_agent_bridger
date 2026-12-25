#!/usr/bin/env node
import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig, parsePublicUrl, saveConfig } from './config.js';
import { Registry } from './db.js';
import { BridgeDaemon } from './daemon.js';
import { FeishuClient } from './feishu/client.js';
import { mergeHooks } from './install-hooks.js';
import { WebAuth } from './web/auth.js';
import { loginLinks } from './web/login-link.js';
import { WebServer, vendorFiles } from './web/server.js';

const bridgeDir = path.join(os.homedir(), '.bridge');
const here = path.dirname(fileURLToPath(import.meta.url));

async function setup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const appId = (await rl.question('飞书 App ID: ')).trim();
  const appSecret = (await rl.question('飞书 App Secret: ')).trim();
  const ownerOpenId = (await rl.question('你的 open_id（ou_ 开头；不知道就直接回车，稍后用配对码绑定）: ')).trim();
  rl.close();
  if (!ownerOpenId) {
    const pairingCode = String(randomInt(100000, 1000000));
    saveConfig({ appId, appSecret, ownerOpenId: '', pairingCode }, bridgeDir);
    console.log(`配置已保存。配对码：${pairingCode}`);
    console.log('等 bridge start 运行、飞书应用版本发布后，在飞书单聊里把这 6 位数字发给机器人，即完成绑定。');
    return;
  }
  saveConfig({ appId, appSecret, ownerOpenId, pairingCode: '' }, bridgeDir);
  const feishu = new FeishuClient({ appId, appSecret });
  const { messageId } = await feishu.sendCard(ownerOpenId, {
    header: { title: { tag: 'plain_text', content: '✅ bridge 配置成功' }, template: 'green' },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: '收到这条消息说明配置正确。给机器人发「菜单」开始使用。' } }],
  });
  console.log(`配置已保存，测试消息已发送（${messageId}）`);
}

function installHooks() {
  fs.mkdirSync(bridgeDir, { recursive: true });
  fs.copyFileSync(path.join(here, '..', 'assets', 'hook.js'), path.join(bridgeDir, 'hook.js'));
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
  const hookCmd = `node ${path.join(bridgeDir, 'hook.js')}`;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(mergeHooks(settings, hookCmd), null, 2));
  console.log('hooks 已写入 ~/.claude/settings.json（幂等）');
}

async function start() {
  const cfg = loadConfig(bridgeDir);
  const logPath = path.join(bridgeDir, 'bridge.log');
  const log = (s: string) => {
    const line = `[${new Date().toISOString()}] ${s}`;
    console.log(line);
    try { fs.appendFileSync(logPath, line + '\n'); } catch {}
  };
  const registry = new Registry(path.join(bridgeDir, 'bridge.db'));
  const auth = new WebAuth(registry);
  let webDown: string | null = '还在启动，稍后再试'; // 监听成功后清空；失败则换成原因
  const links = loginLinks({ auth, publicUrl: cfg.publicUrl, webPort: cfg.webPort, down: () => webDown });
  const daemon = new BridgeDaemon({
    cfg, registry,
    feishu: new FeishuClient(cfg),
    mcpEntry: path.join(here, 'permission-mcp.js'),
    log,
    loginLink: links.publicLink,
    localLoginLink: links.localLink,
  });
  await daemon.start();
  log(`bridged 已启动，端口 ${cfg.port}`);
  const web = new WebServer({
    backend: daemon.webBackend(), auth, publicUrl: cfg.publicUrl,
    staticDir: path.join(here, '..', 'web'), vendor: vendorFiles(path.join(here, '..')), log,
  });
  try {
    await web.listen(cfg.webPort);
    webDown = null;
    const pub = parsePublicUrl(cfg.publicUrl);
    const where = !pub ? '（还没配置 publicUrl）' : 'base' in pub ? `，公网地址 ${pub.base}` : '（publicUrl 配置有误，只能在本机访问）';
    log(`手机网页服务已启动：127.0.0.1:${cfg.webPort}${where}`);
  } catch (e) {
    // 端口被占用等：不影响飞书功能
    webDown = `启动失败：${(e as Error)?.message ?? e}`;
    log(`手机网页服务启动失败，已跳过：${(e as Error)?.message ?? e}`);
  }
  if (!cfg.ownerOpenId) log(`尚未配对：在飞书单聊里给机器人发送配对码 ${cfg.pairingCode ?? '（缺失，请重新运行 bridge setup）'}`);
  const shutdown = async () => { await web.close().catch(() => {}); await daemon.stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function status() {
  const cfg = loadConfig(bridgeDir);
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/status`);
    console.log(JSON.stringify(await res.json(), null, 2));
  } catch { console.log('daemon 未运行'); }
}

function logs() {
  const p = path.join(bridgeDir, 'bridge.log');
  if (!fs.existsSync(p)) { console.log('暂无日志'); return; }
  console.log(fs.readFileSync(p, 'utf8').split('\n').slice(-50).join('\n'));
}

// 本机调试用：不经过飞书，直接向正在运行的 daemon 要一个登录链接
async function webLink() {
  const cfg = loadConfig(bridgeDir);
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/web/login-link`);
    if (res.status === 503) { console.log(((await res.json()) as { error: string }).error); return; }
    if (!res.ok) { console.log('daemon 没有提供登录链接（版本过旧？）'); return; }
    console.log(((await res.json()) as { url: string }).url);
    console.log('链接 5 分钟内有效，只能使用一次。只在这台 Mac 上有效，换成公网地址不能登录。');
  } catch { console.log('daemon 未运行'); }
}

const cmd = process.argv[2];
const commands: Record<string, () => void | Promise<void>> = {
  setup, 'install-hooks': installHooks, start, status, logs, 'web-link': webLink,
};
if (cmd && commands[cmd]) { await commands[cmd](); }
else { console.log('用法: bridge <setup|install-hooks|start|status|logs|web-link>'); process.exit(cmd ? 1 : 0); }
