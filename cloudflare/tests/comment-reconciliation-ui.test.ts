import { describe, expect, it } from 'vitest';
import { commentAdminContent, commentReconciliationStatusHtml } from '../src/admin-view';
import { readCommentReconciliationStatus } from '../src/jinniu-comment-sync';

const cursor = {
  pageUrl: 'https://private.example/pinglun.html',
  lastCommentKey: 'native:secret',
  reconciliation: {
    version: 1, state: 'scanning', nextDueAt: '2026-12-30T01:00:00.000Z',
    scan: { page: 16, lastId: 'secret-id' },
    lastTraversalEndedAt: '2026-12-29T01:00:00.000Z',
    coverageGapBefore: '2026-12-26T16:00:00.000Z',
  },
};

describe('comment reconciliation status', () => {
  it('projects only safe status fields from a stored cursor', () => {
    const status = readCommentReconciliationStatus(JSON.stringify(cursor));
    expect(status).toEqual({ state: 'scanning', scanPage: 16, nextDueAt: cursor.reconciliation.nextDueAt,
      lastTraversalEndedAt: cursor.reconciliation.lastTraversalEndedAt, coverageGapBefore: cursor.reconciliation.coverageGapBefore });
    const html = commentReconciliationStatusHtml(status);
    expect(html).toContain('正在遍历核对');
    expect(html).toContain('16');
    expect(html).toContain('上次遍历结束');
    expect(html).toContain('覆盖缺口早于');
    expect(html).not.toContain('private.example');
    expect(html).not.toContain('secret-id');
  });

  it('handles all states and rejects malformed or unsafe fields', () => {
    for (const [state, label] of [['pending', '等待遍历核对'], ['blocked', '遍历核对已阻断']] as const) {
      const status = readCommentReconciliationStatus({ reconciliation: { ...cursor.reconciliation, state, scan: { page: -1 },
        nextDueAt: 'https://private.example', coverageGapBefore: '<script>' } });
      expect(status).toMatchObject({ state, scanPage: null, nextDueAt: null, coverageGapBefore: null });
      expect(commentReconciliationStatusHtml(status)).toContain(label);
      expect(commentReconciliationStatusHtml(status)).not.toContain('private.example');
    }
    for (const value of ['{', null, {}, { reconciliation: { version: 2, state: 'pending' } },
      { reconciliation: { version: 1, state: 'unknown' } }]) expect(readCommentReconciliationStatus(value)).toBeNull();
  });

  it('renders head success separately from traversal in the existing status card', () => {
    const column = { sourceId: 3, columnId: 22, sourceName: '来源', columnName: '评论', status: 'idle',
      lastRunStatus: 'completed', lastSuccessAt: '2026-12-30T00:00:00.000Z', commentCount: 1,
      reconciliation: readCommentReconciliationStatus(cursor) };
    const args = [{ items: [], total: 0, limit: 50, offset: 0 }, { q: '', nickname: '', category: '', filterState: '', commentColumn: '', limit: 50, offset: 0 },
      'csrf', { columns: [column], commentScheduler: { enabled: true, effective: true }, retention: { enabled: true, retentionDays: 4 } }];
    const html = commentAdminContent(...args as unknown as Parameters<typeof commentAdminContent>);
    expect(html).toContain('最近头部成功');
    expect(html).toContain('头部增量批次完成');
    expect(html).toContain('正在遍历核对');
    expect(html).not.toContain('private.example');
  });
});
