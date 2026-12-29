import { beijingDate, nowIso, type Env } from './domain';

type ResourceMeta = { rows_read?: unknown; rows_written?: unknown };

function metaOf(value: unknown): ResourceMeta | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const meta = (value as { meta?: unknown }).meta;
  return meta && typeof meta === 'object' ? meta as ResourceMeta : undefined;
}

export interface D1UsageTracker {
  db: D1Database;
  results: unknown[];
  calls: number;
  /** Optional request-local diagnostics. Never includes bound values. */
  querySamples: Array<{ query: string; rowsRead: number; rowsWritten: number }>;
}

/**
 * Track one logical request/task without writing one monitoring row per SQL.
 * D1 batch results are retained as a single observed call and their individual
 * result metadata is flattened only when totals are calculated.
 */
export function createD1UsageTracker(db: D1Database, beforeCall?: () => void, diagnostics = false): D1UsageTracker {
  const tracker: D1UsageTracker = { db: undefined as unknown as D1Database, results: [], calls: 0, querySamples: [] };
  const prepared = new WeakMap<D1PreparedStatement, { statement: D1PreparedStatement; sql: string }>();
  const sample = (sql: string, result: unknown) => {
    if (!diagnostics) return;
    const meta = metaOf(result);
    if (!meta) return;
    const query = sql.replace(/'(?:''|[^'])*'/gu, '?').replace(/\s+/gu, ' ').trim().slice(0, 180);
    tracker.querySamples.push({ query, rowsRead: Number(meta.rows_read ?? 0), rowsWritten: Number(meta.rows_written ?? 0) });
  };
  const wrapStatement = (statement: D1PreparedStatement, sql: string, bindings: unknown[] = []): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrapStatement(target.bind(...values), sql, values);
        if (key === 'first' || key === 'all' || key === 'run' || key === 'raw') {
          return async (...args: unknown[]) => {
            beforeCall?.();
            tracker.calls += 1;
            // first() discards D1 metadata. For diagnostic reads use the same
            // SELECT through all(), preserving first(columnName) semantics.
            if (diagnostics && key === 'first' && /^\s*(?:SELECT|WITH)\b/iu.test(sql)) {
              const first = db.prepare(`SELECT * FROM (${sql.trim().replace(/;$/u, '')}) LIMIT 1`).bind(...bindings);
              const result = await first.all<Record<string, unknown>>();
              tracker.results.push(result); sample(sql, result);
              const row = result.results?.[0];
              if (!row) return null;
              if (typeof args[0] === 'string') {
                if (!(args[0] in row)) throw new Error('D1_COLUMN_NOTFOUND');
                return row[args[0]];
              }
              return row;
            }
            const result = await Reflect.apply(target[key], target, args);
            tracker.results.push(result);
            sample(sql, result);
            return result;
          };
        }
        return Reflect.get(target, key, target);
      },
    });
    prepared.set(wrapped, { statement, sql });
    return wrapped;
  };
  tracker.db = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrapStatement(target.prepare(sql), sql);
      if (key === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          beforeCall?.();
          tracker.calls += 1;
          const entries = statements.map(statement => prepared.get(statement));
          const result = await target.batch(statements.map((statement, index) => entries[index]?.statement ?? statement));
          tracker.results.push(result);
          result.forEach((item, index) => { if (entries[index]) sample(entries[index]!.sql, item); });
          return result;
        };
      }
      return Reflect.get(target, key, target);
    },
  }) as D1Database;
  return tracker;
}

function usageTotals(value: unknown): { rowsRead: number; rowsWritten: number } {
  if (Array.isArray(value)) return value.reduce((total, item) => {
    const next = usageTotals(item);
    return { rowsRead: total.rowsRead + next.rowsRead, rowsWritten: total.rowsWritten + next.rowsWritten };
  }, { rowsRead: 0, rowsWritten: 0 });
  const meta = metaOf(value);
  return { rowsRead: Number(meta?.rows_read ?? 0), rowsWritten: Number(meta?.rows_written ?? 0) };
}

export function summarizeD1Usage(results: readonly unknown[]): { rowsRead: number; rowsWritten: number } {
  return usageTotals(results);
}

export type ResourceUsageSnapshot = {
  available: boolean;
  today: { rowsRead: number; rowsWritten: number; queryCount: number };
  hourly: Array<{ hour: string; rowsRead: number; rowsWritten: number; queryCount: number }>;
  recent: Array<{ date: string; rowsRead: number; rowsWritten: number; queryCount: number }>;
  operations: Array<{ operation: string; rowsRead: number; rowsWritten: number; queryCount: number }>;
  lastEvent: Record<string, unknown> | null;
  official: {
    available: boolean;
    latest: Record<string, unknown> | null;
    history: Array<Record<string, unknown>>;
    message: string;
    plan?: { confirmed: boolean; label: string; reason: string };
  };
  monitor?: {
    enabled: boolean;
    status: string;
    scheduledAt: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    nextRunAt: string | null;
    lastSuccessAt: string | null;
    error: string | null;
    attempt: number;
  };
  message?: string;
};

/**
 * Cloudflare D1's quota day is 08:00-08:00 in Asia/Shanghai.  Since the
 * Worker stores timestamps as ISO UTC values, that boundary is the UTC date
 * boundary.  Keep this helper explicit so the UI cannot silently drift back
 * to a Beijing-calendar-midnight counter.
 */
export function resourceQuotaDate(now: Date): string {
  return beijingDate(new Date(now.getTime() - 8 * 60 * 60 * 1000));
}

export type OfficialResourceSnapshotInput = {
  provider: 'cloudflare' | 'github';
  scope: string;
  periodStart: string;
  periodEnd: string;
  sourceLabel: string;
  verifiedAt?: string;
  detail?: Record<string, unknown>;
  [key: string]: string | number | Record<string, unknown> | undefined;
};

function officialPlan(row: Record<string, unknown> | null): { confirmed: boolean; label: string; reason: string } {
  if (!row) return { confirmed: false, label: '未确认', reason: '尚未导入官方账户统计。' };
  let detail: Record<string, unknown> = {};
  try {
    detail = typeof row.detailJson === 'string' ? JSON.parse(row.detailJson) as Record<string, unknown> : {};
  } catch { detail = {}; }
  const plan = detail.plan && typeof detail.plan === 'object' ? detail.plan as Record<string, unknown> : null;
  if (plan?.name || plan?.id) {
    const name = String(plan.name ?? plan.id);
    const state = plan.state ? `，状态：${String(plan.state)}` : '';
    return { confirmed: true, label: `${name}${state}`, reason: '来自官方订阅接口。' };
  }
  const capability = detail.capabilities && typeof detail.capabilities === 'object'
    ? (detail.capabilities as Record<string, unknown>).subscriptions as Record<string, unknown> | undefined
    : undefined;
  const permission = capability?.missingPermission ? `需要权限：${String(capability.missingPermission)}` : '官方订阅接口未返回计划信息。';
  return { confirmed: false, label: '未确认', reason: permission };
}

/** Store an already verified platform export without mixing it with Worker meta counters. */
export async function recordOfficialResourceSnapshot(env: Pick<Env, 'DB'>, input: OfficialResourceSnapshotInput): Promise<void> {
  const integer = (key: string): number | null => {
    const value = input[key];
    return value === undefined ? null : Number.isSafeInteger(Number(value)) ? Number(value) : null;
  };
  await env.DB.prepare(`INSERT INTO resource_official_snapshots(
      provider,scope,period_start,period_end,d1_rows_read,d1_rows_written,d1_read_limit,d1_write_limit,
      workers_requests,workers_cpu_ms,workers_errors,r2_objects,r2_bytes,r2_get_requests,r2_put_requests,
      github_runs,github_failed_runs,github_duration_ms,source_label,imported_at,verified_at,detail_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(provider,scope,period_start,period_end) DO UPDATE SET
      d1_rows_read=excluded.d1_rows_read,d1_rows_written=excluded.d1_rows_written,d1_read_limit=excluded.d1_read_limit,d1_write_limit=excluded.d1_write_limit,
      workers_requests=excluded.workers_requests,workers_cpu_ms=excluded.workers_cpu_ms,workers_errors=excluded.workers_errors,
      r2_objects=excluded.r2_objects,r2_bytes=excluded.r2_bytes,r2_get_requests=excluded.r2_get_requests,r2_put_requests=excluded.r2_put_requests,
      github_runs=excluded.github_runs,github_failed_runs=excluded.github_failed_runs,github_duration_ms=excluded.github_duration_ms,
      source_label=excluded.source_label,imported_at=excluded.imported_at,verified_at=excluded.verified_at,detail_json=excluded.detail_json`).bind(
    input.provider, input.scope, input.periodStart, input.periodEnd,
    integer('d1RowsRead'), integer('d1RowsWritten'), integer('d1ReadLimit'), integer('d1WriteLimit'),
    integer('workersRequests'), integer('workersCpuMs'), integer('workersErrors'), integer('r2Objects'), integer('r2Bytes'), integer('r2GetRequests'), integer('r2PutRequests'),
    integer('githubRuns'), integer('githubFailedRuns'), integer('githubDurationMs'), input.sourceLabel.slice(0, 160), nowIso(), input.verifiedAt ?? null, JSON.stringify(input.detail ?? {}),
  ).run();
}

export async function recordResourceUsage(
  env: Pick<Env, 'DB'>,
  operation: string,
  results: ReadonlyArray<unknown>,
  startedAt: string,
  status = 'completed',
  detail: Record<string, unknown> = {},
): Promise<void> {
  try {
    let rowsRead = 0;
    let rowsWritten = 0;
    for (const result of results) {
      const totals = usageTotals(result);
      rowsRead += totals.rowsRead;
      rowsWritten += totals.rowsWritten;
    }
    await env.DB.prepare(`INSERT INTO resource_usage_events(operation,started_at,finished_at,rows_read,rows_written,query_count,status,detail_json)
      VALUES(?,?,?,?,?,?,?,?)`).bind(operation.slice(0, 120), startedAt, nowIso(), rowsRead, rowsWritten, results.length, status.slice(0, 40), JSON.stringify(detail)).run();
  } catch {
    // Resource accounting must never make a business request fail. The table
    // is introduced by 0025 and may not exist in an older local fixture.
  }
}

export async function getResourceUsageSnapshot(env: Pick<Env, 'DB'>, now = new Date()): Promise<ResourceUsageSnapshot> {
  const today = resourceQuotaDate(now);
  try {
    const [hourly, daily, operations, lastEvent] = await env.DB.batch([
      env.DB.prepare(`SELECT strftime('%Y-%m-%d %H:00:00',started_at) AS hour,SUM(rows_read) AS rowsRead,SUM(rows_written) AS rowsWritten,SUM(query_count) AS queryCount
        FROM resource_usage_events WHERE started_at>=datetime('now','-1 day') GROUP BY strftime('%Y-%m-%d %H:00:00',started_at) ORDER BY hour DESC LIMIT 24`),
      env.DB.prepare(`SELECT date(started_at) AS date,SUM(rows_read) AS rowsRead,SUM(rows_written) AS rowsWritten,SUM(query_count) AS queryCount
        FROM resource_usage_events WHERE started_at>=datetime('now','-30 day') GROUP BY date(started_at) ORDER BY date DESC LIMIT 30`),
      env.DB.prepare(`SELECT operation,SUM(rows_read) AS rowsRead,SUM(rows_written) AS rowsWritten,SUM(query_count) AS queryCount
        FROM resource_usage_events WHERE started_at>=datetime('now','-7 day') GROUP BY operation ORDER BY rowsRead DESC LIMIT 20`),
      env.DB.prepare('SELECT operation,started_at AS startedAt,finished_at AS finishedAt,rows_read AS rowsRead,rows_written AS rowsWritten,query_count AS queryCount,status,detail_json AS detailJson FROM resource_usage_events ORDER BY id DESC LIMIT 1'),
    ]);
    let officialRows: Array<Record<string, unknown>> = [];
    try {
      const official = await env.DB.prepare(`SELECT provider,scope,period_start AS periodStart,period_end AS periodEnd,d1_rows_read AS d1RowsRead,d1_rows_written AS d1RowsWritten,
          d1_read_limit AS d1ReadLimit,d1_write_limit AS d1WriteLimit,workers_requests AS workersRequests,workers_cpu_ms AS workersCpuMs,workers_errors AS workersErrors,
          r2_objects AS r2Objects,r2_bytes AS r2Bytes,r2_get_requests AS r2GetRequests,r2_put_requests AS r2PutRequests,
          github_runs AS githubRuns,github_failed_runs AS githubFailedRuns,github_duration_ms AS githubDurationMs,source_label AS sourceLabel,imported_at AS importedAt,verified_at AS verifiedAt,detail_json AS detailJson
          FROM resource_official_snapshots ORDER BY period_end DESC,id DESC LIMIT 90`).all<Record<string, unknown>>();
      officialRows = official.results ?? [];
    } catch {
      // 0025 may not be present in an older local fixture. Internal usage is
      // still useful and must not disappear merely because official import is absent.
    }
    let monitor: ResourceUsageSnapshot['monitor'];
    try {
      const [latestRun, latestSuccess] = await env.DB.batch([
        env.DB.prepare(`SELECT status,scheduled_at AS scheduledAt,started_at AS startedAt,finished_at AS finishedAt,next_run_at AS nextRunAt,error,attempt
          FROM resource_monitor_runs ORDER BY scheduled_at DESC LIMIT 1`),
        env.DB.prepare(`SELECT finished_at AS finishedAt FROM resource_monitor_runs WHERE status='succeeded' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`),
      ]);
      const latest = (latestRun.results as Array<Record<string, unknown>> ?? [])[0] ?? null;
      const success = (latestSuccess.results as Array<Record<string, unknown>> ?? [])[0] ?? null;
      monitor = {
        enabled: true,
        status: latest ? String(latest.status ?? 'unknown') : 'not_started',
        scheduledAt: latest?.scheduledAt == null ? null : String(latest.scheduledAt),
        startedAt: latest?.startedAt == null ? null : String(latest.startedAt),
        finishedAt: latest?.finishedAt == null ? null : String(latest.finishedAt),
        nextRunAt: latest?.nextRunAt == null ? null : String(latest.nextRunAt),
        lastSuccessAt: success?.finishedAt == null ? null : String(success.finishedAt),
        error: latest?.error == null ? null : String(latest.error),
        attempt: Number(latest?.attempt ?? 0),
      };
    } catch {
      // Before 0027 is applied the rest of the resource page remains usable.
      monitor = { enabled: true, status: 'migration_pending', scheduledAt: null, startedAt: null, finishedAt: null, nextRunAt: null, lastSuccessAt: null, error: 'resource_monitor_runs_not_available', attempt: 0 };
    }
    const recent = (daily.results as Array<Record<string, unknown>> ?? []).map((row) => ({ date: String(row.date), rowsRead: Number(row.rowsRead ?? 0), rowsWritten: Number(row.rowsWritten ?? 0), queryCount: Number(row.queryCount ?? 0) }));
    const hourlyRows = (hourly.results as Array<Record<string, unknown>> ?? []).map((row) => ({ hour: String(row.hour), rowsRead: Number(row.rowsRead ?? 0), rowsWritten: Number(row.rowsWritten ?? 0), queryCount: Number(row.queryCount ?? 0) }));
    const todayRow = recent.find((row) => row.date === today) ?? { date: today, rowsRead: 0, rowsWritten: 0, queryCount: 0 };
    // The official table contains account, Preview-database and unrelated
    // database scopes for the same import window. The account panel must not
    // depend on insertion order (the USB row may be the newest row); prefer
    // the explicit account scope, then the Preview database, then any row.
    const latestOfficial = officialRows.find((row) => row.scope === 'account')
      ?? officialRows.find((row) => String(row.scope ?? '').startsWith('database:preview:'))
      ?? officialRows[0]
      ?? null;
    return {
      available: true,
      today: { rowsRead: todayRow.rowsRead, rowsWritten: todayRow.rowsWritten, queryCount: todayRow.queryCount },
      hourly: hourlyRows,
      recent,
      operations: (operations.results as Array<Record<string, unknown>> ?? []).map((row) => ({ operation: String(row.operation), rowsRead: Number(row.rowsRead ?? 0), rowsWritten: Number(row.rowsWritten ?? 0), queryCount: Number(row.queryCount ?? 0) })),
      lastEvent: (lastEvent.results as Array<Record<string, unknown>> ?? [])[0] ?? null,
      official: {
        available: officialRows.length > 0,
        latest: latestOfficial,
        history: officialRows,
        plan: officialPlan(latestOfficial),
        message: officialRows.length > 0
          ? '以下为已导入并标注来源的官方平台统计，与程序内部业务计数分开显示；官方区间由导入记录决定。'
          : '尚未导入 Cloudflare/GitHub 官方账户统计；当前页面不会用内部业务计数冒充官方额度。',
      },
      monitor,
      message: `内部业务计数按北京时间 08:00 至次日 08:00 统计，仅覆盖已接入 recordResourceUsage 的操作；账户级 D1/Workers/R2/GitHub Analytics 需通过官方导入记录核对。当前配额日：${today}`,
    };
  } catch {
    return { available: false, today: { rowsRead: 0, rowsWritten: 0, queryCount: 0 }, hourly: [], recent: [], operations: [], lastEvent: null, official: { available: false, latest: null, history: [], plan: officialPlan(null), message: '资源监控表尚未执行迁移，当前仅完成本地代码接入。' }, monitor: { enabled: true, status: 'migration_pending', scheduledAt: null, startedAt: null, finishedAt: null, nextRunAt: null, lastSuccessAt: null, error: 'resource_monitor_tables_not_available', attempt: 0 }, message: '资源监控表尚未执行迁移，当前仅完成本地代码接入。' };
  }
}
