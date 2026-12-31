import { beijingHourMinute, nowIso, type Env } from './domain';
import { createD1UsageTracker, recordOfficialResourceSnapshot, recordResourceUsage, type OfficialResourceSnapshotInput } from './resource-monitor';

/** Kept for compatibility with the previously registered monitor heartbeat. */
export const RESOURCE_MONITOR_CRON = '*/30 * * * *';
const API_BASE = 'https://api.cloudflare.com/client/v4';
const RUN_STALE_MS = 10 * 60 * 1000;
const RETENTION_DAYS = 30;

type Capability = { ok: boolean; path?: string; status?: number; reason?: string; missingPermission?: string };
type CapabilityMap = Record<string, Capability>;
type FetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type MonitorResult = { status: 'succeeded' | 'failed' | 'skipped' | 'disabled'; runKey: string; error?: string };

type OfficialWindow = { start: string; end: string };
type DatabaseUsage = {
  databaseId: string;
  databaseName: string | null;
  queries: number;
  rowsRead: number;
  rowsWritten: number;
  databaseSizeBytes?: number;
};

/**
 * The monitor keeps its original Beijing half-hour cadence even though it is
 * invoked by the shared five-minute heartbeat.  The watchdog itself performs
 * the slot/lease checks on every heartbeat and exits immediately off-slot.
 */
export function shouldRunOfficialResourceMonitor(now = new Date()): boolean {
  const [, minuteText] = beijingHourMinute(now).split(':');
  const minute = Number(minuteText);
  return Number.isInteger(minute) && minute % 30 === 0;
}

function integer(value: unknown): number {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : 0;
}

function beijingDate(value: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
}

export function resourceMonitorQuotaWindow(now = new Date()): OfficialWindow {
  // 08:00 Beijing is 00:00 UTC. This is also the D1 quota-day boundary.
  const start = new Date(`${beijingDate(now)}T00:00:00.000Z`);
  if (now.getTime() < start.getTime()) start.setUTCDate(start.getUTCDate() - 1);
  return { start: start.toISOString(), end: now.toISOString() };
}

function safeError(value: unknown): string {
  if (value instanceof MonitorApiError) return value.reason;
  return 'official_resource_monitor_failed';
}

class MonitorApiError extends Error {
  constructor(readonly path: string, readonly status: number | undefined, readonly reason: string) {
    super(reason);
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const value = await response.json().catch(() => null);
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

async function requestJson(fetchImpl: FetchImpl, input: string, init: RequestInit, path: string): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetchImpl(input, { ...init, signal: controller.signal });
    const body = await readJson(response);
    if (!response.ok) throw new MonitorApiError(path, response.status, `http_${response.status}`);
    return body;
  } catch (error) {
    if (error instanceof MonitorApiError) throw error;
    throw new MonitorApiError(path, undefined, error instanceof DOMException && error.name === 'AbortError' ? 'timeout' : 'network_error');
  } finally {
    clearTimeout(timeout);
  }
}

async function cloudflareGraphql(fetchImpl: FetchImpl, token: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
  const body = await requestJson(fetchImpl, `${API_BASE}/graphql`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  }, '/graphql');
  if (Array.isArray(body.errors) && body.errors.length) throw new MonitorApiError('/graphql', undefined, 'graphql_error');
  if (!body.data || typeof body.data !== 'object') throw new MonitorApiError('/graphql', undefined, 'missing_graphql_data');
  return body.data as Record<string, unknown>;
}

async function cloudflareGet(fetchImpl: FetchImpl, token: string, path: string, query: Record<string, string | number>): Promise<Record<string, unknown>> {
  const url = new URL(`${API_BASE}${path}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  const body = await requestJson(fetchImpl, url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }, path);
  if (body.success !== true) throw new MonitorApiError(path, undefined, 'api_unsuccessful');
  return body;
}

function accountRows(data: Record<string, unknown>, key: string): Array<Record<string, unknown>> {
  const viewer = data.viewer;
  if (!viewer || typeof viewer !== 'object') return [];
  const accounts = (viewer as Record<string, unknown>).accounts;
  if (!Array.isArray(accounts) || !accounts[0] || typeof accounts[0] !== 'object') return [];
  const rows = (accounts[0] as Record<string, unknown>)[key];
  return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object') : [];
}

function sumRows(rows: Array<Record<string, unknown>>, field: string): number {
  return rows.reduce((sum, row) => {
    const value = row.sum;
    return sum + (value && typeof value === 'object' ? integer((value as Record<string, unknown>)[field]) : 0);
  }, 0);
}

function databaseUsageRows(data: Record<string, unknown>, databaseId: string, databaseName: string): DatabaseUsage[] {
  const byId = new Map<string, DatabaseUsage>();
  for (const row of accountRows(data, 'd1AnalyticsAdaptiveGroups')) {
    const dimensions = row.dimensions;
    const id = dimensions && typeof dimensions === 'object' ? String((dimensions as Record<string, unknown>).databaseId ?? '') : '';
    if (!id) continue;
    const sum = row.sum && typeof row.sum === 'object' ? row.sum as Record<string, unknown> : {};
    const current = byId.get(id) ?? { databaseId: id, databaseName: id === databaseId ? databaseName : null, queries: 0, rowsRead: 0, rowsWritten: 0 };
    current.queries += integer(sum.readQueries) + integer(sum.writeQueries);
    current.rowsRead += integer(sum.rowsRead);
    current.rowsWritten += integer(sum.rowsWritten);
    byId.set(id, current);
  }
  for (const row of accountRows(data, 'd1StorageAdaptiveGroups')) {
    const dimensions = row.dimensions;
    const id = dimensions && typeof dimensions === 'object' ? String((dimensions as Record<string, unknown>).databaseId ?? '') : '';
    if (!id) continue;
    const max = row.max && typeof row.max === 'object' ? row.max as Record<string, unknown> : {};
    const current = byId.get(id) ?? { databaseId: id, databaseName: id === databaseId ? databaseName : null, queries: 0, rowsRead: 0, rowsWritten: 0 };
    current.databaseSizeBytes = Math.max(current.databaseSizeBytes ?? 0, integer(max.databaseSizeBytes));
    byId.set(id, current);
  }
  return [...byId.values()];
}

async function readTopQueries(fetchImpl: FetchImpl, token: string, accountId: string, databaseId: string, window: OfficialWindow): Promise<Array<Record<string, unknown>>> {
  const body = await cloudflareGet(fetchImpl, token, `/accounts/${encodeURIComponent(accountId)}/d1/insights/queries`, {
    order_by: 'rows_read', database_id: databaseId, since: window.start.slice(0, 10), until: window.end.slice(0, 10), limit: 20,
  });
  const rows = Array.isArray(body.result) ? body.result : [];
  return rows.slice(0, 20).map((row) => {
    const value = row && typeof row === 'object' ? row as Record<string, unknown> : {};
    return {
      databaseId: value.database_id ?? value.databaseId ?? databaseId,
      query: String(value.query ?? '').slice(0, 4096),
      executions: integer(value.executions ?? value.numberOfTimesRun),
      rowsRead: integer(value.total_rows_read ?? value.totalRowsRead ?? value.rows_read),
      rowsWritten: integer(value.total_rows_written ?? value.totalRowsWritten ?? value.rows_written),
      durationMs: integer(value.total_duration_ms ?? value.totalDurationMs),
    };
  });
}

const D1_QUERY = `query ResourceMonitorD1($accountTag: string!, $startDate: Date, $endDate: Date, $databaseId: string) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate, databaseId: $databaseId }, orderBy: [date_DESC]) {
      sum { readQueries writeQueries rowsRead rowsWritten }
      dimensions { date databaseId }
    }
    d1StorageAdaptiveGroups(limit: 10000, filter: { date_geq: $startDate, date_leq: $endDate, databaseId: $databaseId }, orderBy: [date_DESC]) {
      max { databaseSizeBytes }
      dimensions { date databaseId }
    }
  } }
}`;

const WORKERS_QUERY = `query ResourceMonitorWorkers($accountTag: string!, $startDate: Time!, $endDate: Time!, $scriptName: string!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    workersInvocationsAdaptive(limit: 1000, filter: { scriptName: $scriptName, datetime_geq: $startDate, datetime_leq: $endDate }) {
      sum { requests errors subrequests }
      quantiles { cpuTimeP50 cpuTimeP99 }
      dimensions { datetime scriptName status }
    }
  } }
}`;

const R2_QUERY = `query ResourceMonitorR2($accountTag: string!, $startDate: Time!, $endDate: Time!, $bucketName: string!) {
  viewer { accounts(filter: { accountTag: $accountTag }) {
    r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $startDate, datetime_leq: $endDate, bucketName: $bucketName }) {
      sum { requests }
      dimensions { actionType actionStatus bucketName }
    }
    r2StorageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $startDate, datetime_leq: $endDate, bucketName: $bucketName }, orderBy: [datetime_DESC]) {
      max { objectCount uploadCount payloadSize metadataSize }
      dimensions { datetime bucketName }
    }
  } }
}`;

async function attempt<T>(label: string, fn: () => Promise<T>, statuses: CapabilityMap): Promise<T | null> {
  try {
    const value = await fn();
    statuses[label] = { ok: true };
    return value;
  } catch (error) {
    const failure = error instanceof MonitorApiError ? error : undefined;
    statuses[label] = { ok: false, path: failure?.path ?? label, status: failure?.status, reason: failure?.reason ?? 'unavailable' };
    return null;
  }
}

function runKeyFor(now: Date): string { return `cron:${now.toISOString()}`; }

async function updateRun(db: D1Database, runKey: string, status: string, finishedAt: string | null, nextRunAt: string | null, error: string | null, detail: Record<string, unknown>): Promise<void> {
  await db.prepare(`UPDATE resource_monitor_runs SET status=?,finished_at=?,next_run_at=?,error=?,detail_json=? WHERE run_key=?`)
    .bind(status, finishedAt, nextRunAt, error?.slice(0, 500) ?? null, JSON.stringify(detail), runKey).run();
}

async function cleanupMonitorHistory(db: D1Database, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await db.batch([
    db.prepare('DELETE FROM resource_official_snapshots WHERE imported_at<?').bind(cutoff),
    db.prepare('DELETE FROM resource_monitor_runs WHERE scheduled_at<?').bind(cutoff),
  ]);
}

function nextBackoff(now: Date, attempt: number): string {
  const minutes = Math.min(30 * (2 ** Math.max(0, attempt - 1)), 240);
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

/**
 * Reads official analytics from inside the Worker and writes only the two
 * resource-monitor tables. The token is never persisted or included in any
 * error/detail payload.
 */
export async function runOfficialResourceMonitor(env: Env, now = new Date(), fetchImpl: FetchImpl = fetch): Promise<MonitorResult> {
  const startedAt = nowIso();
  const runKey = runKeyFor(now);
  const tracker = createD1UsageTracker(env.DB);
  const db = tracker.db;
  let status: 'succeeded' | 'failed' | 'skipped' | 'disabled' = 'failed';
  let detail: Record<string, unknown> = {};
  let errorMessage: string | undefined;
  try {
    const active = await db.prepare(`SELECT run_key AS runKey,started_at AS startedAt FROM resource_monitor_runs WHERE status='running' ORDER BY started_at DESC LIMIT 1`).first<{ runKey: string; startedAt: string | null }>();
    if (active?.runKey === runKey) {
      status = 'skipped';
      return { status, runKey };
    }
    if (active?.runKey && active.startedAt) {
      const startedMs = Date.parse(active.startedAt);
      if (Number.isFinite(startedMs) && now.getTime() - startedMs < RUN_STALE_MS) {
        await db.prepare(`INSERT OR IGNORE INTO resource_monitor_runs(run_key,scheduled_at,finished_at,status,attempt,error,detail_json) VALUES(?,?,?,?,?,?,?)`)
          .bind(runKey, now.toISOString(), nowIso(), 'skipped_busy', 0, 'active_run', '{}').run();
        status = 'skipped';
        return { status, runKey };
      }
      await db.prepare(`UPDATE resource_monitor_runs SET status='failed',finished_at=?,next_run_at=?,error=? WHERE run_key=? AND status='running'`)
        .bind(nowIso(), now.toISOString(), 'stale_monitor_run_reclaimed', active.runKey).run();
    }
    const previousFailure = await db.prepare(`SELECT attempt,next_run_at AS nextRunAt FROM resource_monitor_runs WHERE status='failed' ORDER BY scheduled_at DESC LIMIT 1`).first<{ attempt: number; nextRunAt: string | null }>();
    const previousNext = previousFailure?.nextRunAt ? Date.parse(previousFailure.nextRunAt) : NaN;
    if (Number.isFinite(previousNext) && now.getTime() < previousNext) {
      await db.prepare(`INSERT OR IGNORE INTO resource_monitor_runs(run_key,scheduled_at,finished_at,next_run_at,status,attempt,error,detail_json) VALUES(?,?,?,?,?,?,?,?)`)
        .bind(runKey, now.toISOString(), nowIso(), previousFailure?.nextRunAt ?? null, 'skipped_backoff', Number(previousFailure?.attempt ?? 1), 'backoff', '{}').run();
      status = 'skipped';
      return { status, runKey };
    }
    const attemptNo = Number(previousFailure?.attempt ?? 0) + 1;
    const claimed = await db.prepare(`INSERT OR IGNORE INTO resource_monitor_runs(run_key,scheduled_at,started_at,status,attempt,detail_json) VALUES(?,?,?,?,?,?)`)
      .bind(runKey, now.toISOString(), startedAt, 'running', attemptNo, '{}').run();
    if (Number(claimed.meta?.changes ?? 0) !== 1) {
      status = 'skipped';
      return { status, runKey };
    }
    if (env.RESOURCE_MONITOR_ENABLED !== 'true') {
      await updateRun(db, runKey, 'disabled', nowIso(), null, 'RESOURCE_MONITOR_ENABLED=false', { enabled: false });
      status = 'disabled';
      return { status, runKey };
    }
    const token = env.CF_MONITOR_API_TOKEN?.trim();
    if (!token) throw new MonitorApiError('worker-secret', undefined, 'CF_MONITOR_API_TOKEN_missing');
    const accountId = env.CF_ACCOUNT_ID?.trim();
    const databaseId = env.CF_MONITOR_DATABASE_ID?.trim();
    const databaseName = env.CF_MONITOR_DATABASE_NAME?.trim();
    const bucketName = env.CF_MONITOR_BUCKET_NAME?.trim();
    if (!accountId || !databaseId || !databaseName || !bucketName) throw new MonitorApiError('worker-config', undefined, 'resource_monitor_config_missing');
    const window = resourceMonitorQuotaWindow(now);
    const variables = { accountTag: accountId, startDate: window.start.slice(0, 10), endDate: window.end.slice(0, 10), databaseId: null };
    const d1Data = await attempt('d1Graphql', () => cloudflareGraphql(fetchImpl, token, D1_QUERY, variables), detail.capabilities = {} as CapabilityMap);
    const workersData = await attempt('workersGraphql', () => cloudflareGraphql(fetchImpl, token, WORKERS_QUERY, { accountTag: accountId, startDate: window.start, endDate: window.end, scriptName: 'lottery-data-center-preview' }), detail.capabilities as CapabilityMap);
    const r2Data = await attempt('r2Graphql', () => cloudflareGraphql(fetchImpl, token, R2_QUERY, { accountTag: accountId, startDate: window.start, endDate: window.end, bucketName }), detail.capabilities as CapabilityMap);
    const topQueries = await attempt('d1Queries', () => readTopQueries(fetchImpl, token, accountId, databaseId, window), detail.capabilities as CapabilityMap);
    if (!d1Data || !workersData || !r2Data) {
      const failed = Object.entries(detail.capabilities as CapabilityMap).filter(([, value]) => !value.ok).map(([key, value]) => `${key}:${value.reason ?? 'failed'}`).join(',');
      throw new MonitorApiError('core-capabilities', undefined, `core_capability_failed:${failed || 'unknown'}`);
    }
    const databases = databaseUsageRows(d1Data, databaseId, databaseName);
    const previewDb = databases.find((row) => row.databaseId === databaseId);
    const workerRows = accountRows(workersData, 'workersInvocationsAdaptive');
    const r2Operations = accountRows(r2Data, 'r2OperationsAdaptiveGroups');
    const r2Storage = accountRows(r2Data, 'r2StorageAdaptiveGroups')[0]?.max;
    const r2Max = r2Storage && typeof r2Storage === 'object' ? r2Storage as Record<string, unknown> : {};
    const r2GetRequests = r2Operations.filter((row) => /get|read|head/iu.test(String((row.dimensions as Record<string, unknown> | undefined)?.actionType ?? ''))).reduce((sum, row) => sum + integer((row.sum as Record<string, unknown> | undefined)?.requests), 0);
    const r2PutRequests = r2Operations.filter((row) => /put|upload|write/iu.test(String((row.dimensions as Record<string, unknown> | undefined)?.actionType ?? ''))).reduce((sum, row) => sum + integer((row.sum as Record<string, unknown> | undefined)?.requests), 0);
    const workerQuantiles = workerRows.map((row) => row.quantiles).filter(Boolean);
    detail = {
      ...detail,
      accountAuthenticated: true,
      previewDatabaseId: databaseId,
      previewDatabaseName: databaseName,
      workerName: 'lottery-data-center-preview',
      bucketName,
      quotaWindow: window,
      databases: databases.map((row) => ({ ...row })),
      previewDatabase: previewDb ?? null,
      topQueries: topQueries ?? [],
      topQueriesEstimated: true,
      workerCpuQuantiles: workerQuantiles,
      r2StorageSource: 'Cloudflare R2 GraphQL storage analytics',
      coreSnapshotWritten: true,
    };
    const rowsRead = databases.reduce((sum, row) => sum + row.rowsRead, 0);
    const rowsWritten = databases.reduce((sum, row) => sum + row.rowsWritten, 0);
    const snapshots: OfficialResourceSnapshotInput[] = [{
      provider: 'cloudflare' as const, scope: 'account', periodStart: window.start, periodEnd: window.end,
      d1RowsRead: rowsRead, d1RowsWritten: rowsWritten, d1ReadLimit: undefined, d1WriteLimit: undefined,
      workersRequests: sumRows(workerRows, 'requests'), workersCpuMs: undefined, workersErrors: sumRows(workerRows, 'errors'),
      r2Objects: integer(r2Max.objectCount), r2Bytes: integer(r2Max.payloadSize), r2GetRequests, r2PutRequests,
      sourceLabel: 'Cloudflare official D1/Workers/R2 GraphQL APIs', detail,
    }];
    if (previewDb) snapshots.push({
      provider: 'cloudflare' as const, scope: `database:preview:${databaseName}`, periodStart: window.start, periodEnd: window.end,
      d1RowsRead: previewDb.rowsRead, d1RowsWritten: previewDb.rowsWritten, d1ReadLimit: undefined, d1WriteLimit: undefined,
      workersRequests: undefined, workersCpuMs: undefined, workersErrors: undefined, r2Objects: undefined, r2Bytes: undefined, r2GetRequests: undefined, r2PutRequests: undefined,
      sourceLabel: 'Cloudflare official D1 GraphQL analytics', detail: { databaseId, databaseName, capabilities: detail.capabilities },
    });
    for (const snapshot of snapshots) await recordOfficialResourceSnapshot({ DB: db }, snapshot);
    await cleanupMonitorHistory(db, now);
    const nextRunAt = new Date(now.getTime() + 30 * 60_000).toISOString();
    await updateRun(db, runKey, 'succeeded', nowIso(), nextRunAt, null, detail);
    status = 'succeeded';
    return { status, runKey };
  } catch (error) {
    errorMessage = safeError(error);
    detail = { ...detail, coreSnapshotWritten: false };
    let attemptNo = 1;
    try {
      attemptNo = Number((await db.prepare('SELECT attempt FROM resource_monitor_runs WHERE run_key=?').bind(runKey).first<{ attempt: number }>())?.attempt ?? 1);
    } catch {
      // A pre-0027 Worker must fail closed without turning a missing monitor
      // table into an unhandled scheduled-event exception.
    }
    await updateRun(db, runKey, 'failed', nowIso(), nextBackoff(now, attemptNo), errorMessage, detail).catch(() => undefined);
    status = 'failed';
    return { status, runKey, error: errorMessage };
  } finally {
    await recordResourceUsage(env, 'resource-monitor.cron', tracker.results, startedAt, status, { runKey, status, error: errorMessage ?? null, queryCalls: tracker.calls });
  }
}

