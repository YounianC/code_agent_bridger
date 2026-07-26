import type { PermissionDecision } from './types.js';

export async function requestDecision(
  port: number, sessionId: string, toolName: string, input: unknown,
): Promise<PermissionDecision> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/permission/request`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, toolName, input }),
    });
    return (await res.json()) as PermissionDecision;
  } catch {
    return { behavior: 'deny', message: 'bridge daemon unreachable' };
  }
}

async function main() {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { z } = await import('zod');
  const port = Number(process.env.BRIDGE_PORT ?? 8747);
  const sessionId = process.env.BRIDGE_SESSION_ID ?? 'unknown';
  const server = new McpServer({ name: 'bridge', version: '1.0.0' });
  server.tool(
    'approve',
    '把权限请求转发到飞书审批卡片',
    { tool_name: z.string(), input: z.record(z.string(), z.unknown()).optional(), tool_use_id: z.string().optional() },
    async (args: { tool_name: string; input?: Record<string, unknown>; tool_use_id?: string }) => {
      const decision = await requestDecision(port, sessionId, args.tool_name, args.input ?? {});
      return { content: [{ type: 'text' as const, text: JSON.stringify(decision) }] };
    },
  );
  await server.connect(new StdioServerTransport());
}

// 仅作为可执行入口时启动（被测试 import 时不启动）
if (process.argv[1]?.endsWith('permission-mcp.js') || process.argv[1]?.endsWith('permission-mcp.ts')) {
  main().catch(() => process.exit(1));
}
