import { describe, expect, it } from 'vitest';
import { cronMatches, describeCron, nextCronRun, parseCron } from '../../../src/schedule/cron';

// 2026-12-13 is a Sunday.
const at = (y: number, m: number, d: number, h = 0, min = 0): Date => new Date(y, m - 1, d, h, min);

describe('cron parser', () => {
  it('matches a weekday-specific time', () => {
    const fields = parseCron('0 20 * * 0');
    expect(cronMatches(fields, at(2026, 12, 13, 20, 0))).toBe(true);
    expect(cronMatches(fields, at(2026, 12, 13, 20, 1))).toBe(false);
    expect(cronMatches(fields, at(2026, 12, 14, 20, 0))).toBe(false);
  });

  it('supports steps, ranges and lists', () => {
    const every15 = parseCron('*/15 * * * *');
    for (const minute of [0, 15, 30, 45]) {
      expect(cronMatches(every15, at(2026, 12, 13, 8, minute))).toBe(true);
    }
    expect(cronMatches(every15, at(2026, 12, 13, 8, 16))).toBe(false);

    const workday = parseCron('0 18 * * 1-5');
    expect(cronMatches(workday, at(2026, 12, 14, 18, 0))).toBe(true); // Monday
    expect(cronMatches(workday, at(2026, 12, 13, 18, 0))).toBe(false); // Sunday

    const listed = parseCron('0 9,21 * * *');
    expect(cronMatches(listed, at(2026, 12, 13, 9, 0))).toBe(true);
    expect(cronMatches(listed, at(2026, 12, 13, 21, 0))).toBe(true);
    expect(cronMatches(listed, at(2026, 12, 13, 15, 0))).toBe(false);
  });

  it('treats day-of-month and day-of-week as OR when both are restricted', () => {
    const fields = parseCron('0 0 1 * 1');
    expect(cronMatches(fields, at(2026, 12, 1, 0, 0))).toBe(true); // 1st
    expect(cronMatches(fields, at(2026, 12, 14, 0, 0))).toBe(true); // Monday
    expect(cronMatches(fields, at(2026, 12, 15, 0, 0))).toBe(false); // Tuesday
  });

  it('accepts 7 as Sunday and rejects malformed expressions', () => {
    expect(cronMatches(parseCron('0 0 * * 7'), at(2026, 12, 13, 0, 0))).toBe(true);
    expect(() => parseCron('0 20 * *')).toThrow(/exactly 5 fields/);
    expect(() => parseCron('60 * * * *')).toThrow(/outside 0-59/);
    expect(() => parseCron('*/0 * * * *')).toThrow(/step/);
    expect(() => parseCron('5-1 * * * *')).toThrow(/inverted/);
  });

  it('finds the next run strictly after the given time', () => {
    const next = nextCronRun('0 20 * * 0', at(2026, 12, 13, 20, 0));
    expect(next?.getTime()).toBe(at(2026, 12, 20, 20, 0).getTime());

    const later = nextCronRun('0 9 * * *', at(2026, 12, 13, 10, 0));
    expect(later?.getTime()).toBe(at(2026, 12, 14, 9, 0).getTime());
  });

  it('describes simple schedules', () => {
    expect(describeCron('0 20 * * *')).toBe('每天 20:00');
    expect(describeCron('*/5 * * * *')).toBe('每小时的第 0、5、10、15、20、25、30、35、40、45、50、55 分');
    expect(describeCron('0 9 * * 1-5')).toBe('每周一、周二、周三、周四、周五 09:00');
  });
});
