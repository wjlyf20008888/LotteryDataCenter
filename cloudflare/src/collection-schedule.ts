import { enqueueTask } from './collection-tasks';
import { beijingDate, beijingHourMinute, type CollectorParsingRules, type Env } from './domain';

interface ColumnScheduleRow {
  columnId: number; sourceId: number; sourceKey: string; sourceEnabled: number; columnKey: string;
  listUrl: string; rulesJson: string; scheduleJson: string; rulesVersion: number;
  requestTimeoutMs: number; concurrencyLimit: number; retryLimit: number;
  articleLimit: number; imageLimit: number; autoScheduleEnabled: number;
}

interface ScheduleConfig { times?: string[]; intervalMinutes?: number; startTime?: string; endTime?: string; timezone?: string }

function validTime(value: unknown): value is string { return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value); }

function dueAt(scheduleJson: string, time: string): boolean {
  let schedule: ScheduleConfig;
  try { schedule = JSON.parse(scheduleJson) as ScheduleConfig; } catch { return false; }
  if (schedule.timezone && schedule.timezone !== 'Asia/Shanghai') return false;
  if (Array.isArray(schedule.times) && schedule.times.some((item) => item === time)) return true;
  const interval = schedule.intervalMinutes ?? 0;
  const start = schedule.startTime ?? '08:00'; const end = schedule.endTime ?? '20:30';
  if (!Number.isSafeInteger(interval) || interval <= 0 || interval > 1440 || !validTime(start) || !validTime(end)) return false;
  const currentMinutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const startMinutes = Number(start.slice(0, 2)) * 60 + Number(start.slice(3));
  const endMinutes = Number(end.slice(0, 2)) * 60 + Number(end.slice(3));
  return currentMinutes >= startMinutes && currentMinutes <= endMinutes && (currentMinutes - startMinutes) % interval === 0;
}

function toUtcIso(date: string, time: string): string {
  const [year, month, day] = date.split('-').map(Number); const [hour, minute] = time.split(':').map(Number);
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - 8 * 60 * 60 * 1000).toISOString();
}

function nextBeijingDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function nextRunAt(scheduleJson: string, date: string, time: string): string | null {
  let schedule: ScheduleConfig;
  try { schedule = JSON.parse(scheduleJson) as ScheduleConfig; } catch { return null; }
  const currentMinutes = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  if (Array.isArray(schedule.times) && schedule.times.length) {
    const values = schedule.times.filter(validTime).map((value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))).sort((a, b) => a - b);
    if (!values.length) return null;
    const next = values.find((value) => value > currentMinutes) ?? values[0];
    const nextDate = next > currentMinutes ? date : nextBeijingDate(date);
    return toUtcIso(nextDate, `${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`);
  }
  const interval = schedule.intervalMinutes ?? 30; const start = schedule.startTime ?? '08:00'; const end = schedule.endTime ?? '20:30';
  if (!Number.isSafeInteger(interval) || interval <= 0 || !validTime(start) || !validTime(end)) return null;
  const endMinutes = Number(end.slice(0, 2)) * 60 + Number(end.slice(3)); const nextMinutes = currentMinutes + interval;
  if (nextMinutes <= endMinutes) return toUtcIso(date, `${String(Math.floor(nextMinutes / 60)).padStart(2, '0')}:${String(nextMinutes % 60).padStart(2, '0')}`);
  return toUtcIso(nextBeijingDate(date), start);
}

function parseRules(rulesJson: string): CollectorParsingRules {
  const rules = JSON.parse(rulesJson) as CollectorParsingRules;
  if (!rules || typeof rules.articleLinkSelector !== 'string' || typeof rules.titleSelector !== 'string' || typeof rules.bodySelector !== 'string') throw new Error('Column parser rules are incomplete');
  return rules;
}

export async function enqueueDueDynamicColumns(env: Env, scheduledAt = new Date(), clock = new Date()): Promise<number> {
  if (env.DYNAMIC_SCHEDULER_ENABLED === 'false') return 0;
  const date = beijingDate(scheduledAt); const time = beijingHourMinute(scheduledAt);
  const rows = await env.DB.prepare(`
    SELECT c.id AS columnId,c.source_id AS sourceId,s.source_key AS sourceKey,s.is_enabled AS sourceEnabled,
      c.column_key AS columnKey,c.list_url AS listUrl,c.rules_json AS rulesJson,c.schedule_json AS scheduleJson,
      c.article_limit AS articleLimit,c.image_limit AS imageLimit,c.auto_schedule_enabled AS autoScheduleEnabled,
      c.rules_version AS rulesVersion,s.request_timeout_ms AS requestTimeoutMs,
      s.concurrency_limit AS concurrencyLimit,s.retry_limit AS retryLimit
    FROM source_columns c JOIN sources s ON s.id=c.source_id
    WHERE c.is_enabled=1 AND c.auto_schedule_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'
    ORDER BY c.id`).all<ColumnScheduleRow>();
  const due = (rows.results ?? []).filter((row) => dueAt(row.scheduleJson, time)); if (!due.length) return 0;
  const now = clock.toISOString(); let scheduled = 0;
  for (const row of due) {
    const rules = parseRules(row.rulesJson); const windowKey = `dynamic:${date}T${time}:column:${row.columnId}:v${row.rulesVersion}`;
    if (await env.DB.prepare('SELECT id FROM collection_schedule_runs WHERE column_id=? AND window_key=?').bind(row.columnId, windowKey).first<{ id: number }>()) continue;
    await enqueueTask(env, {
      key: windowKey, type: 'listing', date, sourceId: row.sourceId, columnId: row.columnId, category: row.columnKey, rulesVersion: row.rulesVersion,
      payload: { columnId: row.columnId, listUrl: row.listUrl, scheduleWindowKey: windowKey, parsingRules: rules, requestTimeoutMs: row.requestTimeoutMs,
        concurrencyLimit: row.concurrencyLimit, maxRetries: row.retryLimit, articleLimit: row.articleLimit, imageLimit: row.imageLimit },
    }, now).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO collection_schedule_runs(window_key,column_id,checked_at,task_count,status) VALUES(?,?,?,1,'queued')`).bind(windowKey, row.columnId, now).run();
    await env.DB.prepare('UPDATE source_columns SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND is_enabled=1 AND auto_schedule_enabled=1').bind(now, nextRunAt(row.scheduleJson, date, time), now, row.columnId).run();
    scheduled += 1;
  }
  return scheduled;
}

export function isDynamicScheduleDue(scheduleJson: string, time: string): boolean { return dueAt(scheduleJson, time); }
