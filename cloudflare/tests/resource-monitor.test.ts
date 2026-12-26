import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { getResourceUsageSnapshot, recordOfficialResourceSnapshot, recordResourceUsage, resourceQuotaDate } from '../src/resource-monitor';
import { nowIso, type Env } from '../src/domain';

describe('resource monitor accounting boundary', () => {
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

  it('uses 08:00 Asia/Shanghai as the quota-day boundary', () => {
    expect(resourceQuotaDate(new Date('2026-12-23T07:59:59+08:00'))).toBe('2026-12-22');
    expect(resourceQuotaDate(new Date('2026-12-23T08:00:00+08:00'))).toBe('2026-12-23');
  });

  it('keeps internal business counters separate from imported official telemetry', async () => {
    const startedAt = nowIso();
    await recordResourceUsage(env, 'resource-monitor-fixture', [{ meta: { rows_read: 12, rows_written: 3 } }], startedAt);
    await recordOfficialResourceSnapshot(env, {
      provider: 'cloudflare', scope: 'account', periodStart: '2026-12-22T00:00:00Z', periodEnd: '2026-12-22T23:59:59Z',
      sourceLabel: 'isolated-fixture', verifiedAt: nowIso(), d1RowsRead: 5000, d1RowsWritten: 200, d1ReadLimit: 10000, d1WriteLimit: 1000,
      workersRequests: 88, workersCpuMs: 1234, r2Objects: 7, r2Bytes: 9000, githubRuns: 4,
      detail: { plan: { id: 'fixture', name: 'Fixture Plan', state: 'Paid' } },
    });
    const snapshot = await getResourceUsageSnapshot(env, new Date('2026-12-22T12:00:00+08:00'));
    expect(snapshot.available).toBe(true);
    expect(snapshot.hourly.length).toBeGreaterThanOrEqual(0);
    expect(snapshot.operations.find((row) => row.operation === 'resource-monitor-fixture')?.rowsRead).toBe(12);
    expect(snapshot.official.available).toBe(true);
    expect(snapshot.official.latest?.d1RowsRead).toBe(5000);
    expect(snapshot.official.latest?.sourceLabel).toBe('isolated-fixture');
    expect(snapshot.official.plan).toMatchObject({ confirmed: true, label: 'Fixture Plan，状态：Paid' });
    expect(snapshot.official.history).toHaveLength(1);
    expect(snapshot.official.latest?.d1RowsRead).not.toBe(snapshot.operations.find((row) => row.operation === 'resource-monitor-fixture')?.rowsRead);
  });

  it('aggregates metadata from one D1 batch into one logical event', async () => {
    const startedAt = nowIso();
    await recordResourceUsage(env, 'resource-monitor-batch-fixture', [[
      { meta: { rows_read: 7, rows_written: 2 } },
      { meta: { rows_read: 5, rows_written: 1 } },
    ]], startedAt);
    const snapshot = await getResourceUsageSnapshot(env);
    const row = snapshot.operations.find((item) => item.operation === 'resource-monitor-batch-fixture');
    expect(row).toMatchObject({ rowsRead: 12, rowsWritten: 3, queryCount: 1 });
  });

  it('uses the account scope for the official account panel instead of insertion order', async () => {
    const periodStart = '2026-12-23T00:00:00Z';
    const periodEnd = '2026-12-23T11:00:00Z';
    await recordOfficialResourceSnapshot(env, {
      provider: 'cloudflare', scope: 'account', periodStart, periodEnd,
      sourceLabel: 'account-fixture', verifiedAt: nowIso(), d1RowsRead: 9000, d1RowsWritten: 90,
    });
    await recordOfficialResourceSnapshot(env, {
      provider: 'cloudflare', scope: 'database:usb-license-db', periodStart, periodEnd,
      sourceLabel: 'usb-fixture', verifiedAt: nowIso(), d1RowsRead: 272, d1RowsWritten: 0,
    });
    const snapshot = await getResourceUsageSnapshot(env, new Date('2026-12-23T12:00:00+08:00'));
    expect(snapshot.official.latest).toMatchObject({ scope: 'account', d1RowsRead: 9000 });
  });
});
