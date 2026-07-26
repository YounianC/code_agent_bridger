import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RunnerEvents {
  onAssistantText(text: string): void;
  onToolActivity(desc: string): void;
  onResult(r: { ok: boolean; text: string }): void;
  onError(err: string): void;
}
export interface RunHandle {
  stop(): void; pauseTimeout(): void; resumeTimeout(): void; done: Promise<void>;
}
export interface RunnerOpts {
  claudeBin: string; bridgePort: number; mcpEntry: string;
  timeoutMs?: number; spawnFn?: typeof nodeSpawn;
  permissionMode?: 'auto' | 'default' | 'acceptEdits' | 'bypassPermissions';
}

function briefInput(input: any): string {
  if (input?.command) return String(input.command);
  if (input?.file_path) return String(input.file_path);
  const s = JSON.stringify(input ?? {});
  return s.length > 120 ? s.slice(0, 120) + '…' : s;
}

export function runResume(
  session: { sessionId: string; projectDir: string },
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
    '-p', prompt, '--resume', session.sessionId,
    '--output-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'mcp__bridge__approve',
    '--mcp-config', mcpConfigPath,
  ];
  const mode = opts.permissionMode ?? 'auto';
  if (mode === 'auto') {
    // 对齐 GUI 的 auto 体验：编辑与常规工具全放行；AskUserQuestion 不在白名单内，
    // 仍会经 --permission-prompt-tool 变成飞书选择卡片
    args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,WebFetch,WebSearch');
  } else if (mode !== 'default') {
    args.push('--permission-mode', mode);
  }
  const child = spawnFn(opts.claudeBin, args, { cwd: session.projectDir, stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  let gotResult = false;
  let timedOut = false;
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
          if (b.type === 'tool_use') ev.onToolActivity(`${b.name}: ${briefInput(b.input)}`);
        }
      } else if (j.type === 'result') {
        gotResult = true;
        ev.onResult({ ok: j.subtype === 'success', text: j.result ?? j.error ?? '' });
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
    else if (code !== 0 && !gotResult) ev.onError(`claude 退出码 ${code}\n${stderr.slice(-800)}`);
    resolveDone();
  });

  return {
    stop: kill,
    pauseTimeout() { if (timer) { clearTimeout(timer); timer = null; remaining = Math.max(0, deadline - Date.now()); } },
    resumeTimeout() { if (!timer) startTimer(); },
    done,
  };
}
