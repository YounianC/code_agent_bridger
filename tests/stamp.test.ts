import { expect, test } from 'vitest';
// @ts-expect-error 网页用的原生模块，没有类型声明
import { needStamp, stampText } from '../web/stamp.js';

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

test('a time line is shown at the start, after a long gap, and when the day changes', () => {
  const t = at(2026, 12, 25, 14, 30);
  expect(needStamp(null, t)).toBe(true);                       // 第一条
  expect(needStamp(t, t + 4 * 60_000)).toBe(false);            // 紧接着的不重复标
  expect(needStamp(t, t + 5 * 60_000)).toBe(false);
  expect(needStamp(t, t + 5 * 60_000 + 1)).toBe(true);         // 隔了 5 分钟以上
  expect(needStamp(at(2026, 12, 25, 23, 59), at(2026, 12, 26, 0, 1))).toBe(true); // 跨天，哪怕只隔两分钟
  expect(needStamp(t, null)).toBe(false);                      // 这条没有时间：没东西可标
  expect(needStamp(null, null)).toBe(false);
});

test('time text gets shorter the closer it is to now', () => {
  const now = at(2026, 12, 25, 16, 0);
  expect(stampText(at(2026, 12, 25, 9, 5), now)).toBe('09:05');
  expect(stampText(at(2026, 12, 25, 0, 0), now)).toBe('00:00');
  expect(stampText(at(2026, 12, 24, 23, 59), now)).toBe('昨天 23:59'); // 按日历日算，不按 24 小时
  expect(stampText(at(2026, 12, 23, 8, 30), now)).toBe('12月23日 08:30');
  expect(stampText(at(2026, 1, 2, 8, 30), now)).toBe('1月2日 08:30');
  expect(stampText(at(2025, 12, 31, 20, 0), now)).toBe('2025年12月31日 20:00');
  expect(stampText(at(2026, 1, 1, 0, 30), at(2026, 1, 1, 9, 0))).toBe('00:30');
  expect(stampText(at(2025, 12, 31, 23, 30), at(2026, 1, 1, 9, 0))).toBe('昨天 23:30'); // 跨年的昨天
});
