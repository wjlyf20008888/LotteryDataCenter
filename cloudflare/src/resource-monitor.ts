import { beijingDate, nowIso, type Env } from './domain';

type ResourceMeta = { rows_read?: unknown; rows_written?: unknown };

function metaOf(value: unknown): ResourceMeta | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const meta = (value as { meta?: unknown }).meta;
  return meta && typeof meta === 'object' ? meta as ResourceMeta : undefined;
}

export type ResourceUsageSnapshot = {
  available: boolean;
  today: { rowsRead: number; rowsWritten: number; queryCount: number };
  recent: Array<{ date: string; rowsRead: number; rowsWritten: number; queryCount: number }>;
  operations: Array<{ operation: string; rowsRead: number; rowsWritten: number; queryCount: number }>;
  lastEvent: Record<string, unknown> | null;
  official: {
    available: boolean;
    latest: Record<string, unknown> | null;
    message: string;
  };
  message?: string;
};

export type OfficialResourceSnapshotInput = {
  provider: 'cloudflare' | 'github';
  scope: string;
  periodStart: string;
  periodEnd: string;
  sourceLabel: string;
  verifiedAt?: string;
  [key: string]: string | number | undefined;
};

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
      const meta = metaOf(result);
      rowsRead += Number(meta?.rows_read ?? 0);
      rowsWritten += Number(meta?.rows_written ?? 0);
    }
    await env.DB.prepare(`INSERT INTO resource_usage_events(operation,started_at,finished_at,rows_read,rows_written,query_count,status,detail_json)
      VALUES(?,?,?,?,?,?,?,?)`).bind(operation.slice(0, 120), startedAt, nowIso(), rowsRead, rowsWritten, results.length, status.slice(0, 40), JSON.stringify(detail)).run();
  } catch {
    // Resource accounting must never make a business request fail. The table
    // is introduced by 0025 and may not exist in an older local fixture.
  }
}

export async function getResourceUsageSnapshot(env: Pick<Env, 'DB'>, now = new Date()): Promise<ResourceUsageSnapshot> {
  const today = beijingDate(now);
  try {
    const [daily, operations, lastEvent] = await env.DB.batch([
      env.DB.prepare(`SELECT date(started_at,'+8 hours') AS date,SUM(rows_read) AS rowsRead,SUM(rows_written) AS rowsWritten,SUM(query_count) AS queryCount
        FROM resource_usage_events WHERE started_at>=datetime('now','-30 day') GROUP BY date(started_at,'+8 hours') ORDER BY date DESC LIMIT 30`),
      env.DB.prepare(`SELECT operation,SUM(rows_read) AS rowsRead,SUM(rows_written) AS rowsWritten,SUM(query_count) AS queryCount
        FROM resource_usage_events WHERE started_at>=datetime('now','-7 day') GROUP BY operation ORDER BY rowsRead DESC LIMIT 20`),
      env.DB.prepare('SELECT operation,started_at AS startedAt,finished_at AS finishedAt,rows_read AS rowsRead,rows_written AS rowsWritten,query_count AS queryCount,status,detail_json AS detailJson FROM resource_usage_events ORDER BY id DESC LIMIT 1'),
    ]);
    let officialRows: Array<Record<string, unknown>> = [];
    try {
      const official = await env.DB.prepare(`SELECT provider,scope,period_start AS periodStart,period_end AS periodEnd,d1_rows_read AS d1RowsRead,d1_rows_written AS d1RowsWritten,
          d1_read_limit AS d1ReadLimit,d1_write_limit AS d1WriteLimit,workers_requests AS workersRequests,workers_cpu_ms AS workersCpuMs,workers_errors AS workersErrors,
          r2_objects AS r2Objects,r2_bytes AS r2Bytes,r2_get_requests AS r2GetRequests,r2_put_requests AS r2PutRequests,
          github_runs AS githubRuns,github_failed_runs AS githubFailedRuns,github_duration_ms AS githubDurationMs,source_label AS sourceLabel,verified_at AS verifiedAt
          FROM resource_official_snapshots ORDER BY period_end DESC,id DESC LIMIT 1`).all<Record<string, unknown>>();
      officialRows = official.results ?? [];
    } catch {
      // 0025 may not be present in an older local fixture. Internal usage is
      // still useful and must not disappear merely because official import is absent.
    }
    const recent = (daily.results as Array<Record<string, unknown>> ?? []).map((row) => ({ date: String(row.date), rowsRead: Number(row.rowsRead ?? 0), rowsWritten: Number(row.rowsWritten ?? 0), queryCount: Number(row.queryCount ?? 0) }));
    const todayRow = recent.find((row) => row.date === today) ?? { date: today, rowsRead: 0, rowsWritten: 0, queryCount: 0 };
    return {
      available: true,
      today: { rowsRead: todayRow.rowsRead, rowsWritten: todayRow.rowsWritten, queryCount: todayRow.queryCount },
      recent,
      operations: (operations.results as Array<Record<string, unknown>> ?? []).map((row) => ({ operation: String(row.operation), rowsRead: Number(row.rowsRead ?? 0), rowsWritten: Number(row.rowsWritten ?? 0), queryCount: Number(row.queryCount ?? 0) })),
      lastEvent: (lastEvent.results as Array<Record<string, unknown>> ?? [])[0] ?? null,
      official: {
        available: officialRows.length > 0,
        latest: officialRows[0] ?? null,
        message: officialRows.length > 0
          ? '以下为已导入并标注来源的官方平台统计，与程序内部业务计数分开显示。'
          : '尚未导入 Cloudflare/GitHub 官方账户统计；当前页面不会用内部业务计数冒充官方额度。',
      },
      message: '仅统计已接入 recordResourceUsage 的业务操作；账户级 D1/Workers/R2/GitHub Analytics 需在 Cloudflare 控制台核对。',
    };
  } catch {
    return { available: false, today: { rowsRead: 0, rowsWritten: 0, queryCount: 0 }, recent: [], operations: [], lastEvent: null, official: { available: false, latest: null, message: '资源监控表尚未执行迁移，当前仅完成本地代码接入。' }, message: '资源监控表尚未执行迁移，当前仅完成本地代码接入。' };
  }
}
