import { beijingDate, sha256Hex, type Env } from './domain';

const defaultCurrentIssueApi = 'https://macaumarksix.com/api/macaujc2.com';

export interface CurrentIssueResolution {
  latestDrawIssue: number;
  targetIssue: number;
  openTime: string;
  latestDrawDate: string;
  resolvedAt: string;
  basis: 'latest-draw-today' | 'next-scheduled-after-latest-draw';
  source: string;
}

export interface CurrentIssueBinding extends CurrentIssueResolution {
  issueEpoch: number;
}

interface CurrentIssueStateRow {
  issueNo: number;
  issueEpoch: number;
  latestDrawIssue: number | null;
  openTime: string | null;
  observedAt: string;
  source: string;
  status: string;
}

const lotteryId = 'new_macau_mark_six';

function issueFromExpect(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const match = String(value).match(/^(?:20\d{2})?(\d{3,4})$/);
  if (!match) return undefined;
  const issue = Number(match[1]);
  return Number.isSafeInteger(issue) && issue > 0 && issue <= 9999 ? issue : undefined;
}

function parseOpenTime(value: unknown): Date | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.trim().match(/^(20\d{2}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  if (!match) return undefined;
  const parsed = new Date(`${match[1]}T${match[2]}+08:00`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/** Resolve the current collection issue from the official draw feed. */
export async function resolveCurrentIssue(
  env: Pick<Env, 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>,
  clock = new Date(),
  fetchImpl: typeof fetch = fetch,
): Promise<CurrentIssueResolution | undefined> {
  const endpoint = env.CURRENT_ISSUE_API_URL?.trim() || defaultCurrentIssueApi;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetchImpl(endpoint, { method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal });
    if (!response.ok) return undefined;
    const payload = await response.json() as unknown;
    const record = Array.isArray(payload) ? payload[0] : payload;
    if (!record || typeof record !== 'object') return undefined;
    const latestDrawIssue = issueFromExpect((record as { expect?: unknown }).expect);
    const openedAt = parseOpenTime((record as { openTime?: unknown }).openTime);
    if (latestDrawIssue === undefined || !openedAt || openedAt.getTime() > clock.getTime()) return undefined;
    const latestDrawDate = beijingDate(openedAt);
    const today = beijingDate(clock);
    if (latestDrawDate > today) return undefined;
    const dayDelta = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${latestDrawDate}T00:00:00Z`)) / 86_400_000);
    if (dayDelta > 2) return undefined;
    return {
      latestDrawIssue,
      // The feed reports the latest completed draw. Collection targets the
      // next issue both before and after today's draw; switching to the
      // just-drawn issue on the same Beijing date caused all pre-draw material
      // for the next issue to be rejected.
      targetIssue: latestDrawIssue + 1,
      openTime: openedAt.toISOString(),
      latestDrawDate,
      resolvedAt: clock.toISOString(),
      basis: 'next-scheduled-after-latest-draw',
      source: endpoint,
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Persist the externally resolved issue as the D1 control-plane authority.
 * A lower observation never moves the state backwards. The epoch advances
 * only when a strictly newer issue becomes effective.
 */
export async function persistCurrentIssueState(env: Pick<Env, 'DB'>, resolution: CurrentIssueResolution): Promise<CurrentIssueBinding> {
  const observedAt = resolution.resolvedAt || new Date().toISOString();
  const payloadHash = await sha256Hex(JSON.stringify(resolution));
  await env.DB.prepare(`
    INSERT INTO collection_issue_state(
      lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(lottery_id) DO UPDATE SET
      issue_no=CASE WHEN excluded.issue_no>=collection_issue_state.issue_no THEN excluded.issue_no ELSE collection_issue_state.issue_no END,
      issue_epoch=CASE WHEN excluded.issue_no>collection_issue_state.issue_no THEN collection_issue_state.issue_epoch+1 ELSE collection_issue_state.issue_epoch END,
      latest_draw_issue=CASE WHEN excluded.issue_no>=collection_issue_state.issue_no THEN excluded.latest_draw_issue ELSE collection_issue_state.latest_draw_issue END,
      open_time=CASE WHEN excluded.issue_no>=collection_issue_state.issue_no THEN excluded.open_time ELSE collection_issue_state.open_time END,
      effective_at=CASE WHEN excluded.issue_no>=collection_issue_state.issue_no THEN excluded.effective_at ELSE collection_issue_state.effective_at END,
      observed_at=excluded.observed_at,
      source=CASE WHEN excluded.issue_no>=collection_issue_state.issue_no THEN excluded.source ELSE collection_issue_state.source END,
      source_payload_hash=CASE WHEN excluded.issue_no>=collection_issue_state.issue_no THEN excluded.source_payload_hash ELSE collection_issue_state.source_payload_hash END,
      status=CASE WHEN excluded.issue_no>=collection_issue_state.issue_no THEN excluded.status ELSE collection_issue_state.status END,
      updated_at=excluded.updated_at
  `).bind(
    lotteryId, resolution.targetIssue, 1, resolution.latestDrawIssue, resolution.openTime,
    observedAt, observedAt, resolution.source, payloadHash, 'confirmed', observedAt,
  ).run();
  const state = await env.DB.prepare(`
    SELECT issue_no AS issueNo,issue_epoch AS issueEpoch,latest_draw_issue AS latestDrawIssue,
      open_time AS openTime,effective_at AS effectiveAt,observed_at AS observedAt,source,
      status,updated_at AS updatedAt
    FROM collection_issue_state WHERE lottery_id=?
  `).bind(lotteryId).first<CurrentIssueStateRow>();
  if (!state || state.status !== 'confirmed' || !Number.isSafeInteger(state.issueEpoch)) throw new Error('current_issue_state_unavailable');
  return {
    latestDrawIssue: Number(state.latestDrawIssue),
    targetIssue: Number(state.issueNo),
    openTime: state.openTime ?? '',
    latestDrawDate: resolution.latestDrawDate,
    resolvedAt: state.observedAt ?? observedAt,
    basis: resolution.basis,
    source: state.source,
    issueEpoch: Number(state.issueEpoch),
  };
}

/**
 * Read the effective issue through the same control-plane resolver used by
 * collection tasks. A failed upstream lookup falls back only to a confirmed
 * persisted state; it never invents an issue number.
 */
export async function readEffectiveCurrentIssue(
  env: Pick<Env, 'DB' | 'CURRENT_ISSUE_API_URL' | 'WORKER_ENVIRONMENT'>,
  clock = new Date(),
): Promise<number | undefined> {
  const resolved = await resolveCurrentIssue(env, clock);
  if (resolved) return (await persistCurrentIssueState(env, resolved)).targetIssue;
  const row = await env.DB.prepare(`SELECT issue_no AS issueNo,status FROM collection_issue_state WHERE lottery_id=?`)
    .bind(lotteryId).first<{ issueNo: number; status: string }>();
  const issueNo = Number(row?.issueNo);
  return row?.status === 'confirmed' && Number.isSafeInteger(issueNo) && issueNo > 0 ? issueNo : undefined;
}



