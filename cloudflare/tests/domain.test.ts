import { describe, expect, it } from 'vitest';
import { addDays, extractDate, extractIssueNo, isInRetentionWindow, retentionWindow } from '../src/domain';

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
});

