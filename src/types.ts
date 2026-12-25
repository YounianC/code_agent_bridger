export type SessionState = 'local-active' | 'idle' | 'bridge-running' | 'archived';

export interface SessionRow {
  sessionId: string;
  projectDir: string;
  transcriptPath: string;
  state: SessionState;
  lastActivityAt: number; // epoch ms
  pid: number | null;     // hook 上报的 claude 进程 PID
  readOffset: number;     // 转录已读字节偏移
  title: string | null;
  topicRoot?: string | null; // 飞书单聊里为该会话开的话题的根消息 id
}

export interface HookEvent {
  hook_event_name: 'SessionStart' | 'Stop' | 'Notification' | 'SessionEnd';
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  ppid?: number;    // hook.js 注入：hook 进程父 PID = claude 进程
  message?: string; // Notification 文案
}

export interface TranscriptTurn {
  type: 'user' | 'assistant';
  text: string;
}

export interface PermissionDecision {
  behavior: 'allow' | 'deny';
  message?: string;
  updatedInput?: Record<string, unknown>;
}

export type MessageOrigin = 'feishu' | 'web';

export interface WebDeviceRow {
  tokenHash: string;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
}
