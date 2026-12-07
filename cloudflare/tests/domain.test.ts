import { describe, expect, it } from 'vitest';
import { addDays, beijingDayUtcRange, extractDate, extractIssueNo, formatBeijingDateTime, isInRetentionWindow, retentionWindow } from '../src/domain';

describe('北京时间与保留窗口', () => {
  it('keeps the 14th natural day and expires the 15th', () => {
    expect(retentionWindow('2026-12-14')).toEqual({ start: '2026-12-01', end: '2026-12-14' });
    expect(isInRetentionWindow('2026-12-01', '2026-12-14')).toBe(true);
    expect(isInRetentionWindow('2026-11-30', '2026-12-14')).toBe(false);
  });

  it('handles month and year boundaries', () => {
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('extracts issue and full dates from Chinese text', () => {
    expect(extractIssueNo('338期正版彩图挂牌')).toBe(338);
    expect(extractDate('338期开奖时间2026年12月04日')).toBe('2026-12-04');
  });

  it('formats UTC timestamps in China Standard Time without changing stored UTC', () => {
    expect(formatBeijingDateTime('2026-12-07T00:00:00.000Z')).toBe('2026-12-07 08:00:00');
    expect(formatBeijingDateTime('2026-12-07T08:02:00.000Z')).toBe('2026-12-07 16:02:00');
    expect(formatBeijingDateTime('2026-12-07T15:59:59.000Z')).toBe('2026-12-07 23:59:59');
    expect(formatBeijingDateTime('2026-12-07T16:00:00.000Z')).toBe('2026-12-08 00:00:00');
    expect(formatBeijingDateTime('not-a-date')).toBe('—');
  });

  it('converts a Beijing calendar day to a half-open UTC range', () => {
    expect(beijingDayUtcRange('2026-12-07')).toEqual({
      start: '2026-12-06T16:00:00.000Z',
      end: '2026-12-07T16:00:00.000Z',
    });
  });
});

