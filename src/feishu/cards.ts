export function truncate(text: string, max = 2000): string {
  return text.length <= max ? text : text.slice(0, max - 6) + '\n（已截断）';
}

const btn = (label: string, value: object, type = 'default') => ({
  tag: 'button', text: { tag: 'plain_text', content: label }, type, value,
});

const md = (content: string) => ({ tag: 'markdown', content });

// 一行按钮：不设 layout 时手机上每个按钮独占一行；2 个用二等分，3 个用三等分
const row = (actions: object[]) => ({
  tag: 'action', layout: actions.length >= 3 ? 'trisection' : 'bisected', actions,
});
// 多个按钮按每行两个排
const rows2 = (actions: object[]) => {
  const out: object[] = [];
  for (let i = 0; i < actions.length; i += 2) out.push(row(actions.slice(i, i + 2)));
  return out;
};
const UPDATABLE = { update_multi: true, wide_screen_mode: true };

// ---- 单聊交互：菜单 / 会话列表 / 选项目 ----

export interface CurrentInfo { sessionId: string; label: string; status: string }

export function menuCard(p: { current: CurrentInfo | null; pendingNewDir?: string | null; watching: string[] }): object {
  const lines: string[] = [];
  if (p.current) lines.push(`**当前会话**：${p.current.label}\n${p.current.status}\n直接发消息即发给它`);
  else if (p.pendingNewDir) lines.push(`**下一条消息将新开会话**\n目录：\`${p.pendingNewDir}\``);
  else lines.push('**还没有选中会话**\n点「最近会话」或「置顶会话」选一个，之后直接发消息即可');
  if (p.watching.length) lines.push(`👁 正在看进度：${p.watching.join('、')}`);
  return {
    config: UPDATABLE,
    header: { title: { tag: 'plain_text', content: '🤖 Claude 会话菜单' }, template: 'blue' },
    elements: [
      md(lines.join('\n\n')),
      ...rows2([
        btn('🕘 最近会话', { action: 'list', page: '0' }, 'primary'),
        btn('📌 置顶会话', { action: 'pinned' }),
        btn('🆕 新会话', { action: 'new' }),
        btn('↩️ 交还电脑', { action: 'release' }),
        // 绑定卡片上显示的会话：之后切走了再点旧菜单，也不会停错
        btn('⏹ 停止', { action: 'stop', ...(p.current ? { sessionId: p.current.sessionId } : {}) }),
      ]),
    ],
  };
}

// 话题里的菜单：只放对这个话题的会话有意义的操作。按钮带话题根 id，点击时再解析会话（分叉跟随后仍然准确）
export function topicMenuCard(p: {
  root: string; title: string; status: string; notice?: string; canStop: boolean; canDeliver: boolean;
}): object {
  const b = (label: string, action: string, type?: string) => btn(label, { action, root: p.root }, type);
  return {
    config: UPDATABLE,
    header: { title: { tag: 'plain_text', content: '🧵 会话菜单' }, template: 'blue' },
    elements: [
      ...(p.notice ? [md(`**${p.notice}**`)] : []),
      md(`**本话题会话**：${p.title}\n${p.status}`),
      ...rows2([
        ...(p.canStop ? [b('⏹ 停止', 'topic-stop', 'danger')] : []),
        ...(p.canDeliver ? [b('⚡ 立即投递', 'topic-now', 'primary')] : []),
        b('🔄 刷新状态', 'topic-menu'),
        b('🧵 关闭话题', 'topic-close'),
      ]),
    ],
  };
}

export interface SessionItem {
  sessionId: string; label: string; ago: string; status: string; isCurrent: boolean; watched: boolean;
  hasTopic?: boolean;
}

export function sessionListCard(p: { kind: 'recent' | 'pinned'; items: SessionItem[]; page: number; hasMore: boolean }): object {
  const head = p.kind === 'recent' ? '🕘 最近会话' : '📌 置顶会话';
  const elements: object[] = [];
  if (!p.items.length) {
    elements.push(md(p.kind === 'pinned' ? '桌面 App 侧边栏里还没有置顶会话' : '没有找到会话'));
  }
  p.items.forEach((it, i) => {
    const n = p.page * 8 + i + 1;
    elements.push(md(`**${n}. ${it.label}**\n<font color='grey'>${it.ago}${it.status ? ' · ' + it.status : ''}</font>`));
    const ctx = { kind: p.kind, page: String(p.page) };
    elements.push(row([
      it.isCurrent
        ? btn('✅ 当前会话', { action: 'menu' })
        : btn('▶️ 切换', { action: 'switch', sessionId: it.sessionId }, 'primary'),
      it.watched
        ? btn('🙈 不看了', { action: 'unwatch', sessionId: it.sessionId, ...ctx })
        : btn('👁 看进度', { action: 'watch', sessionId: it.sessionId, ...ctx }),
      it.hasTopic
        ? btn('🧵 话题置底', { action: 'topic', sessionId: it.sessionId, ...ctx })
        : btn('🧵 开话题', { action: 'topic', sessionId: it.sessionId, ...ctx }),
    ]));
  });
  const nav: object[] = [];
  if (p.kind === 'recent' && p.page > 0) nav.push(btn('⬅️ 上一页', { action: 'list', page: String(p.page - 1) }));
  if (p.kind === 'recent' && p.hasMore) nav.push(btn('下一页 ➡️', { action: 'list', page: String(p.page + 1) }));
  nav.push(btn('🏠 菜单', { action: 'menu' }));
  elements.push(row(nav));
  return { config: UPDATABLE, header: { title: { tag: 'plain_text', content: head }, template: 'blue' }, elements };
}

export function projectPickCard(dirs: string[]): object {
  const elements: object[] = [md('选择新会话的项目目录，之后发的第一条消息就是新会话的开场')];
  elements.push(...rows2(dirs.map(d => btn(d.split('/').filter(Boolean).pop() ?? d, { action: 'newdir', dir: d }))));
  elements.push(row([btn('🏠 菜单', { action: 'menu' })]));
  return { config: UPDATABLE, header: { title: { tag: 'plain_text', content: '🆕 新会话' }, template: 'green' }, elements };
}

// 菜单/列表上点击后的简短结果（原地替换卡片）
export function noticeCard(title: string, body: string, back = true): object {
  return {
    config: UPDATABLE,
    header: { title: { tag: 'plain_text', content: title }, template: 'green' },
    elements: [md(body), ...(back ? [row([btn('🏠 菜单', { action: 'menu' })])] : [])],
  };
}

// 手机网页的一次性登录链接。链接也用文字给出：飞书内置浏览器和系统浏览器的登录态不通，方便复制到浏览器里打开
export function webLinkCard(url: string): object {
  return {
    header: { title: { tag: 'plain_text', content: '📱 手机网页登录' }, template: 'blue' },
    elements: [
      md('点按钮登录这台设备。链接 5 分钟内有效，只能使用一次；登录后 30 天内免登录。'),
      { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: '登录此设备' }, type: 'primary', url }] },
      md("<font color='grey'>想加到主屏幕或在系统浏览器里用：下一条消息就是这个链接，长按复制后到浏览器里打开。</font>"),
    ],
  };
}

// ---- 审批 / 选择 ----

export function decisionCard(p: { requestId: string; toolName: string; inputPreview: string; sessionId: string; label?: string }): object {
  const v = (decision: string) => ({ action: 'permission', requestId: p.requestId, decision });
  return {
    config: UPDATABLE,
    header: { title: { tag: 'plain_text', content: '🔐 权限审批' }, template: 'red' },
    elements: [
      ...(p.label ? [md(`<font color='grey'>${p.label}</font>`)] : []),
      { tag: 'div', text: { tag: 'lark_md', content: `**${p.toolName}**\n\`\`\`\n${truncate(p.inputPreview, 500)}\n\`\`\`` } },
      row([btn('✅ 允许', v('allow'), 'primary'), btn('⛔ 拒绝', v('deny'), 'danger')]),
      row([btn('✏️ 拒绝并说明', v('deny-explain'))]),
    ],
  };
}

export interface ChoiceOption { label: string; description?: string }

// AskUserQuestion 的选项渲染成按钮，点选即回答（区别于只有允许/拒绝的审批卡片）
export function choiceCard(p: { requestId: string; question: string; options: ChoiceOption[]; sessionId: string; label?: string }): object {
  const desc = p.options.filter(o => o.description).map(o => `**${o.label}**：${o.description}`).join('\n');
  return {
    config: UPDATABLE,
    header: { title: { tag: 'plain_text', content: '🤔 需要你选择' }, template: 'purple' },
    elements: [
      ...(p.label ? [md(`<font color='grey'>${p.label}</font>`)] : []),
      { tag: 'div', text: { tag: 'lark_md', content: truncate(p.question, 800) + (desc ? `\n\n${truncate(desc, 600)}` : '') } },
      ...rows2(p.options.slice(0, 6).map((o, i) =>
        btn(o.label, { action: 'choice', requestId: p.requestId, label: o.label }, i === 0 ? 'primary' : 'default'))),
    ],
  };
}

// 审批/选择卡片点击后原地替换成的终态卡片（收起按钮，防止忘记点没点过）
export function resolvedCard(p: { title: string; ok: boolean; detail?: string }): object {
  return {
    header: { title: { tag: 'plain_text', content: p.title }, template: p.ok ? 'green' : 'grey' },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: p.detail ? truncate(p.detail, 400) : '已处理' } }],
  };
}

export function errorCard(p: { summary: string; stderrTail: string }): object {
  return {
    header: { title: { tag: 'plain_text', content: '❌ 轮次失败' }, template: 'red' },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: `${p.summary}\n\`\`\`\n${truncate(p.stderrTail, 800)}\n\`\`\`` } }],
  };
}
