import { pathToFileURL } from 'node:url';
import { CommentSource, validateCommentListUrl } from './comment-runner-source.js';
import { scanRunnerComments, type CommentCursor } from './comment-runner-scan.js';
import { runnerCommentKey, type RunnerCommentPage } from './comment-runner-parser.js';
import type { KnownComment } from './comment-runner-scan.js';
import { CommentImages, type CommentImageDownload } from './comment-runner-images.js';
import type { CommentRunnerConfig, CommentTarget } from './comment-runner-preflight.mjs';

// The preflight must also run before npm ci. TypeScript does not copy .mjs
// files, so the built runner loads this shared, dependency-free source module.
const control = (await import(new URL('../../../collector/src/comment-runner-preflight.mjs', import.meta.url).href)) as typeof import('./comment-runner-preflight.mjs');

export interface CommentClaim extends CommentTarget {
  runId: string;
  leaseToken: string;
  leaseExpiresAt: string;
  listUrl: string;
  currentIssue: number;
  rules: Record<string, unknown>;
  rulesVersion: number;
  cursor: CommentCursor | null;
  legacyRetentionCutoff?: string;
  maxPages: number;
  maxComments: number;
  timeBudgetSeconds: number;
  imageAllowedHosts: string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function parseCommentClaim(value: unknown, target: CommentTarget): CommentClaim {
  if (!record(value) || value.sourceId !== target.sourceId || value.columnId !== target.columnId
    || typeof value.runId !== 'string' || !value.runId || value.runId.length > 200
    || typeof value.leaseToken !== 'string' || !value.leaseToken || value.leaseToken.length > 4096
    || typeof value.leaseExpiresAt !== 'string' || !Number.isFinite(Date.parse(value.leaseExpiresAt))
    || Date.parse(value.leaseExpiresAt) <= Date.now()
    || typeof value.listUrl !== 'string' || !Number.isSafeInteger(value.currentIssue)
    || Number(value.currentIssue) < 1 || Number(value.currentIssue) > 9999
    || !record(value.rules) || !Number.isSafeInteger(value.rulesVersion)
    || (value.cursor !== null && !record(value.cursor))
    || (value.legacyRetentionCutoff !== undefined && (typeof value.legacyRetentionCutoff !== 'string'
      || !Number.isFinite(Date.parse(value.legacyRetentionCutoff))
      || new Date(value.legacyRetentionCutoff).toISOString() !== value.legacyRetentionCutoff
      || Date.parse(value.legacyRetentionCutoff) > Date.now()))
    || !Number.isSafeInteger(value.maxPages) || Number(value.maxPages) < 1 || Number(value.maxPages) > 10
    || !Number.isSafeInteger(value.maxComments) || Number(value.maxComments) < 1 || Number(value.maxComments) > 50
    || !Number.isSafeInteger(value.timeBudgetSeconds) || Number(value.timeBudgetSeconds) < 1 || Number(value.timeBudgetSeconds) > 120
    || !Array.isArray(value.imageAllowedHosts) || value.imageAllowedHosts.length > 100
    || value.imageAllowedHosts.some((host) => typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host))) {
    throw new Error('invalid_comment_claim');
  }
  return value as unknown as CommentClaim;
}

interface Source {
  readPage(page: number, lastId?: string, lastTop?: number): Promise<RunnerCommentPage>;
  close(): Promise<void>;
}

export interface RunnerDependencies {
  fetchImpl?: typeof fetch;
  sourceFactory?: (claim: CommentClaim, deadline: number) => Source;
  imageDownload?: CommentImageDownload;
}

const diagnosticCodes = new Set([
  'comment_runner_disabled', 'invalid_control_plane_origin', 'missing_ingest_token', 'invalid_trigger',
  'invalid_slot_key', 'invalid_target', 'invalid_worker_id', 'control_plane_unavailable',
  'invalid_control_endpoint', 'invalid_control_response', 'invalid_preflight_response',
  'invalid_claim_response', 'invalid_comment_claim', 'invalid_comment_lookup', 'invalid_commit_response',
  'comment_lease_expired', 'unsupported_comment_source', 'invalid_comment_list_url',
  'invalid_comment_server_config', 'comment_server_config_missing', 'comment_server_config_encoding',
  'comment_server_config_no_https', 'comment_server_config_too_many', 'comment_server_unavailable',
  'invalid_comment_jsonp', 'invalid_comment_json', 'invalid_comment_data', 'invalid_comment_pagination',
  'invalid_comment_cursor', 'invalid_comment_scan', 'invalid_comment_limits', 'comment_legacy_lookup_required',
  'unexpected_comment_page', 'comment_time_budget_exceeded', 'comment_resume_anchor_missing',
  'comment_attachment_limit_exceeded', 'comment_payload_limit_exceeded', 'comment_image_budget_exceeded',
  'missing_comment_page_anchor', 'comment_field_too_large', 'comment_image_url_rejected',
  'comment_legacy_boundary_unverified', 'comment_legacy_retention_unverified',
  'comment_legacy_key_invalid', 'comment_legacy_scope_missing', 'comment_legacy_search_limit',
  'comment_legacy_key_not_stored', 'comment_legacy_source_boundary_missing', 'comment_legacy_collection_limit',
  'comment_flat_page_limit_exceeded', 'comment_response_limit_exceeded',
  'comment_image_download_failed', 'comment_image_invalid',
]);

type FailureStage = 'config' | 'preflight' | 'claim' | 'scan' | 'commit' | 'fail';
export interface CommentRunnerFailure { stage: FailureStage; code: string }

function safeFailure(error: unknown, fallback: string): string {
  // Never forward arbitrary exception messages, including messages that look like codes.
  const message = error instanceof Error ? error.message : '';
  if (error instanceof Error && error.name === 'UnsafeUrlError') return 'comment_source_url_rejected';
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'comment_source_timeout';
  const code = error && typeof error === 'object' && 'cause' in error
    ? (error.cause as { code?: unknown } | undefined)?.code : undefined;
  if (typeof code === 'string' && ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return 'comment_source_' + code.toLowerCase();
  }
  if (diagnosticCodes.has(message)) return message;
  const http = /^(control_plane_http|comment_source_http)_(\d{3})$/.exec(message);
  if (http) {
    const status = Number(http[2]);
    if (status >= 400 && status <= 599 && [400, 401, 403, 404, 408, 409, 410, 413, 422, 429, 500, 502, 503, 504].includes(status)) {
      return http[1] + '_' + status;
    }
    return http[1] + '_error';
  }
  return fallback;
}

class RunnerStageError extends Error {
  constructor(readonly failure: CommentRunnerFailure) { super(failure.code); }
}

export async function executeCommentRunner(config: CommentRunnerConfig, deps: RunnerDependencies = {}):
  Promise<{ status: 'disabled' | 'no_work' | 'completed' | 'partial' | 'failed'; completed: number; partial: number; failed: number; failures?: CommentRunnerFailure[] }> {
  const request = (endpoint: 'claim' | 'commit' | 'fail', body: Record<string, unknown>) =>
    control.commentControlRequest(config, endpoint, body, deps.fetchImpl);
  let preflight;
  try { preflight = await control.commentPreflight(config, deps.fetchImpl); }
  catch (error) { throw new RunnerStageError({ stage: 'preflight', code: safeFailure(error, 'comment_preflight_failed') }); }
  const counts = { completed: 0, partial: 0, failed: 0 };
  const failures: CommentRunnerFailure[] = [];
  if (!preflight.enabled) return { status: 'disabled', ...counts };
  if (!preflight.hasWork) return { status: 'no_work', ...counts };
  const seen = new Set<string>();
  for (const target of preflight.targets) {
    const key = String(target.sourceId) + ':' + String(target.columnId);
    if (seen.has(key)) continue;
    seen.add(key);
    let claim: CommentClaim | undefined;
    let stage: FailureStage = 'claim';
    try {
      const result = await request('claim', {
        mode: 'claim', workerId: config.workerId, runId: control.commentInvocationId(config.slotKey, target.sourceId, target.columnId),
        slotKey: config.slotKey, trigger: config.trigger, ...target,
      });
      if (typeof result.enabled !== 'boolean' || !Array.isArray(result.claims) || result.claims.length > 1
        || (!result.enabled && result.claims.length)) throw new Error('invalid_claim_response');
      if (!result.claims.length) continue;
      claim = parseCommentClaim(result.claims[0], target);
      stage = 'scan';
      const deadline = Math.min(Date.now() + claim.timeBudgetSeconds * 1000, Date.parse(claim.leaseExpiresAt) - 1000);
      const images = new CommentImages(claim.imageAllowedHosts, deadline, deps.imageDownload);
      const knownComments = new Map<string, KnownComment>();
      let source: Source | undefined;
      let resultBatch;
      try {
        validateCommentListUrl(claim.listUrl);
        source = deps.sourceFactory?.(claim, deadline)
          ?? new CommentSource(claim.listUrl, claim.currentIssue, claim.imageAllowedHosts, deadline);
        resultBatch = await scanRunnerComments({
          cursor: claim.cursor, listUrl: claim.listUrl, maxPages: claim.maxPages, maxComments: claim.maxComments, deadline,
          legacyRetentionCutoff: claim.legacyRetentionCutoff,
          readPage: (page, lastId, lastTop) => source!.readPage(page, lastId, lastTop),
          prepareComment: (comment) => {
            const existing = knownComments.get(runnerCommentKey(comment))?.imageUrls ?? [];
            return images.prepare({ ...comment, imageUrls: comment.imageUrls.filter((url) => !existing.includes(url)) });
          },
          lookupKnown: async (keys) => {
            if (!keys.length) return new Map<string, KnownComment>();
            const found = await request('claim', { mode: 'lookup', workerId: config.workerId,
              runId: claim!.runId, leaseToken: claim!.leaseToken, slotKey: config.slotKey, trigger: config.trigger,
              sourceId: claim!.sourceId, columnId: claim!.columnId, keys });
            if (!Array.isArray(found.existingComments) || found.existingComments.length > keys.length) {
              throw new Error('invalid_comment_lookup');
            }
            const result = new Map<string, KnownComment>();
            for (const item of found.existingComments) {
              if (!record(item) || typeof item.commentKey !== 'string' || !keys.includes(item.commentKey)
                || typeof item.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.contentHash)
                || (item.likeCount !== null && (!Number.isSafeInteger(item.likeCount) || Number(item.likeCount) < 0))
                || !Array.isArray(item.imageUrls) || item.imageUrls.some((url) => typeof url !== 'string')) {
                throw new Error('invalid_comment_lookup');
              }
              const known = { contentHash: item.contentHash, likeCount: item.likeCount as number | null, imageUrls: item.imageUrls as string[] };
              result.set(item.commentKey, known);
              knownComments.set(item.commentKey, known);
            }
            return result;
          },
        });
      } catch (error) {
        const code = safeFailure(error, 'comment_source_failed');
        try {
          await request('fail', { runId: claim.runId, sourceId: claim.sourceId, columnId: claim.columnId,
            leaseToken: claim.leaseToken, slotKey: config.slotKey, error: code, retryable: true });
        } catch (releaseError) {
          failures.push({ stage: 'fail', code: safeFailure(releaseError, 'comment_fail_report_failed') });
        }
        throw new RunnerStageError({ stage: 'scan', code });
      } finally { await source?.close(); await images.close(); }
      stage = 'commit';
      if (Date.now() >= Date.parse(claim.leaseExpiresAt)) throw new Error('comment_lease_expired');
      const body = { runId: claim.runId, sourceId: claim.sourceId, columnId: claim.columnId,
        leaseToken: claim.leaseToken, slotKey: config.slotKey, currentIssue: claim.currentIssue,
        status: resultBatch.status, comments: resultBatch.comments, images: images.payload(),
        cursor: resultBatch.cursor, statistics: resultBatch.statistics };
      let committed: Record<string, unknown>;
      try { committed = await request('commit', body); }
      catch (error) {
        // A lost response can follow a successful commit. Replay the identical
        // request once; never send fail after an ambiguous commit.
        if (error instanceof Error && /^control_plane_http_4\d\d$/.test(error.message)) {
          await request('fail', { runId: claim.runId, sourceId: claim.sourceId, columnId: claim.columnId,
            leaseToken: claim.leaseToken, slotKey: config.slotKey, error: 'comment_commit_http_' + error.message.slice(-3), retryable: false }).catch(() => undefined);
          throw error;
        }
        if (!(error instanceof Error) || !/^(?:control_plane_unavailable|control_plane_http_5\d\d)$/.test(error.message)) throw error;
        committed = await request('commit', body);
      }
      if (committed.status !== resultBatch.status) throw new Error('invalid_commit_response');
      counts[resultBatch.status] += 1;
    } catch (error) {
      counts.failed += 1;
      failures.push(error instanceof RunnerStageError ? error.failure
        : { stage, code: safeFailure(error, 'comment_' + stage + '_failed') });
    }
  }
  return { status: counts.failed ? 'failed' : counts.partial ? 'partial' : counts.completed ? 'completed' : 'no_work',
    ...counts, ...(failures.length ? { failures } : {}) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let stage: FailureStage = 'config';
  try {
    const config = control.readCommentRunnerConfig();
    stage = 'preflight';
    const result = await executeCommentRunner(config);
    console.log(JSON.stringify(result));
    if (result.status === 'failed') process.exitCode = 1;
  } catch (error) {
    const failure = error instanceof RunnerStageError ? error.failure : { stage, code: safeFailure(error, 'comment_runner_failed') };
    console.error(JSON.stringify({ status: 'failed', failures: [failure] }));
    process.exitCode = 1;
  }
}
