export interface IncomingMessage {
  openId: string;
  text: string;
  messageId: string;
  /** 话题（线程）里的消息：话题根消息 id */
  rootId?: string;
  /** 图片消息 / 富文本里的图片 */
  imageKeys?: string[];
}

export interface CardAction {
  openId: string;
  messageId: string;
  value: Record<string, string>;
}

// 发送目标 to：owner 的 open_id（单聊里直接发），或 threadTarget(根消息 id)（在该话题里回复）
export const THREAD_PREFIX = 'thread:';
export const threadTarget = (rootMessageId: string) => THREAD_PREFIX + rootMessageId;

export interface FeishuPort {
  start(): Promise<void>;
  sendCard(to: string, card: object): Promise<{ messageId: string }>;
  sendText(to: string, text: string): Promise<{ messageId: string }>;
  sendMd(to: string, md: string): Promise<{ messageId: string }>;
  updateCard(messageId: string, card: object): Promise<void>;
  addReaction(messageId: string, emoji: string): Promise<void>;
  /** 上传本地图片，返回 image_key */
  uploadImage(filePath: string): Promise<string>;
  sendImage(to: string, imageKey: string): Promise<{ messageId: string }>;
  /** 下载用户发来的消息里的图片到本地文件 */
  downloadImage(messageId: string, imageKey: string, destPath: string): Promise<void>;
  onMessage(h: (m: IncomingMessage) => void): void;
  onCardAction(h: (a: CardAction) => void): void;
}
