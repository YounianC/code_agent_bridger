import type { SessionState, Tier } from '../types.js';

const BADGES: Record<SessionState, string> = {
  'local-active': '🟢', idle: '🌙', 'bridge-running': '⚙️', archived: '⚪',
};
const STATE_TEXT: Record<SessionState, string> = {
  'local-active': '本地活跃', idle: '闲置可续跑', 'bridge-running': '飞书驱动中', archived: '已归档',
};

export function stateBadge(s: SessionState): string { return BADGES[s]; }

export function truncate(text: string, max = 2000): string {
  return text.length <= max ? text : text.slice(0, max - 6) + '\n（已截断）';
}

const btn = (label: string, value: object, type = 'default') => ({
  tag: 'button', text: { tag: 'plain_text', content: label }, type, value,
});

export function rootCard(p: { title: string; projectName: string; state: SessionState; tier: Tier; sessionId: string }): object {
  return {
    config: { update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `${stateBadge(p.state)} [${p.projectName}] ${truncate(p.title, 60)}` },
      template: p.state === 'bridge-running' ? 'orange' : p.state === 'archived' ? 'grey' : 'blue',
    },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `状态：${stateBadge(p.state)} ${STATE_TEXT[p.state]}\n档位：**${p.tier}**` } },
      { tag: 'action', actions: (['quiet', 'normal', 'verbose'] as Tier[]).map(t =>
        btn(t === p.tier ? `● ${t}` : t, { action: 'tier', tier: t, sessionId: p.sessionId })) },
    ],
  };
}

export function decisionCard(p: { requestId: string; toolName: string; inputPreview: string; sessionId: string }): object {
  const v = (decision: string) => ({ action: 'permission', requestId: p.requestId, decision });
  return {
    header: { title: { tag: 'plain_text', content: '🔐 权限审批' }, template: 'red' },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: `**${p.toolName}**\n\`\`\`\n${truncate(p.inputPreview, 500)}\n\`\`\`` } },
      { tag: 'action', actions: [
        btn('✅ 允许', v('allow'), 'primary'),
        btn('⛔ 拒绝', v('deny'), 'danger'),
        btn('✏️ 拒绝并说明', v('deny-explain')),
      ] },
    ],
  };
}

export function errorCard(p: { summary: string; stderrTail: string }): object {
  return {
    header: { title: { tag: 'plain_text', content: '❌ 轮次失败' }, template: 'red' },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: `${p.summary}\n\`\`\`\n${truncate(p.stderrTail, 800)}\n\`\`\`` } }],
  };
}
