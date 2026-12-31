import { getGitHubAppConfig, getGitHubInstallationToken, GitHubApiError } from './github-app';
import { isCommentSchedulerEffective } from './collection-control';
import { commentRunnerScheduleStatus } from './comment-runner-schedule';
import type { Env } from './domain';

/** Preview heartbeat used for the Cloudflare-primary comment dispatch path. */
export const COMMENT_RUNNER_WATCHDOG_CRON = '*/5 * * * *';
/** Business-slot resolution remains independent from the GitHub schedule. */
export const COMMENT_RUNNER_HEARTBEAT_INTERVAL_MINUTES = 5;
const ACTIVE_STATUSES = new Set(['queued', 'dispatching', 'running', 'partial']);
const DISPATCH_LEASE_MS = 20 * 60_000;
const RETRY_DELAY_MS = 5 * 60_000;
const PERMANENT_ERRORS = new Set([
  'comment_legacy_key_invalid', 'comment_legacy_scope_missing', 'comment_legacy_search_limit',
  'comment_legacy_key_not_stored', 'comment_legacy_source_boundary_missing',
  'comment_legacy_collection_limit', 'comment_legacy_retention_unverified',
  'comment_resume_anchor_missing', 'comment_flat_page_limit_exceeded',
  'comment_response_limit_exceeded',
]);

interface CommentTarget { sourceId: number; columnId: number; status: string | null; nextRunAt: string | null; lastError: string | null }
interface WatchdogRow { id: number; status: string; leaseExpiresAt: string | null; nextAttemptAt: string | null }

export interface CommentRunnerWatchdogResult {
  status: 'dispatched' | 'not_due' | 'disabled' | 'no_targets' | 'completed' | 'partial';
  slotKey?: string;
  targets: number;
  dispatched: number;
  skipped: number;
  failed: number;
  errors: string[];
  durationMs: number;
}

function validWorkflow(value: string): string {
  if (!value || value.length > 200 || value.includes('..') || !/^[A-Za-z0-9_./-]+$/u.test(value)) {
    throw new Error('comment_runner_workflow_invalid');
  }
  return value;
}

function safeError(error: unknown): string {
  if (error instanceof GitHubApiError) {
    const stage = error.diagnostic()?.stage ?? 'unknown';
    return `comment_runner_github_${stage}_${error.category}${error.status ? `_${error.status}` : ''}`;
  }
  if (error instanceof Error && error.message === 'comment_runner_github_network') {
    return 'comment_runner_github_workflow_dispatch_network';
  }
  if (error instanceof Error && /^comment_runner_[a-z0-9_]+$/u.test(error.message)) return error.message;
  return 'comment_runner_dispatch_failed';
}

function iso(ms: number): string { return new Date(ms).toISOString(); }

export function resolveCurrentCommentSlot(now: Date): { slotKey: string; intervalMinutes: number } | null {
  if (!Number.isFinite(now.getTime())) return null;
  const status = commentRunnerScheduleStatus(now);
  const beijingMinute = (now.getUTCHours() * 60 + now.getUTCMinutes() + 480) % 1440;
  if (beijingMinute % COMMENT_RUNNER_HEARTBEAT_INTERVAL_MINUTES !== 0) return null;
  if (beijingMinute % status.intervalMinutes !== 0) return null;
  const intervalMs = status.intervalMinutes * 60_000;
  return { slotKey: `comments:slot:${new Date(Math.floor(now.getTime() / intervalMs) * intervalMs).toISOString()}`, intervalMinutes: status.intervalMinutes };
}

async function readTargets(env: Env, now: Date): Promise<CommentTarget[]> {
  const rows = await env.DB.prepare(`
    SELECT c.source_id AS sourceId, c.id AS columnId,
           st.status AS status, st.next_run_at AS nextRunAt, st.last_error AS lastError
      FROM source_columns c
      JOIN sources s ON s.id=c.source_id
      LEFT JOIN comment_sync_state st ON st.source_id=c.source_id AND st.column_id=c.id
     WHERE c.column_key='多说评论'
       AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'
       AND (st.status IS NULL OR (st.status!='paused' AND (st.status!='running' OR st.updated_at<?)))
       AND (st.last_error IS NULL OR st.last_error NOT IN (${[...PERMANENT_ERRORS].map(() => '?').join(',')}))
       AND (st.next_run_at IS NULL OR st.next_run_at<=? OR (st.status='running' AND st.updated_at<?))
     ORDER BY c.source_id,c.id`).bind(new Date(now.getTime() - 600_000).toISOString(), ...PERMANENT_ERRORS, now.toISOString(), new Date(now.getTime() - 600_000).toISOString()).all<CommentTarget>();
  return (rows.results ?? []).map((row) => ({
    sourceId: Number(row.sourceId), columnId: Number(row.columnId),
    status: row.status == null ? null : String(row.status),
    nextRunAt: row.nextRunAt == null ? null : String(row.nextRunAt),
    lastError: row.lastError == null ? null : String(row.lastError),
  })).filter((row) => Number.isSafeInteger(row.sourceId) && row.sourceId > 0 && Number.isSafeInteger(row.columnId) && row.columnId > 0);
}

async function readWatchdog(env: Env, target: CommentTarget, slotKey: string): Promise<WatchdogRow | null> {
  return env.DB.prepare(`SELECT id,status,lease_expires_at AS leaseExpiresAt,next_attempt_at AS nextAttemptAt
    FROM comment_runner_watchdog WHERE source_id=? AND column_id=? AND slot_key=?`)
    .bind(target.sourceId, target.columnId, slotKey).first<WatchdogRow>();
}

function isBlocked(row: WatchdogRow | null, nowMs: number): boolean {
  if (!row) return false;
  if (row.status === 'succeeded' || row.status === 'paused') return true;
  const lease = row.leaseExpiresAt ? Date.parse(row.leaseExpiresAt) : NaN;
  if (ACTIVE_STATUSES.has(row.status) && Number.isFinite(lease) && lease > nowMs) return true;
  const next = row.nextAttemptAt ? Date.parse(row.nextAttemptAt) : NaN;
  return row.status === 'retry_wait' && Number.isFinite(next) && next > nowMs;
}

async function claimWatchdogRow(env: Env, target: CommentTarget, slotKey: string, now: Date): Promise<{ id: number; requestId: string } | null> {
  const nowText = now.toISOString();
  const leaseText = iso(now.getTime() + DISPATCH_LEASE_MS);
  const existing = await readWatchdog(env, target, slotKey);
  if (isBlocked(existing, now.getTime())) return null;
  const requestId = crypto.randomUUID();
  if (!existing) {
    const result = await env.DB.prepare(`INSERT INTO comment_runner_watchdog
      (source_id,column_id,slot_key,request_id,status,lease_expires_at,dispatch_requested_at,created_at,updated_at)
      VALUES(?,?,?,?,'dispatching',?,?,?,?) ON CONFLICT(source_id,column_id,slot_key) DO NOTHING`)
      .bind(target.sourceId, target.columnId, slotKey, requestId, leaseText, nowText, nowText, nowText).run();
    if (Number(result.meta?.changes ?? 0) !== 1) return null;
    const row = await readWatchdog(env, target, slotKey);
    return row ? { id: row.id, requestId } : null;
  }
  const result = await env.DB.prepare(`UPDATE comment_runner_watchdog
    SET request_id=?,status='dispatching',lease_expires_at=?,dispatch_requested_at=?,next_attempt_at=NULL,last_error=NULL,updated_at=?
    WHERE id=? AND status IN ('failed','retry_wait') AND (next_attempt_at IS NULL OR next_attempt_at<=?)`)
    .bind(requestId, leaseText, nowText, nowText, existing.id, nowText).run();
  return Number(result.meta?.changes ?? 0) === 1 ? { id: existing.id, requestId } : null;
}

async function dispatchCommentWorkflow(env: Env, target: CommentTarget, requestId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const config = getGitHubAppConfig(env);
  if (!config) throw new Error('comment_runner_github_disabled');
  const workflow = validWorkflow(env.COMMENT_RUNNER_WORKFLOW_ID ?? 'collector-comments-preview.yml');
  const ref = env.COMMENT_RUNNER_WORKFLOW_REF ?? 'main';
  if (!ref || ref.length > 255 || /[\r\n]/u.test(ref)) throw new Error('comment_runner_workflow_ref_invalid');
  const token = await getGitHubInstallationToken(env, fetchImpl);
  const endpoint = `${config.apiUrl}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      // Keep redirects visible as an endpoint/configuration diagnostic; do
      // not follow a redirect for a workflow-dispatch write request.
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'LotteryDataCenter-Preview',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({ ref, inputs: { sourceId: String(target.sourceId), columnId: String(target.columnId), requestId } }),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
    throw new Error(`comment_runner_github_workflow_dispatch_${timedOut ? 'timeout' : 'network'}`);
  }
  if (response.status >= 300 && response.status < 400) throw new Error(`comment_runner_github_workflow_dispatch_redirect_${response.status}`);
  if (!response.ok) throw new Error(`comment_runner_github_http_${response.status}`);
}

export async function runCommentRunnerWatchdog(env: Env, now = new Date(), fetchImpl: typeof fetch = fetch): Promise<CommentRunnerWatchdogResult> {
  const started = Date.now();
  const base = { targets: 0, dispatched: 0, skipped: 0, failed: 0, errors: [] as string[], durationMs: 0 };
  if (env.WORKER_ENVIRONMENT !== 'preview' || env.COMMENT_RUNNER_ACTIVE !== 'true' || !(await isCommentSchedulerEffective(env))) {
    return { ...base, status: 'disabled', durationMs: Date.now() - started };
  }
  const slot = resolveCurrentCommentSlot(now);
  if (!slot) return { ...base, status: 'not_due', durationMs: Date.now() - started };
  const targets = await readTargets(env, now);
  base.targets = targets.length;
  if (!targets.length) return { ...base, status: 'no_targets', slotKey: slot.slotKey, durationMs: Date.now() - started };
  for (const target of targets) {
    const claim = await claimWatchdogRow(env, target, slot.slotKey, now);
    if (!claim) { base.skipped++; continue; }
    try {
      await dispatchCommentWorkflow(env, target, claim.requestId, fetchImpl);
      await env.DB.prepare(`UPDATE comment_runner_watchdog SET status='queued',github_accepted_at=?,lease_expires_at=?,updated_at=? WHERE id=? AND request_id=?`)
        .bind(now.toISOString(), iso(now.getTime() + DISPATCH_LEASE_MS), now.toISOString(), claim.id, claim.requestId).run();
      base.dispatched++;
    } catch (error) {
      const safe = safeError(error);
      base.failed++; base.errors.push(safe);
      await env.DB.prepare(`UPDATE comment_runner_watchdog SET status='retry_wait',next_attempt_at=?,last_error=?,lease_expires_at=NULL,updated_at=? WHERE id=? AND request_id=?`)
        .bind(iso(now.getTime() + RETRY_DELAY_MS), safe, now.toISOString(), claim.id, claim.requestId).run();
    }
  }
  return { ...base, status: base.failed ? 'partial' : 'dispatched', slotKey: slot.slotKey, durationMs: Date.now() - started };
}
