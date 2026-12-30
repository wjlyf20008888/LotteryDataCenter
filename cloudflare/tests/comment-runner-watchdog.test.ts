import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { COMMENT_RUNNER_WATCHDOG_CRON, runCommentRunnerWatchdog } from '../src/comment-runner-watchdog';
import type { Env } from '../src/domain';

function controlDb() {
  return {
    prepare: vi.fn(() => ({
      first: vi.fn(async () => ({ enabled: 1, updatedAt: '2026-12-30T00:00:00.000Z', updatedBy: 'operator', lastResult: 'applied', lastError: null })),
      all: vi.fn(async () => ({ results: [] })),
    })),
  } as unknown as D1Database;
}

describe('comment Runner Worker watchdog', () => {
  it('uses the existing Worker heartbeat and leaves the GitHub workflow slots intact', () => {
    expect(COMMENT_RUNNER_WATCHDOG_CRON).toBe('*/30 * * * *');
    const config = readFileSync(new URL('../wrangler.admin-preview.toml', import.meta.url), 'utf8');
    expect(config.match(/crons\s*=\s*\[[^\]]+\]/)?.[0].match(/\"[^\"]+\"/g)).toHaveLength(5);
    expect(config).not.toContain('"*/5 * * * *"');
    expect(config).toContain('COMMENT_RUNNER_WORKFLOW_ID = "collector-comments-preview.yml"');
  });

  it('does not query or dispatch when the independent Runner gate is disabled', async () => {
    const db = controlDb();
    const fetchImpl = vi.fn();
    const result = await runCommentRunnerWatchdog({
      DB: db, WORKER_ENVIRONMENT: 'preview', COMMENT_RUNNER_ACTIVE: 'false', COMMENT_SYNC_ENABLED: 'true',
    } as unknown as Env, new Date('2026-12-30T05:30:00.000Z'), fetchImpl);
    expect(result.status).toBe('disabled');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it('does not backfill missed slots between heartbeat checks', async () => {
    const db = controlDb();
    const fetchImpl = vi.fn();
    const result = await runCommentRunnerWatchdog({
      DB: db, WORKER_ENVIRONMENT: 'preview', COMMENT_RUNNER_ACTIVE: 'true', COMMENT_SYNC_ENABLED: 'true',
    } as unknown as Env, new Date('2026-12-30T05:31:00.000Z'), fetchImpl);
    expect(result.status).toBe('not_due');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.prepare).toHaveBeenCalledTimes(1);
  });
});
