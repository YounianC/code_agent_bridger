// 由 bridge install-hooks 安装。读 stdin 的 hook JSON，附加 ppid 后转发给 daemon。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
let port = 8747;
try { port = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.bridge', 'config.json'), 'utf8')).port ?? 8747; } catch {}
let data = '';
process.stdin.on('data', c => data += c);
process.stdin.on('end', async () => {
  try {
    const j = JSON.parse(data);
    j.ppid = process.ppid;
    await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(j), signal: AbortSignal.timeout(1500),
    });
  } catch { /* daemon 不在线时静默 */ }
  process.exit(0);
});
