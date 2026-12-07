import { enqueueTask } from './collection-tasks';
import { beijingDate, beijingHourMinute, type CollectorParsingRules, type Env } from './domain';

interface ColumnScheduleRow {
  columnId: number;
  sourceId: number;
  sourceKey: string;
  sourceEnabled: number;
  columnKey: string;
  listUrl: string;
  rulesJson: string;
  scheduleJson: string;
  rulesVersion: number;
  requestTimeoutMs: number;
  concurrencyLimit: number;
  retryLimit: number;
}

interface ScheduleConfig {
  times?: string[];
  intervalMinutes?: number;
  startTime?: string;
  endTime?: string;
  timezone?: string;
}

function validTime(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function dueAt(scheduleJson: string, time: string): boolean {
  let schedule: ScheduleConfig;
  try { schedule = JSON.parse(scheduleJson) as ScheduleConfig; } catch { return false; }
  if (schedule.timezone && schedule.timezone !== 'Asia/Shanghai') return false;
  if (Array.isArray(schedule.times) && schedule.times.some((item) => item === time)) return true;
  const interval = schedule.intervalMinutes ?? 0;
  const start = schedule.startTime ?? '08:00';
  const end = schedule.endTime ?? '20:30';
  if (!Number.isSafeInteger(interval) || interval <= 0 || interval > 1440 || !validTime(start) || !validTime(end)) return false;
  const currentMinutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const startMinutes = Number(start.slice(0, 2)) * 60 + Number(start.slice(3));
  const endMinutes = Number(end.slice(0, 2)) * 60 + Number(end.slice(3));
  return currentMinutes >= startMinutes && currentMinutes <= endMinutes && (currentMinutes - startMinutes) % interval === 0;
}

function parseRules(rulesJson: string): CollectorParsingRules {
  const rules = JSON.parse(rulesJson) as CollectorParsingRules;
  if (!rules || typeof rules.articleLinkSelector !== 'string' || typeof rules.titleSelector !== 'string' || typeof rules.bodySelector !== 'string') {
    throw new Error('Column parser rules are incomplete');
  }
  return rules;
}

export async function enqueueDueDynamicColumns(env: Env, scheduledAt = new Date(), clock = new Date()): Promise<number> {
  if (env.DYNAMIC_SCHEDULER_ENABLED === 'false') return 0;
  const date = beijingDate(scheduledAt);
  const time = beijingHourMinute(scheduledAt);
  const rows = await env.DB.prepare(`
    SELECT c.id AS columnId,c.source_id AS sourceId,s.source_key AS sourceKey,s.is_enabled AS sourceEnabled,
      c.column_key AS columnKey,c.list_url AS listUrl,c.rules_json AS rulesJson,c.schedule_json AS scheduleJson,
      c.rules_version AS rulesVersion,s.request_timeout_ms AS requestTimeoutMs,
      s.concurrency_limit AS concurrencyLimit,s.retry_limit AS retryLimit
    FROM source_columns c JOIN sources s ON s.id=c.source_id
    WHERE c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'
    ORDER BY c.id
  `).all<ColumnScheduleRow>();
  const due = (rows.results ?? []).filter((row) => dueAt(row.scheduleJson, time));
  if (!due.length) return 0;
  const now = clock.toISOString();
  await env.DB.batch(due.map((row) => {
    const rules = parseRules(row.rulesJson);
    return enqueueTask(env, {
      key: `dynamic:${date}T${time}:column:${row.columnId}:v${row.rulesVersion}`,
      type: 'listing',
      date,
      sourceId: row.sourceId,
      columnId: row.columnId,
      category: row.columnKey,
      rulesVersion: row.rulesVersion,
      payload: {
        columnId: row.columnId,
        listUrl: row.listUrl,
        parsingRules: rules,
        requestTimeoutMs: row.requestTimeoutMs,
        concurrencyLimit: row.concurrencyLimit,
        maxRetries: row.retryLimit,
        // Dynamic tasks must carry explicit bounds. The Collector rejects a
        // missing articleLimit instead of silently expanding the collection.
        articleLimit: 1,
        imageLimit: 1,
      },
    }, now);
  }));
  await env.DB.batch(due.map((row) => env.DB.prepare(
    'UPDATE source_columns SET last_run_at=?,updated_at=? WHERE id=? AND is_enabled=1',
  ).bind(now, now, row.columnId)));
  return due.length;
}

export function isDynamicScheduleDue(scheduleJson: string, time: string): boolean {
  return dueAt(scheduleJson, time);
}
