import { describe, expect, it } from 'vitest';
import { readCommentScheduleHealth } from '../src/admin-schedule-status';
import { collectionControlContent } from '../src/admin-view';
import type { CommentSchedulerControlSetting } from '../src/collection-control';

const control: CommentSchedulerControlSetting = {
  key: 'comment_scheduler', enabled: true, effective: true,
  updatedAt: '2026-12-30T04:00:00.000Z', updatedBy: 'admin', lastResult: 'applied', lastError: null,
};

function fakeDb(states: unknown[], runs: Record<string, unknown> = {}) {
  return {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async all() { return sql.includes('FROM source_columns') ? { results: states } : { results: [] }; },
            async first() { return runs[`${values[0]}:${values[1]}`] ?? null; },
          };
        },
        async all() { return { results: states }; },
        async first() { return null; },
      };
    },
  };
}

function env(states: unknown[], runs: Record<string, unknown> = {}) {
  return { DB: fakeDb(states, runs) } as never;
}

describe('admin comment schedule health', () => {
  it('reads bounded state and reports leases, continuations, success and runtime duration', async () => {
    const states = [{
      sourceId: 3, columnId: 22, sourceName: '金牛版', columnName: '多说评论', status: 'backoff',
      lastSuccessAt: '2026-12-30T04:10:00.000Z', nextRunAt: '2026-12-30T04:30:00.000Z',
      lastError: null, stateUpdatedAt: '2026-12-30T04:20:00.000Z', cursorJson: '{"scan":{"page":2}}',
    }, {
      sourceId: 4, columnId: 23, sourceName: '澳门中彩网', columnName: '多说评论', status: 'running',
      lastSuccessAt: null, nextRunAt: null, lastError: 'network_timeout', stateUpdatedAt: '2026-12-30T04:29:00.000Z', cursorJson: '{}',
    }];
    const health = await readCommentScheduleHealth(env(states, {
      '3:22': { runId: 'partial-run', status: 'partial', startedAt: '2026-12-30T04:15:00.000Z', finishedAt: '2026-12-30T04:16:30.000Z', lastError: null },
      '4:23': { runId: 'running-run', status: 'running', startedAt: '2026-12-30T04:28:00.000Z', finishedAt: null, lastError: null },
    }), control, new Date('2026-12-30T04:30:00.000Z'));

    expect(health.state).toBe('ok');
    expect(health.lastObservedRunId).toBe('running-run');
    expect(health.lastObservedRunStatus).toBe('running');
    expect(health.lastSuccessAt).toBe('2026-12-30T04:10:00.000Z');
    expect(health.recentRunDurationMs).toBe(120000);
    expect(health.activeLeaseCount).toBe(1);
    expect(health.partialContinuationCount).toBe(1);
    expect(health.lastScheduleRunAt).toBeNull();
    expect(health.scheduleDelayMs).toBeNull();
    expect(health.failureReason).toBe('network_timeout');
  });

  it('does not claim a missing schedule run when trigger type is not persisted', async () => {
    const health = await readCommentScheduleHealth(env([]), control, new Date('2026-12-30T04:31:00.000Z'));
    expect(health.lastScheduleRunAt).toBeNull();
    expect(health.missedSchedule).toBe('possible');
    expect(health.missedScheduleMessage).toContain('没有可观测评论运行');
  });

  it('renders schedule health without exposing a token or requiring a second control switch', async () => {
    const health = await readCommentScheduleHealth(env([]), control, new Date('2026-12-30T04:10:00.000Z'));
    const html = collectionControlContent([], control, 'csrf-token', health);
    expect(html).toContain('评论调度健康状态');
    expect(html).toContain('最近 schedule Run');
    expect(html).toContain('租约 / 续采');
    expect(html).toContain('下一计划');
    expect(html).not.toContain('COLLECTOR_INGEST_TOKEN');
    expect((html.match(/评论自动调度/g) ?? []).length).toBeGreaterThan(0);
  });
});
