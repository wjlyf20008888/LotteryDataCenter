import { beijingDate, jsonResponse, nowIso, type CollectorParsingRules, type Env } from './domain';
import { createColumn, createSource, deleteColumn, deleteSource, listSourceOverviews, normalizeCollectorListUrl, normalizeCollectorRules, setColumnEnabled, setSourceEnabled, updateColumn, updateSource, validateSchedule, type ColumnInput, type SourceInput } from './collection-config';
import { enqueueTask } from './collection-tasks';
import { dispatchCollectorTask, dispatchDueCollectorBatch, type CollectorDispatchResult } from './github-dispatch';
import { dispatchStateLabels, durationMs, type DispatchState } from './dispatch-status';
import { collectorRunStatusLabels } from './admin-labels';
import { getCollectionControls, isControlEffective, setCollectionControl } from './collection-control';
import { persistCurrentIssueState, resolveCurrentIssue } from './current-issue';
import { createD1UsageTracker, recordResourceUsage } from './resource-monitor';
import { normalizeStoredGithubRunUrl } from './github-run-url';

async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > 64 * 1024) return null;
  try {
    const text = await request.text();
    if (text.length > 64 * 1024) return null;
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
function response(data: unknown, status = 200): Response {
  return jsonResponse(data, status, { 'cache-control': 'private, no-store' });
}

function bad(message: string, status = 400): Response {
  return response({ error: message }, status);
}

function methodNotAllowed(allow: string): Response {
  return new Response(null, { status: 405, headers: { allow, 'cache-control': 'private, no-store' } });
}

function failure(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  if (/UNIQUE constraint failed/i.test(message)) return bad('来源标识或栏目标识已存在。', 409);
  if (/dependent records|cannot be deleted/i.test(message)) return bad('目标仍有依赖记录，不能删除。', 409);
  if (/not found/i.test(message)) return bad('目标配置不存在。', 404);
  if (/invalid|must be|is required|JSON/i.test(message)) return bad(message, 400);
  console.error('collection admin operation failed', error);
  return bad('管理操作失败。', 500);
}

function safeDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/(authorization|cookie|token|secret|password)\s*[=:]\s*[^\s,;]+/gi, '$1=[已脱敏]')
    .slice(0, 240);
}

function idFrom(path: string, prefix: string): number | null {
  const match = path.match(new RegExp(`^${prefix.replaceAll('/', '\\/')}\\/(\\d+)(?:$|\\/)`));
  return match ? Number(match[1]) : null;
}

function optionalInteger(body: Record<string, unknown> | null, key: string, min: number, max: number): number | undefined {
  if (!body || !(key in body)) return undefined;
  const value = body[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${key} 必须是 ${min} 到 ${max} 之间的整数。`);
  }
  return value;
}

function parseTaskIds(raw: string): number[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((item): item is number => Number.isSafeInteger(item)) : [];
  } catch {
    return [];
  }
}

function isExcludedManualColumn(name: string, key: string): boolean {
  return /玄机诗|谜语|公式|全年资料|全年/.test(name) || /poem|riddle|formula|yearly|annual/i.test(key);
}

type DispatchDetailRow = {
  dispatchKey: string;
  status: string;
  dispatchState: string;
  runnerStatus: string;
  taskIdsJson: string;
  attemptCount: number;
  nextAttemptAt: string | null;
  externalRunId: string | null;
  runnerId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  dispatchRequestedAt: string | null;
  dispatchingAt: string | null;
  githubAcceptedAt: string | null;
  actionsQueuedAt: string | null;
  runnerStartedAt: string | null;
  collectorClaimedAt: string | null;
  collectorCompletedAt: string | null;
  githubRunUrl: string | null;
  githubStatus: string | null;
  githubConclusion: string | null;
  lastHttpStatus: number | null;
  lastErrorCode: string | null;
};

function asDispatchState(value: string | null | undefined): DispatchState {
  return value && value in dispatchStateLabels ? value as DispatchState : 'pending';
}

function collectionOutcome(taskStatus: unknown, progress: unknown, dispatchState: DispatchState): { code: string; label: string } {
  const status = String(taskStatus ?? '');
  const taskProgress = String(progress ?? '');
  if (status === 'succeeded') {
    return dispatchState === 'timeout'
      ? { code: 'succeeded_after_dispatch_timeout', label: '采集成功（分发请求曾超时）' }
      : { code: 'succeeded', label: '采集成功' };
  }
  if (taskProgress === 'partial') return { code: 'partial', label: '采集部分完成，等待续采' };
  if (status === 'failed') return { code: 'failed', label: '采集失败' };
  if (status === 'cancelled') return { code: 'cancelled', label: '采集已取消' };
  if (status === 'running') return { code: 'running', label: '采集执行中' };
  return { code: dispatchState, label: dispatchStateLabels[dispatchState] };
}

function dispatchDisplayLabel(row: DispatchDetailRow, state: DispatchState): string {
  if (state === 'failed' && row.githubStatus === 'completed' && row.runnerStatus && row.runnerStatus !== 'not_started') {
    return '采集执行失败';
  }
  return dispatchStateLabels[state];
}

function parseStatistics(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function sourceUpdateDiagnostic(task: Record<string, unknown>, statistics: Record<string, unknown> | null): string | null {
  if (!statistics) return null;
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(task.payload ?? '{}')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const targetIssue = Number(payload.currentIssue);
  const candidateCount = Number(statistics.candidateCount ?? 0);
  const articleCount = Number(statistics.articleCount ?? 0);
  const failedCount = Number(statistics.failedCount ?? 0);
  const issueMismatchCount = Number(statistics.issueMismatchCount ?? 0);
  const unknownIssueCount = Number(statistics.unknownIssueCount ?? 0);
  if (!Number.isSafeInteger(targetIssue) || targetIssue <= 0 || candidateCount <= 0 || articleCount !== 0
    || failedCount !== 0 || issueMismatchCount !== candidateCount || unknownIssueCount !== 0) return null;
  const detected = statistics.detectedIssueCounts;
  if (!detected || typeof detected !== 'object' || Array.isArray(detected) || Object.keys(detected as object).length === 0) return null;
  return `等待来源更新${targetIssue}期资料`;
}

async function dispatchDetail(env: Env, taskId: number): Promise<Record<string, unknown> | null> {
  const task = await env.DB.prepare(`SELECT t.id,t.task_key AS taskKey,t.status,t.progress,t.last_error AS lastError,
      t.created_at AS createdAt,t.updated_at AS updatedAt,t.payload_json AS payload,t.active_run_id AS activeRunId,
      t.issue_epoch AS issueEpoch,s.source_key AS sourceKey,c.column_key AS columnKey
    FROM collection_tasks t LEFT JOIN sources s ON s.id=t.source_id LEFT JOIN source_columns c ON c.id=t.column_id
    WHERE t.id=?`).bind(taskId).first<Record<string, unknown>>();
  if (!task) return null;
    const row = await env.DB.prepare(`SELECT d.dispatch_key AS dispatchKey,d.status,d.dispatch_state AS dispatchState,
      d.runner_status AS runnerStatus,d.task_ids_json AS taskIdsJson,d.attempt_count AS attemptCount,
      d.next_attempt_at AS nextAttemptAt,d.external_run_id AS externalRunId,d.runner_id AS runnerId,d.last_error AS lastError,
      d.created_at AS createdAt,d.updated_at AS updatedAt,d.dispatch_requested_at AS dispatchRequestedAt,
      d.dispatching_at AS dispatchingAt,d.github_accepted_at AS githubAcceptedAt,d.actions_queued_at AS actionsQueuedAt,
      d.runner_started_at AS runnerStartedAt,d.collector_claimed_at AS collectorClaimedAt,
      d.collector_completed_at AS collectorCompletedAt,d.github_run_url AS githubRunUrl,d.github_status AS githubStatus,
      d.github_conclusion AS githubConclusion,d.last_http_status AS lastHttpStatus,d.last_error_code AS lastErrorCode
    FROM collector_dispatches d
    JOIN dispatch_task_links l ON l.dispatch_key=d.dispatch_key
    WHERE l.task_id=?
    ORDER BY d.created_at DESC LIMIT 1`).bind(taskId).first<DispatchDetailRow>();
  const legacyRow = row ?? await env.DB.prepare(`SELECT d.dispatch_key AS dispatchKey,d.status,d.dispatch_state AS dispatchState,
      d.runner_status AS runnerStatus,d.task_ids_json AS taskIdsJson,d.attempt_count AS attemptCount,
      d.next_attempt_at AS nextAttemptAt,d.external_run_id AS externalRunId,d.runner_id AS runnerId,d.last_error AS lastError,
      d.created_at AS createdAt,d.updated_at AS updatedAt,d.dispatch_requested_at AS dispatchRequestedAt,
      d.dispatching_at AS dispatchingAt,d.github_accepted_at AS githubAcceptedAt,d.actions_queued_at AS actionsQueuedAt,
      d.runner_started_at AS runnerStartedAt,d.collector_claimed_at AS collectorClaimedAt,
      d.collector_completed_at AS collectorCompletedAt,d.github_run_url AS githubRunUrl,d.github_status AS githubStatus,
      d.github_conclusion AS githubConclusion,d.last_http_status AS lastHttpStatus,d.last_error_code AS lastErrorCode
    FROM collector_dispatches d
    WHERE NOT EXISTS (SELECT 1 FROM dispatch_task_links l WHERE l.dispatch_key=d.dispatch_key)
      AND json_valid(d.task_ids_json)=1
      AND EXISTS (SELECT 1 FROM json_each(d.task_ids_json) j WHERE CAST(j.value AS INTEGER)=?)
    ORDER BY d.created_at DESC LIMIT 1`).bind(taskId).first<DispatchDetailRow>();
  if (!legacyRow) return { task, dispatch: null };
  const activeRunId = typeof task.activeRunId === 'string' ? task.activeRunId : null;
  type CollectorRunDetail = { runId: string; status: string; statisticsJson: string; resumeState: string | null; error: string | null; createdAt: string };
  const runRows = await env.DB.prepare(`SELECT run_id AS runId,status,statistics_json AS statisticsJson,resume_state_json AS resumeState,error,created_at AS createdAt
      FROM collector_runs WHERE task_id=? ORDER BY created_at DESC LIMIT 20`).bind(taskId).all<CollectorRunDetail>();
    const run = activeRunId
    ? (runRows.results ?? []).find((candidate) => candidate.runId === activeRunId)
    : (() => {
      const candidates = (runRows.results ?? []).filter((candidate) => ['completed', 'partial', 'failed', 'rejected'].includes(candidate.status));
      const pool = candidates.length ? candidates : (runRows.results ?? []);
      const dispatchTime = Date.parse(legacyRow.collectorClaimedAt ?? legacyRow.createdAt);
      return pool.sort((left, right) => {
        const leftDistance = Math.abs(Date.parse(left.createdAt) - dispatchTime);
        const rightDistance = Math.abs(Date.parse(right.createdAt) - dispatchTime);
        return leftDistance - rightDistance;
      })[0];
    })();
  const state = asDispatchState(legacyRow.dispatchState);
  const outcome = collectionOutcome(task.status, task.progress, state);
  const runStatistics = parseStatistics(run?.statisticsJson);
  const sourceUpdateStatus = sourceUpdateDiagnostic(task, runStatistics);
  const dispatch = {
    ...legacyRow,
    githubRunUrl: normalizeStoredGithubRunUrl(legacyRow.githubRunUrl),
    taskIds: parseTaskIds(legacyRow.taskIdsJson),
    dispatchState: state,
    dispatchLabel: dispatchDisplayLabel(legacyRow, state),
    collectorStatus: run?.status ?? null,
    collectorStatusLabel: run ? (collectorRunStatusLabels[run.status] ?? run.status) : null,
    collectorRunId: run?.runId ?? null,
    attempt: Number(legacyRow.attemptCount ?? 0),
    issueEpoch: task.issueEpoch ?? null,
    runStatistics,
    runResumeState: run?.resumeState ?? null,
    runError: run?.error ?? null,
    collectionOutcome: sourceUpdateStatus ? 'source_waiting_update' : outcome.code,
    collectionOutcomeLabel: sourceUpdateStatus ?? outcome.label,
    sourceUpdateStatus,
    actionsRunId: legacyRow.externalRunId,
    durations: {
      dispatchMs: durationMs(legacyRow.dispatchRequestedAt ?? legacyRow.createdAt, legacyRow.githubAcceptedAt ?? undefined),
      queueMs: durationMs(legacyRow.actionsQueuedAt ?? legacyRow.githubAcceptedAt ?? undefined, legacyRow.runnerStartedAt ?? undefined),
      collectionMs: durationMs(legacyRow.collectorClaimedAt ?? legacyRow.runnerStartedAt ?? undefined, legacyRow.collectorCompletedAt ?? undefined),
      totalMs: durationMs(legacyRow.dispatchRequestedAt ?? legacyRow.createdAt, legacyRow.collectorCompletedAt ?? undefined),
    },
  };
  return { task, dispatch };
}

export async function getDispatchDetailData(env: Env, taskId: number): Promise<Record<string, unknown> | null> {
  return dispatchDetail(env, taskId);
}

export async function getDispatchDetail(env: Env, taskId: number): Promise<Response> {
  const detail = await dispatchDetail(env, taskId);
  return detail ? response(detail) : bad('任务不存在。', 404);
}

export async function getCollectionQueueSummary(env: Env): Promise<Record<string, number>> {
  const taskCounts = await env.DB.prepare(`SELECT
      SUM(CASE WHEN status='queued' THEN 1 ELSE 0 END) AS d1Queued,
      SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS d1Running,
      SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS d1Succeeded,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS d1Failed
    FROM collection_tasks`).first<Record<string, number>>();
  const waiting = await env.DB.prepare(`SELECT COUNT(*) AS count
    FROM collection_tasks t
    WHERE t.status='queued'
      AND NOT EXISTS (SELECT 1 FROM dispatch_task_links l WHERE l.task_id=t.id)
    `).first<{ count: number }>();
  const dispatchCounts = await env.DB.prepare(`SELECT
      SUM(CASE WHEN dispatch_state IN ('pending','dispatching','accepted','queued','starting') THEN 1 ELSE 0 END) AS githubQueued,
      SUM(CASE WHEN dispatch_state='running' THEN 1 ELSE 0 END) AS githubRunning,
      SUM(CASE WHEN external_run_id IS NOT NULL AND dispatch_state NOT IN ('succeeded','partial','failed','timeout','disabled','cancelled') THEN 1 ELSE 0 END) AS githubTrackedRuns
    FROM collector_dispatches`).first<Record<string, number>>();
  return {
    d1Queued: Number(taskCounts?.d1Queued ?? 0),
    d1Running: Number(taskCounts?.d1Running ?? 0),
    d1Succeeded: Number(taskCounts?.d1Succeeded ?? 0),
    d1Failed: Number(taskCounts?.d1Failed ?? 0),
    d1WaitingDispatch: Number(waiting?.count ?? 0),
    githubQueued: Number(dispatchCounts?.githubQueued ?? 0),
    githubRunning: Number(dispatchCounts?.githubRunning ?? 0),
    githubTrackedRuns: Number(dispatchCounts?.githubTrackedRuns ?? 0),
  };
}

type TaskDeleteResult = {
  deleted: number[];
  skipped: Array<{ id: number; reason: string }>;
};

/**
 * Delete only task records that have no execution or business-data evidence.
 * Articles, images, ledgers, runs, grants and active dispatches are never
 * removed by this operation.
 */
export async function deleteCollectionTasks(env: Env, rawTaskIds: number[]): Promise<TaskDeleteResult> {
  const taskIds = [...new Set(rawTaskIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!taskIds.length) throw new Error('至少选择一个采集任务。');
  const deleted: number[] = [];
  const skipped: Array<{ id: number; reason: string }> = [];

  for (const taskId of taskIds) {
    const row = await env.DB.prepare(`SELECT t.id,t.status,
        (SELECT COUNT(*) FROM collector_runs r WHERE r.task_id=t.id) AS runCount,
        (SELECT COUNT(*) FROM collector_ingest_ledger l WHERE l.task_id=t.id) AS ledgerCount,
        (SELECT COUNT(*) FROM collection_article_stage s WHERE s.task_id=t.id) AS stageCount,
        (SELECT COUNT(*) FROM image_upload_grants g WHERE g.task_id=t.id) AS grantCount,
        (SELECT COUNT(*) FROM dispatch_task_links l WHERE l.task_id=t.id)
          + (SELECT COUNT(*) FROM collector_dispatches d WHERE NOT EXISTS (SELECT 1 FROM dispatch_task_links l WHERE l.dispatch_key=d.dispatch_key)
             AND json_valid(d.task_ids_json)=1 AND EXISTS (SELECT 1 FROM json_each(d.task_ids_json) j WHERE CAST(j.value AS INTEGER)=t.id)) AS dispatchCount
      FROM collection_tasks t WHERE t.id=?`).bind(taskId).first<{
        id: number; status: string; runCount: number; ledgerCount: number; stageCount: number; grantCount: number; dispatchCount: number;
      }>();
    if (!row) {
      skipped.push({ id: taskId, reason: '任务不存在' });
      continue;
    }
    if (row.status === 'running') {
      skipped.push({ id: taskId, reason: '任务正在执行' });
      continue;
    }
    if (row.status === 'succeeded') {
      skipped.push({ id: taskId, reason: '已完成任务保留审计记录' });
      continue;
    }
    if (Number(row.dispatchCount) > 0) {
      skipped.push({ id: taskId, reason: '已有分发记录，请先确认分发状态' });
      continue;
    }
    if (Number(row.runCount) > 0 || Number(row.ledgerCount) > 0 || Number(row.stageCount) > 0 || Number(row.grantCount) > 0) {
      skipped.push({ id: taskId, reason: '已有执行或业务数据记录，不能删除' });
      continue;
    }
    if (!['queued', 'failed', 'cancelled', 'no_update', 'retry_wait', 'partial'].includes(row.status)) {
      skipped.push({ id: taskId, reason: `状态 ${row.status} 不允许删除` });
      continue;
    }
    const deletedRow = await env.DB.prepare(`DELETE FROM collection_tasks
      WHERE id=? AND status IN ('queued','failed','cancelled','no_update','retry_wait','partial')
        AND NOT EXISTS (SELECT 1 FROM collector_runs r WHERE r.task_id=collection_tasks.id)
        AND NOT EXISTS (SELECT 1 FROM collector_ingest_ledger l WHERE l.task_id=collection_tasks.id)
        AND NOT EXISTS (SELECT 1 FROM collection_article_stage s WHERE s.task_id=collection_tasks.id)
        AND NOT EXISTS (SELECT 1 FROM image_upload_grants g WHERE g.task_id=collection_tasks.id)
        AND NOT EXISTS (SELECT 1 FROM dispatch_task_links l WHERE l.task_id=collection_tasks.id)
        `).bind(taskId).run();
    if (deletedRow.meta.changes === 1) deleted.push(taskId);
    else skipped.push({ id: taskId, reason: '任务状态或关联记录已变化，未删除' });
  }
  return { deleted, skipped };
}

/** Permanently removes the selected task and every task-control record. */
export async function forceDeleteCollectionTasks(env: Env, rawTaskIds: number[]): Promise<TaskDeleteResult> {
  const taskIds = [...new Set(rawTaskIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!taskIds.length) throw new Error('至少选择一个采集任务。');
  const now = nowIso();
  const deleted: number[] = [];
  const skipped: Array<{ id: number; reason: string }> = [];
  const rows = await env.DB.prepare(`SELECT id,task_key AS taskKey,column_id AS columnId,status,lease_token AS leaseToken,lease_expires_at AS leaseExpiresAt
    FROM collection_tasks WHERE id IN (${taskIds.map(() => '?').join(',')})`).bind(...taskIds).all<{
      id: number; taskKey: string; columnId: number | null; status: string; leaseToken: string | null; leaseExpiresAt: string | null;
    }>();
  const byId = new Map((rows.results ?? []).map((row) => [row.id, row]));
  const eligible = taskIds.filter((taskId) => {
    if (!byId.has(taskId)) {
      skipped.push({ id: taskId, reason: '任务不存在' });
      return false;
    }
    return true;
  });
  if (!eligible.length) return { deleted, skipped };
  const dispatchRows = await env.DB.prepare(`SELECT DISTINCT d.dispatch_key AS dispatchKey,d.status,d.runner_status AS runnerStatus,d.task_ids_json AS taskIdsJson,
      d.next_attempt_at AS nextAttemptAt,d.created_at AS createdAt
    FROM collector_dispatches d JOIN dispatch_task_links l ON l.dispatch_key=d.dispatch_key
    WHERE l.task_id IN (${eligible.map(() => '?').join(',')})`).bind(...eligible).all<{ dispatchKey: string; status: string; runnerStatus: string; taskIdsJson: string; nextAttemptAt: string | null; createdAt: string }>();
  const linkedDispatches = dispatchRows.results ?? [];
  const legacyDispatchRows = await env.DB.prepare(`SELECT DISTINCT d.dispatch_key AS dispatchKey,d.status,d.runner_status AS runnerStatus,d.task_ids_json AS taskIdsJson,
      d.next_attempt_at AS nextAttemptAt,d.created_at AS createdAt
    FROM collector_dispatches d
    WHERE NOT EXISTS (SELECT 1 FROM dispatch_task_links l WHERE l.dispatch_key=d.dispatch_key)
      AND json_valid(d.task_ids_json)=1
      AND EXISTS (SELECT 1 FROM json_each(d.task_ids_json) j WHERE CAST(j.value AS INTEGER) IN (${eligible.map(() => '?').join(',')}))`).bind(...eligible).all<{ dispatchKey: string; status: string; runnerStatus: string; taskIdsJson: string; nextAttemptAt: string | null; createdAt: string }>();
  const dispatches = [...linkedDispatches, ...(legacyDispatchRows.results ?? [])];
  const eligibleSet = new Set(eligible);
  const statements: D1PreparedStatement[] = [];
  for (const dispatch of dispatches) {
    const ids = parseTaskIds(dispatch.taskIdsJson);
    const remaining = ids.filter((id) => !eligibleSet.has(id));
    if (remaining.length === ids.length) continue;
    if (remaining.length) {
      statements.push(env.DB.prepare('UPDATE collector_dispatches SET task_ids_json=?,updated_at=? WHERE dispatch_key=?')
        .bind(JSON.stringify(remaining), now, dispatch.dispatchKey));
      const removedIds = ids.filter((id) => eligibleSet.has(id));
      if (removedIds.length) statements.push(env.DB.prepare(`DELETE FROM dispatch_task_links WHERE dispatch_key=? AND task_id IN (${removedIds.map(() => '?').join(',')})`).bind(dispatch.dispatchKey, ...removedIds));
    } else {
      statements.push(env.DB.prepare('DELETE FROM collector_dispatches WHERE dispatch_key=?').bind(dispatch.dispatchKey));
    }
  }
  for (const taskId of eligible) {
    const task = byId.get(taskId)!;
    statements.push(env.DB.prepare('DELETE FROM collection_stage_images WHERE stage_id IN (SELECT task_id FROM collection_article_stage WHERE task_id=?)').bind(taskId));
    statements.push(env.DB.prepare('DELETE FROM collection_article_stage WHERE task_id=?').bind(taskId));
    statements.push(env.DB.prepare('DELETE FROM collector_ingest_ledger WHERE task_id=?').bind(taskId));
    statements.push(env.DB.prepare('DELETE FROM image_upload_grants WHERE task_id=?').bind(taskId));
    statements.push(env.DB.prepare('DELETE FROM collector_runs WHERE task_id=?').bind(taskId));
    statements.push(env.DB.prepare('DELETE FROM collection_schedule_runs WHERE window_key=? AND (? IS NULL OR column_id=?)')
      .bind(task.taskKey, task.columnId, task.columnId));
    statements.push(env.DB.prepare('DELETE FROM collection_tasks WHERE id=?').bind(taskId));
  }
  // D1 limits a single batch to a bounded number of statements. Keep bulk
  // physical deletion usable for the administrator's "select all" action;
  // each chunk remains atomic and the operation is retry-safe because every
  // statement targets the explicitly selected task IDs.
  for (let offset = 0; offset < statements.length; offset += 90) {
    await env.DB.batch(statements.slice(offset, offset + 90));
  }
  deleted.push(...eligible);
  return { deleted, skipped };
}

async function manualRun(env: Env, columnId: number, request: Request, dispatchNow = true): Promise<Response> {
  const body = await jsonBody(request);
  const currentIssue = optionalInteger(body, 'currentIssue', 1, 99999);
  const historicalIssueYear = optionalInteger(body, 'historicalIssueYear', 2000, 2100);
  const historicalIssueNo = optionalInteger(body, 'historicalIssueNo', 1, 99999);
  const historicalTarget = historicalIssueYear !== undefined || historicalIssueNo !== undefined
    ? (historicalIssueYear === 2027 && historicalIssueNo === 1 ? { issueYear: 2027, issueNo: 1 } : undefined)
    : undefined;
  if ((historicalIssueYear !== undefined || historicalIssueNo !== undefined) && !historicalTarget) {
    return bad('历史补采仅允许明确的 2027-001 一次性目标', 400);
  }
  const articleLimit = optionalInteger(body, 'articleLimit', 1, 100);
  const imageLimit = optionalInteger(body, 'imageLimit', 0, 100);
  const maxRetries = optionalInteger(body, 'maxRetries', 0, 10);
  const manualBatchId = typeof body?.manualBatchId === 'string' && /^[a-z0-9-]{1,80}$/i.test(body.manualBatchId)
    ? body.manualBatchId
    : undefined;
  const row = await env.DB.prepare(`SELECT c.id,c.source_id AS sourceId,c.column_key AS columnKey,c.list_url AS listUrl,c.rules_json AS rulesJson,c.schedule_json AS scheduleJson,c.rules_version AS rulesVersion,
    c.article_limit AS articleLimit,c.image_limit AS imageLimit,c.article_limit_mode AS articleLimitMode,c.image_limit_mode AS imageLimitMode,
    (SELECT MAX(a.issue_no) FROM articles a WHERE a.source_id=c.source_id AND a.is_deleted=0) AS currentIssue,
    (SELECT COUNT(*) FROM collector_ingest_ledger l WHERE l.source_id=c.source_id AND l.column_id=c.id AND l.status='committed') AS committedCount,
    s.request_timeout_ms AS requestTimeoutMs,s.concurrency_limit AS concurrencyLimit,s.retry_limit AS retryLimit
    FROM source_columns c JOIN sources s ON s.id=c.source_id WHERE c.id=? AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'`).bind(columnId).first<{
      id: number; sourceId: number; columnKey: string; listUrl: string; rulesJson: string; scheduleJson: string; rulesVersion: number; articleLimit: number; imageLimit: number; articleLimitMode: 'fixed' | 'auto'; imageLimitMode: 'fixed' | 'auto'; currentIssue: number | null; committedCount: number;
      requestTimeoutMs: number; concurrencyLimit: number; retryLimit: number;
    }>();
  if (!row) return bad('栏目不存在或已停用。', 404);
  const effectiveListUrl = normalizeCollectorListUrl(row.columnKey, row.listUrl);
  const listUrl = new URL(effectiveListUrl);
  const forumColumn = row.columnKey === 'featured-posts' || row.columnKey === 'expert-posts';
  const parsedCategoryId = Number(listUrl.searchParams.get('id'));
  const parsingRules = normalizeCollectorRules(row.columnKey, JSON.parse(row.rulesJson) as CollectorParsingRules);
  // Some approved sources publish all section links on a single, host-scoped
  // home page. Their section selector is the category boundary; requiring a
  // legacy `?id=` here rejects an otherwise valid manual run before a task is
  // even created. Keep the old category-id guard for every other source.
  const hostScopedHomePage = parsingRules.siteHost === 'wuujou.8onmt-kne3l-yqdoqc.cyou'
    && typeof parsingRules.listScopeSelector === 'string'
    && parsingRules.listScopeSelector.trim().length > 0;
  if (!forumColumn && !hostScopedHomePage && (!Number.isSafeInteger(parsedCategoryId) || parsedCategoryId < 1)) return bad('列表地址缺少有效栏目编号。');
  const categoryId = Number.isSafeInteger(parsedCategoryId) && parsedCategoryId > 0 ? parsedCategoryId : undefined;
  const schedule = validateSchedule(JSON.parse(row.scheduleJson));
  const autoArticle = row.articleLimitMode === 'auto';
  const autoImage = row.imageLimitMode === 'auto';
  const issueResolution = historicalTarget ? undefined : await resolveCurrentIssue(env);
  const issueBinding = issueResolution ? await persistCurrentIssueState(env, issueResolution) : undefined;
  const resolvedIssue = historicalTarget?.issueNo ?? issueBinding?.targetIssue
    ?? (env.WORKER_ENVIRONMENT === 'local' ? currentIssue ?? (row.currentIssue === null ? undefined : row.currentIssue) : undefined);
  if ((autoArticle || autoImage) && resolvedIssue === undefined) return bad('当前期无法确定，Auto 采集已安全停止。', 409);
  const effectiveMaxPages = autoArticle || autoImage ? Number(schedule.maxPages ?? 20) : (parsingRules.maxPages ?? 1);
  const now = nowIso();
  const key = `manual:${row.id}:${crypto.randomUUID()}`;
  const statement = enqueueTask(env, {
    key, type: 'listing', date: beijingDate(), sourceId: row.sourceId, columnId: row.id, category: row.columnKey, rulesVersion: row.rulesVersion, issueEpoch: issueBinding?.issueEpoch,
    payload: { columnId: row.id, listUrl: effectiveListUrl, ...(categoryId === undefined ? {} : { categoryId }), page: 1, maxPages: effectiveMaxPages, scheduleWindowKey: key,
      collectionMode: row.committedCount > 0 ? 'incremental' : 'initial',
      ...(autoArticle ? { articleLimitMode: 'auto' } : { articleLimit: articleLimit ?? row.articleLimit, articleLimitMode: 'fixed' }),
      ...(autoImage ? { imageLimitMode: 'auto' } : { imageLimit: imageLimit ?? row.imageLimit, imageLimitMode: 'fixed' }),
      maxRequests: schedule.maxRequests, timeBudgetSeconds: schedule.timeBudgetSeconds,
      maxImages: schedule.maxImages, maxArticles: schedule.maxArticles,
      ...(manualBatchId ? { manualBatchId } : {}),
      ...(resolvedIssue === undefined ? {} : { currentIssue: resolvedIssue, issueYear: historicalTarget?.issueYear, issueEpoch: issueBinding?.issueEpoch, requireCurrentIssue: !historicalTarget, historicalTarget, currentIssueResolution: issueBinding ?? issueResolution }),
      parsingRules: { ...parsingRules, maxPages: effectiveMaxPages }, requestTimeoutMs: row.requestTimeoutMs, concurrencyLimit: row.concurrencyLimit, maxRetries: maxRetries ?? row.retryLimit },
  }, now);
  const inserted = await statement.run();
  const task = await env.DB.prepare('SELECT id FROM collection_tasks WHERE task_key=?').bind(key).first<{ id: number }>();
  if (!task) return bad('任务创建失败。', 500);
  await env.DB.prepare(`INSERT OR IGNORE INTO collection_schedule_runs(window_key,column_id,checked_at,task_count,status)
    VALUES(?,?,?,1,'queued')`).bind(key, row.id, now).run();
  // Dynamic tasks are owned by the GitHub collector. They must stay out of the
  // legacy Cloudflare Queue consumer; the collector claims durable queued work.
  const dispatch = dispatchNow && await isControlEffective(env, 'github_dispatch')
    ? await dispatchDueCollectorBatch(env, new Date(), fetch, task.id)
    : null;
  return response({
    ok: true,
    taskId: task.id,
    dispatched: dispatch?.status === 'accepted',
    dispatchMode: dispatchNow ? (dispatch ? 'github-actions' : 'collector-poll') : 'queued-batch',
    dispatchStatus: dispatchNow ? (dispatch?.status ?? 'disabled') : 'deferred',
    articleLimit: articleLimit ?? row.articleLimit,
    imageLimit: imageLimit ?? row.imageLimit,
    articleLimitMode: row.articleLimitMode,
    imageLimitMode: row.imageLimitMode,
    collectionMode: row.committedCount > 0 ? 'incremental' : 'initial',
    currentIssue: resolvedIssue ?? null,
    currentIssueResolution: issueResolution ?? null,
  }, 201);
}

async function handleCollectionAdminApiInternal(request: Request, env: Env, path: string): Promise<Response | undefined> {
  try {
    if (path === '/api/admin/collection-controls') {
      if (request.method === 'GET') return response({ items: await getCollectionControls(env) });
      if (request.method !== 'PATCH' && request.method !== 'POST') return methodNotAllowed('GET, PATCH, POST');
      const body = await jsonBody(request);
      if (typeof body?.key !== 'string' || typeof body?.enabled !== 'boolean') return bad('key 和 enabled 参数无效。');
      const setting = await setCollectionControl(env, body.key, body.enabled, typeof body.updatedBy === 'string' ? body.updatedBy : 'admin-api');
      return response({ ok: true, setting });
    }
    if (path === '/api/admin/collection-queue-summary') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      try {
        return response(await getCollectionQueueSummary(env));
      } catch (error) {
        console.error('collection queue summary failed', error);
        return response({ error: '队列状态读取失败。', code: 'queue_summary_failed', detail: safeDiagnostic(error) }, 500);
      }
    }
    if (path === '/api/admin/sources') {
      if (request.method === 'GET') return response({ items: await listSourceOverviews(env) });
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
      const body = await jsonBody(request);
      if (!body) return bad('请求 JSON 无效。');
      const id = await createSource(env, body as unknown as SourceInput);
      return response({ ok: true, id }, 201);
    }

    if (path === '/api/admin/columns/manual-run-batch') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const body = await jsonBody(request);
      const rawIds = Array.isArray(body?.columnIds) ? body.columnIds : [];
      const historicalIssueYear = optionalInteger(body, 'historicalIssueYear', 2000, 2100);
      const historicalIssueNo = optionalInteger(body, 'historicalIssueNo', 1, 99999);
      if ((historicalIssueYear !== undefined || historicalIssueNo !== undefined)
        && !(historicalIssueYear === 2027 && historicalIssueNo === 1)) return bad('Invalid one-time historical target', 400);
      const columnIds = [...new Set(rawIds.filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0))];
      if (!columnIds.length || columnIds.length > 100) return bad('请选择 1 到 100 个栏目。');
      const rows = await env.DB.prepare(`SELECT c.id,c.source_id AS sourceId,c.name,c.column_key AS columnKey,c.is_enabled AS isEnabled,s.is_enabled AS sourceEnabled,s.license_status AS licenseStatus
        FROM source_columns c JOIN sources s ON s.id=c.source_id WHERE c.id IN (${columnIds.map(() => '?').join(',')})`).bind(...columnIds).all<{
          id: number; sourceId: number; name: string; columnKey: string; isEnabled: number; sourceEnabled: number; licenseStatus: string;
        }>();
      const selected = rows.results ?? [];
      if (selected.length !== columnIds.length) return bad('部分栏目不存在，已停止本次批量采集。', 404);
      const sourceIds = new Set(selected.map((row) => Number(row.sourceId)));
      if (sourceIds.size !== 1) return bad('一次批量采集只能选择同一来源下的栏目。');
      const skipped: Array<{ columnId: number; name: string; reason: string }> = [];
      const created: Array<Record<string, unknown>> = [];
      const manualBatchId = crypto.randomUUID();
      for (const row of selected) {
        if (Number(row.isEnabled) !== 1 || Number(row.sourceEnabled) !== 1 || row.licenseStatus !== 'approved') {
          skipped.push({ columnId: row.id, name: row.name, reason: '栏目或来源未启用，或来源许可未批准' });
          continue;
        }
        if (isExcludedManualColumn(row.name, row.columnKey)) {
          skipped.push({ columnId: row.id, name: row.name, reason: '按规则排除玄机诗、谜语、公式或全年资料栏目' });
          continue;
        }
        const active = await env.DB.prepare(`SELECT id,status,progress FROM collection_tasks
          WHERE column_id=? AND archive_date=? AND status IN ('queued','running','partial','retry_wait')
            AND COALESCE(json_extract(payload_json,'$.historicalTarget.issueNo'),0)=COALESCE(?,0)
          ORDER BY id DESC LIMIT 1`).bind(row.id, beijingDate(), historicalIssueNo ?? null).first<{ id: number; status: string; progress: string }>();
        if (active) {
          created.push({ columnId: row.id, name: row.name, taskId: Number(active.id), duplicate: true, status: active.status, progress: active.progress });
          continue;
        }
        const runResponse = await manualRun(env, row.id, new Request('https://admin.internal/api', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ manualBatchId, historicalIssueYear, historicalIssueNo }),
        }), false);
        const payload = await runResponse.json() as Record<string, unknown>;
        if (!runResponse.ok) {
          skipped.push({ columnId: row.id, name: row.name, reason: String(payload.error ?? `HTTP ${runResponse.status}`) });
          continue;
        }
        created.push({ columnId: row.id, name: row.name, ...payload });
      }
      const dispatchTaskIds = created
        // A previous submission may have created durable queued tasks before
        // its dispatch attempt failed. Include those queued duplicates so a
        // later click can resume formal dispatch without creating new tasks;
        // running/partial/retry-wait tasks remain excluded.
        .filter((item) => item.duplicate !== true || item.status === 'queued')
        .map((item) => Number(item.taskId))
        .filter((taskId) => Number.isSafeInteger(taskId) && taskId > 0);
      // Task creation is durable and must not be reported as a generic 500 if
      // the optional GitHub dispatch step fails. In particular, a malformed
      // or temporarily unavailable App configuration used to throw here after
      // all selected tasks had already been inserted, leaving the operator
      // with no usable task IDs and no explanation. Keep the tasks queued and
      // return a redacted, actionable dispatch diagnostic instead.
      let batchDispatch: CollectorDispatchResult | null = null;
      let dispatchFailure: string | null = null;
      if (dispatchTaskIds.length && await isControlEffective(env, 'github_dispatch')) {
        try {
          // dispatchDueCollectorBatch intentionally caps one GitHub runner at
          // eight tasks. Remaining tasks stay queued for the next controlled
          // dispatch and are never launched as an unbounded fan-out.
          batchDispatch = await dispatchDueCollectorBatch(env, new Date(), fetch, undefined, undefined, dispatchTaskIds);
        } catch (error) {
          console.error('manual batch dispatch failed', error);
          dispatchFailure = safeDiagnostic(error);
        }
      }
      const dispatched = new Set(batchDispatch?.status === 'accepted' ? (batchDispatch.taskIds ?? []) : []);
      for (const item of created) {
        const taskId = Number(item.taskId);
        if (dispatched.has(taskId)) {
          item.dispatched = true;
          item.dispatchStatus = batchDispatch?.status ?? 'accepted';
          item.dispatchKey = batchDispatch?.dispatchKey ?? null;
        } else if (item.duplicate !== true && Number.isSafeInteger(taskId)) {
          item.dispatched = false;
          item.dispatchStatus = batchDispatch?.status === 'failed' ? 'failed' : 'queued';
        }
      }
      return response({ ok: true, manualBatchId, created, skipped, submittedCount: created.length, skippedCount: skipped.length,
        dispatch: batchDispatch, dispatchFailure, dispatchedCount: dispatched.size, queuedCount: Math.max(0, dispatchTaskIds.length - dispatched.size) }, 201);
    }

    const sourceId = idFrom(path, '/api/admin/sources');
    if (sourceId !== null && path.endsWith('/columns')) {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const body = await jsonBody(request);
      if (!body) return bad('请求 JSON 无效。');
      const id = await createColumn(env, sourceId, body as unknown as ColumnInput);
      return response({ ok: true, id }, 201);
    }
    if (sourceId !== null && path === `/api/admin/sources/${sourceId}`) {
      if (request.method === 'DELETE') {
        await deleteSource(env, sourceId);
        return response({ ok: true });
      }
      if (request.method !== 'PATCH' && request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'PATCH, POST' } });
      const body = await jsonBody(request);
      if (!body) return bad('请求 JSON 无效。');
      await updateSource(env, sourceId, body as unknown as SourceInput);
      return response({ ok: true });
    }
    if (sourceId !== null && path === `/api/admin/sources/${sourceId}/enabled` && request.method === 'POST') {
      const body = await jsonBody(request);
      if (typeof body?.enabled !== 'boolean') return bad('enabled 必须是布尔值。');
      await setSourceEnabled(env, sourceId, body.enabled);
      return response({ ok: true });
    }
    if (sourceId !== null && path === `/api/admin/sources/${sourceId}/enabled`) return methodNotAllowed('POST');

    const columnId = idFrom(path, '/api/admin/columns');
    if (columnId !== null && path === `/api/admin/columns/${columnId}`) {
      if (request.method === 'DELETE') {
        await deleteColumn(env, columnId);
        return response({ ok: true });
      }
      if (request.method !== 'PATCH' && request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'PATCH, POST' } });
      const body = await jsonBody(request);
      if (!body) return bad('请求 JSON 无效。');
      await updateColumn(env, columnId, body as unknown as ColumnInput);
      return response({ ok: true });
    }
    if (columnId !== null && path === `/api/admin/columns/${columnId}/enabled` && request.method === 'POST') {
      const body = await jsonBody(request);
      if (typeof body?.enabled !== 'boolean') return bad('enabled 必须是布尔值。');
      await setColumnEnabled(env, columnId, body.enabled);
      return response({ ok: true });
    }
    if (columnId !== null && path === `/api/admin/columns/${columnId}/enabled`) return methodNotAllowed('POST');
    if (columnId !== null && path === `/api/admin/columns/${columnId}/run`) {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return manualRun(env, columnId, request);
    }

    if (path === '/api/admin/tasks' && request.method === 'GET') {
      const limit = Math.max(1, Math.min(100, Number(new URL(request.url).searchParams.get('limit') ?? '50') || 50));
      const rows = await env.DB.prepare(`SELECT t.id,t.task_key AS taskKey,t.task_type AS taskType,t.status,t.progress,t.retry_count AS retryCount,
        t.retry_after AS retryAfter,t.next_run_at AS nextRunAt,t.last_error AS lastError,t.resume_state_json AS resumeState,t.created_at AS createdAt,t.updated_at AS updatedAt,
        s.source_key AS sourceKey,c.column_key AS columnKey FROM collection_tasks t LEFT JOIN sources s ON s.id=t.source_id LEFT JOIN source_columns c ON c.id=t.column_id
        ORDER BY t.id DESC LIMIT ?`).bind(limit).all();
      return response({ items: rows.results ?? [] });
    }
    if (path === '/api/admin/tasks/delete') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const body = await jsonBody(request);
      const ids = Array.isArray(body?.taskIds) ? body.taskIds.filter((id): id is number => typeof id === 'number') : [];
      if (!ids.length) return bad('至少选择一个采集任务。');
      return response(await deleteCollectionTasks(env, ids));
    }
    if (path === '/api/admin/tasks/force-delete') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      const body = await jsonBody(request);
      const ids = Array.isArray(body?.taskIds) ? body.taskIds.filter((id): id is number => typeof id === 'number') : [];
      if (!ids.length) return bad('至少选择一个采集任务。');
      return response(await forceDeleteCollectionTasks(env, ids));
    }
    if (path === '/api/admin/tasks') return methodNotAllowed('GET');
    const taskId = idFrom(path, '/api/admin/tasks');
    if (taskId !== null && path === `/api/admin/tasks/${taskId}/delete`) {
      if (request.method !== 'POST' && request.method !== 'DELETE') return methodNotAllowed('POST, DELETE');
      return response(await deleteCollectionTasks(env, [taskId]));
    }
    if (taskId !== null && path === `/api/admin/tasks/${taskId}/force-delete`) {
      if (request.method !== 'POST' && request.method !== 'DELETE') return methodNotAllowed('POST, DELETE');
      return response(await forceDeleteCollectionTasks(env, [taskId]));
    }
    if (taskId !== null && path === `/api/admin/tasks/${taskId}/dispatch` && request.method === 'GET') {
      try {
        return await getDispatchDetail(env, taskId);
      } catch (error) {
        console.error('collection dispatch detail failed', error);
        return response({ error: '任务状态读取失败。', code: 'dispatch_detail_failed', detail: safeDiagnostic(error) }, 500);
      }
    }
    if (taskId !== null && path === `/api/admin/tasks/${taskId}/dispatch`) {
      if (request.method !== 'POST') return methodNotAllowed('GET, POST');
      const result = await dispatchCollectorTask(env, taskId);
      if (result.status === 'accepted') return response({ ok: true, taskId, ...result }, 202);
      if (result.status === 'disabled') return response({ ok: false, taskId, dispatchKey: result.dispatchKey, taskIds: result.taskIds, dispatchState: 'disabled', dispatchLabel: dispatchStateLabels.disabled,
        error: '分发未启用，请先开启 Preview GitHub 分发配置。', code: result.error }, 503);
      if (result.status === 'duplicate') return response({ ok: false, taskId, ...result, error: '任务已有进行中的分发记录。' }, 409);
      if (result.status === 'failed') return response({ ok: false, taskId, ...result, error: 'GitHub Actions 分发失败。' }, 502);
      return bad('任务不存在、未到期或不满足分发条件。', 409);
    }
    if (taskId !== null && path === `/api/admin/tasks/${taskId}/cancel` && request.method !== 'POST') return methodNotAllowed('POST');
    if (taskId !== null && path === `/api/admin/tasks/${taskId}/cancel` && request.method === 'POST') {
      const existing = await env.DB.prepare(`SELECT t.status,t.active_run_id AS activeRunId,r.status AS runStatus
        FROM collection_tasks t LEFT JOIN collector_runs r ON r.run_id=t.active_run_id WHERE t.id=?`).bind(taskId).first<{ status: string; activeRunId: string | null; runStatus: string | null }>();
      if (!existing) return bad('任务不存在。', 404);
      if (!['queued', 'running'].includes(existing.status)) return bad('任务当前状态不允许取消。', 409);
      const now = nowIso();
      if (existing.activeRunId) {
        const runCancelled = await env.DB.prepare(`UPDATE collector_runs SET status='failed',error='Task cancelled',target_task_status='cancelled',
          target_task_progress='cancelled',target_finished_at=?,target_last_error='Task cancelled',updated_at=?
          WHERE run_id=? AND status='running' AND EXISTS (
            SELECT 1 FROM collection_tasks WHERE id=? AND active_run_id=? AND status='running' AND cancel_requested=0
          )`).bind(now, now, existing.activeRunId, taskId, existing.activeRunId).run();
        if (runCancelled.meta.changes === 1) return response({ ok: true });
        // Do not clear the task lease while the active Run is still running:
        // that would leave an orphan collector_runs row which can never pass
        // the 0016 finalization guard. The caller can retry cancellation after
        // the concurrent finalization has settled.
        if (existing.runStatus === 'running') return bad('任务正在提交结果，请稍后重试取消。', 409);
      }
      const result = await env.DB.prepare(`UPDATE collection_tasks SET cancel_requested=1,status='cancelled',progress='cancelled',
        finished_at=?,next_run_at=NULL,retry_after=NULL,lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,locked_at=NULL,active_run_id=NULL,updated_at=?
        WHERE id=? AND status IN ('queued','running')`).bind(now, now, taskId).run();
      return result.meta.changes === 1 ? response({ ok: true }) : bad('任务状态已变化，请刷新后重试。', 409);
    }
    if (taskId !== null && path === `/api/admin/tasks/${taskId}/retry` && request.method !== 'POST') return methodNotAllowed('POST');
    if (taskId !== null && path === `/api/admin/tasks/${taskId}/retry` && request.method === 'POST') {
      const existing = await env.DB.prepare('SELECT status,column_id AS columnId FROM collection_tasks WHERE id=?').bind(taskId).first<{ status: string; columnId: number | null }>();
      if (!existing) return bad('任务不存在。', 404);
      if (!['failed', 'cancelled', 'partial', 'retry_wait'].includes(existing.status)) return bad('任务当前状态不允许重试。', 409);
      const result = await env.DB.prepare(`UPDATE collection_tasks SET status='queued',progress='manual_retry',retry_after=NULL,next_run_at=?,last_error=NULL,
        cancel_requested=0,lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,active_run_id=NULL,updated_at=? WHERE id=? AND status IN ('failed','cancelled','partial','retry_wait')`).bind(nowIso(), nowIso(), taskId).run();
      if (result.meta.changes !== 1) return bad('任务状态已变化，请刷新后重试。', 409);
      // Only legacy tasks use the old Queue. Dynamic tasks remain durable queued
      // work for the GitHub collector and are never sent to that consumer.
      if (existing.columnId === null && env.COLLECTION_QUEUE) await env.COLLECTION_QUEUE.sendBatch([{ body: { taskId } }]);
      return response({ ok: true, taskId, dispatchMode: existing.columnId === null ? 'legacy-queue' : 'collector-poll' });
    }
    return undefined;
  } catch (e) {
    return failure(e);
  }
}

export async function handleCollectionAdminApi(request: Request, env: Env, path: string): Promise<Response | undefined> {
  const startedAt = nowIso();
  const tracker = createD1UsageTracker(env.DB);
  let status = 'completed';
  try {
    return await handleCollectionAdminApiInternal(request, { ...env, DB: tracker.db }, path);
  } catch (error) {
    status = 'failed';
    throw error;
  } finally {
    await recordResourceUsage(env, 'admin.collection-api', tracker.results, startedAt, status, { path, method: request.method, queryCalls: tracker.calls });
  }
}
