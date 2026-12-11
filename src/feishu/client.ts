import fs from 'node:fs';
import * as Lark from '@larksuiteoapi/node-sdk';
import { THREAD_PREFIX, type CardAction, type FeishuPort, type IncomingMessage } from './port.js';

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

// 图片消息的 image_key；富文本（post）里夹带的图片也算
export function extractImageKeys(messageType: string | undefined, contentJson: string | undefined): string[] {
  try {
    const c = JSON.parse(contentJson ?? '{}');
    if (messageType === 'image') return typeof c.image_key === 'string' ? [c.image_key] : [];
    if (messageType === 'post') {
      const keys: string[] = [];
      for (const line of c.content ?? []) {
        for (const el of Array.isArray(line) ? line : []) {
          if (el?.tag === 'img' && typeof el.image_key === 'string') keys.push(el.image_key);
        }
      }
      return keys;
    }
  } catch { /* 坏 JSON */ }
  return [];
}

// 4xx（除 429 限流）是请求本身有问题（如卡片内容不合法），重试也不会成功
const isClientError = (e: any) => {
  const status = e?.response?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 429;
};

// 飞书接口报错时把业务错误码和原因带出来，日志里不再只有一个 HTTP 状态码
export function describeFeishuError(e: any): string {
  const r = e?.response;
  if (!r) return e?.message ?? String(e);
  const d = r.data ?? {};
  return [`HTTP ${r.status}`, d.code != null ? `code=${d.code}` : '', d.msg ?? ''].filter(Boolean).join(' ');
}

// 卡片 markdown 会把 ![..](..) 一律当图片（行内代码里也是），找不到 image_key 就整条拒收（230099/11310）。
// 我们不在卡片里用 markdown 图片，所以在 ! 和 [ 之间插零宽空格让它失效，显示上看不出区别
export function cardContent(card: object): string {
  return JSON.stringify(card).replaceAll('![', '!\u200b[');
}

export async function withRetry<T>(fn: () => Promise<T>, retries = 3, baseDelayMs = 500): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      if (isClientError(e)) break;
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
          rootId: msg.root_id || undefined,
          imageKeys: extractImageKeys(msg.message_type, msg.content),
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

  private async send(to: string, msgType: string, content: object) {
    const body = { msg_type: msgType, content: msgType === 'interactive' ? cardContent(content) : JSON.stringify(content) };
    const res: any = await withRetry(() => to.startsWith(THREAD_PREFIX)
      // 话题：回复根消息并放进它的话题里
      ? this.client.im.message.reply({
          path: { message_id: to.slice(THREAD_PREFIX.length) },
          data: { ...body, reply_in_thread: true },
        })
      : this.client.im.message.create({
          params: { receive_id_type: 'open_id' },
          data: { receive_id: to, ...body },
        })).catch(e => { throw new Error(describeFeishuError(e)); });
    return { messageId: res.data.message_id as string };
  }

  sendCard(to: string, card: object) { return this.send(to, 'interactive', card); }
  sendText(to: string, text: string) { return this.send(to, 'text', { text }); }
  sendImage(to: string, imageKey: string) { return this.send(to, 'image', { image_key: imageKey }); }

  async uploadImage(filePath: string): Promise<string> {
    const res: any = await withRetry(() => this.client.im.image.create({
      data: { image_type: 'message', image: fs.readFileSync(filePath) as any },
    })).catch(e => { throw new Error(describeFeishuError(e)); });
    const key = res?.image_key ?? res?.data?.image_key;
    if (!key) throw new Error(`upload image returned no image_key: ${JSON.stringify(res).slice(0, 200)}`);
    return key;
  }
  // 用卡片 markdown 元素渲染（text 消息不解析 Markdown）
  sendMd(to: string, md: string) { return this.sendCard(to, { elements: [{ tag: 'markdown', content: md }] }); }

  async updateCard(messageId: string, card: object) {
    await withRetry(() => this.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: cardContent(card) },
    })).catch(e => { throw new Error(describeFeishuError(e)); });
  }

  async addReaction(messageId: string, emoji: string) {
    // 回执尽力而为，不重试不阻塞
    await (this.client.im as any).messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emoji } },
    });
  }

  async downloadImage(messageId: string, imageKey: string, destPath: string) {
    // 需要应用开通 im:resource（获取与上传图片或文件资源）权限
    const res: any = await withRetry(() => this.client.im.messageResource.get({
      path: { message_id: messageId, file_key: imageKey },
      params: { type: 'image' },
    }));
    await res.writeFile(destPath);
  }

  onMessage(h: (m: IncomingMessage) => void) { this.msgHandlers.push(h); }
  onCardAction(h: (a: CardAction) => void) { this.actionHandlers.push(h); }
}
