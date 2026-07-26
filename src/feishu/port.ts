export interface IncomingMessage {
  openId: string;
  text: string;
  messageId: string;
  rootId?: string;
  threadId?: string;
}

export interface CardAction {
  openId: string;
  messageId: string;
  value: Record<string, string>;
}

export interface FeishuPort {
  start(): Promise<void>;
  sendRootCard(openId: string, card: object): Promise<{ messageId: string }>;
  updateCard(messageId: string, card: object): Promise<void>;
  replyText(rootMessageId: string, text: string): Promise<{ messageId: string }>;
  replyMd(rootMessageId: string, md: string): Promise<{ messageId: string }>;
  replyCard(rootMessageId: string, card: object): Promise<{ messageId: string }>;
  addReaction(messageId: string, emoji: string): Promise<void>;
  onMessage(h: (m: IncomingMessage) => void): void;
  onCardAction(h: (a: CardAction) => void): void;
}
