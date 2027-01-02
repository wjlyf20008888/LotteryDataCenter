import { storeImageFromResponse } from './collector';
import { createD1UsageTracker, recordResourceUsage } from './resource-monitor';
import { COMMENT_RUNNER_CRONS, COMMENT_RUNNER_DELAY_TOLERANCE_MS, planCommentRunner } from './comment-runner-schedule';
import { JINNIU_BASE_URL } from '../../collector/src/parsing/jinniu-rules';
import { isCommentSchedulerEffective } from './collection-control';
import { classifyCommentCategory, filterComment, nextCommentBackoffSeconds, type CommentDraft } from './jinniu-comment-sync';
import { jsonResponse, LOTTERY_ID, type Env } from './domain';

type RunnerEnv = Env & { COMMENT_RUNNER_ACTIVE?: string };
type Trigger = 'manual' | 'scheduled';
type Status = 'completed' | 'partial';
export interface CommentRunnerScan {
  page: number; lastId?: string; lastTop?: number; offset: number;
  anchorKey?: string; newestKey?: string; newestPostedAt?: string; legacy?: true; retentionCutoff?: string;
  searchingBoundary?: true; boundaryPage?: number; boundarySeen?: true; restartCount?: number;
}
export interface CommentRunnerCursor {
  schemaVersion: 1; runnerVersion?: 1; pageUrl: string; lastCommentKey?: string;
  newestPostedAt?: string; updatedAt?: string; scan?: CommentRunnerScan; reconciliation?: CommentReconciliation;
  /** Observed source head only, not a gap-free traversal watermark. */
  freshHead?: { version: 1; newestKey: string; newestPostedAt: string; checkedAt: string; pageComplete: boolean };
}
export interface CommentReconciliation {
  version: 1; state: 'pending' | 'scanning' | 'blocked'; nextDueAt: string;
  cycleStartedAt?: string; retentionCutoff?: string; lastTraversalEndedAt?: string; coverageGapBefore?: string;
  scan?: { page: number; lastId?: string; lastTop?: number; offset: number; anchorKey?: string; restartCount?: number };
}
interface Target { sourceId: number; columnId: number }
interface ContextRow extends Target {
  listUrl: string; baseUrl: string; cursorJson: string | null;
  rulesJson: string | null; rulesVersion: number | null; lastRunId: string | null; lastRunStatus: string | null;
  syncStatus: string | null;
}
interface Issue { issueNo: number; epoch: number }
interface RunRow {
  runId: string; sourceId: number; columnId: number; status: string; startedAt: string;
  discovered: number; inserted: number; updated: number;
}
interface Lease {
  runId: string; sourceId: number; columnId: number; slotKey: string; startedAt: string;
  issueNo: number; epoch: number; rulesVersion: number; listUrl: string;
  reconciliationStartedAt?: string; reconciliationRetentionCutoff?: string; currentRetentionCutoff?: string;
  headStatus?: 'idle' | 'backoff' | 'error'; cursorHash?: string;
}
const LEASE_MS = 600_000;
const RECONCILIATION_INTERVAL_MS = 15 * 60_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_COMMENTS = 50;
const MAX_IMAGES = 10;
const PATH = '/api/collector/comments/';

// D1 first() returns the row without metadata. Route it through all() so the
// request tracker sees the same query's metadata, including in shared helpers.
function measuredFirstDatabase(tracker: ReturnType<typeof createD1UsageTracker>, coverage: { unreportedSqlStatements: number }): D1Database {
  const db = tracker.db;
  // A rejected D1 operation has no result metadata. Count submitted statements
  // and mark their usage as unavailable instead of silently omitting them.
  const unreported = (count: number) => {
    coverage.unreportedSqlStatements += count;
    tracker.results.push(Array.from({ length: count }, () => null));
  };
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const execute = async (method: 'all' | 'run' | 'raw', args: unknown[]) => {
      try { return await Reflect.apply(statement[method], statement, args); }
      catch (error) { unreported(1); throw error; }
    };
    const wrapped = new Proxy(statement, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values));
        if (key === 'first') return async (column?: string) => {
          const result = await execute('all', []) as D1Result<Record<string, unknown>>;
          const row = result.results?.[0] ?? null;
          if (column === undefined || row === null) return row;
          if (!(column in row)) throw new Error('D1_COLUMN_NOT_FOUND');
          return row[column];
        };
        if (key === 'all' || key === 'run' || key === 'raw') return (...args: unknown[]) => execute(key, args);
        return Reflect.get(target, key, target);
      },
    });
    statements.set(wrapped, statement);
    return wrapped;
  };
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql));
      if (key === 'batch') return async (batch: D1PreparedStatement[]) => {
        try { return await target.batch(batch.map((s) => statements.get(s) ?? s)); }
        catch (error) { unreported(batch.length); throw error; }
      };
      return Reflect.get(target, key, target);
    },
  });
}

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
function fail(status: number, code: string): never { throw new ApiError(status, code); }
function reply(value: unknown, status = 200): Response {
  return jsonResponse(value, status, { 'cache-control': 'no-store' });
}
export function isCommentRunnerActive(env: RunnerEnv): boolean {
  return env.WORKER_ENVIRONMENT === 'preview' && env.COMMENT_RUNNER_ACTIVE === 'true';
}
export async function isCommentRunnerScheduledEnabled(env: RunnerEnv): Promise<boolean> {
  return isCommentRunnerActive(env) && await isCommentSchedulerEffective(env);
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_object');
  return value as Record<string, unknown>;
}
function positive(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail(400, 'invalid_id');
  return value;
}
function stringValue(value: unknown, max: number, code: string, required = true): string {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) fail(400, code);
  return value;
}
function optionalString(value: unknown, max: number, code: string): string | undefined {
  return value == null ? undefined : stringValue(value, max, code);
}
function nonnegative(value: unknown, max: number, code: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) fail(400, code);
  return value;
}
function dateString(value: unknown): string {
  const text = stringValue(value, 64, 'invalid_date');
  if (!Number.isFinite(Date.parse(text))) fail(400, 'invalid_date');
  return text;
}
async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) fail(415, 'json_required');
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) fail(413, 'body_too_large');
  const reader = request.body?.getReader();
  if (!reader) fail(400, 'invalid_json');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_BODY_BYTES) { await reader.cancel(); fail(413, 'body_too_large'); }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return record(JSON.parse(new TextDecoder().decode(bytes))); }
  catch (error) { if (error instanceof ApiError) throw error; return fail(400, 'invalid_json'); }
}
async function hash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function b64(bytes: Uint8Array): string {
  let s = '';
  for (const byte of bytes) s += String.fromCharCode(byte);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}
function unb64(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) fail(401, 'invalid_lease');
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch { return fail(401, 'invalid_lease'); }
}
async function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function signLease(secret: string, lease: Lease): Promise<string> {
  const payload = b64(new TextEncoder().encode(JSON.stringify(lease)));
  const signature = await crypto.subtle.sign('HMAC', await signingKey(secret), new TextEncoder().encode('comment-runner-v1.' + payload));
  return payload + '.' + b64(new Uint8Array(signature));
}
async function verifyLease(secret: string, token: unknown): Promise<Lease> {
  const parts = stringValue(token, 4096, 'invalid_lease').split('.');
  if (parts.length !== 2) fail(401, 'invalid_lease');
  const valid = await crypto.subtle.verify('HMAC', await signingKey(secret), unb64(parts[1]), new TextEncoder().encode('comment-runner-v1.' + parts[0]));
  if (!valid) fail(401, 'invalid_lease');
  try { return JSON.parse(new TextDecoder().decode(unb64(parts[0]))) as Lease; }
  catch { return fail(401, 'invalid_lease'); }
}
function slot(value: unknown, trigger?: Trigger): string {
  const s = stringValue(value, 120, 'invalid_slot');
  const base = baseSlot(s);
  const manual = /^comments:manual:(?:[1-9]\d*|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.test(base);
  const timestamp = base.slice('comments:slot:'.length);
  const scheduled = /^comments:slot:\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/.test(base) &&
    Number.isFinite(Date.parse(timestamp)) && new Date(timestamp).toISOString() === timestamp;
  if ((!manual && !scheduled) || (trigger === 'manual' && !manual) || (trigger === 'scheduled' && !scheduled)) fail(400, 'invalid_slot');
  return s;
}
function baseSlot(slotKey: string): string { return slotKey.endsWith(':reconcile') ? slotKey.slice(0, -':reconcile'.length) : slotKey; }
function isReconciliationSlot(slotKey: string): boolean { return slotKey.endsWith(':reconcile'); }
function requireCurrentScheduledSlot(slotKey: string): void {
  const expectedSlot = baseSlot(slotKey);
  const now = new Date();
  if (isReconciliationSlot(slotKey)) {
    const recognized = COMMENT_RUNNER_CRONS.some((schedule) => {
      const plan = planCommentRunner({ event: 'schedule', schedule, runAttempt: '1', createdAt: now, now });
      return plan.run && plan.key === expectedSlot;
    });
    if (!recognized) fail(409, 'slot_expired');
    return;
  }
  const plannedTimestamp = expectedSlot.slice('comments:slot:'.length);
  const plannedAt = new Date(plannedTimestamp);
  const delay = now.getTime() - plannedAt.getTime();
  if (!Number.isFinite(plannedAt.getTime()) || delay < 0 || delay > COMMENT_RUNNER_DELAY_TOLERANCE_MS) {
    fail(409, 'slot_expired');
  }
  const recognized = COMMENT_RUNNER_CRONS.some((schedule) => {
    const plan = planCommentRunner({ event: 'schedule', schedule, runAttempt: '1', createdAt: plannedAt, now });
    return plan.run && plan.key === expectedSlot;
  });
  if (!recognized) fail(409, 'slot_expired');
}
async function runKey(slotKey: string, target: Target): Promise<string> {
  return 'cr:' + await hash(slotKey) + ':' + target.sourceId + ':' + target.columnId;
}
function sourcePage(base: string, list: string): boolean {
  try {
    const a = new URL(base), b = new URL(list);
    return a.protocol === 'https:' && b.protocol === 'https:' && !a.username && !a.password &&
      !b.username && !b.password && !b.hash && a.origin === b.origin &&
      b.origin === new URL(JINNIU_BASE_URL).origin && b.pathname === '/pinglun.html';
  } catch { return false; }
}
function parseObject(text: string | null): Record<string, unknown> {
  if (!text) return {};
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}
async function issueState(env: Env): Promise<Issue | null> {
  const row = await env.DB.prepare("SELECT issue_no AS issueNo,issue_epoch AS epoch FROM collection_issue_state WHERE lottery_id=? AND status='confirmed'")
    .bind(LOTTERY_ID).first<Issue>();
  return row && Number.isSafeInteger(row.issueNo) && row.issueNo > 0 && Number.isSafeInteger(row.epoch) ? row : null;
}
async function getContext(env: Env, target: Target): Promise<ContextRow | null> {
  return await env.DB.prepare("SELECT c.source_id AS sourceId,c.id AS columnId,c.list_url AS listUrl,s.base_url AS baseUrl,st.cursor_json AS cursorJson,st.status AS syncStatus,r.rules_json AS rulesJson,r.rules_version AS rulesVersion,lr.run_id AS lastRunId,lr.status AS lastRunStatus FROM source_columns c JOIN sources s ON s.id=c.source_id LEFT JOIN comment_sync_state st ON st.source_id=c.source_id AND st.column_id=c.id LEFT JOIN comment_filter_rules r ON r.source_id=c.source_id AND r.column_id=c.id LEFT JOIN comment_sync_runs lr ON lr.run_id=(SELECT x.run_id FROM comment_sync_runs x WHERE x.source_id=c.source_id AND x.column_id=c.id ORDER BY x.started_at DESC,x.rowid DESC LIMIT 1) WHERE c.source_id=? AND c.id=? AND c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved'")
    .bind(target.sourceId, target.columnId).first<ContextRow>();
}
function getCursor(row: ContextRow): CommentRunnerCursor | null {
  const cursor = parseObject(row.cursorJson);
  if (cursor.schemaVersion === 1 && cursor.pageUrl === row.listUrl && cursor.runnerVersion === 1)
    return cursor as unknown as CommentRunnerCursor;
  // Preserve the old checkpoint identity. The Runner verifies it against
  // stored comments before accepting it as a migration boundary.
  if ((cursor.schemaVersion === 1 && cursor.pageUrl === row.listUrl) || (row.lastRunId && !row.lastRunId.startsWith('cr:')))
    return { schemaVersion: 1, runnerVersion: 1, pageUrl: row.listUrl,
      lastCommentKey: cursor.schemaVersion === 1 && cursor.pageUrl === row.listUrl
        && typeof cursor.lastCommentKey === 'string' ? cursor.lastCommentKey : undefined,
      newestPostedAt: typeof cursor.newestPostedAt === 'string' ? cursor.newestPostedAt : undefined,
      scan: { page: 1, offset: 0, legacy: true } };
  return null;
}
function isoTime(value: unknown): string {
  const text = dateString(value);
  if (new Date(text).toISOString() !== text) fail(400, 'invalid_reconciliation');
  return text;
}
function parseReconciliation(value: unknown): CommentReconciliation {
  const r = record(value);
  if (r.version !== 1 || (r.state !== 'pending' && r.state !== 'scanning' && r.state !== 'blocked')) fail(400, 'invalid_reconciliation');
  const out: CommentReconciliation = { version: 1, state: r.state, nextDueAt: isoTime(r.nextDueAt) };
  for (const key of ['cycleStartedAt', 'retentionCutoff', 'lastTraversalEndedAt', 'coverageGapBefore'] as const) {
    if (r[key] != null) out[key] = isoTime(r[key]);
  }
  if (r.scan != null) {
    const s = record(r.scan), page = positive(s.page);
    if (page > 10000) fail(400, 'invalid_reconciliation_scan');
    out.scan = { page, offset: nonnegative(s.offset, 10000, 'invalid_reconciliation_scan'),
      lastId: optionalString(s.lastId, 256, 'invalid_reconciliation_scan'),
      lastTop: s.lastTop == null ? undefined : nonnegative(s.lastTop, Number.MAX_SAFE_INTEGER, 'invalid_reconciliation_scan'),
      anchorKey: optionalString(s.anchorKey, 512, 'invalid_reconciliation_scan'),
      restartCount: s.restartCount == null ? undefined : nonnegative(s.restartCount, 3, 'invalid_reconciliation_scan') };
    if ((out.scan.offset > 0 && !out.scan.anchorKey) || (page > 1 && !out.scan.lastId)) fail(400, 'invalid_reconciliation_scan');
  }
  if ((out.state === 'pending' && (out.scan || out.cycleStartedAt || out.retentionCutoff)) || (out.state === 'scanning' && (!out.scan || !out.cycleStartedAt)) ||
      (out.retentionCutoff && out.cycleStartedAt && out.retentionCutoff > out.cycleStartedAt)) fail(400, 'invalid_reconciliation');
  return out;
}
function reconciliationDue(cursor: CommentRunnerCursor | null, now: number): boolean {
  if (!cursor?.reconciliation || cursor.scan?.legacy) return false;
  let r: CommentReconciliation;
  try { r = parseReconciliation(cursor.reconciliation); } catch { return false; }
  return r.state !== 'blocked' && Date.parse(r.nextDueAt) <= now &&
    (!r.lastTraversalEndedAt || Date.parse(r.lastTraversalEndedAt) + RECONCILIATION_INTERVAL_MS <= now);
}
function sameReconciliation(a: CommentReconciliation, b: CommentReconciliation): boolean {
  return JSON.stringify(parseReconciliation(a)) === JSON.stringify(parseReconciliation(b));
}
function mergeHeadReconciliation(raw: unknown, prior: CommentRunnerCursor | null, head: CommentRunnerCursor,
  status: Status, lease: Lease, now: string): CommentRunnerCursor {
  const priorRec = prior?.reconciliation ? parseReconciliation(prior.reconciliation) : undefined;
  const proposed = raw == null ? undefined : parseReconciliation(raw);
  if (proposed && (!priorRec || !sameReconciliation(proposed, priorRec))) {
    const s = prior?.scan;
    const migratable = (!priorRec || (s?.legacy && priorRec.state === 'pending' && !priorRec.cycleStartedAt && !priorRec.scan && !priorRec.lastTraversalEndedAt)) &&
      s && !s.searchingBoundary && (!s.legacy || !prior?.lastCommentKey || s.boundarySeen) &&
      s.retentionCutoff && s.newestKey && Number.isSafeInteger(s.page) && s.page >= 1 && s.page <= 10000 &&
      Number.isSafeInteger(s.offset) && s.offset >= 0 && s.offset <= 10000 && lease.currentRetentionCutoff;
    if (!migratable || !s || !prior || !lease.currentRetentionCutoff || proposed.state !== 'scanning') fail(400, 'invalid_reconciliation_migration');
    const oldCutoff = isoTime(s.retentionCutoff);
    if (oldCutoff > lease.startedAt) fail(400, 'invalid_reconciliation_migration');
    stringValue(s.newestKey, 512, 'invalid_reconciliation_migration');
    const gap = oldCutoff < lease.currentRetentionCutoff && (!priorRec?.coverageGapBefore || priorRec.coverageGapBefore < lease.currentRetentionCutoff)
      ? lease.currentRetentionCutoff : priorRec?.coverageGapBefore;
    const expected: CommentReconciliation = { version: 1, state: 'scanning', nextDueAt: lease.startedAt,
      cycleStartedAt: lease.startedAt, retentionCutoff: lease.currentRetentionCutoff,
      ...(gap ? { coverageGapBefore: gap } : {}),
      // Historical pagination may have skipped pages. Only a fresh traversal
      // from page one can establish coverage of the current retention window.
      scan: { page: 1, offset: 0, restartCount: 0 } };
    if (!sameReconciliation(proposed, expected) || (status === 'partial' && head.lastCommentKey !== s.newestKey))
      fail(400, 'invalid_reconciliation_migration');
    // Migration may transfer a checkpoint, but cannot advance an existing due gate.
    head.reconciliation = { ...expected, nextDueAt: priorRec && priorRec.nextDueAt > expected.nextDueAt
      ? priorRec.nextDueAt : expected.nextDueAt };
  } else if (priorRec) head.reconciliation = priorRec;
  else if (status === 'completed') head.reconciliation = { version: 1, state: 'pending',
    nextDueAt: new Date(Date.parse(now) + RECONCILIATION_INTERVAL_MS).toISOString() };
  // An older in-flight runner may omit this observation on an otherwise
  // valid commit. Preserve it; it never changes the historical watermark.
  if (!head.freshHead && prior?.freshHead) head.freshHead = prior.freshHead;
  return head;
}
function mergeReconciliation(raw: unknown, prior: CommentRunnerCursor | null, status: Status, lease: Lease, now: string): CommentRunnerCursor {
  if (!prior || !reconciliationDue(prior, Date.parse(lease.startedAt)) || !lease.reconciliationStartedAt)
    fail(409, 'reconciliation_not_due');
  const previous = parseReconciliation(prior.reconciliation), next = parseReconciliation(raw);
  if ((status === 'partial' && next.state !== 'scanning') || (status === 'completed' && next.state === 'scanning'))
    fail(400, 'invalid_reconciliation_status');
  if ((next.state === 'pending' && !lease.reconciliationRetentionCutoff) ||
      (next.state === 'scanning' && (!lease.reconciliationRetentionCutoff || next.cycleStartedAt !== lease.reconciliationStartedAt ||
       next.retentionCutoff !== lease.reconciliationRetentionCutoff))) fail(400, 'invalid_reconciliation_cycle');
  if (next.state === 'blocked' && next.scan && (!previous.scan ||
      JSON.stringify(next.scan) !== JSON.stringify(previous.scan))) fail(400, 'invalid_reconciliation_scan');
  if (next.state === 'scanning' && previous.scan && next.scan &&
      ((next.scan.restartCount ?? 0) < (previous.scan.restartCount ?? 0) ||
       ((next.scan.restartCount ?? 0) === (previous.scan.restartCount ?? 0) &&
        (next.scan.page < previous.scan.page || (next.scan.page === previous.scan.page && next.scan.offset <= previous.scan.offset)))))
    fail(400, 'reconciliation_no_progress');
  const gap = next.coverageGapBefore ?? previous.coverageGapBefore;
  const gapLimit = lease.currentRetentionCutoff ?? lease.reconciliationRetentionCutoff;
  if (gap && ((previous.coverageGapBefore && gap < previous.coverageGapBefore) ||
      (gap !== previous.coverageGapBefore && (!gapLimit || gap > gapLimit)))) fail(400, 'invalid_reconciliation_gap');
  const reconciliation: CommentReconciliation = { version: 1, state: next.state,
    nextDueAt: new Date(Date.parse(now) + RECONCILIATION_INTERVAL_MS).toISOString(),
    ...(previous.lastTraversalEndedAt ? { lastTraversalEndedAt: previous.lastTraversalEndedAt } : {}),
    ...(gap ? { coverageGapBefore: gap } : {}) };
  if (next.state === 'pending') reconciliation.lastTraversalEndedAt = now;
  else {
    if (lease.reconciliationStartedAt) reconciliation.cycleStartedAt = lease.reconciliationStartedAt;
    if (lease.reconciliationRetentionCutoff) reconciliation.retentionCutoff = lease.reconciliationRetentionCutoff;
    const scan = next.state === 'blocked' ? previous.scan : next.scan;
    if (scan) reconciliation.scan = scan;
  }
  return { ...prior, reconciliation };
}

/** Bound migration to the configured retention window when it is enabled.
 * The cutoff is pinned in the checkpoint, so midnight cannot move it mid-run. */
async function legacyRetentionCutoff(env: Env, cursor: CommentRunnerCursor | null): Promise<string | undefined> {
  const rows = await env.DB.prepare("SELECT setting_key AS key,setting_value AS value FROM comment_retention_settings WHERE setting_key IN ('enabled','retention_days')")
    .all<{ key: string; value: string }>();
  const settings = new Map((rows.results ?? []).map((row) => [row.key, row.value]));
  if (settings.get('enabled') !== '1') return undefined;
  const days = Math.max(1, Math.min(3650, Math.floor(Number(settings.get('retention_days')) || 4)));
  const prior = cursor?.scan && cursor.updatedAt ? Date.parse(cursor.updatedAt) : NaN;
  const anchor = Number.isFinite(prior) && prior <= Date.now() ? prior : Date.now();
  const day = 86_400_000, beijingOffset = 28_800_000;
  return new Date(Math.floor((anchor + beijingOffset) / day) * day - beijingOffset - (days - 1) * day).toISOString();
}
function imageHosts(env: Env): string[] {
  return [...new Set((env.IMAGE_ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => s && !/[*:/]/.test(s)))];
}
function targetFrom(body: Record<string, unknown>): Target {
  return { sourceId: positive(body.sourceId), columnId: positive(body.columnId) };
}

async function preflight(env: Env, body: Record<string, unknown>, trigger: Trigger, slotKey: string, enabled: boolean): Promise<Response> {
  if (!enabled) return reply({ ok: true, enabled: false, hasWork: false, targets: [] });
  const target = body.sourceId != null || body.columnId != null ? targetFrom(body) : null;
  if (trigger === 'manual' && !target) fail(400, 'manual_target_required');
  if (!await issueState(env)) fail(409, 'current_issue_unconfirmed');
  const key = 'cr:' + await hash(slotKey) + ':';
  const now = new Date().toISOString(), stale = new Date(Date.now() - LEASE_MS).toISOString();
  if (isReconciliationSlot(slotKey)) {
    const json = "CASE WHEN json_valid(st.cursor_json) THEN st.cursor_json ELSE '{}' END";
    const rows = await env.DB.prepare("SELECT c.source_id AS sourceId,c.id AS columnId,c.list_url AS listUrl,s.base_url AS baseUrl,st.cursor_json AS cursorJson FROM source_columns c JOIN sources s ON s.id=c.source_id JOIN comment_sync_state st ON st.source_id=c.source_id AND st.column_id=c.id WHERE c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved' AND st.status!='paused' AND (st.status!='running' OR st.updated_at<?) AND json_extract(" + json + ",'$.reconciliation.version')=1 AND json_extract(" + json + ",'$.reconciliation.state') IN ('pending','scanning') AND json_extract(" + json + ",'$.reconciliation.nextDueAt')<=? AND COALESCE(json_extract(" + json + ",'$.scan.legacy'),0)!=1 AND (? IS NULL OR (c.source_id=? AND c.id=?)) AND NOT EXISTS (SELECT 1 FROM comment_sync_runs r WHERE r.run_id=? || c.source_id || ':' || c.id) ORDER BY c.source_id,c.id LIMIT 101")
      .bind(stale, now, target?.sourceId ?? null, target?.sourceId ?? null, target?.columnId ?? null, key)
      .all<Target & { listUrl: string; baseUrl: string; cursorJson: string }>();
    const due = (rows.results ?? []).filter((r) => reconciliationDue(parseObject(r.cursorJson) as unknown as CommentRunnerCursor, Date.parse(now)));
    if (due.some((r) => !sourcePage(r.baseUrl, r.listUrl))) fail(422, 'unsupported_comment_source');
    const targets = due.slice(0, 100).map(({ sourceId, columnId }) => ({ sourceId, columnId }));
    return reply({ ok: true, enabled: true, hasWork: targets.length > 0, targets });
  }
  const rows = await env.DB.prepare("SELECT c.source_id AS sourceId,c.id AS columnId,c.list_url AS listUrl,s.base_url AS baseUrl FROM source_columns c JOIN sources s ON s.id=c.source_id LEFT JOIN comment_sync_state st ON st.source_id=c.source_id AND st.column_id=c.id WHERE c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved' AND (st.status IS NULL OR (st.status!='paused' AND (st.status!='running' OR st.updated_at<?) AND (?='manual' OR (COALESCE(st.last_error,'') NOT IN ('comment_legacy_key_invalid','comment_legacy_scope_missing','comment_legacy_search_limit','comment_legacy_key_not_stored','comment_legacy_source_boundary_missing','comment_legacy_collection_limit','comment_legacy_retention_unverified','comment_resume_anchor_missing','comment_flat_page_limit_exceeded','comment_response_limit_exceeded') AND (st.next_run_at IS NULL OR st.next_run_at<=?))))) AND (? IS NULL OR (c.source_id=? AND c.id=?)) AND NOT EXISTS (SELECT 1 FROM comment_sync_runs r WHERE r.run_id=? || c.source_id || ':' || c.id) ORDER BY c.source_id,c.id LIMIT 101")
    .bind(stale, trigger, now, target?.sourceId ?? null, target?.sourceId ?? null, target?.columnId ?? null, key)
    .all<Target & { listUrl: string; baseUrl: string }>();
  if ((rows.results ?? []).some((r) => !sourcePage(r.baseUrl, r.listUrl))) fail(422, 'unsupported_comment_source');
  const targets = (rows.results ?? []).slice(0, 100)
    .map(({ sourceId, columnId }) => ({ sourceId, columnId }));
  return reply({ ok: true, enabled: true, hasWork: targets.length > 0, targets });
}
async function claim(env: Env, secret: string, body: Record<string, unknown>, trigger: Trigger, slotKey: string,
  usage: Record<string, unknown>): Promise<Response> {
  const target = targetFrom(body);
  const context = await getContext(env, target);
  if (!context) fail(404, 'comment_target_unavailable');
  if (!sourcePage(context.baseUrl, context.listUrl)) fail(422, 'unsupported_comment_source');
  const issue = await issueState(env);
  if (!issue) fail(409, 'current_issue_unconfirmed');
  const cursor = getCursor(context);
  const reconcile = isReconciliationSlot(slotKey);
  if (reconcile && !reconciliationDue(cursor, Date.now())) return reply({ ok: true, enabled: true, claims: [] });
  const cutoff = await legacyRetentionCutoff(env, null);
  const reconciliationRetentionCutoff = reconcile
    ? cursor?.reconciliation?.state === 'scanning' ? cursor.reconciliation.retentionCutoff : cutoff
    : undefined;
  if (!reconcile && cursor?.scan && !cursor.scan.retentionCutoff && cutoff) {
    cursor.scan.retentionCutoff = cursor.updatedAt ? await legacyRetentionCutoff(env, cursor) ?? cutoff : cutoff;
  }
  const runId = await runKey(slotKey, target);
  const now = new Date().toISOString(), stale = new Date(Date.now() - LEASE_MS).toISOString();
  const { sourceId, columnId } = target;
  const results = await env.DB.batch([
    env.DB.prepare("INSERT INTO comment_sync_state(source_id,column_id,updated_at) VALUES(?,?,?) ON CONFLICT(source_id,column_id) DO NOTHING").bind(sourceId, columnId, now),
    env.DB.prepare("UPDATE comment_sync_runs SET status='failed',last_error='stale_run_recovered',finished_at=? WHERE source_id=? AND column_id=? AND status='running' AND EXISTS(SELECT 1 FROM comment_sync_state WHERE source_id=? AND column_id=? AND status='running' AND updated_at<?)")
      .bind(now, sourceId, columnId, sourceId, columnId, stale),
    env.DB.prepare("UPDATE comment_sync_state SET status='idle',last_error='stale_run_recovered',next_run_at=NULL,backoff_seconds=0,updated_at=? WHERE source_id=? AND column_id=? AND status='running' AND updated_at<?")
      .bind(now, sourceId, columnId, stale),
    env.DB.prepare("INSERT INTO comment_sync_runs(run_id,source_id,column_id,status,started_at) SELECT ?,?,?,'running',? FROM comment_sync_state st JOIN source_columns c ON c.id=st.column_id AND c.source_id=st.source_id JOIN sources s ON s.id=c.source_id WHERE st.source_id=? AND st.column_id=? AND st.status NOT IN ('running','paused') AND (?=1 OR ?='manual' OR (COALESCE(st.last_error,'') NOT IN ('comment_legacy_key_invalid','comment_legacy_scope_missing','comment_legacy_search_limit','comment_legacy_key_not_stored','comment_legacy_source_boundary_missing','comment_legacy_collection_limit','comment_legacy_retention_unverified','comment_resume_anchor_missing','comment_flat_page_limit_exceeded','comment_response_limit_exceeded') AND (st.next_run_at IS NULL OR st.next_run_at<=?))) AND c.column_key='多说评论' AND c.is_enabled=1 AND s.is_enabled=1 AND s.license_status='approved' AND c.list_url=? AND st.cursor_json=COALESCE(?,'{}') ON CONFLICT(run_id) DO NOTHING")
      .bind(runId, sourceId, columnId, now, sourceId, columnId, Number(reconcile), trigger, now, context.listUrl, context.cursorJson),
    env.DB.prepare("UPDATE comment_sync_state SET status='running',updated_at=?,last_error=CASE WHEN ?=1 THEN last_error ELSE NULL END,cursor_json=? WHERE source_id=? AND column_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM comment_sync_runs WHERE run_id=? AND status='running' AND started_at=?)")
      .bind(now, Number(reconcile), JSON.stringify(cursor ?? {}), sourceId, columnId, runId, now),
  ]);
  if (results[3].meta.changes !== 1 || results[4].meta.changes !== 1) return reply({ ok: true, enabled: true, claims: [] });
  Object.assign(usage, { runId, sourceId, columnId });
  const lease: Lease = { ...target, runId, slotKey, startedAt: now, issueNo: issue.issueNo, epoch: issue.epoch,
    rulesVersion: context.rulesVersion ?? 0, listUrl: context.listUrl, cursorHash: await hash(JSON.stringify(cursor ?? {})), currentRetentionCutoff: cutoff,
    ...(reconcile ? { reconciliationStartedAt: cursor?.reconciliation?.cycleStartedAt ?? now, reconciliationRetentionCutoff,
      currentRetentionCutoff: cutoff,
      headStatus: context.syncStatus === 'backoff' || context.syncStatus === 'error' ? context.syncStatus
        : cursor?.scan ? 'backoff' : 'idle' } : {}) };
  return reply({ ok: true, enabled: true, claims: [{ ...target, runId, leaseToken: await signLease(secret, lease),
    leaseExpiresAt: new Date(Date.parse(now) + LEASE_MS).toISOString(), listUrl: context.listUrl,
    rules: parseObject(context.rulesJson), rulesVersion: lease.rulesVersion, currentIssue: issue.issueNo,
    cursor, legacyRetentionCutoff: cutoff, reconciliationMigrationAt: now,
    ...(reconcile ? { reconciliationStartedAt: lease.reconciliationStartedAt, reconciliationRetentionCutoff } : {}),
    maxPages: 3, maxComments: MAX_COMMENTS, timeBudgetSeconds: 25, imageAllowedHosts: imageHosts(env) }] });
}
async function getRun(env: Env, lease: Lease): Promise<RunRow | null> {
  return await env.DB.prepare("SELECT run_id AS runId,source_id AS sourceId,column_id AS columnId,status,started_at AS startedAt,discovered_count AS discovered,inserted_count AS inserted,updated_count AS updated FROM comment_sync_runs WHERE run_id=? AND source_id=? AND column_id=?")
    .bind(lease.runId, lease.sourceId, lease.columnId).first<RunRow>();
}
async function checkedLease(env: Env, secret: string, body: Record<string, unknown>): Promise<{ lease: Lease; run: RunRow }> {
  const lease = await verifyLease(secret, body.leaseToken);
  const target = targetFrom(body), slotKey = slot(body.slotKey);
  if (body.runId !== lease.runId || target.sourceId !== lease.sourceId || target.columnId !== lease.columnId ||
      slotKey !== lease.slotKey || await runKey(slotKey, target) !== lease.runId) fail(403, 'lease_scope_mismatch');
  const run = await getRun(env, lease);
  if (!run || run.startedAt !== lease.startedAt) fail(409, 'lease_lost');
  return { lease, run };
}
async function lookup(env: Env, secret: string, body: Record<string, unknown>, usage: Record<string, unknown>): Promise<Response> {
  const { lease, run } = await checkedLease(env, secret, body);
  Object.assign(usage, { runId: lease.runId, sourceId: lease.sourceId, columnId: lease.columnId });
  if (run.status !== 'running' || Date.now() >= Date.parse(lease.startedAt) + LEASE_MS) fail(409, 'lease_lost');
  if (!Array.isArray(body.keys) || body.keys.length > MAX_COMMENTS) fail(400, 'invalid_keys');
  const keys = [...new Set(body.keys.map((k) => stringValue(k, 512, 'invalid_key')))];
  const state = await env.DB.prepare("SELECT 1 AS ok FROM comment_sync_state WHERE source_id=? AND column_id=? AND status='running' AND updated_at=?")
    .bind(lease.sourceId, lease.columnId, lease.startedAt).first();
  if (!state) fail(409, 'lease_lost');
  if (!keys.length) return reply({ ok: true, existingKeys: [], existingComments: [] });
  const placeholders = keys.map(() => '?').join(',');
  const rows = await env.DB.prepare("SELECT comment_key AS commentKey,content_hash AS contentHash,like_count AS likeCount FROM collection_comments WHERE source_id=? AND column_id=? AND comment_key IN (" + placeholders + ")")
    .bind(lease.sourceId, lease.columnId, ...keys).all<{ commentKey: string; contentHash: string; likeCount: number | null }>();
  const found = rows.results ?? [];
  const images = found.length ? await env.DB.prepare("SELECT c.comment_key AS commentKey,i.source_url AS sourceUrl FROM collection_comments c CROSS JOIN comment_images ci ON ci.comment_id=c.id CROSS JOIN images i ON i.id=ci.image_id AND i.is_deleted=0 WHERE c.source_id=? AND c.column_id=? AND c.comment_key IN (" + placeholders + ") ORDER BY ci.sort_order,i.id")
    .bind(lease.sourceId, lease.columnId, ...keys).all<{ commentKey: string; sourceUrl: string }>() : null;
  const links = new Map<string, string[]>();
  for (const image of images?.results ?? []) links.set(image.commentKey, [...(links.get(image.commentKey) ?? []), image.sourceUrl]);
  return reply({ ok: true, existingKeys: found.map((r) => r.commentKey),
    existingComments: found.map((r) => ({ ...r, imageUrls: links.get(r.commentKey) ?? [] })) });
}
function parseCursor(value: unknown, lease: Lease, status: Status, now: string): CommentRunnerCursor {
  const c = record(value);
  if (c.schemaVersion !== 1 || c.pageUrl !== lease.listUrl) fail(400, 'invalid_cursor');
  const cursor: CommentRunnerCursor = { schemaVersion: 1, runnerVersion: 1, pageUrl: lease.listUrl, updatedAt: now,
    lastCommentKey: optionalString(c.lastCommentKey, 512, 'invalid_cursor'),
    newestPostedAt: c.newestPostedAt == null ? undefined : dateString(c.newestPostedAt) };
  if (c.scan != null) {
    if (status !== 'partial') fail(400, 'completed_cursor_has_scan');
    const s = record(c.scan), page = positive(s.page);
    if (page > 10000) fail(400, 'invalid_scan_page');
    cursor.scan = { page, offset: nonnegative(s.offset, 10000, 'invalid_scan_offset'),
      restartCount: s.restartCount == null ? undefined : nonnegative(s.restartCount, 3, 'invalid_scan_restart_count'),
      ...(s.legacy === true ? { legacy: true as const } : {}),
      ...(s.searchingBoundary === true ? { searchingBoundary: true as const } : {}),
      ...(s.boundarySeen === true ? { boundarySeen: true as const } : {}),
      boundaryPage: s.boundaryPage == null ? undefined : positive(s.boundaryPage),
      retentionCutoff: s.retentionCutoff == null ? undefined : dateString(s.retentionCutoff),
      lastId: optionalString(s.lastId, 256, 'invalid_scan'),
      lastTop: s.lastTop == null ? undefined : nonnegative(s.lastTop, Number.MAX_SAFE_INTEGER, 'invalid_scan'),
      anchorKey: optionalString(s.anchorKey, 512, 'invalid_scan'),
      newestKey: optionalString(s.newestKey, 512, 'invalid_scan'),
      newestPostedAt: s.newestPostedAt == null ? undefined : dateString(s.newestPostedAt) };
    if ((cursor.scan.boundaryPage !== undefined && cursor.scan.boundaryPage > 10000)
      || ((cursor.scan.searchingBoundary || cursor.scan.boundarySeen || cursor.scan.boundaryPage) && !cursor.scan.legacy)) fail(400, 'invalid_scan');
    if (cursor.scan.retentionCutoff && (
      new Date(cursor.scan.retentionCutoff).toISOString() !== cursor.scan.retentionCutoff
      || Date.parse(cursor.scan.retentionCutoff) > Date.parse(now))) fail(400, 'invalid_scan');
  }
  if (c.freshHead != null) {
    const fresh = record(c.freshHead), newestKey = stringValue(fresh.newestKey, 512, 'invalid_fresh_head');
    const newestPostedAt = dateString(fresh.newestPostedAt), checkedAt = dateString(fresh.checkedAt);
    if (fresh.version !== 1 || typeof fresh.pageComplete !== 'boolean'
      || !(/^(?:native:[A-Za-z0-9_.:-]{1,200}|fingerprint:[a-f0-9]{64})$/u.test(newestKey))
      || new Date(checkedAt).toISOString() !== checkedAt || Date.parse(checkedAt) > Date.parse(now))
      fail(400, 'invalid_fresh_head');
    cursor.freshHead = { version: 1, newestKey, newestPostedAt, checkedAt, pageComplete: fresh.pageComplete };
  }
  if (status === 'partial' && !cursor.scan) fail(400, 'partial_scan_required');
  return cursor;
}
function allowedAttachment(raw: string, env: Env): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.port &&
    imageHosts(env).includes(url.hostname.toLowerCase()) &&
    !/(?:avatar|head|face|emoji|emotion|smile|icon|logo|qrcode|qr-code|banner|advert|ad\b)/i.test(url.pathname + ' ' + url.search);
}
interface PreparedComment {
  draft: CommentDraft; key: string; contentHash: string; decision: ReturnType<typeof filterComment>;
}
async function prepareComments(value: unknown, lease: Lease, rules: Record<string, unknown>, env: Env): Promise<PreparedComment[]> {
  if (!Array.isArray(value) || value.length > MAX_COMMENTS) fail(400, 'invalid_comments');
  const prepared: PreparedComment[] = [];
  const seen = new Set<string>(), images = new Set<string>();
  for (const raw of value) {
    const c = record(raw);
    const sourceCommentId = optionalString(c.sourceCommentId, 256, 'invalid_comment_id');
    const replyToSourceCommentId = optionalString(c.replyToSourceCommentId, 256, 'invalid_reply_id');
    if (c.identityKind !== (sourceCommentId ? 'native-id' : 'fingerprint')) fail(400, 'invalid_identity');
    const author = stringValue(c.author, 256, 'invalid_author');
    const postedAt = dateString(c.postedAt);
    const bodyText = stringValue(c.bodyText, 16000, 'invalid_comment_body', false);
    const bodyHtml = c.bodyHtml == null ? undefined : stringValue(c.bodyHtml, 32000, 'invalid_comment_html', false);
    if (c.sourceUrl !== lease.listUrl) fail(400, 'comment_source_mismatch');
    if (!Array.isArray(c.imageUrls) || c.imageUrls.length > MAX_IMAGES) fail(400, 'invalid_image_urls');
    const imageUrls = [...new Set(c.imageUrls.map((u) => stringValue(u, 2048, 'invalid_image_url')))];
    for (const url of imageUrls) {
      if (!allowedAttachment(url, env)) fail(400, 'image_url_not_allowed');
      images.add(url);
    }
    if (images.size > MAX_IMAGES) fail(400, 'too_many_images');
    if (!bodyText.trim() && !imageUrls.length) fail(400, 'empty_comment');
    const issueMatch = /(?:第\s*)?(\d{1,4})\s*期/u.exec(bodyText);
    const issueNo = issueMatch ? Number(issueMatch[1]) : undefined;
    const category = classifyCommentCategory(bodyText, issueNo, lease.issueNo);
    const likeCount = c.likeCount == null ? undefined : nonnegative(c.likeCount, Number.MAX_SAFE_INTEGER, 'invalid_like_count');
    const draft: CommentDraft = { sourceCommentId, replyToSourceCommentId, identityKind: sourceCommentId ? 'native-id' : 'fingerprint',
      author, postedAt, bodyText, bodyHtml, issueNo, category, imageUrls, likeCount, sourceUrl: lease.listUrl };
    const contentHash = await hash(author + '\0' + postedAt + '\0' + bodyText);
    const key = sourceCommentId ? 'native:' + sourceCommentId : 'fingerprint:' + contentHash;
    if (seen.has(key)) fail(400, 'duplicate_comment_key');
    seen.add(key);
    prepared.push({ draft, key, contentHash, decision: filterComment(draft, rules) });
  }
  return prepared;
}

interface UploadedImage { url: string; sha256: string; contentType: string; bytes: Uint8Array }
function imageSignature(type: string, bytes: Uint8Array): boolean {
  const starts = (...prefix: number[]) => prefix.every((n, i) => bytes[i] === n);
  if (type === 'image/jpeg') return starts(0xff, 0xd8, 0xff);
  if (type === 'image/png') return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (type === 'image/gif') return starts(0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61;
  return type === 'image/webp' && starts(0x52, 0x49, 0x46, 0x46) &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
}
async function uploadedImages(value: unknown, comments: PreparedComment[], env: Env): Promise<Map<string, UploadedImage>> {
  if (value == null) return new Map();
  if (!Array.isArray(value) || value.length > MAX_IMAGES) fail(400, 'invalid_image_uploads');
  const referenced = new Set(comments.flatMap((c) => c.draft.imageUrls));
  const result = new Map<string, UploadedImage>();
  let total = 0;
  for (const raw of value) {
    const image = record(raw);
    const url = stringValue(image.url, 2048, 'invalid_image_url');
    if (!referenced.has(url) || !allowedAttachment(url, env) || result.has(url)) fail(400, 'invalid_image_reference');
    const sha256 = stringValue(image.sha256, 64, 'invalid_image_hash').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) fail(400, 'invalid_image_hash');
    const contentType = stringValue(image.contentType, 32, 'invalid_image_type').toLowerCase();
    const encoded = stringValue(image.base64, Math.ceil(MAX_IMAGE_BYTES / 3) * 4, 'invalid_image_data');
    if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) fail(400, 'invalid_image_data');
    let binary: string;
    try { binary = atob(encoded); } catch { return fail(400, 'invalid_image_data'); }
    total += binary.length;
    if (!binary.length || total > MAX_IMAGE_BYTES) fail(413, 'image_batch_too_large');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (!imageSignature(contentType, bytes)) fail(400, 'image_signature_mismatch');
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const actual = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, '0')).join('');
    if (actual !== sha256) fail(400, 'image_hash_mismatch');
    result.set(url, { url, sha256, contentType, bytes });
  }
  return result;
}
function receipt(run: RunRow): Response {
  return reply({ ok: true, status: run.status, inserted: run.inserted, updated: run.updated,
    deduplicated: Math.max(0, run.discovered - run.inserted - run.updated) });
}
// The shared assertion table is empty outside transactions. A failed CHECK
// rolls back the entire D1 batch, including comment and cursor changes.
function leaseAssertion(env: Env, lease: Lease, now: string, cursorJson: string | null): D1PreparedStatement {
  const stale = new Date(Date.parse(now) - LEASE_MS).toISOString();
  return env.DB.prepare("INSERT INTO collection_write_assertions(assertion_id,ok) VALUES(1,CASE WHEN EXISTS(SELECT 1 FROM comment_sync_runs r JOIN comment_sync_state st ON st.source_id=r.source_id AND st.column_id=r.column_id JOIN source_columns c ON c.id=r.column_id AND c.source_id=r.source_id JOIN sources s ON s.id=r.source_id WHERE r.run_id=? AND r.source_id=? AND r.column_id=? AND r.status='running' AND r.started_at=? AND st.status='running' AND st.updated_at=? AND st.updated_at>? AND st.cursor_json IS ? AND c.is_enabled=1 AND c.column_key='多说评论' AND c.list_url=? AND s.is_enabled=1 AND s.license_status='approved' AND COALESCE((SELECT rules_version FROM comment_filter_rules WHERE source_id=r.source_id AND column_id=r.column_id),0)=? AND EXISTS(SELECT 1 FROM collection_issue_state WHERE lottery_id=? AND status='confirmed' AND issue_no=? AND issue_epoch=?)) THEN 1 ELSE 0 END)")
    .bind(lease.runId, lease.sourceId, lease.columnId, lease.startedAt, lease.startedAt, stale, cursorJson, lease.listUrl,
      lease.rulesVersion, LOTTERY_ID, lease.issueNo, lease.epoch);
}

async function commit(env: Env, secret: string, body: Record<string, unknown>, usage: Record<string, unknown>): Promise<Response> {
  const { lease, run } = await checkedLease(env, secret, body);
  Object.assign(usage, { runId: lease.runId, sourceId: lease.sourceId, columnId: lease.columnId });
  const status = body.status;
  if (status !== 'completed' && status !== 'partial') fail(400, 'invalid_status');
  if (run.status === status) return receipt(run);
  if (run.status !== 'running') fail(409, 'lease_lost');
  if (Date.now() >= Date.parse(lease.startedAt) + LEASE_MS) fail(409, 'lease_expired');
  if (body.currentIssue !== lease.issueNo) fail(409, 'issue_changed');
  const context = await getContext(env, lease), issue = await issueState(env);
  if (!context || context.listUrl !== lease.listUrl || (context.rulesVersion ?? 0) !== lease.rulesVersion ||
      !issue || issue.issueNo !== lease.issueNo || issue.epoch !== lease.epoch) fail(409, 'context_changed');
  if (lease.cursorHash && await hash(context.cursorJson ?? '') !== lease.cursorHash) fail(409, 'cursor_changed');
  const now = new Date().toISOString();
  const priorCursor = getCursor(context), reconcile = isReconciliationSlot(lease.slotKey), inputCursor = record(body.cursor);
  if (inputCursor.schemaVersion !== 1 || inputCursor.pageUrl !== lease.listUrl) fail(400, 'invalid_cursor');
  const cursor = reconcile
    ? mergeReconciliation(inputCursor.reconciliation, priorCursor, status, lease, now)
    : mergeHeadReconciliation(inputCursor.reconciliation, priorCursor, parseCursor(inputCursor, lease, status, now), status, lease, now);
  const stats = record(body.statistics);
  const migrated = !reconcile && cursor.reconciliation?.state === 'scanning' && priorCursor?.reconciliation?.state !== 'scanning';
  if (!reconcile && status === 'completed' && priorCursor?.scan?.legacy &&
      (priorCursor.scan.searchingBoundary || (priorCursor.lastCommentKey ? !priorCursor.scan.boundarySeen : !priorCursor.scan.retentionCutoff)))
    fail(400, 'legacy_boundary_proof_required');
  if (!reconcile && !migrated && status === 'partial' && priorCursor?.scan?.legacy && !cursor.scan?.legacy) fail(400, 'legacy_scan_marker_required');
  if (!reconcile && !migrated && status === 'partial' && (cursor.scan?.restartCount ?? 0) < (priorCursor?.scan?.restartCount ?? 0)) {
    fail(400, 'scan_restart_count_decreased');
  }
  const pages = nonnegative(stats.pagesScanned, 10000, 'invalid_statistics');
  const comments = await prepareComments(body.comments, lease, parseObject(context.rulesJson), env);
  const discovered = nonnegative(stats.discovered, 10000, 'invalid_statistics');
  const skipped = nonnegative(stats.deduplicated, 10000, 'invalid_statistics');
  if (discovered !== comments.length + skipped) fail(400, 'invalid_statistics');
  const uploads = await uploadedImages(body.images, comments, env);
  const live = await env.DB.prepare("SELECT 1 AS ok FROM comment_sync_state WHERE source_id=? AND column_id=? AND status='running' AND updated_at=?")
    .bind(lease.sourceId, lease.columnId, lease.startedAt).first();
  if (!live) fail(409, 'lease_lost');
  const prior = await env.DB.prepare("SELECT id,comment_key AS commentKey,content_hash AS contentHash,body_html AS bodyHtml,issue_no AS issueNo,category,filter_state AS filterState,filter_reason AS filterReason,like_count AS likeCount,source_url AS sourceUrl FROM collection_comments WHERE source_id=? AND column_id=?" +
      (comments.length ? " AND comment_key IN (" + comments.map(() => '?').join(',') + ')' : ' AND 0'))
    .bind(lease.sourceId, lease.columnId, ...comments.map((c) => c.key))
    .all<{ id: number; commentKey: string; contentHash: string; bodyHtml: string | null; issueNo: number | null;
      category: string; filterState: string; filterReason: string | null; likeCount: number | null; sourceUrl: string }>();
  const priorMap = new Map((prior.results ?? []).map((r) => [r.commentKey, r]));
  let inserted = 0, updated = 0;
  const changed: PreparedComment[] = [];
  for (const item of comments) {
    const old = priorMap.get(item.key), d = item.draft;
    if (!old) { inserted++; changed.push(item); }
    else if (old.contentHash !== item.contentHash || old.bodyHtml !== (d.bodyHtml ?? null) ||
      old.issueNo !== (d.issueNo ?? null) || old.category !== d.category || old.filterState !== item.decision.state ||
      old.filterReason !== (item.decision.reason ?? null) || old.likeCount !== (d.likeCount ?? null) || old.sourceUrl !== d.sourceUrl) {
      updated++; changed.push(item);
    }
  }
  // Validate all required uploads before any R2 writes. Existing links with the
  // same SHA-256 need no upload or storage operation.
  const imageRefs = comments.flatMap((c) => c.draft.imageUrls.map((url, order) => ({ key: c.key, url, order, blocked: c.decision.state === 'blocked' })));
  const keys = [...new Set(imageRefs.map((r) => r.key))];
  const urls = [...new Set(imageRefs.map((r) => r.url))];
  const hashes = [...new Set([...uploads.values()].map((i) => i.sha256))];
  const linked = new Set<string>();
  if (keys.length && urls.length) {
    const rows = await env.DB.prepare("SELECT c.comment_key AS commentKey,i.sha256,i.source_url AS sourceUrl FROM collection_comments c CROSS JOIN comment_images ci ON ci.comment_id=c.id CROSS JOIN images i ON i.id=ci.image_id WHERE c.source_id=? AND c.column_id=? AND i.is_deleted=0 AND c.comment_key IN (" +
      keys.map(() => '?').join(',') + ") AND (i.source_url IN (" + urls.map(() => '?').join(',') + ")" +
      (hashes.length ? " OR i.sha256 IN (" + hashes.map(() => '?').join(',') + ")" : '') + ")")
      .bind(lease.sourceId, lease.columnId, ...keys, ...urls, ...hashes)
      .all<{ commentKey: string; sha256: string; sourceUrl: string }>();
    for (const row of rows.results ?? []) {
      linked.add(row.commentKey + '\0sha:' + row.sha256);
      linked.add(row.commentKey + '\0url:' + row.sourceUrl);
    }
  }
  const needed: Array<{ key: string; url: string; order: number; image: UploadedImage }> = [];
  for (const item of comments) {
    if (item.decision.state === 'blocked') continue;
    for (const [order, url] of item.draft.imageUrls.entries()) {
      const upload = uploads.get(url);
      if (linked.has(item.key + '\0' + (upload ? 'sha:' + upload.sha256 : 'url:' + url))) continue;
      if (!upload) fail(400, 'image_upload_required');
      needed.push({ key: item.key, url, order, image: upload });
    }
  }
  const links: Array<{ key: string; imageId: number; order: number }> = [];
  const stored = new Map<string, number>();
  for (const item of needed) {
    let imageId = stored.get(item.url);
    if (imageId == null) {
      try {
        const response = new Response(item.image.bytes.buffer as ArrayBuffer, {
          headers: { 'content-type': item.image.contentType, 'content-length': String(item.image.bytes.length) },
        });
        imageId = (await storeImageFromResponse(env, item.url, response)).imageId;
        stored.set(item.url, imageId);
      } catch { return fail(502, 'comment_image_store_failed'); }
    }
    links.push({ key: item.key, imageId, order: item.order });
  }
  const statements: D1PreparedStatement[] = [leaseAssertion(env, lease, new Date().toISOString(), context.cursorJson)];
  // D1 permits 100 bound parameters per statement. Group five 18-column
  // rows at a time and avoid even an attempted insert for unchanged comments.
  for (let i = 0; i < changed.length; i += 5) {
    const group = changed.slice(i, i + 5);
    const values = group.flatMap(({ draft: d, key, contentHash, decision }) => [
      lease.sourceId, lease.columnId, d.sourceCommentId ?? null, d.identityKind, key, d.author, d.postedAt, d.bodyText,
      d.bodyHtml ?? null, d.issueNo ?? null, d.category, decision.state, decision.reason ?? null, d.likeCount ?? null,
      d.sourceUrl, contentHash, now, now,
    ]);
    statements.push(env.DB.prepare("INSERT INTO collection_comments(source_id,column_id,source_comment_id,identity_kind,comment_key,author,posted_at,body_text,body_html,issue_no,category,filter_state,filter_reason,like_count,source_url,content_hash,created_at,updated_at) VALUES " +
      group.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").join(",") +
      " ON CONFLICT(source_id,column_id,comment_key) DO UPDATE SET author=excluded.author,posted_at=excluded.posted_at,body_text=excluded.body_text,body_html=excluded.body_html,issue_no=excluded.issue_no,category=excluded.category,filter_state=excluded.filter_state,filter_reason=excluded.filter_reason,like_count=excluded.like_count,source_url=excluded.source_url,content_hash=excluded.content_hash,updated_at=excluded.updated_at WHERE collection_comments.content_hash<>excluded.content_hash OR collection_comments.body_html IS NOT excluded.body_html OR collection_comments.issue_no IS NOT excluded.issue_no OR collection_comments.category<>excluded.category OR collection_comments.filter_state<>excluded.filter_state OR collection_comments.filter_reason IS NOT excluded.filter_reason OR collection_comments.like_count IS NOT excluded.like_count OR collection_comments.source_url<>excluded.source_url")
      .bind(...values));
  }
  // Link after all upserts so parents may occur later in the same batch.
  const replies = comments.filter((c) => c.draft.replyToSourceCommentId);
  for (let i = 0; i < replies.length; i += 40) {
    const group = replies.slice(i, i + 40);
    // Resolve only the supplied keys through the two unique indexes. Updating
    // by rowid avoids visiting every child in the source column for each batch.
    statements.push(env.DB.prepare("WITH refs(k,p) AS (VALUES " + group.map(() => '(?,?)').join(',') +
      "), resolved AS MATERIALIZED (SELECT child.id AS child_id,parent.id AS parent_id FROM refs CROSS JOIN collection_comments AS child ON child.source_id=? AND child.column_id=? AND child.comment_key=refs.k CROSS JOIN collection_comments AS parent ON parent.source_id=child.source_id AND parent.column_id=child.column_id AND parent.source_comment_id=refs.p AND parent.id<>child.id) UPDATE collection_comments SET reply_to_id=(SELECT parent_id FROM resolved WHERE child_id=collection_comments.id) WHERE id IN (SELECT child_id FROM resolved) AND reply_to_id IS NOT (SELECT parent_id FROM resolved WHERE child_id=collection_comments.id)")
      .bind(...group.flatMap((c) => [c.key, c.draft.replyToSourceCommentId!]), lease.sourceId, lease.columnId));
  }
  for (let i = 0; i < links.length; i += 32) {
    const group = links.slice(i, i + 32);
    statements.push(env.DB.prepare("WITH refs(k,i,o) AS (VALUES " + group.map(() => '(?,?,?)').join(',') +
      ") INSERT OR IGNORE INTO comment_images(comment_id,image_id,sort_order) SELECT c.id,refs.i,refs.o FROM refs JOIN collection_comments c ON c.comment_key=refs.k WHERE c.source_id=? AND c.column_id=?")
      .bind(...group.flatMap((link) => [link.key, link.imageId, link.order]), lease.sourceId, lease.columnId));
  }
  if (reconcile) {
    // The shared running flag is a lease. Restore the head's status and leave
    // its success, retry, error and checkpoint fields untouched.
    statements.push(env.DB.prepare("UPDATE comment_sync_state SET cursor_json=?,status=?,updated_at=? WHERE source_id=? AND column_id=?")
      .bind(JSON.stringify(cursor), lease.headStatus ?? 'idle', now, lease.sourceId, lease.columnId));
  } else {
    const next = status === 'partial' ? new Date(Date.parse(now) + 60_000).toISOString() : null;
    statements.push(env.DB.prepare("UPDATE comment_sync_state SET cursor_json=?,status=?,last_success_at=CASE WHEN ?='completed' THEN ? ELSE last_success_at END,next_run_at=?,backoff_seconds=0,last_error=NULL,updated_at=? WHERE source_id=? AND column_id=?")
      .bind(JSON.stringify(cursor), status === 'completed' ? 'idle' : 'backoff', status, now, next, now, lease.sourceId, lease.columnId));
  }
  statements.push(env.DB.prepare("UPDATE comment_sync_runs SET status=?,pages_scanned=?,discovered_count=?,inserted_count=?,updated_count=?,image_discovered_count=?,image_uploaded_count=?,image_failed_count=0,last_error=NULL,finished_at=? WHERE run_id=? AND status='running'")
    .bind(status, pages, discovered, inserted, updated, links.length, stored.size, now, lease.runId));
  statements.push(env.DB.prepare('DELETE FROM collection_write_assertions WHERE assertion_id=1'));
  try { await env.DB.batch(statements); }
  catch {
    const latest = await getRun(env, lease);
    if (latest?.status === status) return receipt(latest);
    return fail(409, 'commit_lease_lost');
  }
  Object.assign(usage, { inserted, updated, deduplicated: discovered - inserted - updated, images: stored.size });
  return reply({ ok: true, status, inserted, updated, deduplicated: discovered - inserted - updated });
}
async function failRun(env: Env, secret: string, body: Record<string, unknown>, usage: Record<string, unknown>): Promise<Response> {
  const { lease, run } = await checkedLease(env, secret, body);
  Object.assign(usage, { runId: lease.runId, sourceId: lease.sourceId, columnId: lease.columnId, deduplicated: 0 });
  if (run.status === 'failed') return reply({ ok: true, status: 'failed' });
  if (run.status !== 'running' || Date.now() >= Date.parse(lease.startedAt) + LEASE_MS) fail(409, 'lease_lost');
  const error = stringValue(body.error, 500, 'invalid_error');
  const safeError = /^[a-zA-Z0-9_.:-]{1,100}$/.test(error) ? error : 'comment_runner_failed';
  const now = new Date().toISOString();
  const state = await env.DB.prepare('SELECT backoff_seconds AS seconds FROM comment_sync_state WHERE source_id=? AND column_id=?')
    .bind(lease.sourceId, lease.columnId).first<{ seconds: number }>();
  const seconds = nextCommentBackoffSeconds(state?.seconds ?? 0);
  const guard = "EXISTS(SELECT 1 FROM comment_sync_runs r JOIN comment_sync_state st ON st.source_id=r.source_id AND st.column_id=r.column_id WHERE r.run_id=? AND r.status='running' AND r.started_at=? AND st.status='running' AND st.updated_at=?)";
  const release = isReconciliationSlot(lease.slotKey)
    ? env.DB.prepare("UPDATE comment_sync_state SET status=?,updated_at=? WHERE source_id=? AND column_id=?")
      .bind(lease.headStatus ?? 'idle', now, lease.sourceId, lease.columnId)
    : env.DB.prepare("UPDATE comment_sync_state SET status='backoff',last_error=?,backoff_seconds=?,next_run_at=?,updated_at=? WHERE source_id=? AND column_id=?")
      .bind(safeError, seconds, new Date(Date.parse(now) + seconds * 1000).toISOString(), now, lease.sourceId, lease.columnId);
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO collection_write_assertions(assertion_id,ok) VALUES(1,CASE WHEN " + guard + " THEN 1 ELSE 0 END)")
        .bind(lease.runId, lease.startedAt, lease.startedAt),
      release,
      env.DB.prepare("UPDATE comment_sync_runs SET status='failed',last_error=?,finished_at=? WHERE run_id=? AND status='running'").bind(safeError, now, lease.runId),
      env.DB.prepare('DELETE FROM collection_write_assertions WHERE assertion_id=1'),
    ]);
  } catch {
    const latest = await getRun(env, lease);
    if (latest?.status === 'failed') return reply({ ok: true, status: 'failed' });
    return fail(409, 'lease_lost');
  }
  return reply({ ok: true, status: 'failed' });
}
async function dispatchCommentRunnerApi(request: Request, env: RunnerEnv, url: URL,
  usage: { operation: string; detail: Record<string, unknown> }): Promise<Response> {
  try {
    if (env.WORKER_ENVIRONMENT !== 'preview') fail(404, 'not_found');
    if (![PATH + 'claim', PATH + 'commit', PATH + 'fail'].includes(url.pathname)) fail(404, 'not_found');
    if (request.method !== 'POST') fail(405, 'method_not_allowed');
    const secret = env.COLLECTOR_API_TOKEN ?? env.COLLECTOR_INGEST_TOKEN;
    if (!secret) fail(503, 'collector_auth_not_configured');
    if (request.headers.get('authorization') !== 'Bearer ' + secret) fail(401, 'collector_authorization_required');
    const body = await readBody(request);
    if (url.pathname === PATH + 'claim') {
      usage.operation = body.mode === 'lookup' ? 'comments.runner.lookup' : body.mode === 'preflight' ? 'comments.runner.preflight' : 'comments.runner.claim';
      if (body.mode === 'lookup') return await lookup(env, secret, body, usage.detail);
      const trigger = body.trigger;
      if (trigger !== 'manual' && trigger !== 'scheduled') fail(400, 'invalid_trigger');
      stringValue(body.workerId, 128, 'invalid_worker_id');
      stringValue(body.runId, 128, 'invalid_client_run_id');
      const slotKey = slot(body.slotKey, trigger);
      const enabled = trigger === 'manual' || await isCommentRunnerScheduledEnabled(env);
      if (enabled && trigger === 'scheduled') requireCurrentScheduledSlot(slotKey);
      if (body.mode === 'preflight') return await preflight(env, body, trigger, slotKey, enabled);
      if (body.mode !== 'claim') fail(400, 'invalid_mode');
      if (!enabled) return reply({ ok: true, enabled: false, claims: [] });
      return await claim(env, secret, body, trigger, slotKey, usage.detail);
    }
    return url.pathname === PATH + 'commit' ? await commit(env, secret, body, usage.detail) : await failRun(env, secret, body, usage.detail);
  } catch (error) {
    if (error instanceof ApiError) return reply({ ok: false, error: error.code }, error.status);
    return reply({ ok: false, error: 'comment_runner_internal_error' }, 500);
  }
}

/** Mount before the general collector handler. All routes are Preview-only. */
export async function handleCommentRunnerApi(request: Request, env: RunnerEnv, url: URL): Promise<Response> {
  const tracker = createD1UsageTracker(env.DB);
  const coverage = { unreportedSqlStatements: 0 };
  const trackedEnv = { ...env, DB: measuredFirstDatabase(tracker, coverage) };
  const started = new Date().toISOString();
  const usage = { operation: url.pathname === PATH + 'commit' ? 'comments.runner.commit' : 'comments.runner.fail',
    detail: {} as Record<string, unknown> };
  let status = 'failed';
  try {
    const response = await dispatchCommentRunnerApi(request, trackedEnv, url, usage);
    if (response.ok && usage.operation !== 'comments.runner.fail') status = 'completed';
    return response;
  } finally {
    // Use the original binding for the single accounting write. Flatten
    // batches so query_count counts statements, while retaining each
    // statement's metadata exactly once.
    if (tracker.calls > 0) {
      await recordResourceUsage(env, usage.operation, tracker.results.flat(), started, status,
        { ...usage.detail, queryCalls: tracker.calls, ...coverage });
    }
  }
}
