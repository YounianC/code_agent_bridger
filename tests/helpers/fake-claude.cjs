#!/usr/bin/env node
// 模拟 claude -p --output-format stream-json 的输出
const mode = process.env.FAKE_MODE || 'ok';
const line = o => process.stdout.write(JSON.stringify(o) + '\n');
if (mode === 'ok') {
  line({ type: 'system', subtype: 'init', session_id: 'fake' });
  line({ type: 'assistant', message: { content: [{ type: 'text', text: '我先看下代码。' }] } });
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } });
  line({ type: 'result', subtype: 'success', result: '修好了，测试全绿。' });
  process.exit(0);
} else if (mode === 'fail') {
  process.stderr.write('boom\n');
  process.exit(1);
} else if (mode === 'hang') {
  setInterval(() => {}, 1000); // 挂住等超时
} else if (mode === 'term-result') {
  // 收到 SIGTERM 时先吐一条失败 result 再退出
  process.on('SIGTERM', () => { line({ type: 'result', subtype: 'error_during_execution' }); process.exit(143); });
  line({ type: 'assistant', message: { content: [{ type: 'text', text: 'ready' }] } });
  setInterval(() => {}, 1000);
}
