import { beijingDate, type Env } from './domain';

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
    if (latestDrawIssue === undefined || !openedAt) return undefined;
    const latestDrawDate = beijingDate(openedAt);
    const today = beijingDate(clock);
    if (latestDrawDate > today) return undefined;
    const dayDelta = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${latestDrawDate}T00:00:00Z`)) / 86_400_000);
    if (dayDelta > 2) return undefined;
    const sameDay = latestDrawDate === today;
    return {
      latestDrawIssue,
      targetIssue: sameDay ? latestDrawIssue : latestDrawIssue + 1,
      openTime: openedAt.toISOString(),
      latestDrawDate,
      resolvedAt: clock.toISOString(),
      basis: sameDay ? 'latest-draw-today' : 'next-scheduled-after-latest-draw',
      source: endpoint,
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}



