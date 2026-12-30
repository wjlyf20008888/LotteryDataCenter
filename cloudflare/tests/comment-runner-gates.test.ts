import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/domain';
import { commentAdminContent } from '../src/admin-view';
import { isCommentRunnerActive, isCommentRunnerScheduledEnabled } from '../src/comment-runner-api';
import { COMMENT_RUNNER_CRONS, planCommentRunner } from '../src/comment-runner-schedule';

const workflow = readFileSync(new URL('../../.github/workflows/collector-comments-preview.yml', import.meta.url), 'utf8');

type ControlRow = {
  enabled: number;
  updatedAt: string;
  updatedBy: string;
  lastResult: string;
  lastError: string | null;
};

function controlEnv(row: ControlRow | null, values: Partial<Env> = {}): Env & { COMMENT_RUNNER_ACTIVE?: string } {
  const db = {
    prepare: () => ({ first: async () => row }),
  } as unknown as D1Database;
  return {
    DB: db,
    WORKER_ENVIRONMENT: 'preview',
    COMMENT_SYNC_ENABLED: 'true',
    ...values,
  } as Env & { COMMENT_RUNNER_ACTIVE?: string };
}

function githubCommentsJobAllows(event: 'schedule' | 'workflow_dispatch', repositoryVariable: string, ref = 'refs/heads/main'): boolean {
  return ref === 'refs/heads/main' &&
    (event === 'workflow_dispatch' || (event === 'schedule' && repositoryVariable === 'true'));
}

function renderCommentControl(runnerActive: boolean, enabled: boolean, effective = enabled): string {
  return commentAdminContent(
    { items: [], total: 0, limit: 50, offset: 0 },
    { q: '', nickname: '', category: '', filterState: '', commentColumn: '', limit: 50, offset: 0 },
    'csrf-fixture',
    {
      columns: [],
      commentScheduler: {
        key: 'comment_scheduler', enabled, effective,
        updatedAt: '2026-12-30T00:00:00.000Z', updatedBy: 'operator',
        lastResult: effective ? 'applied' : 'blocked_by_environment', lastError: effective ? null : '环境门禁 COMMENT_SYNC_ENABLED=false',
      },
      retention: { enabled: false, retentionDays: 4 },
      runnerActive,
    },
  );
}

describe('comment runner gate and observability contract', () => {
  it('keeps the repository variable as the schedule-only Job gate', () => {
    const job = workflow.slice(workflow.indexOf('\n  comments:'));
    expect(job).toContain("github.event_name == 'workflow_dispatch'");
    expect(job).toContain("github.event_name == 'schedule' && vars.COMMENT_RUNNER_SCHEDULE_ENABLED == 'true'");
    expect(job).toContain("github.ref == 'refs/heads/main'");
    expect(job).not.toMatch(/if:[\s\S]{0,600}COMMENT_RUNNER_ACTIVE/);

    for (const repositoryVariable of ['false', 'true']) {
      expect(githubCommentsJobAllows('workflow_dispatch', repositoryVariable)).toBe(true);
      expect(githubCommentsJobAllows('schedule', repositoryVariable)).toBe(repositoryVariable === 'true');
    }
    expect(githubCommentsJobAllows('schedule', 'true', 'refs/heads/feature')).toBe(false);
  });

  it('requires both Preview Runner activation and the independent backend switch for scheduled Runner work', async () => {
    const row = { enabled: 1, updatedAt: '2026-12-30T00:00:00.000Z', updatedBy: 'operator', lastResult: 'applied', lastError: null };
    const cases = [
      { active: 'false', sync: 'true', row, expected: false },
      { active: 'true', sync: 'true', row, expected: true },
      { active: 'true', sync: 'false', row, expected: false },
      { active: 'true', sync: 'true', row: { ...row, enabled: 0 }, expected: false },
    ];
    for (const item of cases) {
      const env = controlEnv(item.row, { COMMENT_RUNNER_ACTIVE: item.active, COMMENT_SYNC_ENABLED: item.sync });
      expect(isCommentRunnerActive(env)).toBe(item.active === 'true');
      expect(await isCommentRunnerScheduledEnabled(env)).toBe(item.expected);
    }
  });

  it('documents the legacy Worker fallback when Runner activation is off', () => {
    const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(index).toContain("if (env.COMMENT_SYNC_ENABLED === 'true' && !isCommentRunnerActive(env)) await runJinniuCommentScheduler(env, now);");
    expect(index).not.toContain("if (env.COMMENT_SYNC_ENABLED === 'true') await runJinniuCommentScheduler(env, now);");
    expect(isCommentRunnerActive(controlEnv(null, { COMMENT_RUNNER_ACTIVE: 'false' }))).toBe(false);
    expect(isCommentRunnerActive(controlEnv(null, { COMMENT_RUNNER_ACTIVE: 'true' }))).toBe(true);
  });

  it('keeps manual dispatch independent of the repository schedule variable and backend automatic switch', () => {
    for (const repositoryVariable of ['false', 'true']) {
      expect(githubCommentsJobAllows('workflow_dispatch', repositoryVariable)).toBe(true);
    }
    const manual = planCommentRunner({
      event: 'workflow_dispatch', runId: '52622346874', sourceId: '3', columnId: '22',
      now: new Date('2026-12-30T00:00:00.000Z'),
    });
    expect(manual).toEqual({ run: true, key: 'comments:manual:52622346874', slot: null, trigger: 'manual' });
  });

  it('accepts a delayed schedule run while its current slot remains valid', () => {
    const delayed = planCommentRunner({
      event: 'schedule', schedule: COMMENT_RUNNER_CRONS[2], runAttempt: '1',
      createdAt: new Date('2026-12-30T10:05:00.000Z'),
      now: new Date('2026-12-30T10:09:59.999Z'),
    });
    expect(delayed).toEqual({
      run: true, key: 'comments:slot:2026-12-30T10:05:00.000Z',
      slot: '2026-12-30T10:05:00.000Z', trigger: 'schedule',
    });
    expect(planCommentRunner({
      event: 'schedule', schedule: COMMENT_RUNNER_CRONS[2], runAttempt: '1',
      createdAt: new Date('2026-12-30T10:10:00.000Z'),
      now: new Date('2026-12-30T10:10:00.000Z'),
    })).toEqual({ run: true, key: 'comments:slot:2026-12-30T10:10:00.000Z', slot: '2026-12-30T10:10:00.000Z', trigger: 'schedule' });
  });

  it('shows both the active execution path and the backend switch state in the admin page', () => {
    const legacy = renderCommentControl(false, true, true);
    expect(legacy).toContain('Worker（Runner 待真实验收及启用）');
    expect(legacy).toContain('当前：已生效');

    const runner = renderCommentControl(true, true, true);
    expect(runner).toContain('GitHub Actions Runner');
    expect(runner).toContain('当前：已生效');

    const blocked = renderCommentControl(true, true, false);
    expect(blocked).toContain('GitHub Actions Runner');
    expect(blocked).toContain('当前：受环境门禁阻断');
    expect(blocked).toContain('环境门禁 COMMENT_SYNC_ENABLED=false');

    const disabled = renderCommentControl(true, false, false);
    expect(disabled).toContain('当前：已关闭');
    expect(disabled).toContain('管理员仍可通过 GitHub Actions 手动采集');
  });
});
