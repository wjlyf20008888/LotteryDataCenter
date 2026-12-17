import { describe, expect, it } from 'vitest';
import { adminLabel, collectionTaskStatusLabels, commentCategoryLabels, commentFilterStateLabels } from '../src/admin-labels';

describe('admin Chinese display labels', () => {
  it('maps comment categories and filter states without changing internal enum keys', () => {
    expect(adminLabel(commentCategoryLabels, 'current-lottery')).toBe('当期有效资料');
    expect(adminLabel(commentCategoryLabels, 'historical')).toBe('历史期资料');
    expect(adminLabel(commentCategoryLabels, 'conversation')).toBe('普通闲聊');
    expect(adminLabel(commentCategoryLabels, 'advertisement')).toBe('广告推广');
    expect(adminLabel(commentCategoryLabels, 'unknown')).toBe('待识别');
    expect(adminLabel(commentFilterStateLabels, 'accepted')).toBe('已接受');
  });

  it('maps collection statuses and preserves technical values as keys', () => {
    expect(collectionTaskStatusLabels.queued).toBe('等待执行');
    expect(collectionTaskStatusLabels.result_committed).toBe('结果已入库');
    expect(collectionTaskStatusLabels.timeout).toBe('执行超时');
    expect(adminLabel(collectionTaskStatusLabels, 'unrecognized')).toBe('unrecognized');
  });
});
