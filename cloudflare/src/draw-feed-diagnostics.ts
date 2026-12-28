import { fetchDrawHistory, fetchLatestDraw, type DrawFeedRecord } from './draw-feed';

export type DrawFeedProbeStatus = 'ok' | 'http_error' | 'parse_error' | 'fetch_error' | 'timeout' | 'config_error' | 'internal_error';

export interface DrawFeedProbeResult {
  status: DrawFeedProbeStatus;
  httpStatus: number | null;
  errorCode: string | null;
  /** Structurally validated identity, with the upstream verification flag kept separate. */
  latestIssue: { issueYear: number; issueNo: number; issueKey: string; sourceVerified: boolean | null } | null;
  /** Number of records validated by the feed reader. */
  recordCount: number;
}

export interface DrawFeedDiagnostics {
  checkedAt: string;
  historyYear: number;
  latest: DrawFeedProbeResult;
  history: DrawFeedProbeResult;
}

export interface DrawFeedDiagnosticOptions {
  /** Defaults to the current Macau calendar year. */
  year?: number;
  /** Trusted Worker configuration, matching the sync endpoint override. */
  latestUrl?: string;
  timeoutMs?: number;
  /** For local tests. Never pass a URL from an HTTP request. */
  fetchImpl?: typeof fetch;
}

const parseCodes = new Set([
  'draw_feed_duplicate_issue', 'draw_feed_empty_response', 'draw_feed_history_year_mismatch',
  'draw_feed_invalid_issue', 'draw_feed_invalid_numbers', 'draw_feed_invalid_record',
  'draw_feed_invalid_response', 'draw_feed_invalid_time', 'draw_feed_invalid_type',
  'draw_feed_issue_year_mismatch', 'draw_feed_json', 'draw_feed_response_too_large', 'draw_feed_upstream_error',
]);
const configCodes = new Set([
  'draw_feed_invalid_history_url', 'draw_feed_invalid_limit', 'draw_feed_invalid_timeout', 'draw_feed_invalid_year',
]);

function classify(error: unknown): { status: DrawFeedProbeStatus; errorCode: string } {
  const code = error instanceof Error ? error.message : '';
  if (/^draw_feed_http_[1-5]\d{2}$/u.test(code)) return { status: 'http_error', errorCode: code };
  if (code === 'draw_feed_timeout') return { status: 'timeout', errorCode: code };
  if (code === 'draw_feed_network') return { status: 'fetch_error', errorCode: code };
  if (parseCodes.has(code)) return { status: 'parse_error', errorCode: code };
  if (configCodes.has(code)) return { status: 'config_error', errorCode: code };
  return { status: 'internal_error', errorCode: 'draw_feed_diagnostic_error' };
}

async function probe(
  options: DrawFeedDiagnosticOptions,
  read: (fetchImpl: typeof fetch) => Promise<DrawFeedRecord[]>,
): Promise<DrawFeedProbeResult> {
  let httpStatus: number | null = null;
  const observedFetch: typeof fetch = async (input, init) => {
    const response = await (options.fetchImpl ?? fetch)(input, init);
    if (response.status >= 100 && response.status <= 599) httpStatus = response.status;
    return response;
  };
  try {
    const records = await read(observedFetch);
    const first = records[0];
    return {
      status: 'ok', httpStatus, errorCode: null, recordCount: records.length,
      latestIssue: first ? {
        issueYear: first.issueYear, issueNo: first.issueNo, issueKey: first.issueKey, sourceVerified: first.sourceVerified,
      } : null,
    };
  } catch (error) {
    return { ...classify(error), httpStatus, latestIssue: null, recordCount: 0 };
  }
}

/**
 * Independently probe both public feeds using GET only. The report excludes URLs,
 * response bodies, raw exceptions and draw numbers. No database or fallback is used.
 */
export async function probeDrawFeeds(options: DrawFeedDiagnosticOptions = {}): Promise<DrawFeedDiagnostics> {
  const now = new Date();
  const historyYear = options.year ?? new Date(now.getTime() + 8 * 3_600_000).getUTCFullYear();
  const [latest, history] = await Promise.all([
    probe(options, async (fetchImpl) => [await fetchLatestDraw({ fetchImpl, timeoutMs: options.timeoutMs, latestUrl: options.latestUrl })]),
    probe(options, (fetchImpl) => fetchDrawHistory(historyYear, { fetchImpl, timeoutMs: options.timeoutMs })),
  ]);
  return { checkedAt: now.toISOString(), historyYear, latest, history };
}