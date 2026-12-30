import type { CommentSchedulerControlSetting } from './collection-control';
import { commentRunnerScheduleStatus } from './comment-runner-schedule';
import type { Env } from './domain';

type CommentStateRow = {
  sourceId: number;
  columnId: number;
  sourceName: string;
  columnName: string;
  status: string | null;
  lastSuccessAt: string | null;
  nextRunAt: string | null;
  lastError: string | null;
  stateUpdatedAt: string | null;
  cursorJson: string | null;
};

type CommentRunRow = {
  runId: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  lastError: string | null;
};

type WatchdogHealthRow = { status: string; slotKey: string; updatedAt: string; lastError: string | null };

export type CommentScheduleHealthState = 'ok' | 'unavailable';
export type CommentScheduleMissedState = 'none' | 'unknown' | 'possible';

export interface CommentScheduleColumnHealth {
  sourceId: number;
  columnId: number;
  sourceName: string;
  columnName: string;
  status: string;
  stateUpdatedAt: string | null;
  nextRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastRunId: string | null;
  lastRunStatus: string | null;
  lastRunStartedAt: string | null;
  lastRunFinishedAt: string | null;
}

export interface CommentScheduleHealth {
  state: CommentScheduleHealthState;
  stateError: string | null;
  enabled: boolean;
  effective: boolean;
  intervalMinutes: number;
  nextPlannedAt: string;
  /** D1 currently stores comment runs, but not GitHub event_name. */
  lastScheduleRunAt: string | null;
  lastScheduleRunStatus: string | null;
  lastScheduleRunNote: string;
  lastObservedRunAt: string | null;
  lastObservedRunId: string | null;
  lastObservedRunStatus: string | null;
  lastObservedRunFinishedAt: string | null;
  lastSuccessAt: string | null;
  watchdogStatus: string | null;
  watchdogSlotKey: string | null;
  watchdogUpdatedAt: string | null;
  watchdogError: string | null;
  /** Runtime duration is observable; GitHub queue delay is not persisted. */
  recentRunDurationMs: number | null;
  scheduleDelayMs: number | null;
  missedSchedule: CommentScheduleMissedState;
  missedScheduleMessage: string;
  activeLeaseCount: number;
  partialContinuationCount: number;
  leaseColumns: CommentScheduleColumnHealth[];
  partialColumns: CommentScheduleColumnHealth[];
  failureReason: string | null;
}

function timestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function latestIso(values: Array<string | null | undefined>): string | null {
  let winner: { value: string; time: number } | null = null;
  for (const value of values) {
    const time = timestamp(value);
    if (time === null || !value || (winner && winner.time >= time)) continue;
    winner = { value, time };
  }
  return winner?.value ?? null;
}

function cursorHasContinuation(cursorJson: string | null): boolean {
  if (!cursorJson) return false;
  try {
    const value = JSON.parse(cursorJson) as { scan?: unknown; reconciliation?: unknown };
    return value.scan !== undefined || value.reconciliation !== undefined;
  } catch {
    return false;
  }
}

function durationMs(startedAt: string | null, finishedAt: string | null, now: number): number | null {
  const start = timestamp(startedAt);
  if (start === null) return null;
  const end = timestamp(finishedAt) ?? now;
  return end >= start ? end - start : null;
}

function toColumnHealth(state: CommentStateRow, run: CommentRunRow | null): CommentScheduleColumnHealth {
  return {
    sourceId: Number(state.sourceId),
    columnId: Number(state.columnId),
    sourceName: String(state.sourceName),
    columnName: String(state.columnName),
    status: String(state.status ?? 'idle'),
    stateUpdatedAt: state.stateUpdatedAt == null ? null : String(state.stateUpdatedAt),
    nextRunAt: state.nextRunAt == null ? null : String(state.nextRunAt),
    lastSuccessAt: state.lastSuccessAt == null ? null : String(state.lastSuccessAt),
    lastError: state.lastError == null ? null : String(state.lastError),
    lastRunId: run?.runId ?? null,
    lastRunStatus: run?.status ?? null,
    lastRunStartedAt: run?.startedAt ?? null,
    lastRunFinishedAt: run?.finishedAt ?? null,
  };
}

function emptyHealth(control: CommentSchedulerControlSetting, now: Date, state: CommentScheduleHealthState, stateError: string | null): CommentScheduleHealth {
  const plan = commentRunnerScheduleStatus(now);
  return {
    state, stateError, enabled: control.enabled, effective: control.effective,
    intervalMinutes: plan.intervalMinutes, nextPlannedAt: plan.nextPlannedUtc,
    lastScheduleRunAt: null, lastScheduleRunStatus: null,
    lastScheduleRunNote: '当前持久化状态未保存 GitHub Actions event_name，无法把某次评论运行确认标记为 schedule Run。',
    lastObservedRunAt: null, lastObservedRunId: null, lastObservedRunStatus: null,
    lastObservedRunFinishedAt: null, lastSuccessAt: null,
    watchdogStatus: null, watchdogSlotKey: null, watchdogUpdatedAt: null, watchdogError: null,
    recentRunDurationMs: null, scheduleDelayMs: null,
    missedSchedule: control.effective ? 'unknown' : 'none',
    missedScheduleMessage: control.effective ? '尚无可观测运行，暂时无法判断是否漏调度。' : '自动评论调度未生效，不应产生 schedule Run。',
    activeLeaseCount: 0, partialContinuationCount: 0, leaseColumns: [], partialColumns: [],
    failureReason: control.lastError,
  };
}

/**
 * Read only the small, indexed comment control/state tables needed by the
 * schedule page. It deliberately does not count or scan collection_comments.
 * GitHub schedule metadata is not currently persisted by the runner, so the
 * UI reports that limitation instead of treating a manual run as scheduled.
 */
export async function readCommentScheduleHealth(env: Env, control: CommentSchedulerControlSetting, now = new Date()): Promise<CommentScheduleHealth> {
  const base = emptyHealth(control, now, 'ok', null);
  try {
    const states = await env.DB.prepare(`SELECT c.source_id AS sourceId,c.id AS columnId,
        s.name AS sourceName,c.name AS columnName,COALESCE(st.status,'idle') AS status,
        st.last_success_at AS lastSuccessAt,st.next_run_at AS nextRunAt,
        st.last_error AS lastError,st.updated_at AS stateUpdatedAt,st.cursor_json AS cursorJson
      FROM source_columns c JOIN sources s ON s.id=c.source_id
      LEFT JOIN comment_sync_state st ON st.source_id=c.source_id AND st.column_id=c.id
      WHERE c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'
      ORDER BY c.source_id,c.id`).all<CommentStateRow>();

    const rows = states.results ?? [];
    const columns: CommentScheduleColumnHealth[] = [];
    for (const state of rows) {
      // This predicate uses the existing (source_id,column_id,started_at)
      // index and keeps the query bounded to the active comment columns.
      const run = await env.DB.prepare(`SELECT run_id AS runId,status,started_at AS startedAt,
          finished_at AS finishedAt,last_error AS lastError
        FROM comment_sync_runs WHERE source_id=? AND column_id=?
        ORDER BY started_at DESC LIMIT 1`)
        .bind(Number(state.sourceId), Number(state.columnId)).first<CommentRunRow>();
      columns.push(toColumnHealth(state, run ?? null));
    }

    const latestRun = [...columns]
      .filter((column) => column.lastRunStartedAt)
      .sort((a, b) => (timestamp(b.lastRunStartedAt) ?? 0) - (timestamp(a.lastRunStartedAt) ?? 0))[0] ?? null;
    const lastSuccessAt = latestIso(columns.map((column) => column.lastSuccessAt));
    const activeLeases = columns.filter((column) => column.status === 'running');
    const partialColumns = columns.filter((column) => {
      const hasCursor = rows.some((state) => Number(state.sourceId) === column.sourceId && Number(state.columnId) === column.columnId && cursorHasContinuation(state.cursorJson));
      return hasCursor || column.status === 'backoff' || column.status === 'error' || column.lastRunStatus === 'partial';
    });
    const failureCandidates = columns
      .filter((column) => column.lastError)
      .sort((a, b) => (timestamp(b.stateUpdatedAt) ?? 0) - (timestamp(a.stateUpdatedAt) ?? 0));
    const failureReason = failureCandidates[0]?.lastError ?? null;
    // The watchdog table is introduced by the protected 0047 migration. Keep
    // this optional so the schedule page remains readable during a staged
    // migration rollout instead of turning a missing table into a fake empty
    // state or a page-wide failure.
    let watchdog: WatchdogHealthRow | null = null;
    try {
      watchdog = await env.DB.prepare(`SELECT status,slot_key AS slotKey,updated_at AS updatedAt,last_error AS lastError
        FROM comment_runner_watchdog ORDER BY updated_at DESC,id DESC LIMIT 1`).first<WatchdogHealthRow>();
    } catch { watchdog = null; }
    const observedAt = timestamp(latestRun?.lastRunStartedAt);
    const nowMs = now.getTime();
    const elapsedSinceObserved = observedAt === null ? null : Math.max(0, nowMs - observedAt);
    const controlAge = timestamp(control.updatedAt) === null ? null : Math.max(0, nowMs - (timestamp(control.updatedAt) as number));

    let missedSchedule: CommentScheduleMissedState = 'unknown';
    let missedScheduleMessage = 'GitHub schedule Run 未单独持久化，当前只能依据评论运行状态观察。';
    if (!control.effective) {
      missedSchedule = 'none';
      missedScheduleMessage = '自动评论调度未生效，不应产生 schedule Run。';
    } else if (observedAt === null && controlAge !== null && controlAge > base.intervalMinutes * 2 * 60_000) {
      missedSchedule = 'possible';
      missedScheduleMessage = `已开启超过 ${base.intervalMinutes * 2} 分钟，但没有可观测评论运行；请到 GitHub Actions 核对 schedule Run。`;
    } else if (elapsedSinceObserved !== null && elapsedSinceObserved > base.intervalMinutes * 3 * 60_000) {
      missedSchedule = 'possible';
      missedScheduleMessage = `距最近可观测评论运行已超过 ${base.intervalMinutes * 3} 分钟，可能存在漏调度；D1 未保存 GitHub 事件类型。`;
    }

    const result: CommentScheduleHealth = {
      ...base,
      lastObservedRunAt: latestRun?.lastRunStartedAt ?? null,
      lastObservedRunId: latestRun?.lastRunId ?? null,
      lastObservedRunStatus: latestRun?.lastRunStatus ?? null,
      lastObservedRunFinishedAt: latestRun?.lastRunFinishedAt ?? null,
      lastSuccessAt,
      watchdogStatus: watchdog?.status ?? null,
      watchdogSlotKey: watchdog?.slotKey ?? null,
      watchdogUpdatedAt: watchdog?.updatedAt ?? null,
      watchdogError: watchdog?.lastError ?? null,
      recentRunDurationMs: durationMs(latestRun?.lastRunStartedAt ?? null, latestRun?.lastRunFinishedAt ?? null, nowMs),
      missedSchedule,
      missedScheduleMessage,
      activeLeaseCount: activeLeases.length,
      partialContinuationCount: partialColumns.length,
      leaseColumns: activeLeases,
      partialColumns,
      failureReason,
    };
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'comment_schedule_state_unavailable';
    return { ...emptyHealth(control, now, 'unavailable', message), failureReason: control.lastError ?? message };
  }
}
