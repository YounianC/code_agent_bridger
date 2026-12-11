import fs from 'node:fs';
import type { CardAction, FeishuPort, IncomingMessage } from '../../src/feishu/port.js';

export class FakeFeishu implements FeishuPort {
  sent: Array<{ kind: 'card' | 'text' | 'md' | 'update' | 'image'; target: string; content: any; id?: string }> = [];
  private msgHandlers: Array<(m: IncomingMessage) => void> = [];
  private actionHandlers: Array<(a: CardAction) => void> = [];
  reactions: Array<{ messageId: string; emoji: string }> = [];
  private seq = 0;

  async start() {}
  private push(kind: 'card' | 'text' | 'md' | 'image', target: string, content: any) {
    const id = `om_${++this.seq}`;
    this.sent.push({ kind, target, content, id });
    return { messageId: id };
  }
  async sendCard(openId: string, card: object) { return this.push('card', openId, card); }
  async sendText(openId: string, text: string) { return this.push('text', openId, text); }
  mdFails = false;
  async sendMd(openId: string, md: string) {
    if (this.mdFails) throw new Error('HTTP 400 code=230099 bad card');
    return this.push('md', openId, md);
  }
  async updateCard(messageId: string, card: object) {
    this.sent.push({ kind: 'update', target: messageId, content: card });
  }
  async addReaction(messageId: string, emoji: string) {
    this.reactions.push({ messageId, emoji });
  }
  downloads: Array<{ messageId: string; imageKey: string; destPath: string }> = [];
  downloadFails = false;
  async downloadImage(messageId: string, imageKey: string, destPath: string) {
    if (this.downloadFails) throw new Error('no permission');
    this.downloads.push({ messageId, imageKey, destPath });
    fs.writeFileSync(destPath, 'png');
  }
  uploads: string[] = [];
  async uploadImage(filePath: string) { this.uploads.push(filePath); return `img_${this.uploads.length}`; }
  async sendImage(to: string, imageKey: string) { return this.push('image' as any, to, { image_key: imageKey }); }
  onMessage(h: (m: IncomingMessage) => void) { this.msgHandlers.push(h); }
  onCardAction(h: (a: CardAction) => void) { this.actionHandlers.push(h); }
  emitMessage(m: IncomingMessage) { this.msgHandlers.forEach(h => h(m)); }
  emitCardAction(a: CardAction) { this.actionHandlers.forEach(h => h(a)); }
  /** 所有发出内容拼成字符串，方便断言 */
  dump(): string { return this.sent.map(s => typeof s.content === 'string' ? s.content : JSON.stringify(s.content)).join('\n'); }
}
