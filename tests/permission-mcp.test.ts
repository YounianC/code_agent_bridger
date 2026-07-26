import { afterEach, expect, test } from 'vitest';
import { BridgeServer } from '../src/hooks/endpoint.js';
import { requestDecision } from '../src/permission-mcp.js';

let server: BridgeServer;
afterEach(async () => { await server?.close(); });

test('requestDecision posts to daemon and returns decision', async () => {
  server = new BridgeServer({
    onHookEvent: () => {},
    onPermissionRequest: async req => {
      expect(req).toEqual({ sessionId: 's1', toolName: 'Bash', input: { command: 'ls' } });
      return { behavior: 'deny', message: '不行' };
    },
    getStatus: () => ({}),
  });
  await server.listen(18748);
  const d = await requestDecision(18748, 's1', 'Bash', { command: 'ls' });
  expect(d).toEqual({ behavior: 'deny', message: '不行' });
});

test('daemon unreachable => deny', async () => {
  const d = await requestDecision(18999, 's1', 'Bash', {});
  expect(d.behavior).toBe('deny');
});
