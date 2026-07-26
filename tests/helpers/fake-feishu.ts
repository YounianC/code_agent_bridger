import type { CardAction, FeishuPort, IncomingMessage } from '../../src/feishu/port.js';

export class FakeFeishu implements FeishuPort {
  sent: Array<{ kind: 'root' | 'update' | 'replyText' | 'replyMd' | 'replyCard'; target: string; content: object | string; id?: string }> = [];
  private msgHandlers: Array<(m: IncomingMessage) => void> = [];
  private actionHandlers: Array<(a: CardAction) => void> = [];
  reactions: Array<{ messageId: string; emoji: string }> = [];
  private seq = 0;

  async start() {}
  async sendRootCard(openId: string, card: object) {
    const id = `om_${++this.seq}`;
    this.sent.push({ kind: 'root', target: openId, content: card, id });
    return { messageId: id };
  }
  async updateCard(messageId: string, card: object) {
    this.sent.push({ kind: 'update', target: messageId, content: card });
  }
  async replyText(root: string, text: string) {
    const id = `om_${++this.seq}`;
    this.sent.push({ kind: 'replyText', target: root, content: text, id });
    return { messageId: id };
  }
  async replyMd(root: string, md: string) {
    const id = `om_${++this.seq}`;
    this.sent.push({ kind: 'replyMd', target: root, content: md, id });
    return { messageId: id };
  }
  async replyCard(root: string, card: object) {
    const id = `om_${++this.seq}`;
    this.sent.push({ kind: 'replyCard', target: root, content: card, id });
    return { messageId: id };
  }
  async addReaction(messageId: string, emoji: string) {
    this.reactions.push({ messageId, emoji });
  }
  onMessage(h: (m: IncomingMessage) => void) { this.msgHandlers.push(h); }
  onCardAction(h: (a: CardAction) => void) { this.actionHandlers.push(h); }
  emitMessage(m: IncomingMessage) { this.msgHandlers.forEach(h => h(m)); }
  emitCardAction(a: CardAction) { this.actionHandlers.forEach(h => h(a)); }
}
