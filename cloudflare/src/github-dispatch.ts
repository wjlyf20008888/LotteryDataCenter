import type { Env } from './domain';
import { isControlEffective } from './collection-control';
import {
  GitHubApiError,
  getGitHubAppConfig,
  getGitHubInstallationToken,
  invalidateGitHubInstallationToken,
  networkError,
  responseError,
  type GitHubApiErrorCategory,
  type GitHubAppConfig,
} from './github-app';

const githubUserAgent = 'LotteryDataCenter-Preview';

interface DispatchTaskRow { id: number; }
interface DispatchRow {
  dispatchKey: string;
  status: string;
  runnerStatus: string;
  dispatchState: string;
  nextAttemptAt: string | null;
  acceptedAt: string | null;
  runnerStartedAt: string | null;
  lastHeartbeatAt: string | null;
  taskIdsJson: string;
  createdAt: string;
}
export interface CollectorDispatchResult {
  status: 'disabled' | 'no_tasks' | 'accepted' | 'duplicate' | 'failed';
  dispatchKey?: string;
  taskIds?: number[];
  error?: string;
}

function seconds(env: Env, name: 'COLLECTOR_DISPATCH_START_TIMEOUT_SECONDS' | 'COLLECTOR_DISPATCH_STALE_SECONDS', fallback: number, minimum: number, maximum: number): number {
  const value = Number(env[name] ?? fallback);
  return Number.isSafeInteger(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback;
}

export function dispatchStartupSeconds(env: Env): number {
  return seconds(env, 'COLLECTOR_DISPATCH_START_TIMEOUT_SECONDS', 600, 300, 7200);
}

export function dispatchStaleSeconds(env: Env): number {
  return seconds(env, 'COLLECTOR_DISPATCH_STALE_SECONDS', 1800, 900, 86400);
}

function dispatchConfig(env: Env): GitHubAppConfig | null {
  return getGitHubAppConfig(env);
}

function errorCategory(error: unknown): GitHubApiErrorCategory {
  return error instanceof GitHubApiError ? error.category : 'network';
}

function retryDelaySeconds(error: unknown, env: Env): number {
  if (error instanceof GitHubApiError && error.retryAfterSeconds !== undefined) {
    return Math.max(1, error.retryAfterSeconds);
  }
  if (errorCategory(error) === 'network') return dispatchStartupSeconds(env);
  if (errorCategory(error) === 'server') return 60;
  return 300;
}

function safeFailureMessage(error: unknown): string {
  if (error instanceof GitHubApiError) {
    const diagnostic = error.diagnostic();
    const parts = [`GitHub API ${error.category}`];
    if (diagnostic?.stage) parts.push(`stage=${diagnostic.stage}`);
    if (diagnostic?.code) parts.push(`code=${diagnostic.code}`);
    if (diagnostic?.httpStatus) parts.push(`status=${diagnostic.httpStatus}`);
    if (diagnostic?.githubRequestId) parts.push(`request_id=${diagnostic.githubRequestId}`);
    return parts.join(' ');
  }
  return `GitHub API ${errorCategory(error)}`;
}

function errorHttpStatus(error: unknown): number | null {
  return error instanceof GitHubApiError && error.status !== undefined ? error.status : null;
}

async function callWorkflowDispatch(config: GitHubAppConfig, token: string, taskIds: number[], dispatchKey: string, fetchImpl: typeof fetch): Promise<Response> {
  const endpoint = `${config.apiUrl}/repos/${config.owner}/${config.repo}/actions/workflows/${encodeURIComponent(config.workflow)}/dispatches`;
  const startedAt = Date.now();
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28', 'user-agent': githubUserAgent },
      body: JSON.stringify({ ref: config.ref, inputs: { dispatchKey, maxTasks: String(taskIds.length) } }),
    });
    if (!response.ok) throw await responseError(response, 'GitHub workflow dispatch', 'workflow_dispatch', startedAt);
    return response;
  } catch (error) {
    if (error instanceof GitHubApiError) throw error;
    throw networkError('dispatch_workflow', 'workflow_dispatch', error, startedAt);
  }
}

function parseTaskIds(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is number => Number.isSafeInteger(id) && id > 0) : [];
  } catch {
    return [];
  }
}

function sameTaskIds(left: number[], right: number[]): boolean {
  return JSON.stringify([...new Set(left)].sort((a, b) => a - b)) === JSON.stringify([...new Set(right)].sort((a, b) => a - b));
}

function attemptNumber(dispatchKey: string): number {
  const match = dispatchKey.match(/:attempt-(\d+)$/);
  return match ? Number(match[1]) : 1;
}

async function syncDispatchTaskLinks(env: Pick<Env, 'DB'>, dispatchKey: string, taskIds: readonly number[], createdAt: string): Promise<void> {
  const uniqueTaskIds = [...new Set(taskIds.filter((taskId) => Number.isSafeInteger(taskId) && taskId > 0))];
  if (!uniqueTaskIds.length) return;
  // The JSON array remains the audit/source payload. This normalized side
  // table is the indexed read path for queue/detail/delete operations.
  await env.DB.batch(uniqueTaskIds.map((taskId) => env.DB.prepare('INSERT OR IGNORE INTO dispatch_task_links(dispatch_key,task_id,created_at) VALUES(?,?,?)').bind(dispatchKey, taskId, createdAt)));
}

async function dispatchHistory(env: Env, baseKey: string, taskIds: number[]): Promise<DispatchRow[]> {
  // Avoid a bound LIKE pattern here. D1/SQLite can reject sufficiently complex
  // LIKE/GLOB patterns even though the dispatch key itself is short; dispatch
  // history is an internal key lookup and does not need wildcard matching.
  const rows = await env.DB.prepare(`SELECT dispatch_key AS dispatchKey,status,runner_status AS runnerStatus,dispatch_state AS dispatchState,
      next_attempt_at AS nextAttemptAt,accepted_at AS acceptedAt,runner_started_at AS runnerStartedAt,
      last_heartbeat_at AS lastHeartbeatAt,task_ids_json AS taskIdsJson,created_at AS createdAt
    FROM collector_dispatches
    WHERE dispatch_key=?
       OR (substr(dispatch_key,1,?)=? AND substr(dispatch_key,?)=':attempt-')
    ORDER BY updated_at DESC`)
    .bind(baseKey, baseKey.length, baseKey, baseKey.length + 1).all<DispatchRow>();
  return (rows.results ?? []).filter((row) => sameTaskIds(parseTaskIds(row.taskIdsJson), taskIds));
}

async function markDispatchTimedOut(env: Env, row: DispatchRow, now: string, reason: string): Promise<void> {
  await env.DB.prepare(`UPDATE collector_dispatches SET status='failed',runner_status='timed_out',dispatch_state='timeout',next_attempt_at=?,last_error=?,last_error_code='dispatch_timeout',updated_at=?
    WHERE dispatch_key=? AND status IN ('requested','accepted') AND runner_status=?`).bind(now, reason, now, row.dispatchKey, row.runnerStatus).run();
}

/**
 * Recover dispatches without assuming GitHub offers exactly-once workflow
 * execution. A long startup window avoids duplicating a queued Actions run;
 * task leases and idempotency keys make the eventual compensation safe.
 */
export async function recoverCollectorDispatches(env: Env, clock = new Date()): Promise<void> {
  const now = clock.toISOString();
  const startupCutoff = new Date(clock.getTime() - dispatchStartupSeconds(env) * 1000).toISOString();
  const staleCutoff = new Date(clock.getTime() - dispatchStaleSeconds(env) * 1000).toISOString();
  const rows = await env.DB.prepare(`SELECT dispatch_key AS dispatchKey,status,runner_status AS runnerStatus,dispatch_state AS dispatchState,
      next_attempt_at AS nextAttemptAt,accepted_at AS acceptedAt,runner_started_at AS runnerStartedAt,
      last_heartbeat_at AS lastHeartbeatAt,task_ids_json AS taskIdsJson,created_at AS createdAt
    FROM collector_dispatches WHERE status IN ('requested','accepted')`).all<DispatchRow>();

  for (const row of rows.results ?? []) {
    if (row.runnerStatus === 'started') {
      const heartbeat = row.lastHeartbeatAt ?? row.runnerStartedAt ?? row.acceptedAt ?? row.createdAt;
      if (heartbeat > staleCutoff) continue;
      const taskIds = parseTaskIds(row.taskIdsJson);
      if (taskIds.length) {
        const active = await env.DB.prepare(`SELECT COUNT(*) AS count FROM collection_tasks
          WHERE id IN (${taskIds.map(() => '?').join(',')}) AND status='running' AND lease_expires_at>?`).bind(...taskIds, now).first<number>('count');
        if (Number(active ?? 0) > 0) {
          await env.DB.prepare(`UPDATE collector_dispatches SET next_attempt_at=?,last_error=?,last_error_code='runner_heartbeat_late',updated_at=?
            WHERE dispatch_key=? AND status IN ('requested','accepted') AND runner_status='started'`)
            .bind(new Date(clock.getTime() + dispatchStaleSeconds(env) * 1000).toISOString(), 'Runner heartbeat late; active task lease observed', now, row.dispatchKey).run();
          continue;
        }
      }
      await markDispatchTimedOut(env, row, now, 'Runner heartbeat timed out; dispatch is eligible for compensation');
      continue;
    }

    const acceptedAt = row.acceptedAt ?? row.createdAt;
    const dueAt = row.nextAttemptAt ?? new Date(Date.parse(acceptedAt) + dispatchStartupSeconds(env) * 1000).toISOString();
    if (dueAt <= now || acceptedAt <= startupCutoff) {
      await markDispatchTimedOut(env, row, now, 'Runner did not start within the dispatch startup window');
    }
  }
}

export async function dispatchDueCollectorBatch(env: Env, clock = new Date(), fetchImpl: typeof fetch = fetch, onlyTaskId?: number, taskKeyPrefix?: string, eligibleTaskIds?: readonly number[]): Promise<CollectorDispatchResult> {
  if (!(await isControlEffective(env, 'github_dispatch'))) return { status: 'disabled', error: 'github_actions_dispatch_disabled' };
  const config = dispatchConfig(env);
  if (!config) return { status: 'disabled' };
  await recoverCollectorDispatches(env, clock);
  const now = clock.toISOString();
  const filters = [
    't.column_id IS NOT NULL',
    "t.status='queued'",
    't.cancel_requested=0',
    's.is_enabled=1',
    'c.is_enabled=1',
    "s.license_status='approved'",
    '(t.next_run_at IS NULL OR t.next_run_at<=?)',
    '(t.dispatch_after IS NULL OR t.dispatch_after<=?)',
  ];
  const taskBinds: unknown[] = [now, now];
  if (onlyTaskId !== undefined) {
    filters.push('t.id=?');
    taskBinds.push(onlyTaskId);
  }
  if (taskKeyPrefix !== undefined) {
    filters.push("(t.task_key LIKE ? OR json_extract(t.payload_json,'$.scheduleWindowKey') LIKE ?)");
    taskBinds.push(`${taskKeyPrefix}%`, `${taskKeyPrefix}%`);
  }
  const selectedTaskIds = eligibleTaskIds === undefined
    ? undefined
    : [...new Set(eligibleTaskIds)].filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 100);
  if (selectedTaskIds !== undefined) {
    if (!selectedTaskIds.length) return { status: 'no_tasks' };
    filters.push(`t.id IN (${selectedTaskIds.map(() => '?').join(',')})`);
    taskBinds.push(...selectedTaskIds);
  }
  const rows = await env.DB.prepare(`SELECT t.id FROM collection_tasks t
    JOIN sources s ON s.id=t.source_id JOIN source_columns c ON c.id=t.column_id
    WHERE ${filters.join(' AND ')} ORDER BY t.id LIMIT 8`).bind(...taskBinds).all<DispatchTaskRow>();
  const taskIds = (rows.results ?? []).map((row) => row.id);
  if (!taskIds.length) return { status: 'no_tasks' };
  const baseDispatchKey = `collector:${taskIds.join('-')}`;
  const history = await dispatchHistory(env, baseDispatchKey, taskIds);
  const active = history.find((row) => ['requested', 'accepted'].includes(row.status));
  if (active) {
    if (active.runnerStatus !== 'completed') return { status: 'duplicate', dispatchKey: active.dispatchKey, taskIds };
    const completedQueued = await env.DB.prepare(`SELECT COUNT(*) AS count FROM collection_tasks
      WHERE id IN (${taskIds.map(() => '?').join(',')}) AND status='queued'`).bind(...taskIds).first<number>('count');
    if (Number(completedQueued ?? 0) === 0) return { status: 'duplicate', dispatchKey: active.dispatchKey, taskIds };
  }
  const backoff = history.find((row) => row.status === 'failed' && row.nextAttemptAt && row.nextAttemptAt > now);
  if (backoff) return { status: 'failed', dispatchKey: backoff.dispatchKey, taskIds, error: 'retry_backoff' };
  const nextAttempt = history.length ? Math.max(...history.map((row) => attemptNumber(row.dispatchKey))) + 1 : 0;
  const dispatchKey = nextAttempt === 0 ? baseDispatchKey : `${baseDispatchKey}:attempt-${nextAttempt}`;

  const requestLeaseUntil = new Date(clock.getTime() + dispatchStartupSeconds(env) * 1000).toISOString();
  const created = await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at,dispatch_state,dispatch_requested_at,dispatching_at)
    VALUES(?,'requested',?,0,?,?,?,'dispatching',?,?) ON CONFLICT(dispatch_key) DO NOTHING`).bind(dispatchKey, JSON.stringify(taskIds), requestLeaseUntil, now, now, now, now).run();
  await syncDispatchTaskLinks(env, dispatchKey, taskIds, now);
  if (!created.meta.changes) {
    const takeover = await env.DB.prepare(`UPDATE collector_dispatches SET status='requested',runner_status='not_started',runner_id=NULL,external_run_id=NULL,
        runner_started_at=NULL,last_heartbeat_at=NULL,accepted_at=NULL,next_attempt_at=?,attempt_count=attempt_count+1,last_error=NULL,last_error_code=NULL,
        dispatch_state='dispatching',dispatch_requested_at=?,dispatching_at=?,github_accepted_at=NULL,actions_queued_at=NULL,collector_claimed_at=NULL,collector_completed_at=NULL,github_run_url=NULL,github_status=NULL,github_conclusion=NULL,last_http_status=NULL,updated_at=?
      WHERE dispatch_key=? AND status IN ('requested','failed') AND (next_attempt_at IS NULL OR next_attempt_at<=?)`)
      .bind(requestLeaseUntil, now, now, now, dispatchKey, now).run();
    if (!takeover.meta.changes) {
      const raced = await env.DB.prepare('SELECT status,next_attempt_at AS nextAttemptAt FROM collector_dispatches WHERE dispatch_key=?').bind(dispatchKey).first<{ status: string; nextAttemptAt: string | null }>();
      return { status: raced?.status === 'failed' ? 'failed' : 'duplicate', dispatchKey, taskIds, error: raced?.status === 'failed' ? 'retry_backoff' : 'dispatch_in_flight' };
    }
  }

  let token: string;
  try {
    token = await getGitHubInstallationToken(env, fetchImpl, clock.getTime());
  } catch (error) {
    const retryAt = new Date(clock.getTime() + retryDelaySeconds(error, env) * 1000).toISOString();
    await env.DB.prepare(`UPDATE collector_dispatches SET status='failed',runner_status='not_started',dispatch_state='failed',next_attempt_at=?,last_error=?,last_error_code=?,last_http_status=?,updated_at=? WHERE dispatch_key=? AND status='requested'`)
      .bind(retryAt, safeFailureMessage(error), errorCategory(error), errorHttpStatus(error), now, dispatchKey).run();
    return { status: 'failed', dispatchKey, taskIds, error: `github_${errorCategory(error)}` };
  }

  let workflowError: unknown = null;
  try {
    await callWorkflowDispatch(config, token, taskIds, dispatchKey, fetchImpl);
  } catch (error) {
    workflowError = error;
    // A 401 means the cached installation token may have been revoked. Refresh
    // once; network and other API errors are never retried in the same request.
    if (error instanceof GitHubApiError && error.category === 'unauthorized') {
      try {
        invalidateGitHubInstallationToken();
        token = await getGitHubInstallationToken(env, fetchImpl, clock.getTime());
        await callWorkflowDispatch(config, token, taskIds, dispatchKey, fetchImpl);
        workflowError = null;
      } catch (refreshError) {
        workflowError = refreshError;
      }
    }
  }
  if (workflowError) {
    const error = workflowError;
    if (errorCategory(error) === 'network') {
      const retryAt = new Date(clock.getTime() + dispatchStartupSeconds(env) * 1000).toISOString();
      await env.DB.prepare(`UPDATE collector_dispatches SET status='requested',runner_status='not_started',dispatch_state='dispatching',next_attempt_at=?,last_error=?,last_error_code='github_network_outcome_unknown',last_http_status=NULL,updated_at=? WHERE dispatch_key=? AND status='requested'`)
        .bind(retryAt, 'GitHub API network outcome unknown', now, dispatchKey).run();
      return { status: 'failed', dispatchKey, taskIds, error: 'github_network_outcome_unknown' };
    }
    const retryAt = new Date(clock.getTime() + retryDelaySeconds(error, env) * 1000).toISOString();
    await env.DB.prepare(`UPDATE collector_dispatches SET status='failed',runner_status='not_started',dispatch_state='failed',attempt_count=attempt_count+1,next_attempt_at=?,last_error=?,last_error_code=?,last_http_status=?,updated_at=? WHERE dispatch_key=?`)
      .bind(retryAt, safeFailureMessage(error), errorCategory(error), errorHttpStatus(error), now, dispatchKey).run();
    return { status: 'failed', dispatchKey, taskIds, error: `github_${errorCategory(error)}` };
  }

  const startupDeadline = new Date(clock.getTime() + dispatchStartupSeconds(env) * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare(`UPDATE collector_dispatches SET status='accepted',runner_status='not_started',dispatch_state='accepted',attempt_count=attempt_count+1,
      accepted_at=?,github_accepted_at=?,next_attempt_at=?,last_error=NULL,last_error_code=NULL,last_http_status=204,updated_at=? WHERE dispatch_key=?`).bind(now, now, startupDeadline, now, dispatchKey),
    env.DB.prepare(`UPDATE collection_tasks SET dispatch_after=?,updated_at=? WHERE id IN (${taskIds.map(() => '?').join(',')}) AND status='queued'`)
      .bind(new Date(clock.getTime() + 120_000).toISOString(), now, ...taskIds),
  ]);
  return { status: 'accepted', dispatchKey, taskIds };
}

export async function dispatchCollectorTask(env: Env, taskId: number, clock = new Date(), fetchImpl: typeof fetch = fetch): Promise<CollectorDispatchResult> {
  if (!Number.isSafeInteger(taskId) || taskId < 1) return { status: 'no_tasks' };
  if (!dispatchConfig(env)) return recordDisabledCollectorTaskDispatch(env, taskId, clock);
  return dispatchDueCollectorBatch(env, clock, fetchImpl, taskId);
}

async function recordDisabledCollectorTaskDispatch(env: Env, taskId: number, clock: Date): Promise<CollectorDispatchResult> {
  const now = clock.toISOString();
  const task = await env.DB.prepare(`SELECT t.id FROM collection_tasks t
    JOIN sources s ON s.id=t.source_id JOIN source_columns c ON c.id=t.column_id
    WHERE t.id=? AND t.column_id IS NOT NULL AND t.status='queued' AND t.cancel_requested=0
      AND s.is_enabled=1 AND c.is_enabled=1 AND s.license_status='approved'
      AND (t.next_run_at IS NULL OR t.next_run_at<=?)`).bind(taskId, now).first<DispatchTaskRow>();
  if (!task) return { status: 'no_tasks' };
  const dispatchKey = `collector:${taskId}`;
  const existing = await env.DB.prepare(`SELECT status,runner_status AS runnerStatus,dispatch_state AS dispatchState
    FROM collector_dispatches WHERE dispatch_key=?`).bind(dispatchKey).first<{ status: string; runnerStatus: string; dispatchState: string }>();
  if (existing && ['requested', 'accepted'].includes(existing.status)) return { status: 'duplicate', dispatchKey, taskIds: [taskId], error: 'dispatch_in_flight' };
  if (existing?.dispatchState === 'succeeded') return { status: 'duplicate', dispatchKey, taskIds: [taskId], error: 'dispatch_completed' };
  await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at,
      dispatch_state,dispatch_requested_at,last_error,last_error_code)
    VALUES(?,'failed',?,0,?,?,?,'disabled',?,'GitHub Actions dispatch gate disabled','github_actions_dispatch_disabled')
    ON CONFLICT(dispatch_key) DO UPDATE SET status='failed',runner_status='not_started',runner_id=NULL,external_run_id=NULL,
      dispatch_state='disabled',dispatch_requested_at=?,next_attempt_at=?,last_error='GitHub Actions dispatch gate disabled',
      last_error_code='github_actions_dispatch_disabled',last_http_status=NULL,updated_at=?
      WHERE collector_dispatches.status='failed'`)
    .bind(dispatchKey, JSON.stringify([taskId]), now, now, now, now, now, now, now).run();
  await syncDispatchTaskLinks(env, dispatchKey, [taskId], now);
  return { status: 'disabled', dispatchKey, taskIds: [taskId], error: 'github_actions_dispatch_disabled' };
}
