import * as Lark from '@larksuiteoapi/node-sdk';
import type { CardAction, FeishuPort, IncomingMessage } from './port.js';

// 从各类消息里提取文本：text 直接取；post（富文本/带图）拼接所有文本段；其余类型返回空串
export function extractMessageText(messageType: string | undefined, contentJson: string | undefined): string {
  try {
    const c = JSON.parse(contentJson ?? '{}');
    if (messageType === 'post') {
      const lines: string[] = [];
      for (const line of c.content ?? []) {
        const parts = (Array.isArray(line) ? line : [])
          .filter((el: any) => (el.tag === 'text' || el.tag === 'a') && el.text)
          .map((el: any) => el.text);
        if (parts.length) lines.push(parts.join(''));
      }
      return lines.join('\n');
    }
    return typeof c.text === 'string' ? c.text : '';
  } catch { return ''; }
}

export async function withRetry<T>(fn: () => Promise<T>, retries = 3, baseDelayMs = 500): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      if (i < retries) await new Promise(r => setTimeout(r, baseDelayMs * 2 ** i));
    }
  }
  throw lastErr;
}

export class FeishuClient implements FeishuPort {
  private client: Lark.Client;
  private ws: Lark.WSClient;
  private msgHandlers: Array<(m: IncomingMessage) => void> = [];
  private actionHandlers: Array<(a: CardAction) => void> = [];

  constructor(cfg: { appId: string; appSecret: string }) {
    this.client = new Lark.Client({ appId: cfg.appId, appSecret: cfg.appSecret });
    this.ws = new Lark.WSClient({ appId: cfg.appId, appSecret: cfg.appSecret });
  }

  async start(): Promise<void> {
    const eventDispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: any) => {
        const msg = data.message ?? {};
        const text = extractMessageText(msg.message_type, msg.content);
        const m: IncomingMessage = {
          openId: data.sender?.sender_id?.open_id ?? '',
          text,
          messageId: msg.message_id ?? '',
          rootId: msg.root_id,
          threadId: msg.thread_id,
        };
        this.msgHandlers.forEach(h => h(m));
      },
      'card.action.trigger': async (data: any) => {
        const a: CardAction = {
          openId: data.operator?.open_id ?? '',
          messageId: data.context?.open_message_id ?? '',
          value: (data.action?.value ?? {}) as Record<string, string>,
        };
        this.actionHandlers.forEach(h => h(a));
        return {};
      },
    } as any);
    this.ws.start({ eventDispatcher });
  }

  async sendRootCard(openId: string, card: object) {
    const res: any = await withRetry(() => this.client.im.message.create({
      params: { receive_id_type: 'open_id' },
      data: { receive_id: openId, msg_type: 'interactive', content: JSON.stringify(card) },
    }));
    return { messageId: res.data.message_id as string };
  }

  async updateCard(messageId: string, card: object) {
    await withRetry(() => this.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) },
    }));
  }

  async replyText(root: string, text: string) {
    const res: any = await withRetry(() => this.client.im.message.reply({
      path: { message_id: root },
      data: { msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: true },
    }));
    return { messageId: res.data.message_id as string };
  }

  async replyMd(root: string, md: string) {
    // 用卡片 markdown 元素渲染（text 消息不解析 Markdown）
    return this.replyCard(root, { elements: [{ tag: 'markdown', content: md }] });
  }

  async replyCard(root: string, card: object) {
    const res: any = await withRetry(() => this.client.im.message.reply({
      path: { message_id: root },
      data: { msg_type: 'interactive', content: JSON.stringify(card), reply_in_thread: true },
    }));
    return { messageId: res.data.message_id as string };
  }

  async addReaction(messageId: string, emoji: string) {
    // 回执尽力而为，不重试不阻塞
    await (this.client.im as any).messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emoji } },
    });
  }

  onMessage(h: (m: IncomingMessage) => void) { this.msgHandlers.push(h); }
  onCardAction(h: (a: CardAction) => void) { this.actionHandlers.push(h); }
}
