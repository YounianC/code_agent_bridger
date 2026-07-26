import type { CardAction, FeishuPort, IncomingMessage } from '../../src/feishu/port.js';

export class FakeFeishu implements FeishuPort {
  sent: Array<{ kind: 'root' | 'update' | 'replyText' | 'replyMd' | 'replyCard'; target: string; content: object | string }> = [];
  private msgHandlers: Array<(m: IncomingMessage) => void> = [];
  private actionHandlers: Array<(a: CardAction) => void> = [];
  reactions: Array<{ messageId: string; emoji: string }> = [];
  private seq = 0;

  async start() {}
  async sendRootCard(openId: string, card: object) {
    this.sent.push({ kind: 'root', target: openId, content: card });
    return { messageId: `om_${++this.seq}` };
  }
  async updateCard(messageId: string, card: object) {
    this.sent.push({ kind: 'update', target: messageId, content: card });
  }
  async replyText(root: string, text: string) {
    this.sent.push({ kind: 'replyText', target: root, content: text });
    return { messageId: `om_${++this.seq}` };
  }
  async replyMd(root: string, md: string) {
    this.sent.push({ kind: 'replyMd', target: root, content: md });
    return { messageId: `om_${++this.seq}` };
  }
  async replyCard(root: string, card: object) {
    this.sent.push({ kind: 'replyCard', target: root, content: card });
    return { messageId: `om_${++this.seq}` };
  }
  async addReaction(messageId: string, emoji: string) {
    this.reactions.push({ messageId, emoji });
  }
  onMessage(h: (m: IncomingMessage) => void) { this.msgHandlers.push(h); }
  onCardAction(h: (a: CardAction) => void) { this.actionHandlers.push(h); }
  emitMessage(m: IncomingMessage) { this.msgHandlers.forEach(h => h(m)); }
  emitCardAction(a: CardAction) { this.actionHandlers.forEach(h => h(a)); }
}
