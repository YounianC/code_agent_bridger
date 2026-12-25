// 手机网页服务看到的全部能力。daemon 实现它，测试里用假实现替换。
import type { HistoryPage } from '../history.js';

export type SessionStatus = 'pending' | 'running' | 'open' | 'idle';
export type Driver = 'web' | 'feishu' | 'desktop';

/** 挂起的审批或选择题 */
export interface PendingView {
  requestId: string;
  kind: 'permission' | 'choice';
  toolName: string;
  preview: string;   // 列表和卡片上显示的内容。审批：工具输入；选择题：问题
  question?: string; // 仅选择题
  options?: Array<{ label: string; description?: string }>;
}

export interface SessionView {
  id: string;
  title: string;
  project: string;           // 项目名（目录名）
  projectDir: string | null; // 真实项目目录
  status: SessionStatus;
  driver: Driver | null;     // 谁在驱动正在跑的这一轮
  preview: string;
  lastAt: number;            // 最后一次对话时间（epoch ms）
  queued: number;
  pending: PendingView | null;
}

export interface SessionGroups {
  attention: SessionView[];
  running: SessionView[];
  pinned: SessionView[];
  recent: SessionView[];
}

export interface ProjectItem { dir: string; name: string; sessions: number; running: number; pending: number }

export interface HistoryResponse extends HistoryPage {
  queued: string[];
  session: SessionView;
  notices: string[];   // 页面打开时要显示的系统提示（如 daemon 重启导致上一轮中断）
}

export type SendResult =
  | { status: 'started' | 'answered' }
  | { status: 'queued'; reason: 'desktop-busy' | 'busy' | 'concurrency' };

export type PermissionAnswer = { decision: 'allow' | 'deny'; message?: string } | { choice: string };

/** 事件只做通知，不带对话内容；页面收到后自己拉增量 */
export type WebEvent =
  | { type: 'activity'; sessionId: string }
  | { type: 'session'; sessionId: string }
  | { type: 'permission'; sessionId: string; requestId: string; state: 'pending' | 'resolved' }
  | { type: 'notice'; sessionId: string; text: string };

export class NotFoundError extends Error {}
export class BadRequestError extends Error {}

export interface WebBackend {
  listSessions(project?: string): SessionGroups;
  listProjects(): ProjectItem[];
  getSession(sessionId: string): SessionView | null;
  /** 会话不存在抛 NotFoundError。notices：拉增量时也带上系统提示（页面留着旧内容、重新打开会话时用） */
  history(sessionId: string, q: { before?: number; after?: number; notices?: boolean }): HistoryResponse;
  /** 会话不存在抛 NotFoundError */
  sendMessage(sessionId: string, text: string): Promise<SendResult>;
  /** 目录不合法抛 BadRequestError */
  newSession(projectDir: string, text: string): Promise<{ sessionId: string }>;
  stop(sessionId: string): string;
  /** 请求已被处理返回 false */
  answerPermission(requestId: string, answer: PermissionAnswer): boolean;
  subscribe(listener: (ev: WebEvent) => void): () => void;
  setPageVisible(visible: boolean): void;
  onDeviceLogin(userAgent: string): void;
  /** 回复里提到的本机图片：校验通过返回要发送的文件路径；不是这个会话提到过的图片抛 NotFoundError */
  image(sessionId: string, file: string): string;
}
