export interface IncomingMessage {
  openId: string;
  text: string;
  messageId: string;
}

export interface CardAction {
  openId: string;
  messageId: string;
  value: Record<string, string>;
}

// 单聊模式：所有消息都直接发到机器人与 owner 的单聊，不再使用线程回复
export interface FeishuPort {
  start(): Promise<void>;
  sendCard(openId: string, card: object): Promise<{ messageId: string }>;
  sendText(openId: string, text: string): Promise<{ messageId: string }>;
  sendMd(openId: string, md: string): Promise<{ messageId: string }>;
  updateCard(messageId: string, card: object): Promise<void>;
  addReaction(messageId: string, emoji: string): Promise<void>;
  onMessage(h: (m: IncomingMessage) => void): void;
  onCardAction(h: (a: CardAction) => void): void;
}
