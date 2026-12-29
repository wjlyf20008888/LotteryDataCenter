import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const COMMENT_RUNNER_ORIGIN = 'https://lottery-data-center-preview.liming12345688.workers.dev';

export function readCommentRunnerConfig(env = process.env) {
  if (env.COMMENT_RUNNER_ENABLED !== 'true') throw new Error('comment_runner_disabled');
  if (env.COLLECTOR_API_BASE_URL?.trim().replace(/\/$/, '') !== COMMENT_RUNNER_ORIGIN) throw new Error('invalid_control_plane_origin');
  const token = env.COLLECTOR_INGEST_TOKEN?.trim();
  if (!token) throw new Error('missing_ingest_token');
  const trigger = env.COMMENT_RUNNER_TRIGGER?.trim();
  if (trigger !== 'scheduled' && trigger !== 'manual') throw new Error('invalid_trigger');
  const slotKey = env.COMMENT_RUNNER_SLOT_KEY?.trim();
  const manualKey = /^comments:manual:(?:[1-9]\d*|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
  const scheduledKey = /^comments:slot:(\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z)$/;
  const slotTime = scheduledKey.exec(slotKey ?? '')?.[1];
  const date = slotTime ? new Date(slotTime) : null;
  const beijingMinute = date ? (date.getUTCHours() * 60 + date.getUTCMinutes() + 480) % 1440 : NaN;
  const interval = beijingMinute < 480 ? 20 : beijingMinute < 1080 ? 10 : 5;
  const validScheduled = !!date && Number.isFinite(date.getTime()) && date.toISOString() === slotTime
    && date.getTime() % (interval * 60_000) === 0;
  if (!slotKey || slotKey.length > 160 || (trigger === 'manual' ? !manualKey.test(slotKey) : !validScheduled)) {
    throw new Error('invalid_slot_key');
  }
  const parseId = (value) => {
    if (!value?.trim()) return undefined;
    if (!/^[1-9]\d*$/.test(value.trim()) || !Number.isSafeInteger(Number(value))) throw new Error('invalid_target');
    return Number(value);
  };
  const sourceId = parseId(env.COMMENT_RUNNER_SOURCE_ID);
  const columnId = parseId(env.COMMENT_RUNNER_COLUMN_ID);
  if ((sourceId === undefined) !== (columnId === undefined) || (trigger === 'manual' && sourceId === undefined)
    || (trigger === 'scheduled' && sourceId !== undefined)) throw new Error('invalid_target');
  const workerId = `github-comments-${env.GITHUB_RUN_ID?.trim() || 'local'}-${env.GITHUB_RUN_ATTEMPT?.trim() || '1'}`;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(workerId)) throw new Error('invalid_worker_id');
  return { token, trigger, slotKey, sourceId, columnId, workerId };
}

export function commentInvocationId(slotKey, sourceId, columnId) {
  const bytes = createHash('sha256').update(`${slotKey}\0${sourceId ?? ''}\0${columnId ?? ''}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function commentControlRequest(config, endpoint, body, fetchImpl = fetch) {
  if (!['claim', 'commit', 'fail'].includes(endpoint)) throw new Error('invalid_control_endpoint');
  let response;
  try {
    response = await fetchImpl(`${COMMENT_RUNNER_ORIGIN}/api/collector/comments/${endpoint}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(endpoint === 'commit' ? 120000 : 15000),
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch { throw new Error('control_plane_unavailable'); }
  if (!response.ok) throw new Error(`control_plane_http_${response.status}`);
  let payload;
  try { payload = await response.json(); } catch { throw new Error('invalid_control_response'); }
  if (!payload || typeof payload !== 'object' || payload.ok !== true) throw new Error('invalid_control_response');
  return payload;
}

export async function commentPreflight(config, fetchImpl = fetch) {
  const payload = await commentControlRequest(config, 'claim', {
    mode: 'preflight', workerId: config.workerId, runId: commentInvocationId(config.slotKey, config.sourceId, config.columnId),
    slotKey: config.slotKey, trigger: config.trigger,
    ...(config.sourceId === undefined ? {} : { sourceId: config.sourceId, columnId: config.columnId }),
  }, fetchImpl);
  if (typeof payload.enabled !== 'boolean' || typeof payload.hasWork !== 'boolean' || !Array.isArray(payload.targets)
    || payload.targets.length > 100 || payload.targets.some((target) => !target || !Number.isSafeInteger(target.sourceId)
      || target.sourceId < 1 || !Number.isSafeInteger(target.columnId) || target.columnId < 1
      || (config.sourceId !== undefined && (target.sourceId !== config.sourceId || target.columnId !== config.columnId)))
    || payload.hasWork !== (payload.targets.length > 0) || (!payload.enabled && payload.hasWork)
    || new Set(payload.targets.map((target) => target.sourceId + ':' + target.columnId)).size !== payload.targets.length) {
    throw new Error('invalid_preflight_response');
  }
  return { enabled: payload.enabled, hasWork: payload.hasWork, targets: payload.targets };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await commentPreflight(readCommentRunnerConfig());
    const hasWork = result.enabled && result.hasWork;
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `has_work=${hasWork}\n`);
    process.stdout.write(`${JSON.stringify({ enabled: result.enabled, hasWork })}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'comment_preflight_failed');
    process.exitCode = 1;
  }
}
