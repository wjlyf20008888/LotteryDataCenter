import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMMENT_RUNNER_HEARTBEAT_INTERVAL_MINUTES,
  COMMENT_RUNNER_WATCHDOG_CRON,
  resolveCurrentCommentSlot,
  runCommentRunnerWatchdog,
} from '../src/comment-runner-watchdog';
import type { Env } from '../src/domain';

const githubMocks = vi.hoisted(() => {
  class MockGitHubApiError extends Error {
    readonly category: string;
    readonly status: number | undefined;
    readonly diagnosticDetails: { stage: string } | undefined;

    constructor(category: string, status?: number, stage = 'installation_token') {
      super('sensitive GitHub error details must not be persisted');
      this.name = 'GitHubApiError';
      this.category = category;
      this.status = status;
      this.diagnosticDetails = { stage };
    }

    diagnostic(): { stage: string } | undefined { return this.diagnosticDetails; }
  }

  return {
    MockGitHubApiError,
    getGitHubAppConfig: vi.fn(() => ({
      apiUrl: 'https://api.github.com',
      owner: 'wjlyf20008888',
      repo: 'LotteryDataCenter',
      workflow: 'collector-comments-preview.yml',
      ref: 'main',
      appId: '1',
      installationId: '2',
    })),
    getGitHubInstallationToken: vi.fn(async () => 'opaque-installation-token'),
  };
});

vi.mock('../src/collection-control', () => ({
  isCommentSchedulerEffective: vi.fn(async () => true),
}));

vi.mock('../src/github-app', () => ({
  GitHubApiError: githubMocks.MockGitHubApiError,
  getGitHubAppConfig: githubMocks.getGitHubAppConfig,
  getGitHubInstallationToken: githubMocks.getGitHubInstallationToken,
}));

type WatchdogRow = {
  id: number;
  sourceId: number;
  columnId: number;
  slotKey: string;
  status: string;
  leaseExpiresAt: string | null;
  nextAttemptAt: string | null;
};

type DbOptions = {
  targets?: Array<{ sourceId: number; columnId: number; status?: string | null; nextRunAt?: string | null; lastError?: string | null }>;
  watchdogRows?: WatchdogRow[];
};

function dbHarness(options: DbOptions = {}) {
  const targets = options.targets ?? [{ sourceId: 3, columnId: 22 }];
  const watchdogRows = [...(options.watchdogRows ?? [])];
  let nextId = watchdogRows.reduce((max, row) => Math.max(max, row.id), 0) + 1;
  const prepare = vi.fn((sql: string) => {
    const statement = {
      bind: (...values: unknown[]) => ({
        all: async () => sql.includes('FROM source_columns')
          ? { results: targets }
          : { results: [] },
        first: async () => {
          if (sql.includes('FROM comment_runner_watchdog')) {
            const sourceId = Number(values[0]);
            const columnId = Number(values[1]);
            const slotKey = String(values[2]);
            return watchdogRows.find((row) => row.sourceId === sourceId && row.columnId === columnId && row.slotKey === slotKey) ?? null;
          }
          return { enabled: 1, updatedAt: '2026-12-30T00:00:00.000Z', updatedBy: 'operator', lastResult: 'applied', lastError: null };
        },
        run: async () => {
          if (sql.startsWith('INSERT INTO comment_runner_watchdog')) {
            const [sourceId, columnId, slotKey, requestId, leaseExpiresAt] = values.map(String);
            if (watchdogRows.some((row) => row.sourceId === Number(sourceId) && row.columnId === Number(columnId) && row.slotKey === slotKey)) {
              return { meta: { changes: 0 } };
            }
            watchdogRows.push({ id: nextId++, sourceId: Number(sourceId), columnId: Number(columnId), slotKey, status: 'dispatching', leaseExpiresAt, nextAttemptAt: null });
            void requestId;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET request_id=?,status='dispatching'")) {
            const id = Number(values[4]);
            const row = watchdogRows.find((item) => item.id === id);
            if (!row || !['failed', 'retry_wait'].includes(row.status)) return { meta: { changes: 0 } };
            row.status = 'dispatching';
            row.leaseExpiresAt = String(values[1]);
            row.nextAttemptAt = null;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET status='queued'")) {
            const id = Number(values[3]);
            const row = watchdogRows.find((item) => item.id === id);
            if (row) {
              row.status = 'queued';
              row.leaseExpiresAt = String(values[1]);
            }
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.includes("SET status='retry_wait'")) {
            const id = Number(values[3]);
            const row = watchdogRows.find((item) => item.id === id);
            if (row) {
              row.status = 'retry_wait';
              row.nextAttemptAt = String(values[0]);
              row.leaseExpiresAt = null;
            }
            return { meta: { changes: row ? 1 : 0 } };
          }
          return { meta: { changes: 1 } };
        },
      }),
    };
    return statement;
  });
  return { DB: { prepare } as unknown as D1Database, prepare, watchdogRows };
}

const env = (db: D1Database, active = 'true') => ({
  DB: db,
  WORKER_ENVIRONMENT: 'preview',
  COMMENT_RUNNER_ACTIVE: active,
  GITHUB_ACTIONS_DISPATCH_ENABLED: 'true',
  GITHUB_API_BASE_URL: 'https://api.github.com',
  GITHUB_OWNER: 'wjlyf20008888',
  GITHUB_REPO: 'LotteryDataCenter',
  GITHUB_WORKFLOW_ID: 'collector-comments-preview.yml',
  GITHUB_WORKFLOW_REF: 'main',
} as unknown as Env);

const beijing = (hour: number, minute: number) => new Date(Date.UTC(2026, 11, 30, hour - 8, minute));

describe('comment Runner watchdog', () => {
  beforeEach(() => vi.clearAllMocks());

  it('documents the five-minute Cloudflare heartbeat contract', () => {
    expect(COMMENT_RUNNER_HEARTBEAT_INTERVAL_MINUTES).toBe(5);
    expect(COMMENT_RUNNER_WATCHDOG_CRON).toBe('*/5 * * * *');
    const config = readFileSync(new URL('../wrangler.admin-preview.toml', import.meta.url), 'utf8');
    expect(config.match(/crons\s*=\s*\[[^\]]+\]/)?.[0].match(/"[^"]+"/g)).toHaveLength(5);
    expect(config).toContain('"*/5 * * * *"');
    expect(config).toContain('COMMENT_RUNNER_WORKFLOW_ID = "collector-comments-preview.yml"');
  });

  it('resolves only the current Beijing business slot on a five-minute heartbeat', () => {
    expect(resolveCurrentCommentSlot(beijing(0, 0))?.intervalMinutes).toBe(20);
    expect(resolveCurrentCommentSlot(beijing(0, 20))?.intervalMinutes).toBe(20);
    expect(resolveCurrentCommentSlot(beijing(8, 0))?.intervalMinutes).toBe(10);
    expect(resolveCurrentCommentSlot(beijing(18, 0))?.intervalMinutes).toBe(5);
    expect(resolveCurrentCommentSlot(beijing(8, 5))).toBeNull();
    expect(resolveCurrentCommentSlot(beijing(0, 5))).toBeNull();
    expect(resolveCurrentCommentSlot(new Date('invalid'))).toBeNull();
  });

  it('does nothing when the independent Runner gate is disabled', async () => {
    const db = dbHarness();
    const fetchImpl = vi.fn();
    const result = await runCommentRunnerWatchdog(env(db.DB, 'false'), beijing(18, 0), fetchImpl);
    expect(result.status).toBe('disabled');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it('returns before target discovery when the five-minute heartbeat is not a business slot', async () => {
    const db = dbHarness();
    const fetchImpl = vi.fn();
    const result = await runCommentRunnerWatchdog(env(db.DB), beijing(8, 5), fetchImpl);
    expect(result.status).toBe('not_due');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(db.prepare).not.toHaveBeenCalled();
    expect(db.prepare.mock.calls.map(([sql]) => String(sql)).join('\n')).not.toContain('FROM source_columns');
  });

  it('exits without scanning comment rows when no target is due', async () => {
    const db = dbHarness({ targets: [] });
    const result = await runCommentRunnerWatchdog(env(db.DB), beijing(18, 0), vi.fn());
    expect(result.status).toBe('no_targets');
    expect(result.targets).toBe(0);
    const sql = db.prepare.mock.calls.map(([query]) => String(query)).join('\n');
    expect(sql).not.toMatch(/comment_sync_runs|\bcomments\b/i);
    expect(sql).not.toContain('comment_runner_watchdog');
  });

  it('dispatches the current slot and prevents a duplicate dispatch for the same slot', async () => {
    const db = dbHarness();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const first = await runCommentRunnerWatchdog(env(db.DB), beijing(18, 0), fetchImpl);
    const second = await runCommentRunnerWatchdog(env(db.DB), beijing(18, 0), fetchImpl);
    expect(first.status).toBe('dispatched');
    expect(first.dispatched).toBe(1);
    expect(second.status).toBe('dispatched');
    expect(second.skipped).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(db.watchdogRows[0].status).toBe('queued');
    const dispatchInit = (fetchImpl.mock.calls[0] as unknown[] | undefined)?.[1] as RequestInit | undefined;
    expect(JSON.parse(String(dispatchInit?.body)).inputs).toMatchObject({ sourceId: '3', columnId: '22' });
  });

  it('records redacted HTTP errors as retryable without persisting response text', async () => {
    const db = dbHarness();
    const fetchImpl = vi.fn(async () => new Response('secret GitHub response body', { status: 401 }));
    const result = await runCommentRunnerWatchdog(env(db.DB), beijing(18, 0), fetchImpl);
    expect(result.status).toBe('partial');
    expect(result.errors).toEqual(['comment_runner_github_http_401']);
    expect(result.errors.join(' ')).not.toContain('secret');
    expect(db.watchdogRows[0].status).toBe('retry_wait');
    expect(db.watchdogRows[0].nextAttemptAt).toBeTruthy();
  });

  it('classifies authentication failures without exposing token or response details', async () => {
    const { getGitHubInstallationToken } = await import('../src/github-app');
    vi.mocked(getGitHubInstallationToken).mockRejectedValueOnce(new githubMocks.MockGitHubApiError('unauthorized', 401));
    const db = dbHarness();
    const result = await runCommentRunnerWatchdog(env(db.DB), beijing(18, 0), vi.fn());
    expect(result.status).toBe('partial');
    expect(result.errors).toEqual(['comment_runner_github_installation_token_unauthorized_401']);
    expect(result.errors.join(' ')).not.toMatch(/opaque|sensitive|Bearer/i);
  });

  it('classifies network failures and does not backfill an expired slot', async () => {
    const db = dbHarness();
    const fetchImpl = vi.fn(async () => { throw new Error('socket details and authorization must not persist'); });
    const failed = await runCommentRunnerWatchdog(env(db.DB), beijing(8, 0), fetchImpl);
    const missedHeartbeat = await runCommentRunnerWatchdog(env(db.DB), beijing(8, 5), fetchImpl);
    expect(failed.errors).toEqual(['comment_runner_github_workflow_dispatch_network']);
    expect(missedHeartbeat.status).toBe('not_due');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('distinguishes dispatch timeout from a generic network failure', async () => {
    const db = dbHarness();
    const fetchImpl = vi.fn(async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
    const result = await runCommentRunnerWatchdog(env(db.DB), beijing(18, 0), fetchImpl);
    expect(result.errors).toEqual(['comment_runner_github_workflow_dispatch_timeout']);
  });

  it('records a GitHub redirect as a redirect diagnostic, not a network failure', async () => {
    const db = dbHarness();
    const fetchImpl = vi.fn(async () => new Response(null, { status: 301, headers: { location: 'https://api.github.com/' } }));
    const result = await runCommentRunnerWatchdog(env(db.DB), beijing(18, 0), fetchImpl);
    expect(result.errors).toEqual(['comment_runner_github_workflow_dispatch_redirect_301']);
  });
});
