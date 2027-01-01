import { digestToHex, IncrementalSha256 } from './incremental-sha256';
import { handleFixtureAuthProbe } from './fixture-auth';
import { claimTask, finalizeCollectorRunAfterRunnerStatus, recoverExpiredDynamicTasks, type ClaimedTask, type ExecutionMode } from './collection-tasks';
import { nowIso, sha256Hex, type CollectorParsingRules, type CollectorResumeState, type Env } from './domain';
import { dispatchDueCollectorBatch, dispatchStaleSeconds } from './github-dispatch';
import { normalizeCollectorListUrl, normalizeCollectorRules } from './collection-config';
import { persistCurrentIssueState, resolveCurrentIssue, type CurrentIssueBinding } from './current-issue';
import { buildGithubRunUrl } from './github-run-url';

const maxJsonBytes = 2 * 1024 * 1024;
const maxArticlesPerResult = 100;
const maxImageBytes = 10 * 1024 * 1024;
const supportedImages = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const fixtureAllowlist = new Set(['sample-page-v1']);
const defaultCollectorRunStaleSeconds = 900;

function parseDispatchTaskIds(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((id): id is number => Number.isSafeInteger(id) && id > 0))]
      : [];
  } catch {
    return [];
  }
}

type ImageUploadFailureCode =
  | 'IMAGE_STREAM_CONSTRUCT_FAILED'
  | 'IMAGE_STREAM_LENGTH_MISMATCH'
  | 'IMAGE_STREAM_READ_FAILED'
  | 'R2_PUT_FAILED'
  | 'IMAGE_SHA256_MISMATCH';

class ImageUploadFailure extends Error {
  constructor(public readonly code: ImageUploadFailureCode, message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'ImageUploadFailure';
  }
}
function safeImageErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/(?:authorization|x-image-grant|token|secret|password)[=:]\s*[^\s&,;]+/gi, '$1=[REDACTED]')
    .replace(/https?:\/\/[^\s]+/gi, '[URL_REDACTED]')
    .slice(0, 500);
}

function errorName(error: unknown): string {
  return error instanceof Error && error.name ? error.name.slice(0, 80) : 'UnknownError';
}

function errorCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
  const code = cause && typeof cause === 'object' && 'code' in cause ? (cause as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code.slice(0, 80) : undefined;
}

function imageUploadDiagnostic(error: unknown): string {
  const failure = error instanceof ImageUploadFailure ? error : null;
  return JSON.stringify({
    stage: 'image-put',
    code: failure?.code ?? 'IMAGE_STREAM_READ_FAILED',
    name: errorName(error),
    causeCode: errorCode(failure?.cause ?? error),
    message: safeImageErrorMessage(failure?.cause ?? error),
  });
}

interface ClaimRow {
  id: number;
  key: string;
  type: string;
  date: string;
  sourceId: number;
  columnId: number;
  sourceKey: string;
  columnKey: string;
  listUrl: string;
  rulesJson: string;
  rulesVersion: number;
  issueEpoch: number | null;
  articleLimit: number;
  imageLimit: number;
  articleLimitMode: 'fixed' | 'auto';
  imageLimitMode: 'fixed' | 'auto';
  requestTimeoutMs: number;
  concurrencyLimit: number;
  retryLimit: number;
  payload: string;
  resumeState: string | null;
  token: string;
  leaseExpiresAt: string;
  leaseGeneration: number;
  executionMode: ExecutionMode;
  fixtureId: string | null;
}

interface LeaseRow {
  id: number;
  date: string;
  taskId: number;
  sourceId: number;
  columnId: number | null;
  leaseToken: string;
  leaseGeneration: number;
  issueEpoch: number | null;
  leaseExpiresAt: string;
  retryCount: number;
  cancelRequested: number;
  sourceKey: string;
  baseUrl: string;
  columnKey: string | null;
  executionMode: ExecutionMode;
  fixtureId: string | null;
  payload: string;
}

interface CollectorArticleInput {
  articleKey: string;
  sourceUrl: string;
  title: string;
  body: string;
  bodyHtml?: string;
  publishedAt?: string;
  issueNo?: number;
  images?: Array<{
    sourceUrl: string;
    finalUrl: string;
    sha256: string;
    contentType: string;
    byteLength: number;
    storageStatus: 'local-only' | 'upload-pending' | 'uploaded';
    r2ObjectKey?: string;
  }>;
  contentHash: string;
  ingestIdempotencyKey: string;
}

function error(message: string, status = 400): Response {
  return new Response(JSON.stringify({ error: message }), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

function ok(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

function collectorAuthorized(request: Request, env: Env): boolean {
  const token = env.COLLECTOR_API_TOKEN ?? env.COLLECTOR_INGEST_TOKEN;
  return Boolean(token && request.headers.get('authorization') === `Bearer ${token}`);
}

function fixtureAuthorized(request: Request, env: Env): boolean {
  const token = env.COLLECTOR_FIXTURE_TOKEN;
  const normalToken = env.COLLECTOR_API_TOKEN ?? env.COLLECTOR_INGEST_TOKEN;
  return env.WORKER_ENVIRONMENT === 'preview' && env.FIXTURE_API_ENABLED === 'true' && Boolean(token) && token !== normalToken
    && request.headers.get('authorization') === `Bearer ${token}`;
}

function fixtureAllowed(value: string | null): value is string {
  return value !== null && fixtureAllowlist.has(value);
}

function boundedString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > maxJsonBytes) return null;
  const body = await request.text();
  if (body.length > maxJsonBytes) return null;
  try {
    const value = JSON.parse(body) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function int(value: unknown, fallback: number, max: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Math.min(max, Number(value)) : fallback;
}

function collectorRunActiveSince(env: Env): string {
  const staleSeconds = int(Number(env.COLLECTOR_RUN_STALE_SECONDS ?? defaultCollectorRunStaleSeconds), defaultCollectorRunStaleSeconds, 3600);
  return new Date(Date.now() - staleSeconds * 1000).toISOString();
}

function boundedJson(value: unknown, maxBytes: number, field: string): string {
  let encoded: string;
  try { encoded = JSON.stringify(value ?? {}); } catch { throw new Error(`${field} is not serializable`); }
  if (encoded.length > maxBytes) throw new Error(`${field} is too large`);
  return encoded;
}

function parseRules(raw: string): CollectorParsingRules {
  const rules = JSON.parse(raw) as CollectorParsingRules;
  if (!rules.articleLinkSelector || !rules.titleSelector || !rules.bodySelector) throw new Error('Task parser rules are incomplete');
  return rules;
}

function leaseSeconds(env: Env): number {
  return int(Number(env.COLLECTOR_LEASE_SECONDS ?? '120'), 120, 900);
}

async function findLease(env: Env, taskId: number, token: string, now = nowIso()): Promise<LeaseRow | null> {
  return env.DB.prepare(`SELECT t.id,t.id AS taskId,t.archive_date AS date,t.source_id AS sourceId,t.column_id AS columnId,t.lease_token AS leaseToken,t.lease_generation AS leaseGeneration,
    t.issue_epoch AS issueEpoch,t.lease_expires_at AS leaseExpiresAt,t.retry_count AS retryCount,t.cancel_requested AS cancelRequested,
    t.execution_mode AS executionMode,t.fixture_id AS fixtureId,t.payload_json AS payload,s.source_key AS sourceKey,s.base_url AS baseUrl,c.column_key AS columnKey
    FROM collection_tasks t JOIN sources s ON s.id=t.source_id JOIN source_columns c ON c.id=t.column_id
    WHERE t.id=? AND t.lease_token=? AND t.status='running' AND t.lease_expires_at>? AND s.is_enabled=1 AND c.is_enabled=1 AND s.license_status='approved'`).bind(taskId, token, now).first<LeaseRow>();
}

type TaskLimits = {
  articleLimit?: number;
  imageLimit?: number;
  articleLimitMode: 'fixed' | 'auto';
  imageLimitMode: 'fixed' | 'auto';
  maxPages: number;
  maxRequests: number;
  timeBudgetSeconds: number;
  maxArticles: number;
  maxImages: number;
};

function taskLimit(value: unknown, fallback: number, name: string, max: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max || (name === 'articleLimit' && parsed < 1)) throw new Error(`${name} is invalid`);
  return parsed;
}

function positiveSafety(value: unknown, fallback: number, name: string, max: number): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) throw new Error(`${name} is invalid`);
  return parsed;
}

function taskLimits(
  raw: string,
  fallbackArticleLimit = 1,
  fallbackImageLimit = 1,
  fallbackArticleMode: 'fixed' | 'auto' = 'fixed',
  fallbackImageMode: 'fixed' | 'auto' = 'fixed',
): TaskLimits {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
  } catch {
    throw new Error('Task payload is invalid');
  }
  const articleLimitMode = payload.articleLimitMode === 'auto' || fallbackArticleMode === 'auto' ? 'auto' : 'fixed';
  const imageLimitMode = payload.imageLimitMode === 'auto' || fallbackImageMode === 'auto' ? 'auto' : 'fixed';
  const maxArticles = positiveSafety(payload.maxArticles, 100, 'maxArticles', 500);
  const maxImages = taskLimit(payload.maxImages, 100, 'maxImages', 100);
  const result: TaskLimits = {
    articleLimitMode, imageLimitMode,
    maxPages: positiveSafety(payload.maxPages, 20, 'maxPages', 100),
    maxRequests: positiveSafety(payload.maxRequests, 500, 'maxRequests', 1000),
    timeBudgetSeconds: positiveSafety(payload.timeBudgetSeconds, 600, 'timeBudgetSeconds', 900),
    maxArticles, maxImages,
  };
  if (articleLimitMode === 'fixed') result.articleLimit = taskLimit(payload.articleLimit, fallbackArticleLimit, 'articleLimit', maxArticles);
  if (imageLimitMode === 'fixed') result.imageLimit = taskLimit(payload.imageLimit, fallbackImageLimit, 'imageLimit', 100);
  return result;
}

async function claimableTask(env: Env, id: number, clock: Date, executionMode: ExecutionMode): Promise<{ task: ClaimedTask; row: ClaimRow } | null> {
  const task = await claimTask(env, id, clock, { allowDynamic: true, executionMode, leaseSeconds: leaseSeconds(env) });
  if (!task || task.columnId === null || task.sourceId === null) return null;
  const row = await env.DB.prepare(`SELECT t.id,t.task_key AS key,t.task_type AS type,t.archive_date AS date,t.source_id AS sourceId,
    t.column_id AS columnId,s.source_key AS sourceKey,c.column_key AS columnKey,c.list_url AS listUrl,c.rules_json AS rulesJson,
    c.rules_version AS rulesVersion,t.issue_epoch AS issueEpoch,c.article_limit AS articleLimit,c.image_limit AS imageLimit,
    c.article_limit_mode AS articleLimitMode,c.image_limit_mode AS imageLimitMode,
    s.request_timeout_ms AS requestTimeoutMs,s.concurrency_limit AS concurrencyLimit,s.retry_limit AS retryLimit,
    t.payload_json AS payload,t.resume_state_json AS resumeState,t.lease_token AS token,t.lease_expires_at AS leaseExpiresAt,t.lease_generation AS leaseGeneration,
    t.execution_mode AS executionMode,t.fixture_id AS fixtureId
    FROM collection_tasks t JOIN sources s ON s.id=t.source_id JOIN source_columns c ON c.id=t.column_id
    WHERE t.id=? AND s.is_enabled=1 AND c.is_enabled=1 AND s.license_status='approved'`).bind(task.id).first<ClaimRow>();
  if (!row) throw new Error('Claimed task configuration is missing');
  return { task, row };
}

function taskJson(task: ClaimedTask, row: ClaimRow): Record<string, unknown> {
  const payload = (() => { try { return JSON.parse(row.payload) as Record<string, unknown>; } catch { return {}; } })();
  const limits = taskLimits(row.payload, row.articleLimit, row.imageLimit, row.articleLimitMode, row.imageLimitMode);
  return {
    taskId: String(task.id),
    leaseToken: task.token,
    leaseExpiresAt: row.leaseExpiresAt,
    leaseGeneration: row.leaseGeneration,
    issueEpoch: row.issueEpoch ?? undefined,
    sourceId: row.sourceKey,
    columnId: row.columnKey,
    listUrl: normalizeCollectorListUrl(row.columnKey, row.listUrl),
    archiveDate: row.date,
    parsingRules: normalizeCollectorRules(row.columnKey, parseRules(row.rulesJson)),
    incrementalCursor: row.resumeState ?? undefined,
    concurrencyLimit: row.concurrencyLimit,
    timeBudgetSeconds: Number(payload.timeBudgetSeconds ?? limits.timeBudgetSeconds),
    requestTimeoutMs: row.requestTimeoutMs,
    maxRetries: row.retryLimit,
    retryBaseDelayMs: Number(payload.retryBaseDelayMs ?? 250),
    ...(limits.articleLimitMode === 'fixed' ? { articleLimit: limits.articleLimit } : {}),
    articleLimitMode: limits.articleLimitMode,
    currentIssue: payload.currentIssue === undefined ? undefined : Number(payload.currentIssue),
    requireCurrentIssue: payload.requireCurrentIssue === true,
    ...(payload.historicalTarget && typeof payload.historicalTarget === 'object' ? { historicalTarget: payload.historicalTarget } : {}),
    ...(limits.imageLimitMode === 'fixed' ? { imageLimit: limits.imageLimit } : {}),
    imageLimitMode: limits.imageLimitMode,
    maxPages: limits.maxPages,
    maxRequests: limits.maxRequests,
    maxArticles: limits.maxArticles,
    maxImages: limits.maxImages,
    rulesVersion: row.rulesVersion,
    executionMode: 'normal',
  };
}

function fixtureTaskJson(task: ClaimedTask, row: ClaimRow): Record<string, unknown> {
  if (row.executionMode !== 'fixture' || !fixtureAllowed(row.fixtureId)) throw new Error('Fixture task is not allowlisted');
  const payload = (() => { try { return JSON.parse(row.payload) as Record<string, unknown>; } catch { return {}; } })();
  return {
    taskId: String(task.id),
    executionMode: 'fixture',
    fixtureId: row.fixtureId,
    leaseToken: task.token,
    leaseExpiresAt: row.leaseExpiresAt,
    leaseGeneration: row.leaseGeneration,
    issueEpoch: row.issueEpoch ?? undefined,
    sourceId: row.sourceKey,
    columnId: row.columnKey,
    concurrencyLimit: 1,
    timeBudgetSeconds: Number(payload.timeBudgetSeconds ?? 30),
    maxRetries: 0,
    rulesVersion: row.rulesVersion,
  };
}

async function claimTasks(request: Request, env: Env, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const body = await jsonBody(request);
  if (!body) return error('请求 JSON 无效。');
  const workerId = typeof body.workerId === 'string' && body.workerId.trim().length <= 100 ? body.workerId.trim() : '';
  const dispatchKey = boundedString(body.dispatchKey, 200);
  if (!workerId) return error('workerId 无效。');
  const limit = int(body.maxTasks, 1, 8);
  const now = nowIso();
  await recoverExpiredDynamicTasks(env, new Date(now), executionMode);
  let dispatchTaskIds: number[] | undefined;
  if (dispatchKey) {
    const dispatch = await env.DB.prepare('SELECT task_ids_json AS taskIdsJson FROM collector_dispatches WHERE dispatch_key=? AND execution_mode=?')
      .bind(dispatchKey, executionMode).first<{ taskIdsJson: string }>();
    if (!dispatch) return error('分发任务不存在，拒绝领取其他队列任务。', 409);
    dispatchTaskIds = parseDispatchTaskIds(dispatch.taskIdsJson);
    if (!dispatchTaskIds.length) return error('分发任务未绑定有效任务。', 409);
  }
  const dispatchFilter = dispatchTaskIds ? ` AND t.id IN (${dispatchTaskIds.map(() => '?').join(',')})` : '';
  const candidates = await env.DB.prepare(`SELECT t.id FROM collection_tasks t JOIN sources s ON s.id=t.source_id JOIN source_columns c ON c.id=t.column_id
    WHERE t.column_id IS NOT NULL AND t.status='queued' AND t.cancel_requested=0 AND s.is_enabled=1 AND c.is_enabled=1 AND s.license_status='approved'
    AND t.execution_mode=? AND (? = 'normal' OR (t.fixture_id IN (${[...fixtureAllowlist].map(() => '?').join(',')})
      AND s.base_url='https://fixture.invalid/' AND c.list_url LIKE 'https://fixture.invalid/fixtures/%'))
    ${dispatchFilter} AND (t.next_run_at IS NULL OR t.next_run_at<=?) ORDER BY t.id LIMIT ?`)
    .bind(executionMode, executionMode, ...[...fixtureAllowlist], ...(dispatchTaskIds ?? []), now, limit * 2).all<{ id: number }>();
  const claimed: Record<string, unknown>[] = [];
  for (const candidate of candidates.results ?? []) {
    if (claimed.length >= limit) break;
    const result = await claimableTask(env, candidate.id, new Date(now), executionMode);
    if (result) claimed.push(executionMode === 'fixture' ? fixtureTaskJson(result.task, result.row) : taskJson(result.task, result.row));
  }
  if (dispatchKey && claimed.length > 0) {
    await env.DB.prepare(`UPDATE collector_dispatches SET dispatch_state='running',collector_claimed_at=COALESCE(collector_claimed_at,?),
        github_status='in_progress',last_heartbeat_at=?,next_attempt_at=?,updated_at=?
      WHERE dispatch_key=? AND execution_mode=? AND status='accepted' AND runner_status='started'`)
      .bind(now, now, new Date(Date.now() + dispatchStaleSeconds(env) * 1000).toISOString(), now, dispatchKey, executionMode).run();
  }
  return ok({ workerId, leaseSeconds: leaseSeconds(env), tasks: claimed });
}

function taskIdFromPath(path: string, prefix: string): number | null {
  const match = path.match(new RegExp(`^${prefix.replaceAll('/', '\\/')}\\/(\\d+)`));
  return match ? Number(match[1]) : null;
}

async function saveProgress(request: Request, env: Env, taskId: number, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const body = await jsonBody(request);
  const token = typeof body?.leaseToken === 'string' ? body.leaseToken : '';
  if (!body || !token) return error('leaseToken 缺失。');
  const lease = await findLease(env, taskId, token);
  if (!lease || lease.cancelRequested || lease.executionMode !== executionMode) return error('任务租约已失效或模式不匹配。', 409);
  const progress = typeof body.progress === 'string' ? body.progress.slice(0, 200) : 'running';
  let resume: string | null;
  let stats: string;
  try {
    resume = body.resumeState === undefined ? null : boundedJson(body.resumeState, 32768, 'resumeState');
    stats = body.statistics === undefined ? '{}' : boundedJson(body.statistics, 32768, 'statistics');
  } catch (e) {
    return error(e instanceof Error ? e.message : String(e));
  }
  const now = nowIso();
  const activeSince = collectorRunActiveSince(env);
  const runId = typeof body.runId === 'string' && body.runId.length <= 120
    ? body.runId
    : executionMode === 'fixture' ? `fixture-task-${taskId}-${lease.leaseGeneration}` : crypto.randomUUID();
  const existingRun = await env.DB.prepare('SELECT task_id AS taskId,status FROM collector_runs WHERE run_id=?').bind(runId).first<{ taskId: number; status: string }>();
  if (existingRun && existingRun.taskId !== taskId) return error('Run 标识与任务不匹配。', 409);
  if (existingRun && ['completed', 'partial', 'failed'].includes(existingRun.status)) return ok({ ok: true, taskId, progress, runId, replayed: true, status: existingRun.status });
  const result = await env.DB.batch([
    env.DB.prepare(`INSERT INTO collector_runs(run_id,task_id,status,statistics_json,resume_state_json,created_at,updated_at)
      SELECT ?,?,'running',?,?,?,? WHERE EXISTS
      (SELECT 1 FROM collection_tasks WHERE id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?)
      AND NOT EXISTS (SELECT 1 FROM collector_runs WHERE task_id=? AND status='running' AND updated_at>? AND run_id<>?)
      ON CONFLICT(run_id) DO UPDATE SET status='running',statistics_json=excluded.statistics_json,
      resume_state_json=excluded.resume_state_json,updated_at=excluded.updated_at`)
      .bind(runId, taskId, stats, resume, now, now, taskId, token, now, taskId, activeSince, runId),
    env.DB.prepare(`UPDATE collection_tasks SET progress=?,resume_state_json=?,updated_at=?,lease_expires_at=?,active_run_id=?
      WHERE id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?
        AND (active_run_id IS NULL OR active_run_id=?)
        AND EXISTS (SELECT 1 FROM collector_runs WHERE run_id=? AND task_id=? AND status='running')`)
      .bind(progress, resume, now, new Date(Date.now() + leaseSeconds(env) * 1000).toISOString(), runId, taskId, token, now, runId, runId, taskId),
  ]);
  if (result[1].meta.changes !== 1) return error('任务租约已失效、已有其他运行中的 Run 或模式不匹配。', 409);
  const dispatchRunId = boundedString(body.dispatchRunId, 120) || runId;
  await env.DB.prepare(`UPDATE collector_dispatches SET dispatch_state='running',collector_claimed_at=COALESCE(collector_claimed_at,?),last_heartbeat_at=?,next_attempt_at=?,updated_at=?
    WHERE external_run_id=? AND runner_status='started'`).bind(now, now, new Date(Date.now() + dispatchStaleSeconds(env) * 1000).toISOString(), now, dispatchRunId).run();
  return ok({ ok: true, taskId, progress, runId, resumeState: body.resumeState ?? null });
}

function githubRunUrl(env: Env, runId: string): string | null {
  const owner = boundedString(env.GITHUB_OWNER, 100);
  const repo = boundedString(env.GITHUB_REPO, 100);
  return buildGithubRunUrl(owner, repo, runId);
}

async function queueCollectorRun(request: Request, env: Env, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const body = await jsonBody(request);
  const dispatchKey = boundedString(body?.dispatchKey, 200);
  const runId = boundedString(body?.runId, 120);
  const runnerId = boundedString(body?.runnerId, 100);
  if (!body || !dispatchKey || !runId || !runnerId) return error('dispatchKey、runId 和 runnerId 均不能为空。');
  const now = nowIso();
  const heartbeatDeadline = new Date(Date.now() + dispatchStaleSeconds(env) * 1000).toISOString();
  const updated = await env.DB.prepare(`UPDATE collector_dispatches SET external_run_id=?,runner_id=?,dispatch_state='queued',
      actions_queued_at=COALESCE(actions_queued_at,?),github_run_url=COALESCE(github_run_url,?),github_status='queued',
      last_heartbeat_at=?,next_attempt_at=?,updated_at=?
    WHERE dispatch_key=? AND execution_mode=? AND status='accepted' AND runner_status='not_started'
      AND (external_run_id IS NULL OR external_run_id=?)`)
    .bind(runId, runnerId, now, githubRunUrl(env, runId), now, heartbeatDeadline, now, dispatchKey, executionMode, runId).run();
  if (updated.meta.changes === 1) return ok({ ok: true, dispatchKey, runId, status: 'queued', githubRunUrl: githubRunUrl(env, runId) });
  const existing = await env.DB.prepare(`SELECT dispatch_state AS dispatchState,external_run_id AS externalRunId,runner_id AS runnerId
    FROM collector_dispatches WHERE dispatch_key=? AND execution_mode=?`).bind(dispatchKey, executionMode).first<{ dispatchState: string; externalRunId: string | null; runnerId: string | null }>();
  if (existing?.externalRunId === runId && ['queued', 'starting', 'running'].includes(existing.dispatchState)) {
    return ok({ ok: true, dispatchKey, runId, status: existing.dispatchState, replayed: true });
  }
  return error('分发记录不存在、未被 GitHub 接收或已被其他 Runner 接管。', 409);
}

async function startCollectorRun(request: Request, env: Env, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const body = await jsonBody(request);
  const dispatchKey = boundedString(body?.dispatchKey, 200);
  const runId = boundedString(body?.runId, 120);
  const runnerId = boundedString(body?.runnerId, 100);
  if (!body || !dispatchKey || !runId || !runnerId) return error('dispatchKey、runId 和 runnerId 均不能为空。');
  const now = nowIso();
  const heartbeatDeadline = new Date(Date.now() + dispatchStaleSeconds(env) * 1000).toISOString();
  const updated = await env.DB.prepare(`UPDATE collector_dispatches SET runner_status='started',external_run_id=?,runner_id=?,
      dispatch_state='starting',github_status='in_progress',github_run_url=COALESCE(github_run_url,?),
      actions_queued_at=COALESCE(actions_queued_at,?),runner_started_at=COALESCE(runner_started_at,?),last_heartbeat_at=?,next_attempt_at=?,updated_at=?
    WHERE dispatch_key=? AND execution_mode=? AND status IN ('requested','accepted') AND runner_status='not_started'
      AND (external_run_id IS NULL OR external_run_id=?)`)
    .bind(runId, runnerId, githubRunUrl(env, runId), now, now, now, heartbeatDeadline, now, dispatchKey, executionMode, runId).run();
  if (updated.meta.changes === 1) return ok({ ok: true, dispatchKey, runId, status: 'starting' });
  const existing = await env.DB.prepare(`SELECT dispatch_state AS dispatchState,runner_status AS runnerStatus,external_run_id AS externalRunId
    FROM collector_dispatches WHERE dispatch_key=? AND execution_mode=?`).bind(dispatchKey, executionMode).first<{ dispatchState: string; runnerStatus: string; externalRunId: string | null }>();
  if (existing?.runnerStatus === 'started' && existing.externalRunId === runId) return ok({ ok: true, dispatchKey, runId, status: existing.dispatchState === 'running' ? 'running' : 'starting', replayed: true });
  return error('分发记录不存在、已过期或已被其他 Runner 接管。', 409);
}

async function finishCollectorRun(request: Request, env: Env, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const body = await jsonBody(request);
  const dispatchKey = boundedString(body?.dispatchKey, 200);
  const runId = boundedString(body?.runId, 120);
  const runnerStatus = body?.status;
  if (!body || !dispatchKey || !runId || !['partial', 'completed', 'failed', 'cancelled', 'timed_out'].includes(String(runnerStatus))) {
    return error('分发运行状态参数无效。');
  }
  const status = String(runnerStatus);
  const runnerError = boundedString(body?.error, 1000);
  const now = nowIso();
  const retryAt = status === 'completed' ? null : new Date(Date.now() + 60_000).toISOString();
  const dispatchStatus = status === 'completed' ? 'accepted' : 'failed';
  const dispatchState = status === 'completed' ? 'succeeded' : status === 'partial' ? 'partial' : status === 'cancelled' ? 'cancelled' : status === 'timed_out' ? 'timeout' : 'failed';
  const lastError = status === 'completed' ? null : runnerError || `Runner reported ${status}`;
  const updated = await env.DB.prepare(`UPDATE collector_dispatches SET status=?,runner_status=?,dispatch_state=?,github_status='completed',github_conclusion=?,
    collector_completed_at=?,last_heartbeat_at=?,next_attempt_at=?,last_error=?,last_error_code=?,updated_at=?
    WHERE dispatch_key=? AND execution_mode=? AND external_run_id=? AND runner_status IN ('started','partial')`)
    .bind(dispatchStatus, status, dispatchState, status, now, now, retryAt, lastError, status === 'completed' ? null : `collector_${status}`, now, dispatchKey, executionMode, runId).run();
  if (updated.meta.changes !== 1) return error('分发运行租约已失效或已完成。', 409);
  const dispatch = await env.DB.prepare('SELECT task_ids_json AS taskIdsJson FROM collector_dispatches WHERE dispatch_key=? AND execution_mode=?')
    .bind(dispatchKey, executionMode).first<{ taskIdsJson: string }>();
  if (dispatch) {
    const taskIds = parseDispatchTaskIds(dispatch.taskIdsJson);
    await finalizeCollectorRunAfterRunnerStatus(env, taskIds, status, new Date(now), executionMode, runnerError || undefined);
    if (status === 'completed' && executionMode === 'normal' && taskIds.length) {
      const batch = await env.DB.prepare(`SELECT json_extract(payload_json,'$.manualBatchId') AS manualBatchId
        FROM collection_tasks WHERE id IN (${taskIds.map(() => '?').join(',')})
        ORDER BY id LIMIT 1`).bind(...taskIds).first<{ manualBatchId: string | null }>();
      if (batch?.manualBatchId) {
        const queued = await env.DB.prepare(`SELECT id FROM collection_tasks
          WHERE status='queued' AND cancel_requested=0
            AND json_extract(payload_json,'$.manualBatchId')=?
          ORDER BY id`).bind(batch.manualBatchId).all<{ id: number }>();
        if ((queued.results ?? []).length) {
          try {
            await dispatchDueCollectorBatch(env, new Date(now), fetch, undefined, undefined, (queued.results ?? []).map((row) => Number(row.id)));
          } catch (error) {
            console.error('manual batch continuation dispatch failed', error);
          }
        }
      }
    }
  }
  return ok({ ok: true, dispatchKey, runId, status, dispatchState });
}

function validateSha(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) throw new Error('sha256 无效。');
  return value.toLowerCase();
}

async function issueImageGrants(request: Request, env: Env, taskId: number, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const body = await jsonBody(request);
  const token = typeof body?.leaseToken === 'string' ? body.leaseToken : '';
  const lease = token ? await findLease(env, taskId, token) : null;
  if (!body || !lease || lease.cancelRequested || lease.executionMode !== executionMode) return error('任务租约已失效或模式不匹配。', 409);
  if (!Array.isArray(body.images) || body.images.length < 1 || body.images.length > 16) return error('图片授权数量无效。');
  const expiresAt = new Date(Date.now() + int(Number(env.COLLECTOR_IMAGE_GRANT_SECONDS ?? '900'), 900, 3600) * 1000).toISOString();
  const grants: Record<string, unknown>[] = [];
  const statements: D1PreparedStatement[] = [];
  for (const item of body.images as unknown[]) {
    if (!item || typeof item !== 'object') return error('图片授权参数无效。');
    const image = item as Record<string, unknown>;
    let sha256: string;
    try { sha256 = validateSha(image.sha256); } catch (e) { return error(e instanceof Error ? e.message : String(e)); }
    const contentType = typeof image.contentType === 'string' ? image.contentType.toLowerCase() : '';
    const byteSize = Number(image.byteSize);
    if (!supportedImages.has(contentType) || !Number.isSafeInteger(byteSize) || byteSize < 1 || byteSize > maxImageBytes) return error('图片类型或大小无效。');
    const grantId = crypto.randomUUID();
    const uploadToken = `${crypto.randomUUID()}${crypto.randomUUID()}`;
    const tokenHash = await sha256Hex(uploadToken);
    const objectKey = `images/${sha256.slice(0, 2)}/${sha256}`;
    const now = nowIso();
    statements.push(env.DB.prepare(`INSERT INTO image_upload_grants(grant_id,grant_token_hash,task_id,lease_token,sha256,object_key,content_type,byte_size,expires_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,sha256) DO UPDATE SET grant_id=excluded.grant_id,grant_token_hash=excluded.grant_token_hash,
      lease_token=excluded.lease_token,object_key=excluded.object_key,content_type=excluded.content_type,byte_size=excluded.byte_size,
      expires_at=excluded.expires_at,status='issued',updated_at=excluded.updated_at,last_error=NULL`).bind(grantId, tokenHash, taskId, token, sha256, objectKey, contentType, byteSize, expiresAt, now, now));
    const imagePrefix = executionMode === 'fixture' ? '/api/collector/fixture/images' : '/api/collector/images';
    grants.push({ grantId, uploadToken, uploadUrl: `${imagePrefix}/${grantId}`, completeUrl: `${imagePrefix}/${grantId}/complete`, sha256, objectKey, expiresAt });
  }
  await env.DB.batch(statements);
  return ok({ taskId, grants });
}

async function imageGrantRow(env: Env, grantId: string, uploadToken: string): Promise<{ grantId: string; taskId: number; leaseToken: string; sha256: string; objectKey: string; contentType: string; byteSize: number; expiresAt: string; status: string } | null> {
  const hash = await sha256Hex(uploadToken);
  return env.DB.prepare(`SELECT grant_id AS grantId,task_id AS taskId,lease_token AS leaseToken,sha256,object_key AS objectKey,content_type AS contentType,
    byte_size AS byteSize,expires_at AS expiresAt,status FROM image_upload_grants WHERE grant_id=? AND grant_token_hash=?`).bind(grantId, hash).first();
}

async function uploadGrantedImage(request: Request, env: Env, grantId: string, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const token = request.headers.get('x-image-grant') ?? '';
  const grant = token ? await imageGrantRow(env, grantId, token) : null;
  const lease = grant ? await findLease(env, grant.taskId, grant.leaseToken) : null;
  if (!grant || grant.status !== 'issued' || Date.parse(grant.expiresAt) <= Date.now() || !lease || lease.executionMode !== executionMode) return error('图片授权无效、已过期或模式不匹配。', 409);
  if (request.headers.get('content-type')?.split(';')[0].toLowerCase() !== grant.contentType) return error('图片 Content-Type 不匹配。');
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > grant.byteSize || !request.body) return error('图片大小或请求体无效。');
  const hasher = new IncrementalSha256();
  let bytes = 0;
  const hashAndForward = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > grant.byteSize) throw new Error('上传图片超过大小限制。');
      hasher.update(chunk);
      controller.enqueue(chunk);
    },
  });
  try {
    // R2 requires a known stream length. Cloudflare's FixedLengthStream preserves
    // streaming and rejects a short/long body. Workerd's local Vitest adapter does
    // not expose it, so its bounded fallback buffers no more than the 10 MiB grant.
    const FixedLength = (globalThis as unknown as {
      FixedLengthStream?: new (length: number) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
    }).FixedLengthStream;
    if (FixedLength) {
      let fixed: { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };
      try {
        fixed = new FixedLength(grant.byteSize);
      } catch (cause) {
        throw new ImageUploadFailure('IMAGE_STREAM_CONSTRUCT_FAILED', 'FixedLengthStream construction failed', cause);
      }
      const streamToFixed = request.body.pipeThrough(hashAndForward).pipeTo(fixed.writable).catch((cause) => {
        if (bytes !== grant.byteSize) throw new ImageUploadFailure('IMAGE_STREAM_LENGTH_MISMATCH', 'FixedLengthStream body length mismatch', cause);
        throw new ImageUploadFailure('IMAGE_STREAM_READ_FAILED', 'FixedLengthStream read failed', cause);
      });
      const r2Put = env.IMAGES_BUCKET.put(grant.objectKey, fixed.readable, { httpMetadata: { contentType: grant.contentType, cacheControl: 'public, max-age=31536000, immutable' }, customMetadata: { sha256: grant.sha256 } }).catch((cause) => {
        throw new ImageUploadFailure('R2_PUT_FAILED', 'R2 image upload failed', cause);
      });
      await Promise.all([streamToFixed, r2Put]);
    } else {
      let bounded: ArrayBuffer;
      try {
        bounded = await new Response(request.body.pipeThrough(hashAndForward)).arrayBuffer();
      } catch (cause) {
        throw new ImageUploadFailure('IMAGE_STREAM_READ_FAILED', 'Image stream read failed', cause);
      }
      if (bounded.byteLength !== grant.byteSize) throw new ImageUploadFailure('IMAGE_STREAM_LENGTH_MISMATCH', 'Image body length mismatch');
      try {
        await env.IMAGES_BUCKET.put(grant.objectKey, bounded, { httpMetadata: { contentType: grant.contentType, cacheControl: 'public, max-age=31536000, immutable' }, customMetadata: { sha256: grant.sha256 } });
      } catch (cause) {
        throw new ImageUploadFailure('R2_PUT_FAILED', 'R2 image upload failed', cause);
      }
    }
    const digest = digestToHex(hasher.digest());
    if (bytes !== grant.byteSize || digest !== grant.sha256) {
      await env.IMAGES_BUCKET.delete(grant.objectKey).catch(() => undefined);
      const code = bytes !== grant.byteSize ? 'IMAGE_STREAM_LENGTH_MISMATCH' : 'IMAGE_SHA256_MISMATCH';
      await env.DB.prepare("UPDATE image_upload_grants SET status='rejected',last_error=?,updated_at=? WHERE grant_id=?").bind(code, nowIso(), grantId).run();
      return error('图片哈希或大小不匹配。', 422);
    }
    return ok({ ok: true, grantId, sha256: grant.sha256, bytes, status: 'uploaded_to_r2_pending_confirmation' });
  } catch (e) {
    const diagnostic = imageUploadDiagnostic(e);
    console.error('collector image upload failed', diagnostic);
    await env.IMAGES_BUCKET.delete(grant.objectKey).catch(() => undefined);
    await env.DB.prepare("UPDATE image_upload_grants SET last_error=?,updated_at=? WHERE grant_id=?").bind(diagnostic, nowIso(), grantId).run();
    return error('图片上传失败。', 502);
  }
}

async function confirmGrantedImage(request: Request, env: Env, grantId: string, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const token = request.headers.get('x-image-grant') ?? '';
  const grant = token ? await imageGrantRow(env, grantId, token) : null;
  const lease = grant ? await findLease(env, grant.taskId, grant.leaseToken) : null;
  if (!grant || Date.parse(grant.expiresAt) <= Date.now() || !['issued', 'uploaded'].includes(grant.status) || !lease || lease.executionMode !== executionMode) return error('图片授权无效、已过期或模式不匹配。', 409);
  const object = await env.IMAGES_BUCKET.head(grant.objectKey);
  if (!object || object.size !== grant.byteSize) {
    const reason = !object ? 'r2_object_missing' : 'r2_object_size_mismatch';
    await env.DB.prepare('UPDATE image_upload_grants SET last_error=?,updated_at=? WHERE grant_id=?').bind(reason, nowIso(), grantId).run();
    return error('R2 对象尚未完成或大小不匹配。', 409);
  }
  const now = nowIso();
  // Confirmation only proves that the R2 object is ready.  Do not create the
  // durable image row here: the article result may still be rejected later
  // (hash, issue, lease, or payload validation).  The image row is created in
  // the same D1 batch as the article and article_images link below so a failed
  // result cannot leave a gallery-visible orphan image.
  const result = await env.DB.prepare("UPDATE image_upload_grants SET status='uploaded',updated_at=?,last_error=NULL WHERE grant_id=?").bind(now, grantId).run();
  if (result.meta.changes !== 1) return error('图片上传确认状态保存失败。', 500);
  return ok({ ok: true, grantId, sha256: grant.sha256, objectKey: grant.objectKey, storageStatus: 'uploaded' });
}

function validArticle(article: unknown): article is CollectorArticleInput {
  if (!article || typeof article !== 'object') return false;
  const value = article as CollectorArticleInput;
  return typeof value.articleKey === 'string' && value.articleKey.length > 0 && typeof value.sourceUrl === 'string'
    && typeof value.title === 'string' && typeof value.body === 'string' && (value.bodyHtml === undefined || typeof value.bodyHtml === 'string')
    && typeof value.contentHash === 'string' && /^[a-f0-9]{64}$/i.test(value.contentHash)
    && typeof value.ingestIdempotencyKey === 'string' && /^[a-f0-9]{64}$/i.test(value.ingestIdempotencyKey)
    && (!value.images || Array.isArray(value.images));
}

type PreparedArticleCommit = {
  statements: D1PreparedStatement[];
};

async function prepareArticleCommit(env: Env, task: LeaseRow, article: CollectorArticleInput, now: string): Promise<PreparedArticleCommit | null> {
  const sourceUrl = new URL(article.sourceUrl);
  if (sourceUrl.origin !== new URL(task.baseUrl).origin || sourceUrl.username || sourceUrl.password || sourceUrl.hash) throw new Error('Article source URL is outside the configured source');
  if (task.executionMode === 'fixture' && (new URL(task.baseUrl).origin !== 'https://fixture.invalid' || !sourceUrl.pathname.startsWith('/fixtures/'))) throw new Error('Fixture article URL is outside the fixed fixture namespace');
  const images = article.images ?? [];
  const payload = taskPayload(task);
  const requiresIssue = payload.requireCurrentIssue === true;
  const currentIssue = typeof payload.currentIssue === 'number' ? payload.currentIssue : undefined;
  const historicalTarget = payload.historicalTarget && typeof payload.historicalTarget === 'object'
    ? payload.historicalTarget as { issueYear?: unknown; issueNo?: unknown } : undefined;
  const isHistorical001 = historicalTarget?.issueYear === 2027 && historicalTarget.issueNo === 1;
  if (historicalTarget && !isHistorical001) throw new Error('Historical target is not supported');
  if (requiresIssue && (currentIssue === undefined || article.issueNo !== currentIssue || task.issueEpoch === null)) throw new Error('Article issue is not bound to the current issue epoch');
  if (isHistorical001) {
    const missingPublishedAtAllowed = task.date === '2027-01-01' && article.publishedAt === undefined;
    if (task.date !== '2027-01-01' || article.issueNo !== 1
      || (!missingPublishedAtAllowed && (!article.publishedAt || !/^2027-\d{2}-\d{2}/u.test(article.publishedAt)))) {
      throw new Error('Historical article is not verified as 2027-001');
    }
    if (!article.articleKey.endsWith('#issue-2027-1')) throw new Error('Historical article identity is not year-scoped');
  }
  if (images.some((image) => image.storageStatus !== 'uploaded' || !image.r2ObjectKey || !supportedImages.has(image.contentType))) throw new Error('Article contains images that are not confirmed uploaded');
  const imageHashes = [...new Set(images.map((image) => image.sha256))];
  const imageRows = imageHashes.length ? await env.DB.prepare(`
    SELECT sha256,object_key AS objectKey,content_type AS contentType,byte_size AS byteSize,1 AS indexed
      FROM images WHERE sha256 IN (${imageHashes.map(() => '?').join(',')}) AND is_deleted=0
    UNION ALL
    SELECT sha256,object_key AS objectKey,content_type AS contentType,byte_size AS byteSize,0 AS indexed
      FROM image_upload_grants WHERE task_id=? AND lease_token=? AND status='uploaded'
        AND sha256 IN (${imageHashes.map(() => '?').join(',')})`)
    .bind(...imageHashes, task.taskId, task.leaseToken, ...imageHashes)
    .all<{ sha256: string; objectKey: string; contentType: string; byteSize: number; indexed: number }>() : { results: [] };
  const indexedByHash = new Map((imageRows.results ?? []).filter((row) => row.indexed === 1).map((row) => [row.sha256, row]));
  const grantByHash = new Map((imageRows.results ?? []).filter((row) => row.indexed === 0).map((row) => [row.sha256, row]));
  const byHash = new Map<string, { objectKey: string; contentType: string; byteSize: number }>();
  for (const hash of imageHashes) {
    const row = indexedByHash.get(hash) ?? grantByHash.get(hash);
    if (row) byHash.set(hash, row);
  }
  if (images.some((image) => !byHash.has(image.sha256))) throw new Error('Article image upload is not confirmed for this task');
  if (images.some((image) => {
    const row = byHash.get(image.sha256);
    const expectedObjectKey = `images/${image.sha256.slice(0, 2)}/${image.sha256}`;
    return !row || image.r2ObjectKey !== row.objectKey || image.r2ObjectKey !== expectedObjectKey
      || image.contentType.toLowerCase() !== row.contentType.toLowerCase() || image.byteLength !== row.byteSize;
  })) throw new Error('Article image metadata does not match the confirmed upload');
  const bodyHtml = article.bodyHtml ?? '';
  const expectedContentHash = await sha256Hex(JSON.stringify({
    title: article.title,
    body: article.body,
    bodyHtml,
    publishedAt: article.publishedAt ?? null,
    imageHashes: images.map((image) => image.sha256),
  }));
  // Accept the pre-HTML hash only for legacy collectors. New collectors must
  // include bodyHtml so a restored detail page is an observable content update.
  const legacyContentHash = await sha256Hex(JSON.stringify({
    title: article.title,
    body: article.body,
    publishedAt: article.publishedAt ?? null,
    imageHashes: images.map((image) => image.sha256),
  }));
  const matchedContentHash = article.contentHash.toLowerCase() === expectedContentHash
    ? expectedContentHash
    : article.contentHash.toLowerCase() === legacyContentHash
      ? legacyContentHash
      : undefined;
  if (!matchedContentHash) throw new Error('Article content hash does not match the submitted content');
  // Current-lottery sources may reuse the same detail URL for every issue.
  // Older GitHub Collector builds submit the rolling URL as articleKey, while
  // newer builds include #issue-N before calculating the idempotency key. Keep
  // the compatibility boundary here so a stale Runner cannot overwrite the
  // prior issue or fail after uploading images.
  const parsingRules = payload.parsingRules;
  const rollingIssuePage = parsingRules && typeof parsingRules === 'object' && !Array.isArray(parsingRules)
    && (parsingRules as Record<string, unknown>).contentPolicy === 'current-lottery';
  const normalizedArticleKey = !isHistorical001 && rollingIssuePage && Number.isSafeInteger(article.issueNo) && Number(article.issueNo) > 0
    ? `${article.articleKey.replace(/#issue-\d+$/iu, '')}#issue-${Number(article.issueNo)}`
    : article.articleKey;
  const expectedIngestKey = await sha256Hex(`article-v1\0${task.sourceKey}\0${task.columnKey}\0${normalizedArticleKey}\0${matchedContentHash}`);
  const legacyIngestKey = await sha256Hex(`article-v1\0${task.sourceKey}\0${task.columnKey}\0${article.sourceUrl}\0${matchedContentHash}`);
  const submittedIngestKey = article.ingestIdempotencyKey.toLowerCase();
  const acceptsLegacyKey = !article.articleKey.includes('#issue-') && submittedIngestKey === legacyIngestKey;
  if (submittedIngestKey !== expectedIngestKey && !acceptsLegacyKey) {
    throw new Error('Article idempotency key does not match the submitted content');
  }
  if (normalizedArticleKey !== article.articleKey) {
    article = { ...article, articleKey: normalizedArticleKey, ingestIdempotencyKey: expectedIngestKey };
  }
  const archiveDate = isHistorical001 && task.date === '2027-01-01'
    ? '2027-01-01'
    : (article.publishedAt && /^\d{4}-\d{2}-\d{2}/.test(article.publishedAt) ? article.publishedAt.slice(0, 10) : null);
  const ledgerExisting = await env.DB.prepare('SELECT status FROM collector_ingest_ledger WHERE ingest_idempotency_key=?').bind(article.ingestIdempotencyKey).first<{ status: string }>();
  if (ledgerExisting?.status === 'committed') return null;

  const guard = `EXISTS (SELECT 1 FROM collection_tasks t
    WHERE t.id=? AND t.lease_token=? AND t.lease_generation=? AND t.status='running'
      AND t.lease_expires_at>? AND t.cancel_requested=0
      AND (?=0 OR (t.issue_epoch=? AND EXISTS (
        SELECT 1 FROM collection_issue_state s WHERE s.lottery_id=? AND s.issue_no=?
          AND s.issue_epoch=t.issue_epoch AND s.status='confirmed'
      ))))`;
  const guardArgs = [task.taskId, task.leaseToken, task.leaseGeneration, now, requiresIssue ? 1 : 0,
    task.issueEpoch ?? 0, 'new_macau_mark_six', currentIssue ?? 0];
  const statements: D1PreparedStatement[] = [];
  if (archiveDate) statements.push(env.DB.prepare(`INSERT INTO archives(archive_date,lottery_id,expires_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(archive_date) DO NOTHING`).bind(archiveDate, 'new_macau_mark_six', `${archiveDate}T23:59:59+08:00`, now));
  for (const image of images) {
    if (indexedByHash.has(image.sha256)) continue;
    const grant = grantByHash.get(image.sha256);
    if (!grant) throw new Error('Article image upload grant is not available');
    statements.push(env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at)
      SELECT ?,?,?,?,?,? WHERE ${guard}
      ON CONFLICT(sha256) DO UPDATE SET is_deleted=0,object_key=excluded.object_key,content_type=excluded.content_type,byte_size=excluded.byte_size`)
      .bind(image.sha256, grant.objectKey, grant.contentType, grant.byteSize, `collector:${task.taskId}`, now, ...guardArgs));
  }
  statements.push(
    env.DB.prepare(`INSERT INTO collector_ingest_ledger(ingest_idempotency_key,task_id,source_id,column_id,source_article_id,content_hash,status,created_at,updated_at)
      SELECT ?,?,?,?,?,?,'received',?,? WHERE ${guard}
      ON CONFLICT(ingest_idempotency_key) DO UPDATE SET status=CASE WHEN collector_ingest_ledger.status='committed' THEN 'committed' ELSE excluded.status END,updated_at=excluded.updated_at`)
      .bind(article.ingestIdempotencyKey, task.taskId, task.sourceId, task.columnId, article.articleKey, article.contentHash, now, now, ...guardArgs),
    env.DB.prepare(`INSERT INTO articles(lottery_id,source_id,source_column_id,category_id,archive_date,source_article_id,title,body_html,body_text,source_url,published_at,collected_at,updated_at,content_hash,review_status,is_prediction,issue_no)
      SELECT 'new_macau_mark_six',?,? ,(SELECT id FROM categories WHERE slug=?),?,?,?,?,?,?,?,?,?,?,'pending_review',CASE WHEN ?=1 THEN 0 ELSE 1 END,? WHERE ${guard}
      ON CONFLICT(source_id,source_article_id) DO UPDATE SET source_column_id=excluded.source_column_id,category_id=excluded.category_id,archive_date=excluded.archive_date,title=excluded.title,body_html=excluded.body_html,body_text=excluded.body_text,source_url=excluded.source_url,published_at=excluded.published_at,collected_at=excluded.collected_at,updated_at=excluded.updated_at,content_hash=excluded.content_hash,is_deleted=0,issue_no=COALESCE(excluded.issue_no,articles.issue_no)
        WHERE articles.issue_no IS NULL OR excluded.issue_no IS NULL OR articles.issue_no=excluded.issue_no`)
    .bind(task.sourceId, task.columnId, task.columnKey, archiveDate, article.articleKey, article.title, bodyHtml, article.body, article.sourceUrl, article.publishedAt ?? null, now, now, article.contentHash, isHistorical001 ? 1 : 0, article.issueNo ?? null, ...guardArgs),
    env.DB.prepare('INSERT INTO collection_write_assertions(assertion_id,ok) VALUES(1,changes()=1)'),
    env.DB.prepare('DELETE FROM collection_write_assertions WHERE assertion_id=1'),
    env.DB.prepare(`DELETE FROM article_images WHERE article_id=(SELECT id FROM articles WHERE source_id=? AND source_article_id=?) AND ${guard}`).bind(task.sourceId, article.articleKey, ...guardArgs),
  );
  for (let index = 0; index < images.length; index++) statements.push(env.DB.prepare(`INSERT INTO article_images(article_id,image_id,sort_order)
    SELECT (SELECT id FROM articles WHERE source_id=? AND source_article_id=?), (SELECT id FROM images WHERE sha256=? AND is_deleted=0), ? WHERE ${guard}`)
    .bind(task.sourceId, article.articleKey, images[index].sha256, index, ...guardArgs));
  statements.push(env.DB.prepare(`INSERT INTO sync_changes(entity_type,entity_id,archive_date,operation,payload_json,created_at,content_version)
      SELECT 'article',(SELECT id FROM articles WHERE source_id=? AND source_article_id=?),?,'upsert',?,?,? WHERE ${guard} AND NOT EXISTS (
      SELECT 1 FROM sync_changes WHERE entity_id=(SELECT id FROM articles WHERE source_id=? AND source_article_id=?) AND entity_type='article' AND operation='upsert' AND content_version=?
    )`).bind(task.sourceId, article.articleKey, archiveDate, JSON.stringify({ title: article.title }), now, article.contentHash, ...guardArgs, task.sourceId, article.articleKey, article.contentHash));
  statements.push(env.DB.prepare(`UPDATE collector_ingest_ledger SET status='committed',response_json=json_object('articleId',(SELECT id FROM articles WHERE source_id=? AND source_article_id=?)),updated_at=?
    WHERE ingest_idempotency_key=? AND ${guard}`).bind(task.sourceId, article.articleKey, now, article.ingestIdempotencyKey, ...guardArgs));
  return { statements };
}

/**
 * A collector uploads R2 bytes before the article transaction is committed.
 * If D1 rejects the result, remove only grants that do not already correspond
 * to a live D1 image row. Shared images are deliberately left untouched.
 */
async function cleanupUncommittedImageGrants(env: Env, taskId: number, leaseToken: string, reason: string): Promise<void> {
  const rows = await env.DB.prepare(`
    SELECT g.grant_id AS grantId,g.object_key AS objectKey,g.sha256
    FROM image_upload_grants g
    WHERE g.task_id=? AND g.lease_token=? AND g.status='uploaded'
      AND NOT EXISTS (SELECT 1 FROM images i WHERE i.sha256=g.sha256 AND i.is_deleted=0)
  `).bind(taskId, leaseToken).all<{ grantId: string; objectKey: string; sha256: string }>();
  for (const row of rows.results ?? []) {
    let cleanupError: string | null = null;
    try {
      await env.IMAGES_BUCKET.delete(row.objectKey);
    } catch (cause) {
      cleanupError = safeImageErrorMessage(cause);
    }
    const detail = cleanupError
      ? `result_commit_failed:${reason.slice(0, 220)};r2_delete_failed:${cleanupError}`
      : `result_commit_failed:${reason.slice(0, 300)}`;
    await env.DB.prepare(`UPDATE image_upload_grants SET status='rejected',last_error=?,updated_at=?
      WHERE grant_id=? AND status='uploaded'`).bind(detail, nowIso(), row.grantId).run();
  }
}

type StorageClassification = 'inserted' | 'updated' | 'duplicate';

async function classifyArticleStorage(env: Env, task: LeaseRow, article: CollectorArticleInput): Promise<StorageClassification> {
  const [existingArticle, existingLedger] = await Promise.all([
    env.DB.prepare('SELECT content_hash AS contentHash FROM articles WHERE source_id=? AND source_article_id=?')
      .bind(task.sourceId, article.articleKey).first<{ contentHash: string }>(),
    env.DB.prepare('SELECT status FROM collector_ingest_ledger WHERE ingest_idempotency_key=?')
      .bind(article.ingestIdempotencyKey).first<{ status: string }>(),
  ]);
  if (existingLedger?.status === 'committed') return 'duplicate';
  if (!existingArticle) return 'inserted';
  return existingArticle.contentHash.toLowerCase() === article.contentHash.toLowerCase() ? 'duplicate' : 'updated';
}

function taskPayload(task: LeaseRow): Record<string, unknown> {
  try {
    const payload = JSON.parse(task.payload) as unknown;
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function cancelStaleIssueTask(env: Env, lease: LeaseRow, runId: string | undefined, expectedIssue: number, actualIssue: number, now: string): Promise<void> {
  const message = `current_issue_changed:${expectedIssue}->${actualIssue}`;
  if (runId) {
    const finalized = await env.DB.prepare(`UPDATE collector_runs SET status='failed',error=?,target_task_status='cancelled',target_task_progress='stale_issue',
      target_finished_at=?,target_last_error=?,updated_at=?
      WHERE run_id=? AND task_id=? AND status='running' AND EXISTS (
        SELECT 1 FROM collection_tasks WHERE id=? AND active_run_id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?
      )`).bind(message, now, message, now, runId, lease.taskId, lease.taskId, runId, lease.leaseToken, now).run();
    if (finalized.meta.changes === 1) return;
  }
  await env.DB.prepare(`UPDATE collection_tasks SET status='cancelled',progress='stale_issue',cancel_requested=1,last_error=?,finished_at=?,updated_at=?,
    lease_token=NULL,lease_expires_at=NULL,dispatch_after=NULL,locked_at=NULL,next_run_at=NULL,retry_after=NULL,resume_state_json=NULL,active_run_id=NULL
    WHERE id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?`).bind(message, now, now, lease.taskId, lease.leaseToken, now).run();
}

type ResultRunRow = { taskId: number; status: string; resultFingerprint: string | null };

async function replayResultIfTerminal(env: Env, taskId: number, runId: string, resultFingerprint: string): Promise<Response | null> {
  const replay = await env.DB.prepare("SELECT status,result_fingerprint AS resultFingerprint FROM collector_runs WHERE run_id=? AND task_id=? AND status IN ('completed','partial','failed','rejected')")
    .bind(runId, taskId).first<{ status: string; resultFingerprint: string | null }>();
  if (!replay) return null;
  // Runs created before 0017 have no fingerprint. Preserve their historical
  // replay behavior while enforcing the conflict contract for new Runs.
  if (replay.resultFingerprint && replay.resultFingerprint !== resultFingerprint) return error('Result 幂等键对应的内容发生冲突。', 409);
  return ok({ ok: true, taskId, status: replay.status, runId, replayed: true });
}

async function replayResultAfterConcurrentFinalization(env: Env, taskId: number, runId: string, resultFingerprint: string): Promise<Response | null> {
  // D1 finalization and the competing request may be scheduled on adjacent
  // isolates under load. Keep the idempotent replay contract stable without
  // changing the conflict contract for a different fingerprint.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const replay = await replayResultIfTerminal(env, taskId, runId, resultFingerprint);
    if (replay) return replay;
    if (attempt < 99) await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  return null;
}

async function discardProvisionalCollectorRun(env: Env, lease: LeaseRow, runId: string, attemptId: string, resultFingerprint: string): Promise<void> {
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM collector_run_attempts
      WHERE run_id=? AND task_id=? AND attempt_id=? AND result_fingerprint=?`)
      .bind(runId, lease.taskId, attemptId, resultFingerprint),
    env.DB.prepare(`DELETE FROM collector_runs
      WHERE run_id=? AND task_id=? AND status='running' AND result_fingerprint=?
        AND NOT EXISTS (SELECT 1 FROM collector_run_attempts a WHERE a.run_id=? )
        AND EXISTS (
        SELECT 1 FROM collection_tasks WHERE id=? AND active_run_id=? AND lease_token=?
          AND status='running' AND cancel_requested=0 AND lease_expires_at>?
      )`).bind(runId, lease.taskId, resultFingerprint, runId, lease.taskId, runId, lease.leaseToken, now),
    env.DB.prepare(`UPDATE collection_tasks SET active_run_id=NULL,updated_at=?
      WHERE id=? AND active_run_id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?
        AND NOT EXISTS (SELECT 1 FROM collector_run_attempts a WHERE a.run_id=?)
        AND NOT EXISTS (SELECT 1 FROM collector_runs r WHERE r.run_id=? AND r.task_id=? AND r.status='running')`)
      .bind(now, lease.taskId, runId, lease.leaseToken, now, runId, runId, lease.taskId),
  ]);
}

async function ensureActiveCollectorRun(env: Env, lease: LeaseRow, runId: string, attemptId: string, now: string, statistics: string, resumeState: string | null, resultFingerprint: string): Promise<Response | null> {
  const result = await env.DB.batch([
    env.DB.prepare(`INSERT INTO collector_runs(run_id,task_id,status,statistics_json,resume_state_json,result_fingerprint,created_at,updated_at)
      SELECT ?,?,'running',?,?,?,?,? WHERE EXISTS (
        SELECT 1 FROM collection_tasks WHERE id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?
          AND (active_run_id IS NULL OR active_run_id=?))
      ON CONFLICT(run_id) DO NOTHING`).bind(runId, lease.taskId, statistics, resumeState, resultFingerprint, now, now, lease.taskId, lease.leaseToken, now, runId),
    env.DB.prepare(`UPDATE collector_runs SET result_fingerprint=COALESCE(result_fingerprint,?)
      WHERE run_id=? AND task_id=? AND status='running' AND (result_fingerprint IS NULL OR result_fingerprint=?)`)
      .bind(resultFingerprint, runId, lease.taskId, resultFingerprint),
    env.DB.prepare(`UPDATE collection_tasks SET active_run_id=?,updated_at=?
      WHERE id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?
        AND (active_run_id IS NULL OR active_run_id=?)
        AND EXISTS (SELECT 1 FROM collector_runs WHERE run_id=? AND task_id=? AND status='running' AND result_fingerprint=?)`)
      .bind(runId, now, lease.taskId, lease.leaseToken, now, runId, runId, lease.taskId, resultFingerprint),
    env.DB.prepare(`INSERT INTO collector_run_attempts(run_id,attempt_id,task_id,result_fingerprint,created_at,updated_at)
      SELECT ?,?,?,?,?,? WHERE EXISTS (
        SELECT 1 FROM collection_tasks WHERE id=? AND lease_token=? AND status='running'
          AND cancel_requested=0 AND lease_expires_at>? AND active_run_id=?
      ) AND EXISTS (
        SELECT 1 FROM collector_runs WHERE run_id=? AND task_id=? AND status='running' AND result_fingerprint=?
      ) ON CONFLICT(attempt_id) DO NOTHING`)
      .bind(runId, attemptId, lease.taskId, resultFingerprint, now, now, lease.taskId, lease.leaseToken, now, runId, runId, lease.taskId, resultFingerprint),
  ]);
  if (result[1].meta.changes !== 1) {
    const conflict = await env.DB.prepare('SELECT status,result_fingerprint AS resultFingerprint FROM collector_runs WHERE run_id=? AND task_id=?')
      .bind(runId, lease.taskId).first<{ status: string; resultFingerprint: string | null }>();
    if (conflict?.status === 'running' && conflict.resultFingerprint && conflict.resultFingerprint !== resultFingerprint) return error('Result 幂等键对应的内容发生冲突。', 409);
    return error('任务没有可用的活动 Run 或租约已失效。', 409);
  }
  if (result[2].meta.changes !== 1 || result[3].meta.changes !== 1) return error('任务没有可用的活动 Run 或租约已失效。', 409);
  return null;
}

async function checkLiveCurrentIssue(env: Env, lease: LeaseRow, runId?: string): Promise<{ resolution: CurrentIssueBinding } | { response: Response; code: string }> {
  const payload = taskPayload(lease);
  if (payload.requireCurrentIssue !== true) return { resolution: { latestDrawIssue: 0, targetIssue: 0, openTime: '', latestDrawDate: '', resolvedAt: '', basis: 'latest-draw-today', source: 'not-required', issueEpoch: 0 } };
  const expectedIssue = Number(payload.currentIssue);
  if (!Number.isSafeInteger(expectedIssue) || expectedIssue < 1 || expectedIssue > 9999) return { response: error('current_issue_unavailable', 409), code: 'current_issue_unavailable' };
  if (lease.issueEpoch === null) return { response: error('issue_epoch_missing', 409), code: 'issue_epoch_missing' };
  const resolution = await resolveCurrentIssue(env);
  if (!resolution) return { response: error('current_issue_unavailable', 503), code: 'current_issue_unavailable' };
  let binding: CurrentIssueBinding;
  try {
    binding = await persistCurrentIssueState(env, resolution);
  } catch {
    return { response: error('current_issue_state_unavailable', 503), code: 'current_issue_state_unavailable' };
  }
  if (binding.targetIssue !== expectedIssue) {
    await cancelStaleIssueTask(env, lease, runId, expectedIssue, binding.targetIssue, nowIso());
    return { response: error('current_issue_changed', 409), code: 'current_issue_changed' };
  }
  const bound = await env.DB.prepare(`UPDATE collection_tasks SET issue_epoch=?,updated_at=?
    WHERE id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?
      AND (issue_epoch IS NULL OR issue_epoch=?)`).bind(binding.issueEpoch, nowIso(), lease.taskId, lease.leaseToken, nowIso(), binding.issueEpoch).run();
  if (bound.meta.changes !== 1) {
    // D1 may report zero changed rows for an idempotent UPDATE whose guarded
    // row already carries this epoch. Re-read the guard before treating it as
    // a stale lease; otherwise legal concurrent identical Results can receive
    // a false issue_epoch_binding_mismatch.
    const alreadyBound = await env.DB.prepare(`SELECT issue_epoch AS issueEpoch FROM collection_tasks
      WHERE id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>? AND issue_epoch=?`)
      .bind(lease.taskId, lease.leaseToken, nowIso(), binding.issueEpoch).first<{ issueEpoch: number }>();
    if (alreadyBound?.issueEpoch === binding.issueEpoch) {
      lease.issueEpoch = binding.issueEpoch;
      return { resolution: binding };
    }
    await cancelStaleIssueTask(env, lease, runId, expectedIssue, binding.targetIssue, nowIso());
    return { response: error('issue_epoch_binding_mismatch', 409), code: 'issue_epoch_binding_mismatch' };
  }
  lease.issueEpoch = binding.issueEpoch;
  return { resolution: binding };
}

async function revalidateCurrentIssue(request: Request, env: Env, taskId: number, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const body = await jsonBody(request);
  const token = typeof body?.leaseToken === 'string' ? body.leaseToken : '';
  const runId = typeof body?.runId === 'string' && body.runId.length <= 120 ? body.runId : undefined;
  if (!body || !token) return error('leaseToken 缺失。');
  const lease = await findLease(env, taskId, token);
  if (!lease || lease.cancelRequested || lease.executionMode !== executionMode) return error('任务租约已失效或模式不匹配。', 409);
  const payload = taskPayload(lease);
  const expectedIssue = Number(payload.currentIssue);
  const requestedIssue = Number(body.expectedIssue);
  if (payload.requireCurrentIssue === true && (!Number.isSafeInteger(requestedIssue) || requestedIssue !== expectedIssue)) return error('current_issue_binding_mismatch', 409);
  if (runId) {
    const run = await env.DB.prepare('SELECT task_id AS taskId,status FROM collector_runs WHERE run_id=?').bind(runId).first<{ taskId: number; status: string }>();
    if (!run || run.taskId !== taskId || run.status !== 'running') return error('Run 标识无效或已结束。', 409);
  }
  const result = await checkLiveCurrentIssue(env, lease, runId);
  if ('response' in result) return result.response;
  return ok({ ok: true, taskId, runId, currentIssue: Number.isSafeInteger(expectedIssue) ? expectedIssue : undefined, issueEpoch: result.resolution.issueEpoch, status: 'unchanged', checkedAt: result.resolution.resolvedAt });
}

async function submitResult(request: Request, env: Env, taskId: number, executionMode: ExecutionMode = 'normal'): Promise<Response> {
  const body = await jsonBody(request);
  if (!body) return error('请求体无效。');
  const token = typeof body?.leaseToken === 'string' ? body.leaseToken : '';
  const runId = typeof body?.runId === 'string' && body.runId.length <= 120 ? body.runId : '';
  const effectiveRunId = runId || crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const status = body.status;
  if (status !== 'completed' && status !== 'partial' && status !== 'failed') return error('结果状态无效。');
  const articles = Array.isArray(body.articles) ? body.articles : [];
  if (articles.length > maxArticlesPerResult || articles.some((article) => !validArticle(article))) return error('采集文章结果无效。');
  let resume: string | null;
  let statistics: string;
  try {
    resume = body.resumeState === undefined ? null : boundedJson(body.resumeState, 32768, 'resumeState');
    statistics = boundedJson(body.statistics ?? {}, 32768, 'statistics');
  } catch (e) {
    return error(e instanceof Error ? e.message : String(e));
  }
  const resultFingerprint = await sha256Hex(JSON.stringify({
    status,
    articles,
    resumeState: resume,
    // Statistics are observational and may be represented differently by a
    // retrying client; they must not turn an otherwise identical Result into
    // an idempotency conflict.
    error: body.error ?? null,
  }));
  let hadActiveRunBeforeEnsure = false;
  if (runId) {
    const existing = await env.DB.prepare('SELECT task_id AS taskId,status,result_fingerprint AS resultFingerprint FROM collector_runs WHERE run_id=?').bind(effectiveRunId).first<ResultRunRow>();
    if (existing && existing.taskId !== taskId) return error('Run 标识与任务不匹配。', 409);
    if (existing && ['completed', 'partial', 'failed', 'rejected'].includes(existing.status)) {
      return (await replayResultIfTerminal(env, taskId, effectiveRunId, resultFingerprint)) ?? error('Result 终态不存在。', 409);
    }
    hadActiveRunBeforeEnsure = existing?.status === 'running';
    if (existing?.resultFingerprint && existing.resultFingerprint !== resultFingerprint) return error('Result 幂等键对应的内容发生冲突。', 409);
    const active = await env.DB.prepare("SELECT run_id AS runId FROM collector_runs WHERE task_id=? AND status='running' AND updated_at>? AND run_id<>?").bind(taskId, collectorRunActiveSince(env), effectiveRunId).first<{ runId: string }>();
    if (active) return error('任务已有其他运行中的 Run。', 409);
    if (executionMode === 'fixture' && !existing) return error('Fixture 结果必须先建立有效的 Run。', 409);
  } else if (executionMode === 'fixture') {
    return error('Fixture 结果必须包含 runId。', 400);
  }
  const lease = token ? await findLease(env, taskId, token) : null;
  if (!lease || lease.cancelRequested || lease.executionMode !== executionMode) {
    if (runId) {
      const replay = await replayResultIfTerminal(env, taskId, effectiveRunId, resultFingerprint);
      if (replay) return replay;
    }
    return error('任务租约已失效、已取消或模式不匹配。', 409);
  }
  const now = nowIso();
  let resultRunEnsured = false;
  try {
    const limits = taskLimits(lease.payload);
    if (status === 'completed' || status === 'partial') {
      const imageCount = (articles as CollectorArticleInput[]).reduce((sum, article) => sum + (article.images?.length ?? 0), 0);
      const articleCeiling = limits.articleLimit ?? limits.maxArticles;
      const imageCeiling = limits.imageLimit ?? limits.maxImages;
      if (articles.length > articleCeiling) return error('采集结果超过允许的文章安全上限。', 422);
      if (imageCount > imageCeiling) return error('采集结果超过允许的图片安全上限。', 422);
    }
    const ensured = await ensureActiveCollectorRun(env, lease, effectiveRunId, attemptId, now, statistics, resume, resultFingerprint);
    if (ensured) {
      const replay = await replayResultAfterConcurrentFinalization(env, taskId, effectiveRunId, resultFingerprint);
      return replay ?? ensured;
    }
    resultRunEnsured = true;
    if (status === 'completed' || status === 'partial') {
      const currentIssue = await checkLiveCurrentIssue(env, lease, runId);
      if ('response' in currentIssue) {
        if (currentIssue.code === 'issue_epoch_binding_mismatch') {
          const replay = await replayResultAfterConcurrentFinalization(env, taskId, effectiveRunId, resultFingerprint);
          if (replay) return replay;
        }
        if (currentIssue.code !== 'current_issue_changed' && !hadActiveRunBeforeEnsure) {
          await discardProvisionalCollectorRun(env, lease, effectiveRunId, attemptId, resultFingerprint).catch(() => undefined);
        }
        return currentIssue.response;
      }
    }
    const articleWriteStatements: D1PreparedStatement[] = [];
    const storageCounts = { insertedArticleCount: 0, updatedArticleCount: 0, deduplicatedArticleCount: 0 };
    if (status === 'completed' || status === 'partial') {
      for (const article of articles as CollectorArticleInput[]) {
        const classification = await classifyArticleStorage(env, lease, article);
        const prepared = await prepareArticleCommit(env, lease, article, now);
        if (!prepared) {
          storageCounts.deduplicatedArticleCount += 1;
          continue;
        }
        articleWriteStatements.push(...prepared.statements);
        if (classification === 'inserted') storageCounts.insertedArticleCount += 1;
        else if (classification === 'updated') storageCounts.updatedArticleCount += 1;
        else storageCounts.deduplicatedArticleCount += 1;
      }
    }
    if (status === 'completed' || status === 'partial') {
      const parsedStatistics = JSON.parse(statistics) as unknown;
      const statisticsObject = parsedStatistics && typeof parsedStatistics === 'object' && !Array.isArray(parsedStatistics)
        ? parsedStatistics as Record<string, unknown> : {};
      statistics = JSON.stringify({ ...statisticsObject, ...storageCounts });
    }
    const retryableFailure = status === 'failed' && lease.retryCount + 1 < 5;
    const next = status === 'partial' ? new Date(Date.now() + 60_000).toISOString()
      : retryableFailure ? new Date(Date.now() + 60_000 * 2 ** lease.retryCount).toISOString() : null;
    const taskStatus = status === 'completed' ? 'succeeded' : status === 'partial' || retryableFailure ? 'queued' : 'failed';
    const taskProgress = status === 'completed' ? 'result_committed' : status === 'partial' ? 'partial' : retryableFailure ? 'retry_wait' : 'failed';
    const finishedAt = status === 'completed' || (status === 'failed' && !retryableFailure) ? now : null;
    const message = status === 'completed' ? null : String(body.error ?? `collector reported ${status}`).slice(0, 1000);
    const finalizationIndex = articleWriteStatements.length;
    const finalization = env.DB.prepare(`UPDATE collector_runs SET result_fingerprint=COALESCE(result_fingerprint,?),status=?,statistics_json=?,resume_state_json=?,error=?,
        target_task_status=?,target_task_progress=?,target_next_run_at=?,target_retry_after=?,target_finished_at=?,target_last_error=?,target_retry_count_delta=?,updated_at=?
      WHERE run_id=? AND task_id=? AND status='running' AND EXISTS (
        SELECT 1 FROM collection_tasks WHERE id=? AND active_run_id=? AND lease_token=? AND status='running' AND cancel_requested=0 AND lease_expires_at>?
      ) AND (result_fingerprint IS NULL OR result_fingerprint=?)`).bind(
      resultFingerprint, status, statistics, status === 'completed' ? null : resume, message, taskStatus, taskProgress, next, next, finishedAt, message,
      status === 'failed' ? 1 : 0, now, effectiveRunId, taskId, taskId, effectiveRunId, token, now, resultFingerprint,
    );
    const batch = await env.DB.batch([...articleWriteStatements, finalization]);
    const finalizationResult = batch[finalizationIndex];
    if (finalizationResult?.meta.changes !== 1) {
      const replay = await replayResultAfterConcurrentFinalization(env, taskId, effectiveRunId, resultFingerprint);
      if (replay) return replay;
      await cleanupUncommittedImageGrants(env, taskId, token, '任务终态无法原子提交').catch(() => undefined);
      return error('任务终态无法原子提交，租约可能已失效。', 409);
    }
    return ok({ ok: true, taskId, status, runId: effectiveRunId });
  } catch (e) {
    // A guarded article batch can fail after the control-plane epoch changes.
    // Re-read the D1 authority before returning a generic validation error so
    // the old task is cancelled and the caller receives the safe conflict or
    // fail-closed response. If the epoch is unchanged, preserve the original
    // failure for retry/idempotency diagnostics.
    try {
      const live = await checkLiveCurrentIssue(env, lease, runId || undefined);
      if ('response' in live && [409, 503].includes(live.response.status)) {
        if (live.code === 'issue_epoch_binding_mismatch') {
          const replay = await replayResultAfterConcurrentFinalization(env, taskId, effectiveRunId, resultFingerprint);
          if (replay) return replay;
        }
        if (resultRunEnsured && !hadActiveRunBeforeEnsure) {
          await discardProvisionalCollectorRun(env, lease, effectiveRunId, attemptId, resultFingerprint).catch(() => undefined);
        }
        await cleanupUncommittedImageGrants(env, taskId, token, live.code).catch(() => undefined);
        return live.response;
      }
    } catch {
      // Keep the original error when the diagnostic re-check itself fails.
    }
    if (resultRunEnsured && !hadActiveRunBeforeEnsure) {
      await discardProvisionalCollectorRun(env, lease, effectiveRunId, attemptId, resultFingerprint).catch(() => undefined);
    }
    await cleanupUncommittedImageGrants(env, taskId, token, e instanceof Error ? e.message : String(e)).catch(() => undefined);
    return error(e instanceof Error ? e.message : String(e), 422);
  }
}

async function handleFixtureCollectorApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (env.WORKER_ENVIRONMENT !== 'preview' || env.FIXTURE_API_ENABLED !== 'true') return error('fixture collector is disabled', 404);
  if (!env.COLLECTOR_FIXTURE_TOKEN) return error('fixture collector is not configured', 503);
  if (!fixtureAuthorized(request, env)) return error('fixture collector authorization required', 401);
  if (url.pathname === '/api/collector/fixture/runs/start' && request.method === 'POST') return startCollectorRun(request, env, 'fixture');
  if (url.pathname === '/api/collector/fixture/runs/status' && request.method === 'POST') return finishCollectorRun(request, env, 'fixture');
  if (url.pathname === '/api/collector/fixture/tasks/claim' && request.method === 'POST') return claimTasks(request, env, 'fixture');
  const progressId = taskIdFromPath(url.pathname, '/api/collector/fixture/tasks');
  if (progressId !== null && url.pathname.endsWith('/progress') && request.method === 'POST') return saveProgress(request, env, progressId, 'fixture');
  if (progressId !== null && url.pathname.endsWith('/current-issue') && request.method === 'POST') return revalidateCurrentIssue(request, env, progressId, 'fixture');
  if (progressId !== null && url.pathname.endsWith('/result') && request.method === 'POST') return submitResult(request, env, progressId, 'fixture');
  const grantTaskId = taskIdFromPath(url.pathname, '/api/collector/fixture/tasks');
  if (grantTaskId !== null && url.pathname.endsWith('/image-grants') && request.method === 'POST') return issueImageGrants(request, env, grantTaskId, 'fixture');
  const imageMatch = url.pathname.match(/^\/api\/collector\/fixture\/images\/([^/]+)(\/complete)?$/);
  if (imageMatch && request.method === 'PUT' && !imageMatch[2]) return uploadGrantedImage(request, env, imageMatch[1], 'fixture');
  if (imageMatch && request.method === 'POST' && imageMatch[2]) return confirmGrantedImage(request, env, imageMatch[1], 'fixture');
  return error('fixture collector endpoint not found', 404);
}

export async function handleCollectorApi(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname.startsWith('/api/collector/fixture/auth/')) return handleFixtureAuthProbe(request, env, url);
  if (url.pathname.startsWith('/api/collector/fixture/')) return handleFixtureCollectorApi(request, env, url);
  if (!(env.COLLECTOR_API_TOKEN ?? env.COLLECTOR_INGEST_TOKEN)) return error('采集器接口尚未配置。', 503);
  if (!collectorAuthorized(request, env)) return error('collector authorization required', 401);
  if (url.pathname === '/api/collector/runs/queued' && request.method === 'POST') return queueCollectorRun(request, env);
  if (url.pathname === '/api/collector/runs/start' && request.method === 'POST') return startCollectorRun(request, env);
  if (url.pathname === '/api/collector/runs/status' && request.method === 'POST') return finishCollectorRun(request, env);
  if (url.pathname === '/api/collector/tasks/claim' && request.method === 'POST') return claimTasks(request, env);
  const progressId = taskIdFromPath(url.pathname, '/api/collector/tasks');
  if (progressId !== null && url.pathname.endsWith('/progress') && request.method === 'POST') return saveProgress(request, env, progressId);
  if (progressId !== null && url.pathname.endsWith('/current-issue') && request.method === 'POST') return revalidateCurrentIssue(request, env, progressId);
  if (progressId !== null && url.pathname.endsWith('/result') && request.method === 'POST') return submitResult(request, env, progressId);
  const grantTaskId = taskIdFromPath(url.pathname, '/api/collector/tasks');
  if (grantTaskId !== null && url.pathname.endsWith('/image-grants') && request.method === 'POST') return issueImageGrants(request, env, grantTaskId);
  const imageMatch = url.pathname.match(/^\/api\/collector\/images\/([^/]+)(\/complete)?$/);
  if (imageMatch && request.method === 'PUT' && !imageMatch[2]) return uploadGrantedImage(request, env, imageMatch[1]);
  if (imageMatch && request.method === 'POST' && imageMatch[2]) return confirmGrantedImage(request, env, imageMatch[1]);
  return error('采集器接口不存在。', 404);
}
