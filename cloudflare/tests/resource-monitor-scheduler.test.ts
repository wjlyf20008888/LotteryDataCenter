import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { runOfficialResourceMonitor } from '../src/resource-monitor-scheduler';
import type { Env } from '../src/domain';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function successfulOfficialFetch(): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/graphql')) {
      const query = String(init?.body ?? '');
      if (query.includes('d1AnalyticsAdaptiveGroups')) return jsonResponse({ data: { viewer: { accounts: [{
        d1AnalyticsAdaptiveGroups: [{ sum: { readQueries: 3, writeQueries: 2, rowsRead: 120, rowsWritten: 4 }, dimensions: { databaseId: 'preview-db' } }],
        d1StorageAdaptiveGroups: [{ max: { databaseSizeBytes: 2048 }, dimensions: { databaseId: 'preview-db' } }],
      }] } } });
      if (query.includes('workersInvocationsAdaptive')) return jsonResponse({ data: { viewer: { accounts: [{
        workersInvocationsAdaptive: [{ sum: { requests: 9, errors: 1 }, quantiles: { cpuTimeP50: 2, cpuTimeP99: 5 }, dimensions: { scriptName: 'lottery-data-center-preview' } }],
      }] } } });
      return jsonResponse({ data: { viewer: { accounts: [{
        r2OperationsAdaptiveGroups: [{ sum: { requests: 7 }, dimensions: { actionType: 'GetObject', actionStatus: 'success' } }, { sum: { requests: 2 }, dimensions: { actionType: 'PutObject', actionStatus: 'success' } }],
        r2StorageAdaptiveGroups: [{ max: { objectCount: 5, payloadSize: 4096 }, dimensions: { bucketName: 'preview-bucket' } }],
      }] } } });
    }
    return jsonResponse({ success: true, result: [{ database_id: 'preview-db', query: 'SELECT id FROM articles', executions: 2, total_rows_read: 35000000, total_rows_written: 0, total_duration_ms: 1000 }] });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('in-worker official resource monitor', () => {
  let platform: PlatformProxy<Env> | undefined;
  let env: Env;

  beforeAll(async () => {
    platform = await getPlatformProxy<Env>({ configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false });
    env = platform.env;
    const migrations = new URL('../migrations/', import.meta.url);
    const files = (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await env.DB.batch(unstable_splitSqlQuery(sql).map((query) => env.DB.prepare(query)));
    }
  }, 30_000);

  afterAll(async () => { await platform?.dispose(); });

  it('does not call official APIs or write a snapshot without the Worker Secret', async () => {
    const calls: string[] = [];
    const result = await runOfficialResourceMonitor({ ...env, RESOURCE_MONITOR_ENABLED: 'true', CF_ACCOUNT_ID: 'account', CF_MONITOR_DATABASE_ID: 'preview-db', CF_MONITOR_DATABASE_NAME: 'preview', CF_MONITOR_BUCKET_NAME: 'bucket', CF_MONITOR_API_TOKEN: undefined }, new Date('2026-12-23T00:00:00Z'), async (input) => {
      calls.push(String(input));
      return jsonResponse({});
    });
    expect(result.status).toBe('failed');
    expect(result.error).toBe('CF_MONITOR_API_TOKEN_missing');
    expect(calls).toHaveLength(0);
    const snapshot = await env.DB.prepare('SELECT COUNT(*) AS count FROM resource_official_snapshots').first<{ count: number }>();
    expect(Number(snapshot?.count ?? 0)).toBe(0);
  });

  it('writes account and Preview snapshots once and persists sampled top SQL', async () => {
    const { fetchImpl, calls } = successfulOfficialFetch();
    const base = { ...env, RESOURCE_MONITOR_ENABLED: 'true', CF_ACCOUNT_ID: 'account', CF_MONITOR_DATABASE_ID: 'preview-db', CF_MONITOR_DATABASE_NAME: 'preview', CF_MONITOR_BUCKET_NAME: 'bucket', CF_MONITOR_API_TOKEN: 'test-token' };
    const scheduledAt = new Date('2026-12-23T00:30:00Z');
    expect((await runOfficialResourceMonitor(base, scheduledAt, fetchImpl)).status).toBe('succeeded');
    const callsAfterFirstRun = calls.length;
    expect(callsAfterFirstRun).toBe(4);
    expect((await runOfficialResourceMonitor(base, scheduledAt, fetchImpl)).status).toBe('skipped');
    expect(calls.length).toBe(callsAfterFirstRun);
    const rows = await env.DB.prepare('SELECT scope,d1_rows_read AS rowsRead,r2_objects AS objects,detail_json AS detailJson FROM resource_official_snapshots ORDER BY scope').all<{ scope: string; rowsRead: number; objects: number; detailJson: string }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results?.find((row) => row.scope === 'account')).toMatchObject({ rowsRead: 120, objects: 5 });
    expect(JSON.parse(String(rows.results?.find((row) => row.scope === 'account')?.detailJson)).topQueries[0].rowsRead).toBe(35000000);
    const run = await env.DB.prepare('SELECT status FROM resource_monitor_runs WHERE scheduled_at=?').bind(scheduledAt.toISOString()).first<{ status: string }>();
    expect(run?.status).toBe('succeeded');
    const event = await env.DB.prepare("SELECT operation,rows_read AS rowsRead FROM resource_usage_events WHERE operation='resource-monitor.cron' ORDER BY id DESC LIMIT 1").first<{ operation: string; rowsRead: number }>();
    expect(event).toMatchObject({ operation: 'resource-monitor.cron' });
  });

  it('keeps the last good cache when a later core capability fails', async () => {
    const base = { ...env, RESOURCE_MONITOR_ENABLED: 'true', CF_ACCOUNT_ID: 'account', CF_MONITOR_DATABASE_ID: 'preview-db', CF_MONITOR_DATABASE_NAME: 'preview', CF_MONITOR_BUCKET_NAME: 'bucket', CF_MONITOR_API_TOKEN: 'test-token' };
    const result = await runOfficialResourceMonitor(base, new Date('2026-12-23T01:00:00Z'), async () => jsonResponse({ errors: [{ message: 'not available' }] }));
    expect(result.status).toBe('failed');
    const snapshots = await env.DB.prepare('SELECT COUNT(*) AS count FROM resource_official_snapshots').first<{ count: number }>();
    expect(Number(snapshots?.count ?? 0)).toBe(2);
    const run = await env.DB.prepare("SELECT status,error FROM resource_monitor_runs WHERE scheduled_at='2026-12-23T01:00:00.000Z'").first<{ status: string; error: string }>();
    expect(run).toMatchObject({ status: 'failed', error: 'core_capability_failed:d1Graphql:graphql_error,workersGraphql:graphql_error,r2Graphql:graphql_error,d1Queries:api_unsuccessful' });
  });

  it('reclaims a stale running lock without overlapping a live run', async () => {
    await env.DB.prepare(`INSERT INTO resource_monitor_runs(run_key,scheduled_at,started_at,status,attempt,detail_json) VALUES(?,?,?,?,?,?)`)
      .bind('cron:stale', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z', 'running', 1, '{}').run();
    const { fetchImpl } = successfulOfficialFetch();
    const result = await runOfficialResourceMonitor({ ...env, RESOURCE_MONITOR_ENABLED: 'true', CF_ACCOUNT_ID: 'account', CF_MONITOR_DATABASE_ID: 'preview-db', CF_MONITOR_DATABASE_NAME: 'preview', CF_MONITOR_BUCKET_NAME: 'bucket', CF_MONITOR_API_TOKEN: 'test-token' }, new Date('2026-12-23T02:00:00Z'), fetchImpl);
    expect(result.status).toBe('succeeded');
    const stale = await env.DB.prepare("SELECT status,error FROM resource_monitor_runs WHERE run_key='cron:stale'").first<{ status: string; error: string }>();
    expect(stale).toMatchObject({ status: 'failed', error: 'stale_monitor_run_reclaimed' });
  });
});

