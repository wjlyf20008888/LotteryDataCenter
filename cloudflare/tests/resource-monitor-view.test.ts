import { describe, expect, it } from 'vitest';
import { adminModules, resourceMonitorContent } from '../src/admin-view';

describe('resource monitor admin surface', () => {
  it('exposes resource monitoring as an independent first-level module', () => {
    expect(adminModules.find((module) => module.path === '/admin/resources')).toMatchObject({ title: '资源监控', group: '系统管理' });
    expect(adminModules.find((module) => module.path === '/admin/sync')).toMatchObject({ title: '同步记录' });
  });

  it('renders official and internal counters as separate sections', () => {
    const html = resourceMonitorContent({
      available: true,
      today: { rowsRead: 10, rowsWritten: 2, queryCount: 1 },
      hourly: [{ hour: '2026-12-23 01:00:00', rowsRead: 10, rowsWritten: 2, queryCount: 1 }],
      recent: [{ date: '2026-12-23', rowsRead: 10, rowsWritten: 2, queryCount: 1 }],
      operations: [{ operation: 'fixture', rowsRead: 10, rowsWritten: 2, queryCount: 1 }],
      lastEvent: null,
      official: { available: true, latest: { provider: 'cloudflare', scope: 'account', periodStart: '2026-12-23T00:00:00Z', periodEnd: '2026-12-23T01:00:00Z', d1RowsRead: 100, d1RowsWritten: 20, sourceLabel: 'official', importedAt: '2026-12-23T01:00:00Z', verifiedAt: '2026-12-23T01:00:00Z' }, history: [], message: 'official' },
      monitor: { enabled: true, status: 'succeeded', scheduledAt: '2026-12-23T00:30:00Z', startedAt: '2026-12-23T00:30:01Z', finishedAt: '2026-12-23T00:30:02Z', nextRunAt: '2026-12-23T01:00:00Z', lastSuccessAt: '2026-12-23T00:30:02Z', error: null, attempt: 1 },
    });
    expect(html).toContain('官方账户统计');
    expect(html).toContain('D1业务用量');
    expect(html).toContain('08:00至次日08:00');
    expect(html).toContain('账户套餐：<strong>未确认</strong>');
    expect(html).toContain('缓存状态：');
    expect(html).toContain('手动刷新冷却：');
    expect(html).toContain('官方自动监控：运行正常');
    expect(html).toContain('D1 Insights 高消耗 SQL');
  });
});
