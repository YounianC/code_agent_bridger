// 前端联调用：带假数据的网页服务。不碰真实的 daemon、飞书和 ~/.claude。
// 运行：npx tsx tests/helpers/web-demo.ts，然后打开打印出来的登录链接。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Registry } from '../../src/db.js';
import { isSyntheticText } from '../../src/catalog.js';
import type { HistoryItem } from '../../src/history.js';
import { WebAuth } from '../../src/web/auth.js';
import {
  BadRequestError, NotFoundError, type PendingView, type ProjectItem, type SessionGroups, type SessionView,
  type WebBackend, type WebEvent,
} from '../../src/web/backend.js';
import { WebServer, vendorFiles } from '../../src/web/server.js';
import { listDirs } from '../../src/web/browse.js';
import { saveUpload } from '../../src/web/uploads.js';

// 演示用的假主目录，给「选择电脑上的文件夹」翻
const demoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-demo-home-'));
for (const d of ['Code/api-server/src', 'Code/web-app', 'Code/空项目', 'Documents/笔记', 'Downloads', '.config/secret'])
  fs.mkdirSync(path.join(demoHome, d), { recursive: true });

const PORT = 8749;
const PAGE = 30;
const GAP = 2500; // 消息出队（或开始一轮）到写进转录的间隔，真实 daemon 要等 claude 启动
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const now = Date.now();

interface Demo { view: SessionView; items: HistoryItem[]; queued: string[]; run: number; pinned?: boolean }
const sessions = new Map<string, Demo>();
const listeners = new Set<(ev: WebEvent) => void>();
const emit = (ev: WebEvent) => { for (const l of listeners) l(ev); };

function add(id: string, title: string, projectDir: string, minutesAgo: number, items: HistoryItem[],
  extra: Partial<SessionView> & { pinned?: boolean } = {}) {
  const { pinned, ...view } = extra;
  // 条目的时间从最后一次对话往前排：每条隔 1 分钟，每 7 条隔半天，聊天里能看到时间行（含跨天的）。
  // 7 和每页 30 条错开：往前翻页时，接缝处有的要标时间、有的不用
  let at = now - minutesAgo * 60_000;
  for (let i = items.length - 1; i >= 0; i--) { items[i].at = at; at -= (items.length - i) % 7 === 0 ? 12 * 3600_000 : 60_000; }
  const last = [...items].reverse().find(i => i.kind === 'assistant') as { text: string } | undefined;
  sessions.set(id, {
    pinned, items, queued: [], run: 0,
    view: {
      id, title, project: path.basename(projectDir), projectDir, status: 'idle', driver: null,
      preview: (last?.text ?? '').replace(/\s+/g, ' ').slice(0, 80), lastAt: now - minutesAgo * 60_000,
      queued: 0, pending: null, archived: false, ...view,
    },
  });
}

const u = (text: string): HistoryItem => ({ kind: 'user', text, at: Date.now() });
const a = (text: string, images?: string[]): HistoryItem => ({ kind: 'assistant', text, at: Date.now(), ...(images ? { images } : {}) });
const demoImage = path.join(root, 'web', 'icon-180.png');       // 借用仓库里现成的图片
const goneImage = path.join(root, 'web', 'deleted-chart.png');  // 不存在：演示图片打不开的样子
const t = (...steps: string[]): HistoryItem => ({ kind: 'tools', steps, at: Date.now() });

const permission: PendingView = { requestId: 'r_demo_1', kind: 'permission', toolName: 'Bash', preview: 'rm -rf dist && npm run build' };
const choice: PendingView = {
  requestId: 'r_demo_2', kind: 'choice', toolName: 'AskUserQuestion', preview: '缓存放在哪一层？',
  options: [{ label: '网关层', description: '改动小，命中率一般' }, { label: '服务层', description: '命中率高，要处理失效' }, { label: '先不加' }],
};

add('s-perm', '修复登录超时', '/Users/demo/code/api-server', 2, [
  u('登录接口偶尔超时，帮我查一下'),
  t('🔍 Grep：login', '📖 Read：auth.ts', '📖 Read：session.ts'),
  a('问题在 `session.ts`：每次登录都同步刷新全部会话。\n\n我准备：\n\n1. 改成懒刷新\n2. 重新构建验证\n\n```ts\nif (session.expiresAt < now) await refresh(session);\n```'),
], { status: 'pending', driver: 'web', pending: permission });
add('s-choice', '给商品列表加缓存', '/Users/demo/code/api-server', 6, [
  u('商品列表接口太慢了，加个缓存'), a('加之前需要你定一下缓存放在哪一层。'),
], { status: 'pending', driver: 'feishu', pending: choice });
add('s-run', '手机端页面设计', '/Users/demo/code/bridge', 1, [
  u('做一个手机端页面'), t('📖 Read：daemon.ts'), a('我先看一下现有的飞书交互。'),
], { status: 'running', driver: 'desktop' });
add('s-pin', '重构支付回调', '/Users/demo/code/api-server', 180, [
  u('支付回调的重试逻辑太乱了'),
  a('整理成了三步：\n\n| 步骤 | 说明 |\n|---|---|\n| 验签 | 失败直接拒绝 |\n| 幂等 | 按订单号去重 |\n| 入账 | 失败进重试队列 |\n\n> 重试最多 5 次，间隔指数退避。'),
], { pinned: true, status: 'open' });
add('s-long', '梳理发布流程文档', '/Users/demo/code/docs-site', 1500,
  Array.from({ length: 80 }, (_, i) => (i % 2 ? a(`第 ${i} 条：这一步已经整理好了。`) : u(`第 ${i} 条：继续下一步`))));
add('s-old', '升级依赖版本', '/Users/demo/code/docs-site', 4000, [u('把依赖升到最新'), a('已升级 12 个依赖，测试全部通过。')]);
add('s-image', '画一张错误汇总图', '/Users/demo/code/docs-site', 30, [
  u('发一张图片给我'),
  a(`图片做好了，文件在：\n\n\`${demoImage}\``, [demoImage]),
  a(`另一张已经被删掉了：${goneImage}`, [goneImage]),
]);
// 超宽内容：标题、预览要单行省略，表格和代码只在气泡内横向滚动
add('s-wide', '把订单导出改成异步任务，顺便统一一下导出文件的命名规则和过期清理策略', '/Users/demo/code/docs-site', 5000, [
  u('https://example.com/' + 'very-long-path-segment-'.repeat(8)),
  a('| 字段 | 类型 | 说明 | 默认值 | 备注 |\n|---|---|---|---|---|\n| export_task_id | varchar(64) | 导出任务的唯一编号 | 无 | 由服务端生成，不接受客户端传入 |\n\n```bash\nnpm run export -- --from 2026-01-01 --to 2026-12-31 --format xlsx --output ./exports/orders.xlsx --verbose\n```'),
]);

const touch = (id: string, type: 'session' | 'activity' = 'session') => emit({ type, sessionId: id });

// 跑一轮。prompt 和真实 daemon 一样晚一步才进转录：这段时间里它既不在队列里、也不在转录里；
// 解析时会被过滤的文字（isSyntheticText）和写入前就被停掉的，永远不会出现
function run(id: string, text: string, prompt?: string) {
  const s = sessions.get(id)!;
  const n = ++s.run;
  s.view.status = 'running'; s.view.driver = 'web';
  touch(id);
  const answer = () => setTimeout(() => {
    if (s.run !== n) return; // 被停掉了
    s.items.push(t('📖 Read：README.md', '💻 Bash：npm test'), a(text));
    s.view.preview = text.slice(0, 80); s.view.lastAt = Date.now();
    touch(id, 'activity');
    finish(id);
  }, 1500);
  if (prompt == null) { answer(); return; }
  // 演示：以「崩溃」开头的消息，这一轮还没写转录就挂了
  if (prompt.startsWith('崩溃')) {
    setTimeout(() => {
      if (s.run !== n) return;
      emit({ type: 'notice', sessionId: id, text: '❌ claude 启动失败（演示）' });
      finish(id);
    }, 300);
    return;
  }
  setTimeout(() => {
    if (s.run !== n) return;
    if (!isSyntheticText(prompt)) s.items.push(u(prompt));
    touch(id, 'activity');
    answer();
  }, GAP);
}

// 一轮结束：排队的消息合并成一条接着跑，没有就空闲
function finish(id: string) {
  const s = sessions.get(id)!;
  s.run++;
  const next = s.queued.splice(0).join('\n\n');
  s.view.queued = 0;
  if (next) { run(id, `收到：${next}（演示回复）`, next); return; }
  s.view.status = 'idle'; s.view.driver = null;
  touch(id);
}

const get = (id: string) => {
  const s = sessions.get(id);
  if (!s) throw new NotFoundError('会话不存在');
  return s;
};

const backend: WebBackend = {
  listSessions(project): SessionGroups {
    const all = [...sessions.values()].sort((x, y) => y.view.lastAt - x.view.lastAt);
    const inProject = (s: Demo) => !project || s.view.projectDir === project;
    const attention = all.filter(s => s.view.status === 'pending');
    const running = all.filter(s => s.view.status === 'running');
    const rest = all.filter(s => !attention.includes(s) && !running.includes(s) && inProject(s) && !s.view.archived);
    return {
      attention: attention.map(s => s.view), running: running.map(s => s.view),
      pinned: rest.filter(s => s.pinned).map(s => s.view), recent: rest.filter(s => !s.pinned).map(s => s.view),
      archived: all.filter(s => s.view.archived).length,
    };
  },
  listProjects(): ProjectItem[] {
    const map = new Map<string, ProjectItem>();
    for (const { view: v } of sessions.values()) {
      const it = map.get(v.projectDir!) ?? { dir: v.projectDir!, name: v.project, sessions: 0, running: 0, pending: 0 };
      it.sessions++;
      if (v.status === 'running') it.running++;
      if (v.status === 'pending') it.pending++;
      map.set(v.projectDir!, it);
    }
    return [...map.values()];
  },
  browseDirs: dir => listDirs(dir, demoHome),
  listArchived: () => [...sessions.values()].filter(s => s.view.archived).map(s => s.view).sort((x, y) => y.lastAt - x.lastAt),
  archive(id, archived) {
    const s = sessions.get(id);
    if (!s) return false;
    s.view.archived = archived;
    touch(id);
    return true;
  },
  getSession: id => sessions.get(id)?.view ?? null,
  // 演示里的游标就是条目下标
  history(id, q) {
    const s = get(id);
    const n = s.items.length;
    const end = q.before ?? n;
    const start = Math.max(0, end - PAGE);
    // 演示：s-long 首屏带一条「重启中断」提示，用来检查页面会把 notices 显示成灰字
    const notices = q.before == null && id === 's-long' ? ['⚠️ daemon 重启，上一轮已中断，可重发消息'] : [];
    if (q.after != null) return { items: s.items.slice(q.after), startCursor: q.after, endCursor: n, queued: s.queued, notices: q.notices ? notices : [], session: s.view };
    return { items: s.items.slice(start, end), startCursor: start, endCursor: end, queued: s.queued, notices, session: s.view };
  },
  async sendMessage(id, text) {
    const s = get(id);
    if (s.view.pending) { backend.answerPermission(s.view.pending.requestId, { decision: 'deny', message: text }); return { status: 'answered' }; }
    s.view.archived = false; // 又用起来了：回到「最近」
    if (s.view.status === 'running') {
      s.queued.push(text); s.view.queued = s.queued.length;
      const desk = s.view.driver === 'desktop';
      emit({ type: 'notice', sessionId: id, text: desk ? '🖥️ 这个会话正在电脑上运行，已排队，等它跑完自动投递' : '⏳ 会话忙碌中，已排队' });
      touch(id);
      return { status: 'queued', reason: desk ? 'desktop-busy' : 'busy' };
    }
    run(id, `收到：${text}（演示回复）`, text);
    return { status: 'started' };
  },
  async newSession(projectDir, text) {
    if (!path.isAbsolute(projectDir)) throw new BadRequestError('项目目录必须是绝对路径');
    // 和真实 daemon 一样，目录不存在就拒绝；演示里目录都是假的，约定名字以 -deleted 结尾的算不存在
    if (projectDir.endsWith('-deleted')) throw new BadRequestError('项目目录不存在');
    const id = `s-new-${sessions.size}`;
    add(id, text.split('\n')[0].slice(0, 30), projectDir, 0, []);
    run(id, '新会话已经开始（演示回复）', text);
    return { sessionId: id };
  },
  stop(id) {
    const s = get(id);
    if (s.view.status !== 'running' || s.view.driver === 'desktop') return '这个会话没有可以远程停止的轮次';
    finish(id);
    return '🛑 已请求终止当前轮次';
  },
  answerPermission(requestId, answer) {
    const s = [...sessions.values()].find(x => x.view.pending?.requestId === requestId);
    if (!s) return false;
    s.view.pending = null;
    emit({ type: 'permission', sessionId: s.view.id, requestId, state: 'resolved' });
    const said = 'choice' in answer ? `已选择「${answer.choice}」` : answer.decision === 'allow' ? '已允许' : `已拒绝${answer.message ? `：${answer.message}` : ''}`;
    run(s.view.id, `${said}，按你的决定继续（演示回复）`);
    return true;
  },
  subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  setPageVisible(visible) { console.log(`页面在前台：${visible}`); },
  onDeviceLogin(ua) { console.log(`新设备登录：${ua}`); },
  saveUpload: data => saveUpload(data, path.join(demoHome, '.uploads')),
  image(id, file) {
    if (file.startsWith(path.join(fs.realpathSync(demoHome), '.uploads') + path.sep) || file.startsWith(path.join(demoHome, '.uploads') + path.sep)) return file;
    if (id !== 's-image' || (file !== demoImage && file !== goneImage)) throw new NotFoundError('图片不存在');
    return file;
  },
};

// 库文件位置固定：演示服务重启后登录态还在（会话数据是内存里的，重启即重置）
const auth = new WebAuth(new Registry(path.join(os.tmpdir(), 'bridge-web-demo.sqlite')));
const open = async () => {
  const srv = new WebServer({
    backend, auth, publicUrl: '', staticDir: path.join(root, 'web'), vendor: vendorFiles(root), log: s => console.log(s),
  });
  await srv.listen(PORT);
  return srv;
};
let server: WebServer | null = await open();
// 模拟断网：kill -USR2 <pid> 关掉端口，再来一次恢复。进程不退出，登录令牌和会话数据都还在
process.on('SIGUSR2', async () => {
  const old = server;
  server = null;
  if (old) await old.close(); else server = await open();
  console.log(server ? '端口已恢复' : '端口已关闭');
});
setInterval(() => {}, 60_000); // 端口关着的时候也不让进程退出
console.log('演示服务已启动（假数据）。登录链接（每个只能用一次，5 分钟内有效）：');
for (let i = 0; i < 3; i++) console.log(`  http://127.0.0.1:${PORT}/#/login?t=${auth.issueLoginToken()}`);
