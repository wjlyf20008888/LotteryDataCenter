import type { Env } from './domain';

export type TaskType = 'listing' | 'article' | 'image' | 'publish' | 'cleanup' | 'draw_check' | 'history_backfill';
export type ExecutionMode = 'normal' | 'fixture';

export interface TaskSeed {
  key: string;
  type: TaskType;
  date: string;
  sourceId?: number;
  columnId?: number;
  rulesVersion?: number;
  issueEpoch?: number | null;
  articleId?: string;
  category?: string;
  payload?: unknown;
  status?: 'queued' | 'waiting';
  executionMode?: ExecutionMode;
  fixtureId?: string;
}

export interface ClaimedTask {
  id: number;
  key: string;
  type: TaskType;
  date: string;
  sourceId: number | null;
  columnId: number | null;
  rulesVersion: number | null;
  issueEpoch: number | null;
  articleId: string | null;
  category: string | null;
  payload: string;
  retryCount: number;
  retryAfter: string | null;
  resumeState: string | null;
  cancelRequested: number;
  leaseGeneration: number;
  token: string;
  executionMode: ExecutionMode;
  fixtureId: string | null;
}

const maxFailures = 5;
const taskTypes = "'listing','article','image','publish','cleanup','draw_check','history_backfill'";
const defaultLeaseSeconds = 120;
const dispatchDelayMs = 120_000;
const dispatchSize = 16;

function configuredMaxFailures(task: ClaimedTask): number {
  try {
    const value = JSON.parse(task.payload) as { maxRetries?: unknown };
    if (Number.isSafeInteger(value.maxRetries) && Number(value.maxRetries) >= 0 && Number(value.maxRetries) <= 10) return Number(value.maxRetries);
  } catch {
    // A malformed payload remains fail-closed at the platform default.
  }
  return maxFailures;
}

export const ownsTask = `EXISTS (SELECT 1 FROM collection_tasks WHERE id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?)`;
export const taskOwner = (task: ClaimedTask, now: string) => [task.id, task.token, now] as const;

export function enqueueTask(env: Env, seed: TaskSeed, now: string, parent?: ClaimedTask): D1PreparedStatement {
  const status = seed.status ?? 'queued';
  const executionMode = seed.executionMode ?? 'normal';
  if (executionMode !== 'normal' && executionMode !== 'fixture') throw new Error('Invalid execution mode');
  if (executionMode === 'fixture' && (!seed.fixtureId || !/^[a-z0-9][a-z0-9-]*$/.test(seed.fixtureId))) throw new Error('Fixture tasks require a valid fixtureId');
  if (executionMode === 'normal' && seed.fixtureId !== undefined) throw new Error('Normal tasks cannot carry a fixtureId');
  return env.DB.prepare(`
    INSERT INTO collection_tasks(task_key,task_type,archive_date,source_id,column_id,source_article_id,category_slug,rules_version,issue_epoch,payload_json,status,progress,next_run_at,created_at,updated_at,execution_mode,fixture_id)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
    WHERE ${parent ? ownsTask : '1'}
    ON CONFLICT(task_key) DO NOTHING
  `).bind(seed.key, seed.type, seed.date, seed.sourceId ?? null, seed.columnId ?? null, seed.articleId ?? null,
    seed.category ?? null, seed.rulesVersion ?? null, seed.issueEpoch ?? null, JSON.stringify(seed.payload ?? {}), status,
    status === 'waiting' ? 'waiting_images' : 'queued', status === 'waiting' ? null : now, now, now, executionMode, seed.fixtureId ?? null,
    ...(parent ? taskOwner(parent, now) : []));
}

export async function claimTask(env: Env, id: number, clock: Date, options: { allowDynamic?: boolean; executionMode?: ExecutionMode; leaseSeconds?: number } = {}): Promise<ClaimedTask | null> {
  const now = clock.toISOString();
  const legacyOnly = options.allowDynamic ? '' : ' AND column_id IS NULL';
  const executionMode = options.executionMode ?? 'normal';
  const configuredLeaseSeconds = Number(options.leaseSeconds ?? defaultLeaseSeconds);
  const claimLeaseMs = (Number.isSafeInteger(configuredLeaseSeconds) ? Math.min(900, Math.max(defaultLeaseSeconds, configuredLeaseSeconds)) : defaultLeaseSeconds) * 1000;
  return env.DB.prepare(`
    UPDATE collection_tasks SET status='running',progress='running',lease_token=?,lease_expires_at=?,
      locked_at=?,started_at=?,updated_at=?,lease_generation=lease_generation+1,retry_after=NULL
    WHERE id=? AND task_type IN (${taskTypes}) AND status='queued' AND cancel_requested=0${legacyOnly} AND execution_mode=?
      AND (source_id IS NULL OR EXISTS (SELECT 1 FROM sources WHERE sources.id=collection_tasks.source_id AND sources.license_status='approved'))
      AND (next_run_at IS NULL OR next_run_at<=?)
    RETURNING id, task_key AS key, task_type AS type, archive_date AS date, source_id AS sourceId,
      column_id AS columnId, rules_version AS rulesVersion, issue_epoch AS issueEpoch, source_article_id AS articleId, category_slug AS category,
      payload_json AS payload, retry_count AS retryCount, retry_after AS retryAfter, resume_state_json AS resumeState,
      cancel_requested AS cancelRequested, lease_generation AS leaseGeneration, lease_token AS token
  `).bind(crypto.randomUUID(), new Date(clock.getTime() + claimLeaseMs).toISOString(), now, now, now, id, executionMode, now)
    .first<ClaimedTask>();
}

export function finishTask(
  env: Env, task: ClaimedTask, now: string, progress = 'complete', expectedProgress: string | null = null,
): D1PreparedStatement {
  return env.DB.prepare(`
    UPDATE collection_tasks SET status='succeeded',progress=?,finished_at=?,updated_at=?,
      lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,locked_at=NULL,next_run_at=NULL,retry_after=NULL,
      resume_state_json=NULL,last_error=NULL,cancel_requested=0
    WHERE id=? AND lease_token=? AND status='running' AND lease_expires_at>? AND cancel_requested=0 AND (? IS NULL OR progress=?)
  `).bind(progress, now, now, ...taskOwner(task, now), expectedProgress, expectedProgress);
}

export async function failTask(env: Env, task: ClaimedTask, error: unknown, clock: Date): Promise<void> {
  const now = clock.toISOString();
  const terminal = task.retryCount + 1 >= configuredMaxFailures(task);
  const next = terminal ? null : new Date(clock.getTime() + 60_000 * 2 ** task.retryCount).toISOString();
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  await env.DB.prepare(`
    UPDATE collection_tasks SET status=?,progress=?,retry_count=retry_count+1,next_run_at=?,retry_after=?,last_error=?,
      updated_at=?,finished_at=?,lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,locked_at=NULL,active_run_id=NULL
      WHERE id=? AND lease_token=? AND status='running' AND lease_expires_at>?
  `).bind(terminal ? 'failed' : 'queued', terminal ? 'failed' : 'retry_wait', next, next, message,
    now, terminal ? now : null, ...taskOwner(task, now)).run();
}

/** Recover only GitHub-owned dynamic tasks. Legacy Queue recovery remains in dispatchDueTasks. */
export async function recoverExpiredDynamicTasks(env: Env, clock: Date, executionMode: ExecutionMode = 'normal'): Promise<void> {
  const now = clock.toISOString();
  const stale = await env.DB.prepare(`SELECT id,active_run_id AS activeRunId,retry_count AS retryCount,cancel_requested AS cancelRequested,payload_json AS payload
    FROM collection_tasks
    WHERE status='running' AND lease_expires_at<=? AND column_id IS NOT NULL AND execution_mode=? AND active_run_id IS NOT NULL`)
    .bind(now, executionMode).all<{ id: number; activeRunId: string; retryCount: number; cancelRequested: number; payload: string }>();
  if (stale.results?.length) {
    const statements: D1PreparedStatement[] = [];
    for (const row of stale.results) {
      let maxRetries = maxFailures;
      try {
        const payload = JSON.parse(row.payload) as { maxRetries?: unknown };
        if (Number.isSafeInteger(payload.maxRetries) && Number(payload.maxRetries) >= 0 && Number(payload.maxRetries) <= 10) maxRetries = Number(payload.maxRetries);
      } catch {
        // Keep the fail-closed default for malformed historical payloads.
      }
      const cancelled = row.cancelRequested === 1;
      const terminal = !cancelled && row.retryCount + 1 >= maxRetries;
      const next = cancelled || terminal ? null : new Date(clock.getTime() + 60_000 * 2 ** Math.min(row.retryCount, 4)).toISOString();
      const targetStatus = cancelled ? 'cancelled' : terminal ? 'failed' : 'queued';
      const targetProgress = cancelled ? 'cancelled' : terminal ? 'failed' : 'lease_expired_retry';
      const message = cancelled ? 'Task cancelled during stale-run recovery' : 'Task lease expired; stale Collector Run recovered';
      const recoveryToken = crypto.randomUUID();
      const recoveryLease = new Date(clock.getTime() + defaultLeaseSeconds * 1000).toISOString();

      // Temporarily rebind the expired task to a private recovery lease. This
      // lets the 0016 finalization trigger close the old Run atomically instead
      // of clearing the task first and leaving collector_runs stuck at running.
      statements.push(env.DB.prepare(`UPDATE collection_tasks SET lease_token=?,lease_expires_at=?,updated_at=?
        WHERE id=? AND status='running' AND lease_expires_at<=? AND active_run_id=?`)
        .bind(recoveryToken, recoveryLease, now, row.id, now, row.activeRunId));
      statements.push(env.DB.prepare(`UPDATE collector_runs SET status='failed',error=?,target_task_status=?,target_task_progress=?,target_next_run_at=?,target_retry_after=?,target_finished_at=?,target_last_error=?,target_retry_count_delta=?,updated_at=?
        WHERE run_id=? AND task_id=? AND status='running' AND EXISTS (
          SELECT 1 FROM collection_tasks WHERE id=? AND active_run_id=? AND lease_token=? AND status='running' AND lease_expires_at>?
        )`)
        .bind(message, targetStatus, targetProgress, next, next, cancelled || terminal ? now : null, message, cancelled ? 0 : 1, now,
          row.activeRunId, row.id, row.id, row.activeRunId, recoveryToken, now));
      // If the old Run disappeared between the read and the batch, release the
      // recovery lease with the same guarded state transition.
      statements.push(env.DB.prepare(`UPDATE collection_tasks SET status=?,progress=?,retry_count=retry_count+?,next_run_at=?,retry_after=?,last_error=?,updated_at=?,finished_at=?,lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,locked_at=NULL,active_run_id=NULL
        WHERE id=? AND status='running' AND lease_token=? AND active_run_id=?`)
        .bind(targetStatus, targetProgress, cancelled ? 0 : 1, next, next, message, now, cancelled || terminal ? now : null, row.id, recoveryToken, row.activeRunId));
    }
    await env.DB.batch(statements);
  }
  await env.DB.prepare(`
    UPDATE collection_tasks SET
      status=CASE WHEN cancel_requested=1 THEN 'cancelled' WHEN retry_count+1>=MIN(MAX(COALESCE(CAST(json_extract(payload_json,'$.maxRetries') AS INTEGER),?1),0),10) THEN 'failed' ELSE 'queued' END,
      progress=CASE WHEN cancel_requested=1 THEN 'cancelled' WHEN retry_count+1>=MIN(MAX(COALESCE(CAST(json_extract(payload_json,'$.maxRetries') AS INTEGER),?1),0),10) THEN 'failed' ELSE 'lease_expired_retry' END,
      next_run_at=CASE WHEN cancel_requested=1 OR retry_count+1>=MIN(MAX(COALESCE(CAST(json_extract(payload_json,'$.maxRetries') AS INTEGER),?1),0),10) THEN NULL
        ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?2, '+' || ((1 << MIN(retry_count,4)) * 60) || ' seconds') END,
      finished_at=CASE WHEN cancel_requested=1 OR retry_count+1>=MIN(MAX(COALESCE(CAST(json_extract(payload_json,'$.maxRetries') AS INTEGER),?1),0),10) THEN ?2 ELSE NULL END,
      retry_count=retry_count+CASE WHEN cancel_requested=1 THEN 0 ELSE 1 END,
      retry_after=CASE WHEN cancel_requested=1 OR retry_count+1>=MIN(MAX(COALESCE(CAST(json_extract(payload_json,'$.maxRetries') AS INTEGER),?1),0),10) THEN NULL
        ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?2, '+' || ((1 << MIN(retry_count,4)) * 60) || ' seconds') END,
      last_error=CASE WHEN cancel_requested=1 THEN 'Task cancelled' ELSE 'Task lease expired' END,
      updated_at=?2,lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,locked_at=NULL,active_run_id=NULL
    WHERE status='running' AND lease_expires_at<=?2 AND column_id IS NOT NULL AND execution_mode=?3
  `).bind(maxFailures, now, executionMode).run();
}

/**
 * Close a dynamic Collector Run when the GitHub runner has ended without
 * submitting a terminal Result. The 0016 trigger remains the single owner of
 * the task projection; a temporary recovery lease satisfies its guard and
 * prevents a late callback from writing into the task.
 */
export async function finalizeCollectorRunAfterRunnerStatus(
  env: Env,
  taskIds: number[],
  runnerStatus: string,
  clock: Date,
  executionMode: ExecutionMode = 'normal',
  runnerError?: string,
): Promise<void> {
  const now = clock.toISOString();
  for (const taskId of [...new Set(taskIds)]) {
    const task = await env.DB.prepare(`SELECT id,active_run_id AS activeRunId,retry_count AS retryCount,cancel_requested AS cancelRequested,
        payload_json AS payload,status
      FROM collection_tasks WHERE id=? AND column_id IS NOT NULL AND execution_mode=? AND status='running'`)
      .bind(taskId, executionMode).first<{ id: number; activeRunId: string; retryCount: number; cancelRequested: number; payload: string; status: string }>();
    if (!task) continue;

    let configuredRetries = maxFailures;
    try {
      const payload = JSON.parse(task.payload) as { maxRetries?: unknown };
      if (Number.isSafeInteger(payload.maxRetries) && Number(payload.maxRetries) >= 0 && Number(payload.maxRetries) <= 10) configuredRetries = Number(payload.maxRetries);
    } catch {
      // Keep the fail-closed platform default for malformed payloads.
    }
    const cancelled = task.cancelRequested === 1 || runnerStatus === 'cancelled';
    const partial = runnerStatus === 'partial';
    const terminal = !cancelled && !partial && task.retryCount + 1 >= configuredRetries;
    const retryable = !cancelled && !terminal;
    const next = cancelled || terminal ? null : new Date(clock.getTime() + (partial ? 60_000 : 60_000 * 2 ** Math.min(task.retryCount, 4))).toISOString();
    const targetStatus = cancelled ? 'cancelled' : partial || retryable ? 'queued' : 'failed';
    const targetProgress = cancelled ? 'cancelled' : partial ? 'partial' : retryable ? 'retry_wait' : 'failed';
    const message = cancelled
      ? 'Collector runner cancelled before Result submission'
      : partial
        ? 'Collector runner reported partial without a terminal Result'
        : runnerStatus === 'completed'
          ? 'Collector runner completed without a terminal Result'
          : runnerError || `Collector runner reported ${runnerStatus}`;
    if (!task.activeRunId) {
      // A runner can terminate after claiming a task but before its first
      // progress heartbeat creates collector_runs. There is no finalization
      // trigger to project in that case, so close the task with the same
      // guarded state transition used by the trigger.
      await env.DB.prepare(`UPDATE collection_tasks SET status=?,progress=?,retry_count=retry_count+?,next_run_at=?,retry_after=?,last_error=?,finished_at=?,cancel_requested=CASE WHEN ?=1 THEN 1 ELSE cancel_requested END,
          lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,locked_at=NULL,active_run_id=NULL,updated_at=?
        WHERE id=? AND status='running' AND active_run_id IS NULL AND execution_mode=?`)
        .bind(targetStatus, targetProgress, cancelled || partial ? 0 : 1, next, next, message, cancelled || terminal ? now : null, cancelled ? 1 : 0, now, task.id, executionMode)
        .run();
      continue;
    }
    const recoveryToken = crypto.randomUUID();
    const recoveryLease = new Date(clock.getTime() + defaultLeaseSeconds * 1000).toISOString();

    await env.DB.batch([
      env.DB.prepare(`UPDATE collection_tasks SET lease_token=?,lease_expires_at=?,updated_at=?
        WHERE id=? AND status='running' AND active_run_id=? AND execution_mode=?`)
        .bind(recoveryToken, recoveryLease, now, task.id, task.activeRunId, executionMode),
      env.DB.prepare(`UPDATE collector_runs SET status='failed',error=?,target_task_status=?,target_task_progress=?,target_next_run_at=?,
          target_retry_after=?,target_finished_at=?,target_last_error=?,target_retry_count_delta=?,updated_at=?
        WHERE run_id=? AND task_id=? AND status='running' AND EXISTS (
          SELECT 1 FROM collection_tasks WHERE id=? AND active_run_id=? AND lease_token=? AND status='running' AND lease_expires_at>?
        )`)
        .bind(message, targetStatus, targetProgress, next, next, cancelled || terminal ? now : null, message, cancelled || partial ? 0 : 1, now,
          task.activeRunId, task.id, task.id, task.activeRunId, recoveryToken, now),
      // If another request finalized the Run between the read and this batch,
      // release only the temporary lease. A successful trigger projection has
      // already cleared it.
      env.DB.prepare(`UPDATE collection_tasks SET lease_token=NULL,lease_expires_at=NULL,active_run_id=NULL,updated_at=?
        WHERE id=? AND status='running' AND lease_token=? AND active_run_id=?`).bind(now, task.id, recoveryToken, task.activeRunId),
    ]);
  }
}

export async function dispatchDueTasks(env: Env, clock: Date): Promise<void> {
  const queue = env.COLLECTION_QUEUE;
  if (!queue) throw new Error('Collection queue binding is required');
  const now = clock.toISOString();
  const [, dispatched] = await env.DB.batch<{ id: number }>([
    env.DB.prepare(`
      UPDATE collection_tasks SET status=CASE WHEN retry_count+1>=?1 THEN 'failed' ELSE 'queued' END,
        progress=CASE WHEN retry_count+1>=?1 THEN 'failed' ELSE 'lease_expired_retry' END,
        next_run_at=CASE WHEN retry_count+1>=?1 THEN NULL
          ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?2, '+' || ((1 << MIN(retry_count,4)) * 60) || ' seconds') END,
        finished_at=CASE WHEN retry_count+1>=?1 THEN ?2 ELSE NULL END,
        retry_count=retry_count+1,retry_after=CASE WHEN retry_count+1>=?1 THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?2, '+' || ((1 << MIN(retry_count,4)) * 60) || ' seconds') END,
        last_error='Task lease expired',updated_at=?2,
        lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,locked_at=NULL,active_run_id=NULL
      WHERE id IN (SELECT id FROM collection_tasks WHERE status='running' AND lease_expires_at<=?2
        AND task_type IN (${taskTypes}) AND column_id IS NULL AND execution_mode='normal' ORDER BY lease_expires_at,id LIMIT ?3)
    `).bind(maxFailures, now, dispatchSize),
    env.DB.prepare(`
      UPDATE collection_tasks SET dispatch_after=?
      WHERE id IN (SELECT id FROM collection_tasks WHERE status='queued' AND task_type IN (${taskTypes}) AND column_id IS NULL AND execution_mode='normal'
        AND (next_run_at IS NULL OR next_run_at<=?) AND (dispatch_after IS NULL OR dispatch_after<=?)
        ORDER BY id LIMIT ?) RETURNING id
    `).bind(new Date(clock.getTime() + dispatchDelayMs).toISOString(), now, now, dispatchSize),
  ]);
  if (dispatched.results.length) {
    await queue.sendBatch(dispatched.results.map(({ id }) => ({ body: { taskId: id } })));
  }
}
