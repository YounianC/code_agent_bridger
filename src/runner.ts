import type { PermissionMode } from './config.js';
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RunnerEvents {
  onAssistantText(text: string): void;
  onToolUse?(name: string, input: Record<string, unknown>): void;
  onResult(r: { ok: boolean; text: string }): void;
  onError(err: string): void;
}
export interface RunHandle {
  stop(): void; pauseTimeout(): void; resumeTimeout(): void; done: Promise<void>;
}
export interface RunnerOpts {
  claudeBin: string; bridgePort: number; mcpEntry: string;
  timeoutMs?: number; spawnFn?: typeof nodeSpawn;
  permissionMode?: PermissionMode;
  chrome?: boolean; // 默认 true
}

export function runResume(
  session: { sessionId: string; projectDir: string; isNew?: boolean },
  prompt: string, ev: RunnerEvents, opts: RunnerOpts,
): RunHandle {
  const spawnFn = opts.spawnFn ?? nodeSpawn;
  const timeoutMs = opts.timeoutMs ?? 1_800_000;

  const mcpConfigPath = path.join(os.tmpdir(), `bridge-mcp-${session.sessionId}-${process.pid}.json`);
  fs.writeFileSync(mcpConfigPath, JSON.stringify({
    mcpServers: { bridge: {
      command: 'node', args: [opts.mcpEntry],
      env: { BRIDGE_PORT: String(opts.bridgePort), BRIDGE_SESSION_ID: session.sessionId },
    } },
  }));

  const args = [
    // 新会话用 --session-id 指定 id，之后才能按 id 续跑
    '-p', prompt, session.isNew ? '--session-id' : '--resume', session.sessionId,
    '--output-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'mcp__bridge__approve',
    '--mcp-config', mcpConfigPath,
  ];
  // 直接用 CLI 原生权限模式（auto = 与 GUI 一致的分类器放行）；仍需人工的请求
  // 与 AskUserQuestion 经 --permission-prompt-tool 变成飞书卡片
  args.push('--permission-mode', opts.permissionMode ?? 'auto');
  // headless（-p）下 /chrome 不可用，只能靠 --chrome 接入 Claude in Chrome；浏览器工具按需加载，不用不占上下文
  if (opts.chrome ?? true) args.push('--chrome');
  const child = spawnFn(opts.claudeBin, args, { cwd: session.projectDir, stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  let gotResult = false;
  let timedOut = false;
  let stopped = false; // 用户主动停止：随之而来的失败 result / 非零退出码不算错误
  let remaining = timeoutMs;
  let deadline = Date.now() + timeoutMs;
  let timer: NodeJS.Timeout | null = null;

  const kill = () => {
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000).unref();
  };
  const startTimer = () => {
    deadline = Date.now() + remaining;
    timer = setTimeout(() => { timedOut = true; kill(); }, remaining);
  };
  startTimer();

  let buf = '';
  child.stdout!.on('data', (c: Buffer) => {
    buf += c.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let j: any;
      try { j = JSON.parse(line); } catch { continue; }
      if (j.type === 'assistant' && Array.isArray(j.message?.content)) {
        for (const b of j.message.content) {
          if (b.type === 'text' && b.text) ev.onAssistantText(b.text);
          else if (b.type === 'tool_use' && b.name) ev.onToolUse?.(b.name, b.input ?? {});
        }
      } else if (j.type === 'result') {
        gotResult = true;
        const ok = j.subtype === 'success';
        if (stopped && !ok) continue;
        ev.onResult({ ok, text: j.result ?? j.error ?? '' });
      }
    }
  });
  child.stderr!.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });

  let resolveDone!: () => void;
  const done = new Promise<void>(r => { resolveDone = r; });
  let settled = false;
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    try { fs.unlinkSync(mcpConfigPath); } catch {}
  };
  // spawn 失败（如二进制不存在）只有 error 事件、没有 close，必须单独处理
  child.on('error', (e: Error) => {
    if (settled) return; settled = true;
    cleanup();
    ev.onError(`无法启动 claude 进程: ${e.message}`);
    resolveDone();
  });
  child.on('close', (code: number | null) => {
    if (settled) return; settled = true;
    cleanup();
    if (timedOut) ev.onError(`轮次超时（${Math.round(timeoutMs / 60000)} 分钟），已终止`);
    else if (code !== 0 && !gotResult && !stopped) ev.onError(`claude 退出码 ${code}\n${stderr.slice(-800)}`);
    resolveDone();
  });

  return {
    stop() { stopped = true; kill(); },
    pauseTimeout() { if (timer) { clearTimeout(timer); timer = null; remaining = Math.max(0, deadline - Date.now()); } },
    resumeTimeout() { if (!timer) startTimer(); },
    done,
  };
}
