import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  COMMENT_RUNNER_CRONS,
  COMMENT_RUNNER_DELAY_TOLERANCE_MINUTES,
  commentRunnerScheduleStatus,
  planCommentRunner,
} from '../src/comment-runner-schedule';

const scheduled = (time: string, schedule: string, runAttempt = '1', createdAt = time) =>
  planCommentRunner({ event: 'schedule', schedule, runAttempt, createdAt: new Date(createdAt), now: new Date(time) });

describe('independent comment runner schedule', () => {
  it('covers exactly 156 Beijing-time slots per day with the requested intervals', () => {
    const counts = [0, 0, 0];
    const keys = new Set<string>();
    const start = Date.parse('2026-12-30T00:00:00+08:00');
    for (let minute = 0; minute < 1440; minute++) {
      const now = new Date(start + minute * 60_000);
      const band = minute < 480 ? 0 : minute < 1080 ? 1 : 2;
      const interval = [20, 10, 5][band];
      expect(commentRunnerScheduleStatus(now).intervalMinutes).toBe(interval);
      const plans = COMMENT_RUNNER_CRONS.map(schedule =>
        planCommentRunner({ event: 'schedule', schedule, runAttempt: '1', createdAt: now, now })
      ).filter(plan => plan.run);
      expect(plans.length).toBeGreaterThanOrEqual(1);
      const plan = planCommentRunner({ event: 'schedule', schedule: COMMENT_RUNNER_CRONS[band], runAttempt: '1', createdAt: now, now });
      if (!plan.run) throw new Error('Expected a slot');
      if (minute % interval === 0) {
        expect(keys.has(plan.key)).toBe(false);
        keys.add(plan.key);
        counts[band]++;
      } else {
        expect(keys.has(plan.key)).toBe(true);
      }
    }
    expect(counts).toEqual([24, 60, 72]);
    expect(keys.size).toBe(156);
  });

  it('returns the next strictly future UTC boundary across band changes and midnight', () => {
    expect(commentRunnerScheduleStatus(new Date('2026-12-30T07:59:59+08:00')))
      .toEqual({ intervalMinutes: 20, nextPlannedUtc: '2026-12-30T00:00:00.000Z' });
    expect(commentRunnerScheduleStatus(new Date('2026-12-30T08:00:00+08:00')))
      .toEqual({ intervalMinutes: 10, nextPlannedUtc: '2026-12-30T00:10:00.000Z' });
    expect(commentRunnerScheduleStatus(new Date('2026-12-30T17:59:59+08:00')))
      .toEqual({ intervalMinutes: 10, nextPlannedUtc: '2026-12-30T10:00:00.000Z' });
    expect(commentRunnerScheduleStatus(new Date('2026-12-30T18:00:00+08:00')))
      .toEqual({ intervalMinutes: 5, nextPlannedUtc: '2026-12-30T10:05:00.000Z' });
    expect(commentRunnerScheduleStatus(new Date('2026-12-30T23:59:59+08:00')))
      .toEqual({ intervalMinutes: 5, nextPlannedUtc: '2026-12-30T16:00:00.000Z' });
    expect(() => commentRunnerScheduleStatus(new Date(NaN))).toThrow(RangeError);
  });

  it('accepts delays within the current slot, rejects mismatched windows and scheduled reruns', () => {
    const first = scheduled('2026-12-30T10:05:00Z', COMMENT_RUNNER_CRONS[2]);
    expect(first).toEqual({ run: true, key: 'comments:slot:2026-12-30T10:05:00.000Z', slot: '2026-12-30T10:05:00.000Z', trigger: 'schedule' });
    expect(scheduled('2026-12-30T10:09:59.999Z', COMMENT_RUNNER_CRONS[2], '1', '2026-12-30T10:05:00Z')).toEqual(first);
    expect(scheduled('2026-12-30T10:20:00Z', COMMENT_RUNNER_CRONS[2], '1', '2026-12-30T10:05:00Z')).toEqual(first);
    expect(scheduled('2026-12-30T10:31:00Z', COMMENT_RUNNER_CRONS[2], '1', '2026-12-30T10:05:00Z')).toEqual({ run: false, reason: 'scheduled-delay-expired' });
    expect(scheduled('2026-12-30T10:00:00Z', COMMENT_RUNNER_CRONS[1]))
      .toMatchObject({ run: true, key: 'comments:slot:2026-12-30T09:50:00.000Z' });
    expect(scheduled('2026-12-30T16:00:00Z', COMMENT_RUNNER_CRONS[1])).toEqual({ run: false, reason: 'outside-window' });
    expect(scheduled('2026-12-30T10:00:00Z', '* * * * *')).toEqual({ run: false, reason: 'unknown-schedule' });
    expect(scheduled('2026-12-30T10:05:00Z', COMMENT_RUNNER_CRONS[2], '2')).toEqual({ run: false, reason: 'scheduled-rerun' });
    expect(scheduled('2026-12-30T10:05:00Z', COMMENT_RUNNER_CRONS[2], '1', '2026-12-30T10:05:00Z')).toEqual(first);
    expect(planCommentRunner({ event: 'schedule', schedule: COMMENT_RUNNER_CRONS[2], runAttempt: '1', now: new Date('2026-12-30T10:05:00Z') }))
      .toEqual({ run: false, reason: 'missing-created-at' });
    expect(COMMENT_RUNNER_DELAY_TOLERANCE_MINUTES).toBe(25);
  });

  it('keeps the original slot key across all three Beijing interval boundaries', () => {
    const twentyToTen = scheduled('2026-12-30T00:01:00Z', COMMENT_RUNNER_CRONS[0], '1', '2026-12-29T23:40:00Z');
    expect(twentyToTen).toEqual({ run: true, key: 'comments:slot:2026-12-29T23:40:00.000Z', slot: '2026-12-29T23:40:00.000Z', trigger: 'schedule' });
    const tenToFive = scheduled('2026-12-30T10:01:00Z', COMMENT_RUNNER_CRONS[1], '1', '2026-12-30T09:50:00Z');
    expect(tenToFive).toEqual({ run: true, key: 'comments:slot:2026-12-30T09:50:00.000Z', slot: '2026-12-30T09:50:00.000Z', trigger: 'schedule' });
    const fiveToTwenty = scheduled('2026-12-30T16:01:00Z', COMMENT_RUNNER_CRONS[2], '1', '2026-12-30T15:55:00Z');
    expect(fiveToTwenty).toEqual({ run: true, key: 'comments:slot:2026-12-30T15:55:00.000Z', slot: '2026-12-30T15:55:00.000Z', trigger: 'schedule' });
  });

  it('accepts a run created just after a cron band boundary by recovering the prior slot', () => {
    expect(scheduled('2026-12-30T00:01:00Z', COMMENT_RUNNER_CRONS[0], '1', '2026-12-30T00:01:00Z'))
      .toMatchObject({ run: true, key: 'comments:slot:2026-12-29T23:40:00.000Z' });
    expect(scheduled('2026-12-30T10:01:00Z', COMMENT_RUNNER_CRONS[1], '1', '2026-12-30T10:01:00Z'))
      .toMatchObject({ run: true, key: 'comments:slot:2026-12-30T09:50:00.000Z' });
    expect(scheduled('2026-12-30T16:01:00Z', COMMENT_RUNNER_CRONS[2], '1', '2026-12-30T16:01:00Z'))
      .toMatchObject({ run: true, key: 'comments:slot:2026-12-30T15:55:00.000Z' });
  });

  it('validates manual targets and supports stable request correlation across dispatches', () => {
    const manual = { event: 'workflow_dispatch', runId: '123', sourceId: '1', columnId: '2', now: new Date('2026-12-30T00:00:00Z') };
    expect(planCommentRunner(manual)).toEqual({ run: true, key: 'comments:manual:123', slot: null, trigger: 'manual' });
    const requestId = '123e4567-e89b-42d3-a456-426614174000';
    expect(planCommentRunner({ ...manual, requestId })).toEqual(planCommentRunner({ ...manual, requestId, runId: '456' }));
    expect(planCommentRunner({ ...manual, requestId })).toMatchObject({ key: 'comments:manual:' + requestId });
    for (const sourceId of ['', '0', '01', '1;echo', '9007199254740992']) {
      expect(planCommentRunner({ ...manual, sourceId })).toEqual({ run: false, reason: 'invalid-target' });
    }
    expect(planCommentRunner({ ...manual, columnId: '' })).toEqual({ run: false, reason: 'invalid-target' });
    expect(planCommentRunner({ ...manual, requestId: 'invalid' })).toEqual({ run: false, reason: 'invalid-request-id' });
    expect(planCommentRunner({ ...manual, runId: '0' })).toEqual({ run: false, reason: 'invalid-run-id' });
    expect(planCommentRunner({ event: 'pull_request', now: manual.now })).toEqual({ run: false, reason: 'unsupported-event' });
    expect(planCommentRunner({ event: 'schedule', now: new Date(NaN) })).toEqual({ run: false, reason: 'invalid-time' });
  });

  it('keeps workflow cron expressions, gates and preview-only invocation aligned', () => {
    const workflow = readFileSync(new URL('../../.github/workflows/collector-comments-preview.yml', import.meta.url), 'utf8');
    const crons = [...workflow.matchAll(/^    - cron: '([^']+)'$/gm)].map(match => match[1]);
    expect(crons).toEqual([...COMMENT_RUNNER_CRONS]);
    expect(workflow).toMatch(/^  workflow_dispatch:/m);
    expect(workflow).not.toMatch(/^  (?:pull_request|pull_request_target|push|workflow_run):/m);
    expect(workflow).toContain("github.event_name == 'workflow_dispatch' ||");
    expect(workflow).toContain("github.event_name == 'schedule' && vars.COMMENT_RUNNER_SCHEDULE_ENABLED == 'true'");
    expect(workflow).toContain("github.ref == 'refs/heads/main'");
    expect(workflow).toContain('group: collector-comments-preview-${{ github.run_id }}');
    expect(workflow).toContain('cancel-in-progress: false');
    expect(workflow).toContain('timeout-minutes: 15');
    expect(workflow).toContain('node collector/src/comment-runner-preflight.mjs');
    expect(workflow).toContain("if: steps.preflight.outputs.has_work == 'true'");
    expect(workflow).toContain('node dist/collector/src/comment-runner.js');
    expect(workflow).toContain('created_at=');
    expect(workflow).toContain('CREATED_AT: ${{ steps.plan.outputs.created_at }}');
    expect(workflow).not.toMatch(/workers\.dev[^\s]*production/i);
  });
});
