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
  archived: boolean;         // 在 bridge 里归档了（桌面 App 里的归档不算，那个要在桌面上恢复）
}

export interface SessionGroups {
  attention: SessionView[];
  running: SessionView[];
  pinned: SessionView[];
  recent: SessionView[];
  archived: number;          // 在 bridge 里归档了多少个，页面据此决定显不显示「已归档」入口
}

export interface ProjectItem { dir: string; name: string; sessions: number; running: number; pending: number }

/** 选项目目录时看到的一层：当前目录、上一级（已经在主目录就是 null）、里面的子文件夹 */
export interface DirListing { dir: string; parent: string | null; dirs: Array<{ name: string; dir: string }>; more: boolean }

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
  /** 列出电脑上某个目录里的子文件夹，不传就是主目录；主目录以外的抛 BadRequestError */
  browseDirs(dir?: string): DirListing;
  /** 在 bridge 里归档了的会话，最近聊过的在前 */
  listArchived(): SessionView[];
  /** 归档（不再列在「最近」里）或恢复；会话不存在返回 false */
  archive(sessionId: string, archived: boolean): boolean;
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
  /** 存下网页发来的一张图片，返回本机路径（页面把它写进消息里）；不是图片抛 BadRequestError */
  saveUpload(data: Buffer): string;
  /** 回复里提到的本机图片：校验通过返回要发送的文件路径；不是这个会话提到过的图片抛 NotFoundError */
  image(sessionId: string, file: string): string;
}
