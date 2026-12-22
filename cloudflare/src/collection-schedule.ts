import { enqueueTask } from './collection-tasks';
import { beijingDate, beijingHourMinute, type CollectorParsingRules, type Env } from './domain';
import { normalizeCollectorListUrl, normalizeCollectorRules, validateSchedule, type CollectionScheduleConfig, type LimitMode } from './collection-config';
import { persistCurrentIssueState, resolveCurrentIssue, type CurrentIssueResolution } from './current-issue';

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
  articleLimit: number;
  imageLimit: number;
  articleLimitMode: LimitMode;
  imageLimitMode: LimitMode;
  currentIssue: number | null;
  committedCount: number;
  autoScheduleEnabled: number;
}
interface ScheduleConfig {
  times?: string[];
  intervalMinutes?: number;
  startTime?: string;
  endTime?: string;
  timezone?: string;
}

interface PartialTaskRow {
  id: number;
  payload: string;
  nextRunAt: string | null;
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

function toUtcIso(date: string, time: string): string {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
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
    const next = schedule.times.filter(validTime).map((value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3)))
      .filter((value) => value > currentMinutes).sort((a, b) => a - b)[0];
    const nextMinutes = next ?? Math.min(...schedule.times.filter(validTime).map((value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))));
    if (next === undefined) return toUtcIso(nextBeijingDate(date), `${String(Math.floor(nextMinutes / 60)).padStart(2, '0')}:${String(nextMinutes % 60).padStart(2, '0')}`);
    return toUtcIso(date, `${String(Math.floor(nextMinutes / 60)).padStart(2, '0')}:${String(nextMinutes % 60).padStart(2, '0')}`);
  }
  const interval = schedule.intervalMinutes ?? 30;
  const start = schedule.startTime ?? '08:00';
  const end = schedule.endTime ?? '20:30';
  if (!Number.isSafeInteger(interval) || interval <= 0 || !validTime(start) || !validTime(end)) return null;
  const startMinutes = Number(start.slice(0, 2)) * 60 + Number(start.slice(3));
  const endMinutes = Number(end.slice(0, 2)) * 60 + Number(end.slice(3));
  const nextMinutes = currentMinutes + interval;
  if (nextMinutes <= endMinutes) return toUtcIso(date, `${String(Math.floor(nextMinutes / 60)).padStart(2, '0')}:${String(nextMinutes % 60).padStart(2, '0')}`);
  return toUtcIso(nextBeijingDate(date), start);
}

function parseRules(rulesJson: string, columnKey?: string): CollectorParsingRules {
  const rules = JSON.parse(rulesJson) as CollectorParsingRules;
  if (!rules || typeof rules.articleLinkSelector !== 'string' || typeof rules.titleSelector !== 'string' || typeof rules.bodySelector !== 'string') {
    throw new Error('Column parser rules are incomplete');
  }
  return columnKey ? normalizeCollectorRules(columnKey, rules) : rules;
}

function taskLimits(row: ColumnScheduleRow): Record<string, unknown> {
  let schedule: CollectionScheduleConfig;
  try { schedule = validateSchedule(JSON.parse(row.scheduleJson)); } catch { throw new Error('Column schedule is invalid'); }
  const payload: Record<string, unknown> = {
    maxPages: schedule.maxPages,
    maxRequests: schedule.maxRequests,
    timeBudgetSeconds: schedule.timeBudgetSeconds,
    maxImages: schedule.maxImages,
    maxArticles: schedule.maxArticles,
    articleLimitMode: row.articleLimitMode,
    imageLimitMode: row.imageLimitMode,
  };
  if (row.articleLimitMode === 'fixed') payload.articleLimit = row.articleLimit;
  if (row.imageLimitMode === 'fixed') payload.imageLimit = row.imageLimit;
  return payload;
}

export async function enqueueDueDynamicColumns(env: Env, scheduledAt = new Date(), clock = new Date()): Promise<number> {
  if (env.DYNAMIC_SCHEDULER_ENABLED === 'false') return 0;
  const date = beijingDate(scheduledAt);
  const time = beijingHourMinute(scheduledAt);
  const rows = await env.DB.prepare(`
    SELECT c.id AS columnId,c.source_id AS sourceId,s.source_key AS sourceKey,s.is_enabled AS sourceEnabled,
      c.column_key AS columnKey,c.list_url AS listUrl,c.rules_json AS rulesJson,c.schedule_json AS scheduleJson,
      c.article_limit AS articleLimit,c.image_limit AS imageLimit,c.article_limit_mode AS articleLimitMode,
      c.image_limit_mode AS imageLimitMode,c.auto_schedule_enabled AS autoScheduleEnabled,
      issue_stats.currentIssue,
      COALESCE(ledger_stats.committedCount,0) AS committedCount,
      c.rules_version AS rulesVersion,s.request_timeout_ms AS requestTimeoutMs,
      s.concurrency_limit AS concurrencyLimit,s.retry_limit AS retryLimit
    FROM source_columns c JOIN sources s ON s.id=c.source_id
    LEFT JOIN (SELECT source_id,MAX(issue_no) AS currentIssue FROM articles WHERE is_deleted=0 GROUP BY source_id) issue_stats ON issue_stats.source_id=c.source_id
    LEFT JOIN (SELECT source_id,column_id,COUNT(*) AS committedCount FROM collector_ingest_ledger WHERE status='committed' GROUP BY source_id,column_id) ledger_stats ON ledger_stats.source_id=c.source_id AND ledger_stats.column_id=c.id
    WHERE c.is_enabled=1 AND c.auto_schedule_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'
    ORDER BY c.id
  `).all<ColumnScheduleRow>();
  const due = (rows.results ?? []).filter((row) => dueAt(row.scheduleJson, time));
  if (!due.length) return 0;
  const issueResolution = await resolveCurrentIssue(env, clock);
  const now = clock.toISOString();
  let scheduled = 0;
  for (const row of due) {
    const rules = parseRules(row.rulesJson, row.columnKey);
    const effectiveListUrl = normalizeCollectorListUrl(row.columnKey, row.listUrl);
    const schedule = validateSchedule(JSON.parse(row.scheduleJson));
    const windowKey = `dynamic:${date}T${time}:column:${row.columnId}:v${row.rulesVersion}`;
    const existingWindow = await env.DB.prepare('SELECT id FROM collection_schedule_runs WHERE column_id=? AND window_key=?').bind(row.columnId, windowKey).first<{ id: number }>();
    if (existingWindow) continue;
    const autoMode = row.articleLimitMode === 'auto' || row.imageLimitMode === 'auto';
    const localIssueFallback: CurrentIssueResolution | undefined = env.WORKER_ENVIRONMENT === 'local' && row.currentIssue !== null ? {
      latestDrawIssue: Number(row.currentIssue), targetIssue: Number(row.currentIssue), openTime: '', latestDrawDate: '',
      resolvedAt: now, basis: 'latest-draw-today', source: 'local-fallback',
    } : undefined;
    const resolved = issueResolution ?? localIssueFallback;
    let issueEpoch: number | undefined;
    if (resolved) {
      issueEpoch = (await persistCurrentIssueState(env, resolved)).issueEpoch;
    }
    if (autoMode && !resolved) {
      await env.DB.prepare(`INSERT OR IGNORE INTO collection_schedule_runs(window_key,column_id,checked_at,task_count,status,error)
        VALUES(?,?,?,0,'failed',?)`).bind(windowKey, row.columnId, now, 'current issue unavailable').run();
      await env.DB.prepare('UPDATE source_columns SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND is_enabled=1 AND auto_schedule_enabled=1')
        .bind(now, nextRunAt(row.scheduleJson, date, time), now, row.columnId).run();
      continue;
    }

    // A partial result is already a durable task with a cursor. Reuse that
    // task for the next scheduled window instead of creating a second task
    // that starts from the beginning. The scheduleWindowKey in the payload
    // lets the normal dynamic dispatch filter include a resumed manual task
    // without changing its historical task_key.
    if (autoMode && resolved && issueEpoch !== undefined) {
      const partial = await env.DB.prepare(`SELECT id,payload_json AS payload,next_run_at AS nextRunAt
        FROM collection_tasks
        WHERE source_id=? AND column_id=? AND task_type='listing' AND status='queued' AND progress='partial'
          AND cancel_requested=0 AND execution_mode='normal' AND rules_version=? AND issue_epoch=?
          AND json_extract(payload_json,'$.currentIssue')=?
        ORDER BY updated_at ASC,id ASC LIMIT 1`)
        .bind(row.sourceId, row.columnId, row.rulesVersion, issueEpoch, resolved.targetIssue)
        .first<PartialTaskRow>();
      if (partial) {
        if (partial.nextRunAt && partial.nextRunAt > now) {
          await env.DB.prepare(`INSERT OR IGNORE INTO collection_schedule_runs(window_key,column_id,checked_at,task_count,status,error)
            VALUES(?,?,?,1,'queued',?)`).bind(windowKey, row.columnId, now, 'partial continuation backoff').run();
          await env.DB.prepare('UPDATE source_columns SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND is_enabled=1 AND auto_schedule_enabled=1')
            .bind(now, nextRunAt(row.scheduleJson, date, time), now, row.columnId).run();
          scheduled += 1;
          continue;
        }
        let payload: Record<string, unknown>;
        try {
          const parsed = JSON.parse(partial.payload) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('partial task payload is invalid');
          payload = parsed as Record<string, unknown>;
        } catch {
          await env.DB.prepare(`INSERT OR IGNORE INTO collection_schedule_runs(window_key,column_id,checked_at,task_count,status,error)
            VALUES(?,?,?,0,'failed',?)`).bind(windowKey, row.columnId, now, 'partial task payload cannot be resumed safely').run();
          await env.DB.prepare('UPDATE source_columns SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND is_enabled=1 AND auto_schedule_enabled=1')
            .bind(now, nextRunAt(row.scheduleJson, date, time), now, row.columnId).run();
          continue;
        }
        Object.assign(payload, {
          scheduleWindowKey: windowKey,
          currentIssue: resolved.targetIssue,
          issueEpoch,
          currentIssueResolution: resolved,
          maxPages: schedule.maxPages,
          maxRequests: schedule.maxRequests,
          timeBudgetSeconds: schedule.timeBudgetSeconds,
          maxImages: schedule.maxImages,
          maxArticles: schedule.maxArticles,
        });
        const resumed = await env.DB.prepare(`UPDATE collection_tasks
          SET payload_json=?,next_run_at=?,retry_after=NULL,dispatch_after=NULL,last_error=NULL,updated_at=?
          WHERE id=? AND status='queued' AND progress='partial' AND cancel_requested=0
            AND (next_run_at IS NULL OR next_run_at<=?)`).bind(
          JSON.stringify(payload), now, now, partial.id, now,
        ).run();
        if (resumed.meta.changes !== 1) continue;
        await env.DB.prepare(`INSERT OR IGNORE INTO collection_schedule_runs(window_key,column_id,checked_at,task_count,status)
          VALUES(?,?,?,1,'queued')`).bind(windowKey, row.columnId, now).run();
        await env.DB.prepare('UPDATE source_columns SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND is_enabled=1 AND auto_schedule_enabled=1')
          .bind(now, nextRunAt(row.scheduleJson, date, time), now, row.columnId).run();
        scheduled += 1;
        continue;
      }
    }
    await enqueueTask(env, {
      key: windowKey,
      type: 'listing',
      date,
      sourceId: row.sourceId,
      columnId: row.columnId,
      category: row.columnKey,
      rulesVersion: row.rulesVersion,
      issueEpoch,
      payload: {
        columnId: row.columnId,
        listUrl: effectiveListUrl,
        scheduleWindowKey: windowKey,
        collectionMode: row.committedCount > 0 ? 'incremental' : 'initial',
        ...(!resolved ? {} : { currentIssue: resolved.targetIssue, issueEpoch, requireCurrentIssue: true, currentIssueResolution: resolved }),
        parsingRules: { ...rules, maxPages: row.articleLimitMode === 'auto' || row.imageLimitMode === 'auto'
          ? validateSchedule(JSON.parse(row.scheduleJson)).maxPages : rules.maxPages },
        requestTimeoutMs: row.requestTimeoutMs,
        concurrencyLimit: row.concurrencyLimit,
        maxRetries: row.retryLimit,
        // Fixed limits are copied verbatim. Auto mode omits the fixed limits
        // and relies on discovery plus explicit safety ceilings.
        ...taskLimits(row),
      },
    }, now).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO collection_schedule_runs(window_key,column_id,checked_at,task_count,status)
      VALUES(?,?,?,1,'queued')`).bind(windowKey, row.columnId, now).run();
    await env.DB.prepare('UPDATE source_columns SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND is_enabled=1 AND auto_schedule_enabled=1')
      .bind(now, nextRunAt(row.scheduleJson, date, time), now, row.columnId).run();
    scheduled += 1;
  }
  return scheduled;
}

export function isDynamicScheduleDue(scheduleJson: string, time: string): boolean {
  return dueAt(scheduleJson, time);
}
