import { expect, test } from 'vitest';
import { FakeFeishu } from './helpers/fake-feishu.js';

test('records sends and dispatches events', async () => {
  const f = new FakeFeishu();
  const { messageId } = await f.sendRootCard('ou_x', { a: 1 });
  expect(messageId).toBe('om_1');
  await f.replyText(messageId, 'hi');
  expect(f.sent.map(s => s.kind)).toEqual(['root', 'replyText']);

  const got: string[] = [];
  f.onMessage(m => got.push(m.text));
  f.emitMessage({ openId: 'ou_x', text: '继续', messageId: 'om_9', rootId: 'om_1' });
  expect(got).toEqual(['继续']);
});
