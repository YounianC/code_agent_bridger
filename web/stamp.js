// 聊天里的时间行：什么时候标、标成什么。单独一个文件，测试可以直接引用

const GAP_MS = 5 * 60_000;
const dayStart = ts => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };

// 这一条前面要不要标时间：开头、隔了 5 分钟以上、跨了天。prevAt 是它之前最近一条有时间的条目的时间
export function needStamp(prevAt, at) {
  if (at == null) return false;
  return prevAt == null || at - prevAt > GAP_MS || dayStart(prevAt) !== dayStart(at);
}

// 离现在越近写得越短：今天只写时刻，昨天加「昨天」，再早写日期，不是今年的带上年份
export function stampText(ts, now = Date.now()) {
  const d = new Date(ts);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const days = Math.round((dayStart(now) - dayStart(ts)) / 86_400_000); // 夏令时那天差 23 或 25 小时，取整
  if (days === 0) return time;
  if (days === 1) return `昨天 ${time}`;
  const date = `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear() === new Date(now).getFullYear() ? date : `${d.getFullYear()}年${date}`} ${time}`;
}
