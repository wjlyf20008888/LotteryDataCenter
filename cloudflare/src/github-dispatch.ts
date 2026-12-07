import type { Env } from './domain';
import {
  GitHubApiError,
  getGitHubAppConfig,
  getGitHubInstallationToken,
  invalidateGitHubInstallationToken,
  type GitHubApiErrorCategory,
  type GitHubAppConfig,
} from './github-app';

interface DispatchTaskRow { id: number; }
interface DispatchRow {
  dispatchKey: string;
  status: string;
  runnerStatus: string;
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
  return `GitHub API ${errorCategory(error)}`;
}

async function callWorkflowDispatch(config: GitHubAppConfig, token: string, taskIds: number[], fetchImpl: typeof fetch): Promise<Response> {
  const endpoint = `${config.apiUrl}/repos/${config.owner}/${config.repo}/actions/workflows/${encodeURIComponent(config.workflow)}/dispatches`;
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      body: JSON.stringify({ ref: config.ref, inputs: { dispatchKey: `collector:${taskIds.join('-')}`, maxTasks: String(taskIds.length) } }),
    });
    if (!response.ok) {
      const category = response.status === 401 ? 'unauthorized'
        : response.status === 403 ? 'forbidden'
          : response.status === 404 ? 'not_found'
            : response.status === 429 ? 'rate_limited'
              : response.status >= 500 && response.status <= 599 ? 'server' : 'bad_request';
      const retryAfterHeader = response.headers.get('retry-after');
      const retryAfter = retryAfterHeader?.trim() ? Number(retryAfterHeader) : Number.NaN;
      throw new GitHubApiError(category, 'GitHub workflow dispatch failed', response.status,
        Number.isFinite(retryAfter) && retryAfter >= 0 ? Math.min(3600, Math.ceil(retryAfter)) : undefined);
    }
    return response;
  } catch (error) {
    if (error instanceof GitHubApiError) throw error;
    throw new GitHubApiError('network', 'GitHub workflow dispatch request failed');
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

async function markDispatchTimedOut(env: Env, row: DispatchRow, now: string, reason: string): Promise<void> {
  await env.DB.prepare(`UPDATE collector_dispatches SET status='failed',runner_status='timed_out',next_attempt_at=?,last_error=?,updated_at=?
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
  const rows = await env.DB.prepare(`SELECT dispatch_key AS dispatchKey,status,runner_status AS runnerStatus,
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
          await env.DB.prepare(`UPDATE collector_dispatches SET next_attempt_at=?,last_error=?,updated_at=?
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

export async function dispatchDueCollectorBatch(env: Env, clock = new Date(), fetchImpl: typeof fetch = fetch, onlyTaskId?: number): Promise<CollectorDispatchResult> {
  const config = dispatchConfig(env);
  if (!config) return { status: 'disabled' };
  await recoverCollectorDispatches(env, clock);
  const now = clock.toISOString();
  const taskFilter = onlyTaskId === undefined ? '' : ' AND t.id=?';
  const rows = await env.DB.prepare(`SELECT t.id FROM collection_tasks t
    JOIN sources s ON s.id=t.source_id JOIN source_columns c ON c.id=t.column_id
    WHERE t.column_id IS NOT NULL AND t.status='queued' AND t.cancel_requested=0 AND s.is_enabled=1 AND c.is_enabled=1 AND s.license_status='approved'
      AND (t.next_run_at IS NULL OR t.next_run_at<=?) AND (t.dispatch_after IS NULL OR t.dispatch_after<=?)
      ${taskFilter} ORDER BY t.id LIMIT 8`).bind(...(onlyTaskId === undefined ? [now, now] : [now, now, onlyTaskId])).all<DispatchTaskRow>();
  const taskIds = (rows.results ?? []).map((row) => row.id);
  if (!taskIds.length) return { status: 'no_tasks' };
  const dispatchKey = `collector:${taskIds.join('-')}`;
  const existing = await env.DB.prepare(`SELECT dispatch_key AS dispatchKey,status,runner_status AS runnerStatus,
      next_attempt_at AS nextAttemptAt,accepted_at AS acceptedAt,runner_started_at AS runnerStartedAt,
      last_heartbeat_at AS lastHeartbeatAt,task_ids_json AS taskIdsJson,created_at AS createdAt
    FROM collector_dispatches WHERE dispatch_key=?`).bind(dispatchKey).first<DispatchRow>();
  if (existing?.status === 'accepted') {
    if (existing.runnerStatus !== 'completed') return { status: 'duplicate', dispatchKey, taskIds };
    const completedQueued = await env.DB.prepare(`SELECT COUNT(*) AS count FROM collection_tasks
      WHERE id IN (${taskIds.map(() => '?').join(',')}) AND status='queued'`).bind(...taskIds).first<number>('count');
    if (Number(completedQueued ?? 0) === 0) return { status: 'duplicate', dispatchKey, taskIds };
    await env.DB.prepare(`UPDATE collector_dispatches SET status='failed',runner_status='failed',next_attempt_at=?,last_error=?,updated_at=?
      WHERE dispatch_key=? AND status='accepted' AND runner_status='completed'`).bind(now, 'Runner completed with queued tasks remaining', now, dispatchKey).run();
  }
  if (existing?.status === 'requested' && existing.nextAttemptAt && existing.nextAttemptAt > now) {
    return { status: 'duplicate', dispatchKey, taskIds, error: 'dispatch_in_flight' };
  }
  if (existing?.status === 'failed' && existing.nextAttemptAt && existing.nextAttemptAt > now) {
    return { status: 'failed', dispatchKey, taskIds, error: 'retry_backoff' };
  }

  const requestLeaseUntil = new Date(clock.getTime() + dispatchStartupSeconds(env) * 1000).toISOString();
  const created = await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,created_at,updated_at)
    VALUES(?,'requested',?,0,?,?,?) ON CONFLICT(dispatch_key) DO NOTHING`).bind(dispatchKey, JSON.stringify(taskIds), requestLeaseUntil, now, now).run();
  if (!created.meta.changes) {
    const takeover = await env.DB.prepare(`UPDATE collector_dispatches SET status='requested',runner_status='not_started',runner_id=NULL,external_run_id=NULL,
        runner_started_at=NULL,last_heartbeat_at=NULL,accepted_at=NULL,next_attempt_at=?,attempt_count=attempt_count+1,last_error=NULL,updated_at=?
      WHERE dispatch_key=? AND status IN ('requested','failed') AND (next_attempt_at IS NULL OR next_attempt_at<=?)`)
      .bind(requestLeaseUntil, now, dispatchKey, now).run();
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
    await env.DB.prepare(`UPDATE collector_dispatches SET status='failed',runner_status='not_started',next_attempt_at=?,last_error=?,updated_at=? WHERE dispatch_key=? AND status='requested'`)
      .bind(retryAt, safeFailureMessage(error), now, dispatchKey).run();
    return { status: 'failed', dispatchKey, taskIds, error: `github_${errorCategory(error)}` };
  }

  let workflowError: unknown = null;
  try {
    await callWorkflowDispatch(config, token, taskIds, fetchImpl);
  } catch (error) {
    workflowError = error;
    // A 401 means the cached installation token may have been revoked. Refresh
    // once; network and other API errors are never retried in the same request.
    if (error instanceof GitHubApiError && error.category === 'unauthorized') {
      try {
        invalidateGitHubInstallationToken();
        token = await getGitHubInstallationToken(env, fetchImpl, clock.getTime());
        await callWorkflowDispatch(config, token, taskIds, fetchImpl);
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
      await env.DB.prepare(`UPDATE collector_dispatches SET status='requested',runner_status='not_started',next_attempt_at=?,last_error=?,updated_at=? WHERE dispatch_key=? AND status='requested'`)
        .bind(retryAt, 'GitHub API network outcome unknown', now, dispatchKey).run();
      return { status: 'failed', dispatchKey, taskIds, error: 'github_network_outcome_unknown' };
    }
    const retryAt = new Date(clock.getTime() + retryDelaySeconds(error, env) * 1000).toISOString();
    await env.DB.prepare(`UPDATE collector_dispatches SET status='failed',runner_status='not_started',attempt_count=attempt_count+1,next_attempt_at=?,last_error=?,updated_at=? WHERE dispatch_key=?`)
      .bind(retryAt, safeFailureMessage(error), now, dispatchKey).run();
    return { status: 'failed', dispatchKey, taskIds, error: `github_${errorCategory(error)}` };
  }

  const startupDeadline = new Date(clock.getTime() + dispatchStartupSeconds(env) * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare(`UPDATE collector_dispatches SET status='accepted',runner_status='not_started',attempt_count=attempt_count+1,
      accepted_at=?,next_attempt_at=?,last_error=NULL,updated_at=? WHERE dispatch_key=?`).bind(now, startupDeadline, now, dispatchKey),
    env.DB.prepare(`UPDATE collection_tasks SET dispatch_after=?,updated_at=? WHERE id IN (${taskIds.map(() => '?').join(',')}) AND status='queued'`)
      .bind(new Date(clock.getTime() + 120_000).toISOString(), now, ...taskIds),
  ]);
  return { status: 'accepted', dispatchKey, taskIds };
}

export async function dispatchCollectorTask(env: Env, taskId: number, clock = new Date(), fetchImpl: typeof fetch = fetch): Promise<CollectorDispatchResult> {
  if (!Number.isSafeInteger(taskId) || taskId < 1) return { status: 'no_tasks' };
  return dispatchDueCollectorBatch(env, clock, fetchImpl, taskId);
}

export async function prepareCollectorTaskDispatch(env: Env, taskId: number, clock = new Date()): Promise<CollectorDispatchResult> {
  if (!Number.isSafeInteger(taskId) || taskId < 1) return { status: 'no_tasks' };
  const now = clock.toISOString();
  const task = await env.DB.prepare(`SELECT t.id FROM collection_tasks t
    JOIN sources s ON s.id=t.source_id JOIN source_columns c ON c.id=t.column_id
    WHERE t.id=? AND t.column_id IS NOT NULL AND t.status='queued' AND t.cancel_requested=0
      AND s.is_enabled=1 AND c.is_enabled=1 AND s.license_status='approved'
      AND (t.next_run_at IS NULL OR t.next_run_at<=?)`).bind(taskId, now).first<DispatchTaskRow>();
  if (!task) return { status: 'no_tasks' };
  const dispatchKey = `collector:${taskId}`;
  const existing = await env.DB.prepare(`SELECT status,runner_status AS runnerStatus,external_run_id AS externalRunId,
      next_attempt_at AS nextAttemptAt FROM collector_dispatches WHERE dispatch_key=?`).bind(dispatchKey).first<{
        status: string; runnerStatus: string; externalRunId: string | null; nextAttemptAt: string | null;
      }>();
  if (existing && ['requested', 'accepted'].includes(existing.status)) return { status: 'duplicate', dispatchKey, taskIds: [taskId] };
  if (existing?.runnerStatus === 'started' || existing?.externalRunId) return { status: 'duplicate', dispatchKey, taskIds: [taskId] };
  const nextAttemptAt = new Date(clock.getTime() + dispatchStartupSeconds(env) * 1000).toISOString();
  if (existing) {
    await env.DB.prepare(`UPDATE collector_dispatches SET status='accepted',runner_status='not_started',runner_id=NULL,
      external_run_id=NULL,runner_started_at=NULL,last_heartbeat_at=NULL,accepted_at=?,next_attempt_at=?,last_error=NULL,updated_at=?
      WHERE dispatch_key=? AND status='failed' AND runner_status='not_started' AND external_run_id IS NULL`)
      .bind(now, nextAttemptAt, now, dispatchKey).run();
  } else {
    await env.DB.prepare(`INSERT INTO collector_dispatches(dispatch_key,status,task_ids_json,attempt_count,next_attempt_at,accepted_at,created_at,updated_at)
      VALUES(?,'accepted',?,0,?,?,?,?)`).bind(dispatchKey, JSON.stringify([taskId]), nextAttemptAt, now, now, now).run();
  }
  const prepared = await env.DB.prepare(`SELECT status,runner_status AS runnerStatus FROM collector_dispatches WHERE dispatch_key=?`).bind(dispatchKey).first<{ status: string; runnerStatus: string }>();
  if (prepared?.status !== 'accepted' || prepared.runnerStatus !== 'not_started') return { status: 'failed', dispatchKey, taskIds: [taskId], error: 'prepare_failed' };
  await env.DB.prepare('UPDATE collection_tasks SET dispatch_after=NULL,updated_at=? WHERE id=? AND status=\'queued\'').bind(now, taskId).run();
  return { status: 'accepted', dispatchKey, taskIds: [taskId] };
}
