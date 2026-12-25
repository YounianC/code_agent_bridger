// 手机网页客户端：原生 ES 模块，不打包。
// 聊天内容都从接口拉（转录是唯一来源），事件流只是「有变化」的通知。
import { marked } from './vendor/marked.js';
import DOMPurify from './vendor/purify.js';
import { needStamp, stampText } from './stamp.js';

// 这份代码的版本：取自自己的地址 /v/<版本>/app.js（页面里的引用由服务端改成了带版本的）
const BUILD = /^\/v\/([^/]+)\//.exec(new URL(import.meta.url).pathname)?.[1] ?? '';

const $app = document.getElementById('app');
const $sheet = document.getElementById('sheet-root');
const $toast = document.getElementById('toast');
const $ = id => document.getElementById(id);

// 手动添加的项目目录。存的内容坏了就当没有，不能让整个页面打不开
function loadDirs() {
  try {
    const v = JSON.parse(localStorage.getItem('bridge.dirs') || '[]');
    return Array.isArray(v) ? v.filter(d => typeof d === 'string') : [];
  } catch { return []; }
}

const state = {
  project: localStorage.getItem('bridge.project') || '',             // 项目筛选（目录）；空串是全部
  extraDirs: loadDirs(), // 手动添加、还没有会话的项目目录
  groups: null,   // 会话列表的四组
  projects: [],
  query: '', searching: false,
  chat: null,     // 打开着的会话，见 openChat
  es: null, retry: 0, retryTimer: null,
};

// ---- 小工具 ----

// 建 DOM 节点。文字一律当文本插入、不拼 HTML：来自转录的内容不会被当成标签执行
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false && c !== '') el.append(c);
  return el;
}

// 内容没变就不重画：定时刷新时不丢正在进行的点击，也不重置卡片里的滚动位置
function redraw(el, data, build) {
  const key = JSON.stringify(data);
  if (el.drawnKey === key) return;
  el.drawnKey = key;
  el.replaceChildren(...build().filter(Boolean));
}

// 图标用内联 SVG：⌕、⚙ 这类字符在不同手机字体里大小不一，还可能变成 emoji
const iconBox = (x, y) => `M${x + 2} ${y}h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2Z`;
const ICONS = {
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z', 'M20 20l-3.5-3.5'],
  settings: ['M4 7h10M18 7h2M4 17h2M10 17h10', 'M16 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z', 'M8 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z'],
  down: ['M6 9l6 6 6-6'],
  right: ['M9 6l6 6-6 6'],
  back: ['M15 5l-7 7 7 7'],
  plus: ['M12 5v14M5 12h14'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  send: ['M12 19V5M5.5 11.5L12 5l6.5 6.5'],
  phone: ['M9.5 3h5A2.5 2.5 0 0 1 17 5.5v13a2.5 2.5 0 0 1-2.5 2.5h-5A2.5 2.5 0 0 1 7 18.5v-13A2.5 2.5 0 0 1 9.5 3Z', 'M11 17.5h2'],
  grid: [iconBox(4, 4), iconBox(13, 4), iconBox(4, 13), iconBox(13, 13)],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  archive: ['M4 6h16v4H4Z', 'M6 10v8a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-8', 'M10 14h4'],
  restore: ['M5 9h9a5 5 0 0 1 0 10H9', 'M9 5L5 9l4 4'],
  image: ['M5 5h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z', 'M4 16l4.5-4.5 4 4 2.5-2.5 5 5', 'M15 9.5h.01'],
  folder: ['M4 7.5a2 2 0 0 1 2-2h3.6l2 2H18a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z'],
};
function icon(name, size = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon ${size}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICONS[name]) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const enc = encodeURIComponent;
const onLoginPage = () => location.hash.startsWith('#/login');

async function api(path, body) {
  // body 是 Blob 就原样传（上传图片），否则当 JSON
  const res = await fetch(path, body === undefined ? {} : body instanceof Blob ? {
    method: 'POST', headers: { 'content-type': body.type }, body,
  } : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).catch(() => { throw new Error('网络不通'); }); // 浏览器自带的报错是英文
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login' && !onLoginPage()) showLogin('', '需要先登录');
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

let toastTimer;
function toast(text) {
  $toast.textContent = text;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 3200);
}

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} 天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

// 正文里的 HTML 标签按原样显示成文字：聊的就是代码，标签不该消失；
// 真渲染出来的话，<style> 会改掉整个页面，id="tail" 会和页面自己的元素撞名
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
marked.use({ renderer: {
  html: ({ text }) => (/^<br\s*\/?>$/i.test(text.trim()) ? '<br>' : esc(text)), // 表格里换行常用 <br>
  // CSP 不允许加载外部图片，本机路径的图片网页也读不到：网址变成链接，其余只留文字
  image: ({ href, text }) => (/^https?:/i.test(href) ? `<a href="${esc(href)}">🖼️ ${esc(text || href)}</a>` : `🖼️ ${esc(text || href)}`),
} });

// Markdown 先渲染再消毒；链接一律新窗口打开
DOMPurify.addHook('afterSanitizeAttributes', node => {
  if (node.tagName === 'A') { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
});
function mdNode(text) {
  const el = h('div', { class: 'md' });
  el.innerHTML = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }));
  return el;
}

const DRIVER = { web: '手机', feishu: '飞书', desktop: '电脑' };
function statusText(s) {
  if (s.status === 'pending') return '需要你处理';
  if (s.status === 'running') return s.driver ? `运行中 · ${DRIVER[s.driver]}` : '运行中';
  return s.status === 'open' ? '电脑上已打开' : '';
}

// 项目头像：名字里前两个词的首字母（只有一个词就取前两个字），颜色按目录固定，同一个项目到哪儿都是同一个颜色
function initials(name) {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const first = w => [...w][0];
  return (words.length > 1 ? first(words[0]) + first(words[1]) : [...(words[0] || '?')].slice(0, 2).join('')).toUpperCase();
}
// 已知的项目按目录排序后轮流分颜色，相邻的项目不撞色；列表还没到的时候先按目录算一个
function avatar(name, dir) {
  let n = allProjects().map(p => p.dir).sort().indexOf(dir);
  if (n < 0) { n = 0; for (const ch of dir || name) n = (n * 31 + ch.codePointAt(0)) % 9973; }
  return h('span', { class: `avatar c${n % 6}`, 'aria-hidden': 'true' }, initials(name));
}
const chip = (text, color = '') => h('span', { class: `chip ${color}`.trim() }, text);
// 标题加一行说明，列表行、头部、弹层里的选项都是这个结构
const twoLines = (title, sub) => h('span', { class: 'row-main' }, h('span', { class: 'row-title' }, title), h('span', { class: 'row-sub' }, sub));
const shortDir = dir => dir.replace(/^\/(?:Users|home)\/[^/]+/, '~');

// onClose：右上角按钮不是关掉弹层，而是回到上一步（比如从选文件夹回到新会话）
function openSheet(title, body, closeLabel = '完成', onClose = () => closeSheet()) {
  closeSheet(true); // 接着就要开新的，旧的不等退场
  $sheet.append(h('div', { class: 'overlay', onclick: e => { if (e.target === e.currentTarget) closeSheet(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-label': title },
      h('span', { class: 'grab', 'aria-hidden': 'true' }),
      h('div', { class: 'sheet-head' }, h('h2', {}, title),
        h('button', { class: 'btn text', type: 'button', onclick: () => onClose() }, closeLabel)),
      body)));
}
function closeSheet(now = false) {
  for (const el of [...$sheet.children]) { if (now) el.remove(); else leave(el); }
}

// 关掉的东西先播完退场动画再移走（样式见 .closing）。动画没播的话有定时兜底，不会留在页面上挡着
function leave(el) {
  if (el.classList.contains('closing')) return;
  el.classList.add('closing');
  el.addEventListener('animationend', e => { if (e.target === el) el.remove(); });
  setTimeout(() => el.remove(), 400);
}

// 进场动画：路由切换时记下这次怎么进，由真正画出页面的那一步取走，只播一次（定时刷新重画不播）
let entering = '';
let lastView = ''; // 上一个页面：'list' / 'chat'，用来决定从哪边进
function takeEnter() { const v = entering; entering = ''; return v; }

// iOS 上要有触摸监听，按下时的 :active 样式才会生效
document.addEventListener('touchstart', () => {}, { passive: true });

// 服务端给的项目，加上手动添加、还没有会话的目录
function allProjects() {
  const known = new Set(state.projects.map(p => p.dir));
  return [...state.projects, ...state.extraDirs.filter(d => !known.has(d)).map(emptyProject)];
}
const emptyProject = dir => ({ dir, name: dir.split('/').filter(Boolean).pop() || dir, sessions: 0, running: 0, pending: 0 });

// ---- 登录 ----

function showLogin(token, message) {
  stopStream();
  state.chat = null; state.groups = null;
  chats.clear(); // 登出后不留聊天内容
  lastView = '';
  closeSheet();
  history.replaceState(null, '', '#/login'); // 令牌不留在地址栏和历史记录里
  document.title = 'Bridge';
  const btn = h('button', { class: 'btn primary big block', onclick: async () => {
    btn.disabled = true; btn.textContent = '登录中…';
    try {
      await api('/api/login', { token });
      history.replaceState(null, '', '#/');
      route();
    } catch (e) {
      if (e.status === 401) { // 只有 401 说明链接作废了；这台设备可能本来就登录着
        if (!await enterIfLoggedIn()) showLogin('', '链接已失效或已被使用');
        return;
      }
      showLogin(token, e.status === 429 ? '尝试次数过多，请 10 分钟后再试'
        : e.status ? `服务器出错（HTTP ${e.status}），请稍后再试` : '网络不通，请检查网络后再试');
    }
  } }, '登录此设备');
  const fact = (k, v) => h('div', { class: 'fact' }, h('span', {}, k), h('span', {}, v));
  $app.replaceChildren(h('main', { class: 'login' },
    h('span', { class: 'logo', 'aria-hidden': 'true' }, icon('phone', 's32')),
    h('div', { class: 'login-text' },
      h('h1', {}, '登录这台设备'),
      h('p', {}, '登录后，这台设备可以查看你 Mac 上的 Claude 会话，并发消息驱动它们。')),
    message && h('p', { class: 'warn' }, message),
    token && h('div', { class: 'facts' },
      fact('连接到', location.host), fact('本设备', uaName(navigator.userAgent)), fact('登录有效期', '30 天')),
    token
      ? h('div', { class: 'login-go' }, btn,
        h('p', { class: 'hint' }, '链接 5 分钟内有效，只能使用一次。', h('br'), '不是你本人操作？直接关闭这个页面。'))
      : h('p', { class: 'hint' }, '在飞书给机器人发「网页」，用收到的链接登录。')));
}

// 登录态还有效就直接进列表，返回是否进去了
async function enterIfLoggedIn() {
  try { await api('/api/projects'); } catch { return false; }
  if (!onLoginPage()) return true; // 等响应的时候已经去别处了
  history.replaceState(null, '', '#/');
  route();
  return true;
}

// ---- 路由 ----

function route() {
  const hash = location.hash || '#/';
  if (hash.startsWith('#/login')) {
    const token = new URLSearchParams(hash.split('?')[1] || '').get('t') || '';
    showLogin(token);
    if (!token) enterIfLoggedIn();
    return;
  }
  closeSheet();
  startStream();
  maybeUpdate(); // 切换页面是个没在操作的空档
  const m = /^#\/s\/([^/?]+)/.exec(hash);
  return m ? openChat(decodeURIComponent(m[1])) : openList();
}

// ---- 换上新版本 ----

// 服务端的页面文件换了：趁没在操作的时候自己刷新，地址不变，还停在原来的页面上。
// 每次连上事件流（包括从后台回到前台）服务端都会报一次版本，开着的时候文件变了也会报。
// 开着弹层、输入框里有字、有消息还没发出去或发送失败时先不动，等切换页面或下次报版本时再看
let latestBuild = '';
function maybeUpdate() {
  if (!BUILD || !latestBuild || latestBuild === BUILD || onLoginPage()) return;
  const busy = !!$sheet.querySelector('.overlay:not(.closing)') || !!$('msg-input')?.value.trim() || !!$('search')?.value
    || [...outbox.values()].some(b => b.msgs.some(m => m.state !== 'sent'));
  if (busy) return;
  // 为同一个版本只刷一次：刷完还是旧的说明新文件被缓存挡在了外面，再刷也没用，别来回闪
  try {
    if (sessionStorage.getItem('bridge.updated') === latestBuild) return;
    sessionStorage.setItem('bridge.updated', latestBuild);
  } catch { return; }
  location.reload();
}

// ---- 事件流 ----

const BACKOFF = [1000, 2000, 5000, 10000];

function setOffline(offline) {
  document.body.classList.toggle('offline', offline);
  renderSub();
}

function startStream() {
  if (state.es) return;
  clearTimeout(state.retryTimer);
  const es = new EventSource('/api/events');
  state.es = es;
  es.onopen = () => {
    state.retry = 0;
    setOffline(false);
    reportVisible();
    if (state.chat) pullNew(); // 断线期间可能漏了通知，重连后补拉
    scheduleListRefresh(0);
  };
  es.onmessage = e => { try { onEvent(JSON.parse(e.data)); } catch { /* 忽略坏数据 */ } };
  es.onerror = () => {
    es.close();
    state.es = null;
    setOffline(true);
    const wait = BACKOFF[Math.min(state.retry++, BACKOFF.length - 1)];
    state.retryTimer = setTimeout(async () => {
      // 先用普通接口确认登录还有效：失效会跳登录页；网络不通则继续退避重连
      try { await api('/api/projects'); } catch (e) { if (e.status === 401) return; }
      if (!onLoginPage() && document.visibilityState === 'visible') startStream();
    }, wait);
  };
}

function stopStream() {
  clearTimeout(state.retryTimer);
  state.es?.close();
  state.es = null;
  setOffline(false);
}

function onEvent(ev) {
  if (ev.type === 'hello') { latestBuild = ev.build; maybeUpdate(); return; }
  const c = state.chat;
  const mine = c && c.id === ev.sessionId;
  if (ev.type === 'notice') { if (mine) addNote(ev.text); return; }
  if (mine) pullNew();
  scheduleListRefresh(ev.type === 'activity' ? 1500 : 300);
}

let listTimer = null;
function scheduleListRefresh(delay) {
  if (listTimer) return;
  listTimer = setTimeout(() => { listTimer = null; refreshList().catch(() => {}); }, delay);
}

// 告诉服务端页面是否在前台：它据此决定要不要往飞书发提醒
function reportVisible() {
  fetch('/api/visibility', {
    method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ visible: document.visibilityState === 'visible' }),
  }).catch(() => {});
}

document.addEventListener('visibilitychange', () => {
  if (onLoginPage()) return;
  if (document.visibilityState === 'visible') { startStream(); return; } // 连上后会上报可见并补拉数据
  reportVisible();
  stopStream(); // 手机浏览器在后台时连接不可靠：主动断开，回到前台再连
});

// 兜底轮询：事件流经过隧道可能被缓冲或中断。有轮次在跑的会话每 4 秒拉一次增量，列表每 30 秒刷新一次
setInterval(() => {
  const c = state.chat;
  if (document.visibilityState === 'visible' && !onLoginPage() && c && ['running', 'pending'].includes(c.session?.status)) pullNew();
}, 4000);
setInterval(() => {
  if (document.visibilityState === 'visible' && !onLoginPage() && !state.chat) scheduleListRefresh(0);
}, 30000);

// ---- 会话列表 ----

async function refreshList() {
  const q = state.project ? `?project=${enc(state.project)}` : '';
  const [groups, projects] = await Promise.all([api('/api/sessions' + q), api('/api/projects')]);
  state.projects = projects;
  if (state.project && !allProjects().some(p => p.dir === state.project)) {
    // 筛选的项目已经不存在了：退回全部
    state.project = '';
    localStorage.setItem('bridge.project', '');
    return refreshList();
  }
  state.groups = groups;
  if (onLoginPage()) return;
  if (state.chat) renderStrip(); else renderList();
}

function setProject(dir) {
  state.project = dir;
  localStorage.setItem('bridge.project', dir);
  closeSheet();
  refreshList().catch(e => toast('加载失败：' + e.message));
}

function openList() {
  state.chat = null;
  document.title = 'Bridge';
  entering = lastView === 'chat' ? ' enter back' : ' enter'; // 从聊天页回来：从左边滑回
  lastView = 'list';
  if (state.groups) renderList();
  else $app.replaceChildren(h('main', { class: 'page' }, h('p', { class: 'empty' }, '加载中…')));
  refreshList().catch(e => { if (e.status !== 401) toast('加载失败：' + e.message); });
}

// 页面骨架只建一次，之后只重画会变的部分：搜索框不会因为列表刷新而丢掉焦点
function renderList() {
  if (!$('groups')) {
    $app.replaceChildren(h('main', { class: 'page' + takeEnter() },
      h('header', { class: 'top' },
        h('button', { class: 'switcher', type: 'button', title: '切换项目', onclick: openProjects },
          h('span', { class: 'switcher-title' }, h('span', { id: 'switcher-name', class: 'ellipsis' }), icon('down', 's18')),
          h('span', { id: 'sub', class: 'sub' })),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': '搜索会话', onclick: toggleSearch }, icon('search')),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': '设置', onclick: openSettings }, icon('settings'))),
      h('div', { id: 'search-box', class: 'searchbox', hidden: !state.searching }, icon('search', 's18'), h('input', {
        id: 'search', class: 'field', type: 'search', placeholder: '搜索标题或项目', 'aria-label': '搜索会话',
        value: state.query, oninput: e => { state.query = e.target.value; renderGroups(); },
      })),
      h('div', { id: 'groups' }),
      h('button', { class: 'fab', type: 'button', onclick: () => openNewSession() }, icon('plus', 'bold'), '新会话')));
  }
  const proj = allProjects().find(p => p.dir === state.project);
  $('switcher-name').textContent = proj ? proj.name : '全部项目';
  renderSub();
  renderGroups();
}

function renderSub() {
  const el = $('sub');
  if (!el || !state.groups) return;
  const offline = document.body.classList.contains('offline');
  const n = state.groups.running.length;
  el.replaceChildren(h('span', { class: 'dot ' + (offline ? 'pending' : 'online') }),
    (offline ? 'Mac 连接中断' : 'Mac 在线') + (n ? ` · ${n} 个会话运行中` : ''));
}

function toggleSearch() {
  state.searching = !state.searching;
  const el = $('search');
  $('search-box').hidden = !state.searching;
  if (state.searching) { el.focus(); return; }
  state.query = ''; el.value = '';
  renderGroups();
}

// 行尾：正在跑的标出是谁在驱动，需要处理、电脑上开着的各有标签，其余显示最近活动时间
function rowSide(s) {
  if (s.status === 'running') return chip(DRIVER[s.driver] || '运行中', s.driver === 'web' ? 'blue' : '');
  if (s.status === 'pending') return chip('待处理', 'amber');
  if (s.status === 'open') return chip('电脑已打开');
  return h('span', { class: 'row-time' }, ago(s.lastAt));
}

function sessionRow(s) {
  const sub = [s.project, s.queued ? `排队 ${s.queued}` : '', s.preview].filter(Boolean).join(' · ');
  return h('a', { class: 'row', href: `#/s/${enc(s.id)}` }, avatar(s.project, s.projectDir), twoLines(s.title, sub), rowSide(s));
}

// 挂起请求的操作按钮：审批是「允许 / 拒绝」，选择题是一排选项
function pendingActions(p) {
  if (p.kind === 'choice') {
    return h('div', { class: 'options' }, p.options.map(o => h('button', { class: 'option', type: 'button', onclick: () => answer(p.requestId, { choice: o.label }) },
      h('strong', {}, o.label), o.description && h('span', {}, o.description))));
  }
  return h('div', { class: 'actions' },
    h('button', { class: 'btn dark', type: 'button', onclick: () => answer(p.requestId, { decision: 'allow' }) }, '允许'),
    h('button', { class: 'btn light', type: 'button', onclick: () => answer(p.requestId, { decision: 'deny' }) }, '拒绝'));
}

function attentionCard(s) {
  const p = s.pending;
  return h('div', { class: 'attn' },
    h('a', { class: 'attn-head', href: `#/s/${enc(s.id)}` },
      avatar(s.project, s.projectDir),
      twoLines(s.title, [s.project, p.kind === 'choice' ? '等你选择' : `请求执行 ${p.toolName}`].filter(Boolean).join(' · ')),
      h('span', { class: 'row-time' }, ago(s.lastAt))),
    h('pre', { class: 'cmd' }, p.preview),
    pendingActions(p));
}

function renderGroups() {
  const g = state.groups;
  const q = state.query.trim().toLowerCase();
  const pick = list => (q ? list.filter(s => s.title.toLowerCase().includes(q) || s.project.toLowerCase().includes(q)) : list);
  // 只有「需要你处理」带数量：那是要动手的，其余几组数一数没有意义
  const section = (title, list, body, attention) => list.length > 0 && h('section', { class: attention ? 'group attention' : 'group' },
    h('h2', {}, title, attention && h('span', { class: 'badge' }, String(list.length))), body(list));
  const card = list => h('div', { class: 'card' }, list.map(sessionRow));
  // 分钟数也算进去：「几分钟前」这类文字要跟着走
  redraw($('groups'), [g, q, state.project, Math.floor(Date.now() / 60000)], () => {
    const parts = [
      section('需要你处理', pick(g.attention), list => list.map(attentionCard), true),
      section('运行中', pick(g.running), card),
      section('置顶', pick(g.pinned), card),
      section('最近', pick(g.recent), card),
    ].filter(Boolean);
    const empty = text => h('p', { class: 'empty' }, text);
    if (q) return parts.length ? parts : [empty('没有匹配的会话')];
    // 归档过会话才有这个入口，排在最下面
    const archived = g.archived > 0 && h('div', { class: 'card' }, h('button', { class: 'row', type: 'button', onclick: openArchived },
      h('span', { class: 'avatar white', 'aria-hidden': 'true' }, icon('archive')), twoLines('已归档', `${g.archived} 个会话`), icon('right', 's18 faint')));
    // 「需要你处理」「运行中」不受项目筛选影响，有内容也可能全是别的项目的
    const mine = [...g.attention, ...g.running, ...g.pinned, ...g.recent].some(s => s.projectDir === state.project);
    if (state.project && !mine) return [...parts, empty('这个项目下还没有会话'), archived];
    return parts.length ? [...parts, archived] : [empty('还没有会话'), archived];
  });
}

async function answer(requestId, body) {
  try { await api(`/api/permissions/${enc(requestId)}`, body); }
  catch (e) { toast(e.status === 409 ? '这个请求已经处理过了' : '提交失败：' + e.message); }
  if (state.chat) pullNew();
  scheduleListRefresh(0);
}

// ---- 发出去的消息 ----

// 从发出到出现在转录之前，消息都记在这里。按会话存，离开聊天再回来还在（刷新页面就没了）。
// 收下了却一直没进转录的（那一轮没写就挂了，或内容被解析器过滤）也留着，直到后发的消息落地，见 settleLanded
// 每条：state 是 sending（请求还没返回）/ sent（服务端收下了）/ failed；queued 是服务端说它还在排队
// sentAt / okAt：第一次发出、服务端收下的先后次序。cursor：转录已经核对到哪里
const outbox = new Map();
let nextMsgId = 1;
let tick = 1;
function newMsg(text, state) {
  return { id: nextMsgId++, text, state, queued: false, node: null, sentAt: tick++, okAt: state === 'sent' ? tick++ : 0 };
}
function outboxOf(id) {
  if (!outbox.has(id)) outbox.set(id, { cursor: 0, msgs: [] });
  return outbox.get(id);
}
function forget(box, m) {
  box.msgs = box.msgs.filter(x => x !== m);
  m.node?.remove();
}

// 转录里新出现的用户消息和发出的对上号，对上的就不用再记了。先调 markQueued：还在排队的不会已经落地。
// 排队的几条会被服务端用空行合并成一条，所以按段落比对；一段只认领一条，连发两条一样的不会一起消失。
// 文字一样时认领最近收下的：更早的那条要是还没落地，多半是那一轮挂了、用户又发了一遍
function settleLanded(box, items) {
  for (const it of items) {
    if (it.kind !== 'user') continue;
    let rest = `\n\n${it.text.trim()}\n\n`;
    let newest = 0;
    const by = state => box.msgs.filter(m => m.state === state && !m.queued);
    for (const m of [...by('sent').reverse(), ...by('sending'), ...by('failed')]) {
      const part = `\n\n${m.text}\n\n`;
      if (!rest.includes(part)) continue;
      rest = rest.replace(part, '\n\n\0\n\n');
      newest = Math.max(newest, m.sentAt);
      if (!it.spot && m.node?.isConnected) { it.spot = m.node; m.node = null; } // 留着占位，见 appendItems
      forget(box, m); // 标着失败的也算：其实送到了，只是响应丢了
    }
    // 这条发出之前服务端就收下的，既不在队列里、也没有先落地，就不会再落地了
    for (const m of by('sent')) if (m.okAt < newest) forget(box, m);
  }
}

// 哪些还在服务端的队列里。同样的文字从后往前认领：排在队列里的总是后发的
function markQueued(c) {
  const left = [...c.queued];
  const take = m => { const i = left.lastIndexOf(m.text); if (i >= 0) left.splice(i, 1); return i >= 0; };
  const { msgs } = outboxOf(c.id);
  for (const m of [...msgs].reverse()) if (m.state !== 'failed') m.queued = take(m);
  for (const m of msgs) if (m.state === 'failed' && take(m)) Object.assign(m, { state: 'sent', queued: true, okAt: tick++ });
  c.otherQueued = left; // 从飞书或别的设备发来的
}

// ---- 聊天页 ----

// 打开过的会话留在内存里：再切回来先把已有的内容画出来，只拉之后新增的，不用从头加载。
// 只留最近用过的几个；刷新页面就没了
const chats = new Map(); // 会话 id -> 聊天状态，越靠后越近用
const CHATS_KEPT = 8;
function keepChat(c) {
  chats.delete(c.id);
  chats.set(c.id, c);
  for (const id of chats.keys()) { if (chats.size <= CHATS_KEPT) break; chats.delete(id); }
}

async function openChat(id) {
  entering = lastView === 'list' ? ' enter forward' : ' enter'; // 从列表进来：从右边滑入；会话之间切换只淡入内容
  lastView = 'chat';
  const kept = chats.get(id);
  if (kept) {
    state.chat = kept;
    keepChat(kept);
    kept.askNotices = true; // 系统提示不在留着的内容里，跟着这次增量一起要
    renderChat();
    pullNew();
    if (!state.groups) refreshList().catch(() => {});
    return;
  }
  const c = {
    id, items: [], startCursor: 0, endCursor: 0, queued: [], otherQueued: [], notices: [], session: null,
    pulling: false, again: false, loadingOlder: false, askNotices: false,
    stick: true, top: 0, // 是否停在底部、滚到了哪里：切走再回来按这个还原
  };
  state.chat = c;
  $app.replaceChildren(h('main', { class: 'chat' }, h('p', { class: 'empty' }, '加载中…')));
  try {
    const url = `/api/sessions/${enc(id)}/history`;
    const box = outboxOf(id);
    let r = await api(url);
    if (state.chat !== c) return;
    c.notices.push(...(r.notices ?? [])); // 首屏带回来的系统提示（如 daemon 重启导致上一轮中断）
    let last = r; // 最近一次响应，会话状态和队列以它为准
    // 有没落地的消息：从上次核对到的位置查起。两次请求之间转录又长了就重取首屏，
    // 保证画出来的和核对过的正好到同一处（一直在长也不无限追，剩下的画完再拉）
    for (let i = 0; box.msgs.length && i < 5; i++) {
      if (i > 0) r = await api(url);
      last = await api(`${url}?after=${box.cursor}`);
      if (state.chat !== c) return;
      c.queued = last.queued;
      markQueued(c);
      settleLanded(box, last.items);
      box.cursor = last.endCursor;
      if (last.endCursor === r.endCursor) break;
    }
    box.cursor = r.endCursor;
    // 到这里才一次写好：session 还空着的时候 pullNew 不会动手
    Object.assign(c, { items: r.items, startCursor: r.startCursor, endCursor: r.endCursor, queued: last.queued, session: last.session });
    c.again ||= last.endCursor !== r.endCursor;
    markQueued(c);
  } catch (e) {
    if (state.chat !== c || e.status === 401) return;
    toast(e.status === 404 ? '这个会话不存在了' : '加载失败：' + e.message);
    location.hash = '#/';
    return;
  }
  keepChat(c);
  renderChat();
  c.notices.splice(0).forEach(addNote);
  if (c.again) { c.again = false; pullNew(); }
  if (!state.groups) refreshList().catch(() => {});
}

// ---- 发图片 ----
// 图片先传到电脑上，再把路径按固定格式写在消息末尾，Claude 用 Read 去看（飞书发图也是这个办法）。
// 显示的时候反过来：把这段说明从文字里拿掉，换成图片

const SHOT_NOTE = /(?:^|\n+)\[我在(?:飞书|手机网页)上发了 \d+ 张图片，请用 Read 工具查看\]\n((?:- [^\n]+(?:\n|$))+)/g;
const MAX_SHOTS = 9;
const SHOT_EDGE = 2000; // 长边压到这么大：手机原图动辄几兆，传得慢，Claude 也用不上那么多像素
const localShots = new Map(); // 这次打开页面后自己发的图片：电脑上的路径 -> 本地预览地址，不用再从服务端取

function splitShots(text) {
  const images = [];
  const rest = text.replace(SHOT_NOTE, (_, list) => { images.push(...list.trim().split('\n').map(l => l.slice(2))); return ''; });
  return { text: rest.trim(), images };
}
function withShots(text, paths) {
  if (!paths.length) return text;
  return `${text ? text + '\n\n' : ''}[我在手机网页上发了 ${paths.length} 张图片，请用 Read 工具查看]\n${paths.map(p => `- ${p}`).join('\n')}`;
}

// 缩小并转成 JPEG。用 <img> 解码：照片的拍摄方向它会自己摆正
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, SHOT_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(img.naturalWidth * k));
    cv.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = cv.getContext('2d');
    g.fillStyle = '#fff'; // 透明的地方垫成白的，JPEG 没有透明
    g.fillRect(0, 0, cv.width, cv.height);
    g.drawImage(img, 0, 0, cv.width, cv.height);
    const blob = await new Promise(done => cv.toBlob(done, 'image/jpeg', 0.85));
    if (!blob) throw new Error('转换失败');
    return blob;
  } finally { URL.revokeObjectURL(url); }
}

// 还没传的传上去。传过的记着路径，失败重试时不重复传
async function uploadShots(shots) {
  for (const s of shots) {
    if (s.path) continue;
    s.path = (await api('/api/uploads', s.blob)).path;
    localShots.set(s.path, s.url);
  }
  return shots.map(s => s.path);
}

// 输入框旁边选图片用的一套东西：预览条、隐藏的文件选择框、已选的图片。onChange：选了或删了之后
function attacher(onChange = () => {}) {
  let shots = []; // 每张：{ blob, url }，传上去之后多一个 path
  const strip = h('div', { class: 'attach', hidden: true });
  const draw = () => {
    strip.hidden = !shots.length;
    strip.replaceChildren(...shots.map(s => h('div', { class: 'attach-item' }, h('img', { src: s.url, alt: '待发送的图片' }),
      h('button', { class: 'attach-x', type: 'button', 'aria-label': '移除这张图片', onclick: () => { shots = shots.filter(x => x !== s); draw(); } }, '×'))));
    onChange();
  };
  const add = async files => {
    for (const f of files) {
      if (shots.length >= MAX_SHOTS) { toast(`一次最多发 ${MAX_SHOTS} 张图片`); break; }
      try { const blob = await shrink(f); shots.push({ blob, url: URL.createObjectURL(blob) }); }
      catch { toast('有一张图片读不了，没有加上'); }
      draw();
    }
  };
  const input = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, 'aria-hidden': 'true', tabindex: '-1',
    onchange: () => { const files = [...input.files]; input.value = ''; add(files); } });
  // 粘贴板里有图片就当作选了图片（电脑上截图后直接粘贴）
  const onpaste = e => {
    const files = [...(e.clipboardData?.files ?? [])].filter(f => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); add(files); }
  };
  return { strip, input, onpaste, pick: () => input.click(), list: () => shots, restore: s => { shots = [...s]; draw(); },
    take: () => { const t = shots; shots = []; draw(); return t; } };
}

const shotSrc = p => localShots.get(p) ?? `/api/sessions/${encodeURIComponent(state.chat.id)}/image?p=${encodeURIComponent(p)}`;

// 用户消息的内容：文字气泡，下面是发的图片。previews：还没传完的图片的本地预览。
// plain：只是摆出来、不能点开看大图（外面已经是个按钮时用）
function userParts(raw, previews = [], plain = false) {
  const { text, images } = splitShots(raw);
  const srcs = [...images.map(p => [shotSrc(p), p.split('/').pop()]), ...previews.map(u => [u, '图片'])];
  return [
    text && h('div', { class: 'bubble' }, text),
    srcs.length > 0 && h('div', { class: 'shots' }, srcs.map(([src, name]) => (plain
      ? h('span', { class: 'shot' }, h('img', { src, alt: name }))
      : shotNode(src, name)))),
  ];
}
const userNode = (text, previews) => h('div', { class: 'msg user' }, userParts(text, previews));
const previewsOf = m => (m?.shots ?? []).filter(s => !s.path).map(s => s.url);

// 点图片看大图：在页面里盖一层显示，不开新标签（主屏幕应用和飞书内置浏览器里新标签会丢登录态）
function viewImage(src, name) {
  const layer = h('div', { class: 'viewer', role: 'dialog', 'aria-label': name, onclick: () => leave(layer) }, h('img', { src, alt: name }));
  document.body.append(layer);
}

// 回复里提到的本机图片：排在正文下面。文件已经不在了就换成一行说明
function imageNodes(it) {
  return (it.images || []).map(p => shotNode(shotSrc(p), p.split('/').pop()));
}
function shotNode(src, name) {
  const img = h('img', { src, alt: name, loading: 'lazy' });
  const btn = h('button', { class: 'shot', type: 'button', 'aria-label': `查看图片 ${name}`, onclick: () => viewImage(src, name) }, img);
  img.addEventListener('error', () => btn.replaceWith(h('div', { class: 'shot-missing' }, `🖼️ 图片打不开：${name}`)));
  return btn;
}

function itemNode(it) {
  if (it.kind === 'user') return userNode(it.text);
  if (it.kind === 'assistant') return h('div', { class: 'msg assistant' }, mdNode(it.text), imageNodes(it));
  return h('details', { class: 'tools' },
    h('summary', {}, icon('check', 's16 bold'), h('span', {}, `已完成 ${it.steps.length} 步 · ${it.steps[it.steps.length - 1]}`), icon('right', 's14')),
    h('ul', {}, it.steps.map(s => h('li', {}, s))));
}

// 一批条目的节点，该标时间的前面带一行时间。prevAt：这批之前最近一条有时间的条目的时间
function itemNodes(items, prevAt = null) {
  const out = [];
  for (const it of items) {
    if (needStamp(prevAt, it.at)) out.push(stampNode(it.at));
    if (it.at != null) prevAt = it.at;
    out.push(itemNode(it));
  }
  return out;
}
const stampNode = at => h('p', { class: 'stamp' }, stampText(at));
const lastAt = items => items.findLast(it => it.at != null)?.at ?? null;

function renderChat() {
  const c = state.chat;
  const at = attacher();
  const ta = h('textarea', { id: 'msg-input', rows: '1', placeholder: '发消息…', 'aria-label': '消息', onpaste: at.onpaste, oninput: () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
  } });
  $app.replaceChildren(h('main', { class: 'chat' + takeEnter() },
    h('div', { class: 'chat-bar' },
      h('header', { class: 'chat-top' },
        h('a', { class: 'icon-btn plain', href: '#/', 'aria-label': '返回会话列表' }, icon('back', 's22 bold')),
        h('div', { id: 'chat-head', class: 'chat-head' }),
        h('button', { id: 'stop', class: 'stop', type: 'button', hidden: true, onclick: stopTurn }, '停止'),
        h('button', { class: 'icon-btn plain', type: 'button', 'aria-label': '更多操作', onclick: openChatMenu }, icon('more', 's22 dots'))),
      h('nav', { id: 'strip', class: 'strip', 'aria-label': '快速切换会话' })),
    h('p', { id: 'desk-note', class: 'banner', hidden: true }, '这个会话正在电脑上运行：现在发的消息会排队，电脑上跑完后自动发送'),
    h('div', { id: 'msgs', class: 'msgs', onscroll: onMsgsScroll }, h('div', { id: 'older' }), h('div', { id: 'items' }), h('div', { id: 'tail' })),
    h('button', { id: 'fresh', class: 'fresh', type: 'button', hidden: true, onclick: () => scrollBottom(true) }, '有新消息 ↓'),
    h('form', { class: 'composer', onsubmit: e => {
      e.preventDefault();
      const text = ta.value.trim();
      const shots = at.take();
      if (!text && !shots.length) return;
      ta.value = ''; ta.style.height = 'auto';
      sendText(text, shots);
    } }, at.strip, at.input, h('div', { class: 'composer-row' },
      h('button', { class: 'attach-btn', type: 'button', 'aria-label': '添加图片', onclick: at.pick }, icon('image', 's22')),
      ta, h('button', { class: 'send', type: 'submit', 'aria-label': '发送' }, icon('send', 'bold'))))));
  $('items').append(...itemNodes(c.items));
  renderHead(); renderStrip(); renderOlder(); renderTail();
  // 上次往上翻着离开的，回来还在那儿；否则到底部
  const box = $('msgs');
  if (c.stick) scrollBottom(); else box.scrollTop = c.top;
  // 弹出键盘、输入框长高都会压矮消息区：本来停在底部的话继续停在底部，不让最新的消息被挡住
  new ResizeObserver(() => { if (c.stick && box.isConnected) box.scrollTop = box.scrollHeight; }).observe(box);
}

function renderHead() {
  const s = state.chat.session;
  $('chat-head').replaceChildren(
    h('h1', { class: 'chat-title' }, s.title),
    h('div', { class: 'chat-sub' }, h('span', { class: 'dot ' + s.status }), h('span', {}, [s.project, statusText(s)].filter(Boolean).join(' · '))));
  $('stop').hidden = !(s.driver === 'web' || s.driver === 'feishu'); // 电脑上跑的轮次不能远程停
  $('desk-note').hidden = s.driver !== 'desktop';
  document.title = `${s.title} · Bridge`;
}

// 快捷切换条：当前会话排第一个，后面是别的会话里需要处理的、正在跑的，点一下就切过去。没有别的就不显示
function renderStrip() {
  const el = $('strip');
  const g = state.groups;
  if (!el || !g) return;
  const seen = new Set([state.chat.id]);
  const others = [...g.attention, ...g.running].filter(s => !seen.has(s.id) && seen.add(s.id));
  const cur = state.chat.session;
  const body = s => [h('span', { class: 'dot ' + s.status }), h('span', {}, s.title)];
  el.hidden = others.length === 0;
  el.replaceChildren(...[
    cur && h('span', { class: 'pill current', 'aria-current': 'page' }, body(cur)),
    ...others.map(s => h('a', { class: 'pill', href: `#/s/${enc(s.id)}` }, body(s))),
  ].filter(Boolean));
}

function renderOlder() {
  const c = state.chat;
  $('older').replaceChildren(...(c.startCursor > 0
    ? [h('button', { class: 'btn text block', type: 'button', onclick: loadOlder }, '加载更早的消息')] : []));
}

async function loadOlder() {
  const c = state.chat;
  if (c.loadingOlder || c.startCursor === 0) return;
  c.loadingOlder = true;
  try {
    const r = await api(`/api/sessions/${enc(c.id)}/history?before=${c.startCursor}`);
    if (state.chat !== c) return;
    const box = $('msgs');
    const prevHeight = box.scrollHeight;
    // 原来最上面那行时间是因为它排在开头才标的：接上更早的内容后离得近，就不用标了
    const head = c.items.find(it => it.at != null);
    const older = lastAt(r.items);
    if (head && older != null && !needStamp(older, head.at)) $('items').querySelector('.stamp')?.remove();
    c.items.unshift(...r.items);
    c.startCursor = r.startCursor;
    $('items').prepend(...itemNodes(r.items));
    renderOlder();
    box.scrollTop += box.scrollHeight - prevHeight; // 保持正在看的位置不跳
  } catch (e) {
    toast('加载失败：' + e.message);
  } finally {
    c.loadingOlder = false;
  }
}

// 滚到顶部自动加载更早的；回到底部就收起「有新消息」
function onMsgsScroll() {
  if (!$('msgs')) return; // 刚切走，旧页面迟到的滚动事件
  state.chat.stick = nearBottom();
  state.chat.top = $('msgs').scrollTop;
  if (state.chat.stick) $('fresh').hidden = true;
  if ($('msgs').scrollTop < 80) loadOlder();
}

function pendingCard(p, pop) {
  const choice = p.kind === 'choice';
  return h('div', { class: pop ? 'ask pop' : 'ask' },
    h('div', { class: 'ask-head' }, chip(choice ? '等你选择' : '等你确认', 'amber'),
      h('span', { class: 'ellipsis' }, choice ? '需要你选择' : `请求执行 ${p.toolName}`)),
    h('pre', { class: 'cmd' }, p.preview),
    pendingActions(p),
    h('p', { class: 'hint' }, p.kind === 'choice' ? '也可以直接在下面输入你的回答' : '在下面输入文字 = 拒绝并补充说明'));
}

const POP_MS = 240; // 和样式里 .pop 的时长一致

// 消息列表的尾巴：排队、发送中、发送失败的消息，待处理的请求，运行状态
function renderTail() {
  const c = state.chat;
  if (!$('tail')) return; // 聊天还在加载，画出来时会带上
  const s = c.session;
  const { msgs } = outboxOf(c.id);
  // 已经轮到处理、转录里还没有的：放进消息列表，回复会接在它后面；落地后换成转录里的那条
  const placed = msgs.filter(m => m.state === 'sent' && !m.queued);
  for (const m of msgs) {
    if (!placed.includes(m)) m.node?.remove();
    else if (!m.node?.isConnected) {
      m.node = userNode(m.text, previewsOf(m));
      // 服务端回得快的话，「发送中」的气泡刚浮到一半就换成了这个：接着播完，不从头来也不突然停住
      const played = performance.now() - (m.popAt ?? -Infinity);
      if (played < POP_MS) { m.node.classList.add('pop'); m.node.style.animationDelay = `-${Math.round(played)}ms`; }
      $('items').append(m.node);
    }
  }
  // 第三项是自己发的那条消息：第一次画出来时浮上来，之后尾巴重画不再重播
  const waiting = [
    ...c.otherQueued.map(t => [t, '排队中']),
    ...msgs.filter(m => m.state === 'sent' && m.queued).map(m => [m.text, '排队中', m]),
    ...msgs.filter(m => m.state === 'sending').map(m => [m.text, '发送中', m]),
  ];
  const once = (m, cls) => { if (!m || m.popAt != null) return cls; m.popAt = performance.now(); return cls + ' pop'; };
  const askPop = s.pending && c.askShown !== s.pending.requestId; // 请求卡片也只在刚出现时浮上来
  const failed = msgs.filter(m => m.state === 'failed');
  $('msg-input').placeholder = s.pending ? '发消息，或直接回答上面的请求' : '发消息…';
  redraw($('tail'), [waiting.map(w => [w[0], w[1], previewsOf(w[2]).length]), failed.map(m => m.id), s.pending, s.status, s.driver], () => [
    ...waiting.map(([t, tag, m]) => h('div', { class: once(m, 'msg user waiting') }, userParts(t, previewsOf(m)), h('span', { class: 'msg-tag' }, tag))),
    ...failed.map(m => h('button', { class: 'msg user failed', type: 'button', onclick: () => deliver(c.id, m) },
      userParts(m.text, previewsOf(m), true), h('span', { class: 'msg-tag' }, '发送失败，点一下重试'))),
    s.pending && pendingCard(s.pending, askPop),
    s.status === 'running' && h('div', { class: 'working' },
      h('span', { class: 'spinner' }), s.driver === 'desktop' ? '电脑上正在运行…' : '正在运行…'),
  ]);
  c.askShown = s.pending?.requestId ?? null;
}

function nearBottom() {
  const b = $('msgs');
  return !b || b.scrollHeight - b.scrollTop - b.clientHeight < 120;
}
// smooth：用户自己点「有新消息」时滑下去，看得出是往下走了；其余时候直接到底，不让画面跟着晃
function scrollBottom(smooth = false) {
  const b = $('msgs');
  if (!b) return;
  if (smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches) b.scrollTo({ top: b.scrollHeight, behavior: 'smooth' });
  else b.scrollTop = b.scrollHeight;
  $('fresh').hidden = true;
}

// 系统提示（排队原因、出错、daemon 重启等）：聊天里的一行灰字，不属于会话内容
function addNote(text) {
  const box = $('items');
  if (!box) { state.chat?.notices.push(text); return; } // 还在加载：画完再显示
  const stick = nearBottom();
  box.append(h('p', { class: 'note' }, text));
  if (stick) scrollBottom();
}

function appendItems(items) {
  const c = state.chat;
  const box = $('items');
  for (const it of items) {
    const last = c.items[c.items.length - 1];
    const lastNode = box.lastElementChild;
    if (it.kind === 'tools' && last?.kind === 'tools' && lastNode?.classList.contains('tools')) {
      // 上一批的最后也是工具调用：并进同一条
      last.steps.push(...it.steps);
      const node = itemNode(last);
      node.open = lastNode.open;
      lastNode.replaceWith(node);
    } else {
      const nodes = itemNodes([it], lastAt(c.items));
      c.items.push(it);
      // 占位气泡后面只有系统提示时原地替换，气泡不跳；否则按转录的顺序接到最后
      let after = it.spot?.nextElementSibling;
      while (after?.classList.contains('note')) after = after.nextElementSibling;
      if (it.spot && !after) it.spot.replaceWith(...nodes);
      else {
        // 新到的内容浮上来。自己发的那条已经以占位气泡的样子出现过，换成正式的不再动
        if (!it.spot) for (const n of nodes) n.classList.add('pop');
        it.spot?.remove();
        box.append(...nodes);
      }
      delete it.spot; // 用完就放手，不让留在内存里的条目拽着旧节点
    }
  }
}

// 拉取游标之后的新内容，顺带更新会话状态和排队消息
async function pullNew() {
  const c = state.chat;
  if (!c) return;
  if (!c.session || c.pulling) { c.again = true; return; }
  c.pulling = true;
  try {
    const ask = c.askNotices;
    const r = await api(`/api/sessions/${enc(c.id)}/history?after=${c.endCursor}${ask ? '&notices=1' : ''}`);
    if (state.chat !== c) return;
    if (r.endCursor < c.endCursor) { // 转录比留着的内容还短：文件被改写过，留着的不能用了，从头加载
      chats.delete(c.id);
      openChat(c.id);
      return;
    }
    const stick = nearBottom();
    c.endCursor = r.endCursor; c.queued = r.queued; c.session = r.session;
    const box = outboxOf(c.id);
    markQueued(c);
    settleLanded(box, r.items);
    box.cursor = r.endCursor;
    appendItems(r.items);
    if (ask) { c.askNotices = false; (r.notices ?? []).forEach(addNote); }
    renderHead(); renderTail();
    if (stick) scrollBottom();
    else if (r.items.length) $('fresh').hidden = false; // 往上翻着的时候不强制滚动
  } catch (e) {
    if (e.status === 404) chats.delete(c.id);
    if (e.status === 404 && state.chat === c) { toast('这个会话不存在了'); location.hash = '#/'; }
  } finally {
    c.pulling = false;
    if (c.again && state.chat === c) { c.again = false; pullNew(); }
  }
}

// 发送后立刻显示自己的气泡；排队的原因由服务端的 notice 事件给出
function sendText(text, shots = []) {
  const c = state.chat;
  const m = newMsg(text, 'sending');
  m.shots = shots; // 带的图片：先传上去，再把路径写进 text
  outboxOf(c.id).msgs.push(m);
  return deliver(c.id, m);
}

// 首次发送和重试都走这里。等响应的时候用户可能已经离开、又打开了这个会话，所以只按会话 id 认
async function deliver(id, m) {
  const title = state.chat.session.title;
  const box = outboxOf(id);
  m.state = 'sending';
  renderTail(); scrollBottom();
  try {
    if (m.shots?.length) {
      m.text = withShots(m.text, await uploadShots(m.shots));
      m.shots = [];
    }
    const r = await api(`/api/sessions/${enc(id)}/messages`, { text: m.text });
    if (r.status === 'answered') forget(box, m); // 当作挂起请求的回答，不会进转录
    m.state = 'sent';
    m.okAt = tick++;
    m.queued = r.status === 'queued';
  } catch (e) {
    m.state = 'failed';
    const here = state.chat?.id === id;
    if (!here && e.status !== 401 && box.msgs.includes(m)) toast(`「${title}」里有一条消息没发出去，回到会话里可以重试`);
  }
  if (state.chat?.id !== id) return;
  if (!state.chat.session) { pullNew(); return; } // 还在加载：记下来，画完再拉
  const stick = nearBottom(); // 等响应的时候用户可能已经往上翻了，不拉回来
  renderTail();
  if (stick) scrollBottom();
  pullNew();
}

// ---- 归档 ----
// 归档只是不再列在「最近」里。桌面 App 里看不到 bridge 创建的会话，没法在那边归档，所以这里自己能归档

async function setArchived(id, archived) {
  try { await api(`/api/sessions/${enc(id)}/archive`, { archived }); }
  catch (e) { toast((archived ? '归档' : '恢复') + '失败：' + e.message); return false; }
  scheduleListRefresh(0);
  return true;
}

// 聊天页右上角的「更多操作」
function openChatMenu() {
  const c = state.chat;
  const s = c.session;
  const act = (name, label, sub, run) => h('button', { class: 'pick', type: 'button', onclick: run },
    h('span', { class: 'avatar white', 'aria-hidden': 'true' }, icon(name)), twoLines(label, sub));
  openSheet(s.title, h('div', { class: 'sheet-body' }, s.archived
    ? act('restore', '恢复到「最近」', '重新列在会话列表里', async () => {
      if (!await setArchived(c.id, false)) return;
      closeSheet(); toast('已恢复');
      if (state.chat === c) pullNew();
    })
    : act('archive', '归档会话', '不再列在「最近」里；再给它发消息会自己回来', async () => {
      if (!await setArchived(c.id, true)) return;
      toast('已归档');
      if (state.chat === c) location.hash = '#/'; else closeSheet();
    })), '取消');
}

// 列表底部的「已归档」：点一行打开会话，点「恢复」放回「最近」
async function openArchived() {
  const list = h('div', { class: 'picks' }, h('p', { class: 'muted' }, '加载中…'));
  openSheet('已归档', h('div', { class: 'sheet-body' }, list));
  let items;
  try { items = await api('/api/archived'); } catch { list.replaceChildren(h('p', { class: 'warn' }, '加载失败')); return; }
  const draw = () => list.replaceChildren(...(items.length ? items.map(s => h('div', { class: 'pick' },
    h('a', { class: 'pick-main', href: `#/s/${enc(s.id)}` }, avatar(s.project, s.projectDir), twoLines(s.title, [s.project, ago(s.lastAt)].filter(Boolean).join(' · '))),
    h('button', { class: 'btn text', type: 'button', onclick: async () => {
      if (!await setArchived(s.id, false)) return;
      items = items.filter(x => x !== s);
      if (items.length) draw(); else closeSheet();
    } }, '恢复'))) : [h('p', { class: 'muted' }, '没有归档的会话')]));
  draw();
}

async function stopTurn() {
  try { toast((await api(`/api/sessions/${enc(state.chat.id)}/stop`, {})).message); }
  catch (e) { toast('停止失败：' + e.message); }
  pullNew();
}

// ---- 弹层：切换项目、新会话、设置 ----

function openProjects() {
  const sub = p => `${shortDir(p.dir)} · ${p.sessions ? `${p.sessions} 个会话` : '还没有会话'}`;
  const side = p => (p.pending ? chip(`待处理 ${p.pending}`, 'amber') : p.running ? chip(`运行中 ${p.running}`, 'blue') : null);
  const item = (dir, lead, name, meta, tail) => {
    const on = state.project === dir;
    return h('button', { class: on ? 'pick on' : 'pick', type: 'button', 'aria-pressed': String(on), onclick: () => setProject(dir) },
      lead, twoLines(name, meta), tail, on && icon('check'));
  };
  const list = h('div', { class: 'picks' });
  const draw = q => {
    const all = allProjects();
    const total = all.reduce((n, p) => n + p.sessions, 0);
    list.replaceChildren(...[
      !q && item('', h('span', { class: 'avatar white', 'aria-hidden': 'true' }, icon('grid')), '全部项目', `${total} 个会话`),
      ...all.filter(p => !q || p.name.toLowerCase().includes(q) || p.dir.toLowerCase().includes(q))
        .map(p => item(p.dir, avatar(p.name, p.dir), p.name, sub(p), side(p))),
    ].filter(Boolean));
  };
  draw('');
  const dirInput = h('input', {
    class: 'field', placeholder: '/绝对路径/到/项目目录', 'aria-label': '项目目录',
    autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
  });
  const addForm = h('form', { class: 'add', hidden: true, onsubmit: e => {
    e.preventDefault();
    const dir = dirInput.value.trim().replace(/\/+$/, '');
    if (!dir.startsWith('/')) { toast('请输入绝对路径'); return; }
    addProject(dir);
  } }, dirInput, h('button', { class: 'btn dark', type: 'submit' }, '添加'));
  // 主要的添加方式是在电脑的文件夹里点选；手动输入路径留给主目录以外的目录，点了才换成输入框
  const pickBtn = h('button', { class: 'dashed', type: 'button', onclick: () => openFolderPicker() },
    icon('folder', 's18'), '选择电脑上的文件夹');
  const addBtn = h('button', { class: 'btn text', type: 'button', onclick: () => {
    addBtn.hidden = true; addForm.hidden = false; dirInput.focus();
  } }, '手动输入路径');
  openSheet('切换项目', h('div', { class: 'sheet-body' },
    h('div', { class: 'searchbox' }, icon('search', 's18'),
      h('input', { class: 'field', type: 'search', placeholder: '搜索项目', 'aria-label': '搜索项目', oninput: e => draw(e.target.value.trim().toLowerCase()) })),
    list, pickBtn, addBtn, addForm));
}

function addProject(dir) {
  if (!state.extraDirs.includes(dir)) {
    state.extraDirs.push(dir);
    localStorage.setItem('bridge.dirs', JSON.stringify(state.extraDirs));
  }
  setProject(dir);
}

// 在电脑的主目录里一层层点进去选文件夹：手机上不用打路径。
// onPick：选定之后做什么；onBack：点「返回」回到哪儿（不给就是直接关掉）
function openFolderPicker(onPick = addProject, onBack) {
  let cur = null, seq = 0;
  const where = h('div', { class: 'where' }, '正在读取…');
  const list = h('div', { class: 'picks folders' });
  const use = h('button', { class: 'btn primary big block', type: 'button', disabled: true,
    onclick: () => cur && onPick(cur.dir) }, '用这个文件夹');
  const go = async dir => {
    const n = ++seq;
    let r;
    try { r = await api('/api/dirs' + (dir ? `?dir=${enc(dir)}` : '')); }
    catch (e) { if (n === seq) toast('打不开：' + e.message); return; }
    if (n !== seq) return; // 连着点了几下，只认最后一次
    cur = r;
    use.disabled = false;
    where.textContent = shortDir(r.dir);
    const row = (lead, name, dir, tail) => h('button', { class: 'pick', type: 'button', onclick: () => go(dir) },
      lead, h('span', { class: 'pick-name' }, name), tail);
    list.replaceChildren(...[
      r.parent && row(icon('back', 'faint'), '上一级', r.parent),
      ...r.dirs.map(d => row(icon('folder', 'faint'), d.name, d.dir, icon('right', 'faint'))),
      !r.dirs.length && h('p', { class: 'hint' }, '这里面没有文件夹了'),
      r.more && h('p', { class: 'hint' }, '文件夹太多，只列出了前面一部分'),
    ].filter(Boolean));
    list.scrollTop = 0;
  };
  openSheet('选择文件夹', h('div', { class: 'sheet-body' }, where, list, use), onBack ? '返回' : '取消', onBack);
  go('');
}

// 新项目也从这里开：项目列表末尾能去电脑上选一个还没有会话的文件夹，选完回到这里接着写开场消息。
// 已经筛选了某个项目就默认用它，点「更换」可以换。init：从选文件夹回来时带上选中的目录和已经写了的开场消息
function openNewSession(init = {}) {
  const projects = allProjects();
  let dir = init.dir ?? state.project;
  if (dir && !projects.some(p => p.dir === dir)) projects.push(emptyProject(dir)); // 刚选的文件夹，还没有会话
  let choosing = !dir;
  const ta = h('textarea', { rows: '3', placeholder: '第一条消息，说说要做什么', 'aria-label': '开场消息' });
  ta.value = init.text || '';
  const at = attacher();
  ta.addEventListener('paste', at.onpaste);
  if (init.shots?.length) at.restore(init.shots);
  const reopen = d => openNewSession({ dir: d, text: ta.value, shots: at.list() });
  const row = p => [avatar(p.name, p.dir), twoLines(p.name, shortDir(p.dir))];
  const other = () => h('button', { class: 'pick', type: 'button', onclick: () => openFolderPicker(reopen, () => reopen(dir)) },
    h('span', { class: 'avatar white', 'aria-hidden': 'true' }, icon('folder')), twoLines('选择其他文件夹', '在电脑上选一个目录，开新项目'), icon('right', 'faint'));
  const picks = h('div', { class: 'picks' });
  const project = h('div', { class: 'new-project' });
  const draw = () => {
    const chosen = projects.find(p => p.dir === dir);
    if (!choosing && chosen) {
      project.replaceChildren(h('div', { class: 'pick on' }, h('span', { class: 'pick-main' }, row(chosen)),
        h('button', { class: 'btn text', type: 'button', onclick: () => { choosing = true; draw(); } }, '更换')));
      return;
    }
    picks.replaceChildren(...projects.map(p => h('button', {
      type: 'button', class: p.dir === dir ? 'pick on' : 'pick', 'aria-pressed': String(p.dir === dir), onclick: () => { dir = p.dir; draw(); },
    }, row(p), p.dir === dir && icon('check'))));
    // 「选择其他文件夹」放在滚动的列表外面：项目再多它也一直看得见
    project.replaceChildren(...[h('label', {}, '选择项目'), projects.length && picks, other()].filter(Boolean));
  };
  draw();
  const go = h('button', { class: 'btn primary big block', type: 'submit' }, '开始');
  openSheet('新会话', h('form', { class: 'new sheet-body', onsubmit: async e => {
    e.preventDefault();
    const typed = ta.value.trim();
    if (!dir) { toast('先选一个项目'); return; }
    if (!typed && !at.list().length) return;
    go.disabled = true;
    try {
      const text = withShots(typed, await uploadShots(at.list()));
      const r = await api('/api/sessions', { projectDir: dir, text });
      // 开场消息也要等一会儿才进转录，先记着，免得打开是空白
      outboxOf(r.sessionId).msgs.push(newMsg(text, 'sent'));
      location.hash = `#/s/${enc(r.sessionId)}`;
    } catch (err) {
      go.disabled = false;
      toast('创建失败：' + err.message);
    }
  } },
    project, h('label', {}, '开场消息'), ta, at.strip, at.input,
    h('button', { class: 'btn text attach-text', type: 'button', onclick: at.pick }, icon('image', 's18'), '添加图片'), go), '取消');
}

function uaName(ua) {
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : '未知设备';
  const browser = /Lark|Feishu/i.test(ua) ? '飞书' : /MicroMessenger/.test(ua) ? '微信' : /Edg\//.test(ua) ? 'Edge'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return browser ? `${device} · ${browser}` : device;
}

// 危险操作点两次才执行（不用浏览器自带的确认框）
function confirmButton(label, cls, action) {
  let armed = false;
  const b = h('button', { class: 'btn block ' + cls, type: 'button', onclick: () => {
    if (armed) { action(); return; }
    armed = true;
    b.textContent = '再点一次确认';
    setTimeout(() => { armed = false; b.textContent = label; }, 4000);
  } }, label);
  return b;
}

async function openSettings() {
  const list = h('div', { class: 'picks' }, h('p', { class: 'muted' }, '加载中…'));
  const logout = async path => {
    // 401 是登录早已失效，也算注销了；其他失败时设备还登录着，不能说「已注销」
    try { await api(path, {}); } catch (e) {
      if (e.status !== 401) { toast('注销失败，设备仍是登录状态：' + e.message); return; }
    }
    showLogin('', '已注销');
  };
  openSheet('设置', h('div', { class: 'settings sheet-body' },
    h('label', {}, '已登录的设备'), list,
    confirmButton('注销此设备', '', () => logout('/api/logout')),
    confirmButton('注销全部设备', 'danger', () => logout('/api/logout-all'))));
  try {
    const devices = await api('/api/devices');
    list.replaceChildren(...devices.map(d => h('div', { class: 'pick' },
      twoLines(uaName(d.userAgent), `最近使用 ${ago(d.lastSeenAt)} · 登录于 ${new Date(d.createdAt).toLocaleDateString('zh-CN')}`),
      d.current && chip('当前设备', 'blue'))));
  } catch {
    list.replaceChildren(h('p', { class: 'warn' }, '加载失败'));
  }
}

// ---- 启动 ----

window.addEventListener('hashchange', route);
route();
