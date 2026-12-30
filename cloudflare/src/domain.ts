export const LOTTERY_ID = 'new_macau_mark_six';
export const DEFAULT_RETENTION_DAYS = 14;
export const FIRST_SYNC_DAYS = 3;

export interface Env {
  DB: D1Database;
  IMAGES_BUCKET: R2Bucket;
  SOURCE_BASE_URL: string;
  SOURCE_KEY: string;
  /** Comma-separated explicit public HTTPS ports for source registration; unset means 443 only. */
  SOURCE_ALLOWED_HTTPS_PORTS?: string;
  /** Comma-separated exact hostnames allowed to use non-default HTTPS ports. */
  SOURCE_ALLOWED_HTTPS_HOSTS?: string;
  COMMENT_SYNC_ENABLED?: string;
  /** Explicit rollout gate. Legacy Worker scheduling remains active until Runner acceptance. */
  COMMENT_RUNNER_ACTIVE?: string;
  COMMENT_SYNC_MAX_PAGES?: string;
  SCHEDULED_JOBS_ENABLED?: string;
  ADMIN_TOKEN?: string;
  /** Narrow read-only token for the Windows desktop client. Never reuse ADMIN_TOKEN. */
  CLIENT_READ_TOKEN?: string;
  ADMIN_PASSWORD_PEPPER?: string;
  ADMIN_ALLOW_INSECURE_LOCAL?: string;
  ADMIN_ALLOWED_ORIGINS?: string;
  COLLECTOR_API_TOKEN?: string;
  COLLECTOR_PREVIEW_ENABLED?: string;
  COLLECTOR_FIXTURE_TOKEN?: string;
  FIXTURE_API_ENABLED?: string;
  FIXTURE_AUTH_PROBE_ENABLED?: string;
  WORKER_ENVIRONMENT?: string;
  /** @deprecated Keep only during the controlled local-to-production secret migration. */
  COLLECTOR_INGEST_TOKEN?: string;
  COLLECTOR_LEASE_SECONDS?: string;
  COLLECTOR_RUN_STALE_SECONDS?: string;
  COLLECTOR_IMAGE_GRANT_SECONDS?: string;
  DYNAMIC_SCHEDULER_ENABLED?: string;
  LEGACY_SCHEDULER_ENABLED?: string;
  GITHUB_ACTIONS_DISPATCH_ENABLED?: string;
  GITHUB_API_BASE_URL?: string;
  GITHUB_OWNER?: string;
  GITHUB_REPO?: string;
  GITHUB_WORKFLOW_ID?: string;
  GITHUB_WORKFLOW_REF?: string;
  /** Independent workflow used by the comment Runner watchdog. */
  COMMENT_RUNNER_WORKFLOW_ID?: string;
  COMMENT_RUNNER_WORKFLOW_REF?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  CURRENT_ISSUE_API_URL?: string;
  COLLECTOR_DISPATCH_START_TIMEOUT_SECONDS?: string;
  COLLECTOR_DISPATCH_STALE_SECONDS?: string;
  COLLECTION_QUEUE?: Queue<{ taskId: number }>;
  IMAGE_ALLOWED_HOSTS?: string;
  IMAGE_MAX_BYTES?: string;
  IMAGE_CONNECT_TIMEOUT_MS?: string;
  IMAGE_TOTAL_TIMEOUT_MS?: string;
  IMAGE_READ_IDLE_TIMEOUT_MS?: string;
  IMAGE_MAX_REDIRECTS?: string;
  IMAGE_CPU_TEST_ENABLED?: string;
  IMAGE_CPU_TEST_SOURCE_BASE_URL?: string;
  /** Independent official resource monitor switch; unrelated to collection switches. */
  RESOURCE_MONITOR_ENABLED?: string;
  /** Account Analytics Read token configured as a Worker Secret in Preview. */
  CF_MONITOR_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  CF_MONITOR_DATABASE_ID?: string;
  CF_MONITOR_DATABASE_NAME?: string;
  CF_MONITOR_BUCKET_NAME?: string;
}

export interface ParsedArticle {
  sourceArticleId: string;
  title: string;
  bodyHtml: string;
  bodyText: string;
  sourceUrl: string;
  issueNo?: number;
  publishedDate?: string;
  archiveDate?: string;
  imageUrls: string[];
  categorySlug: string;
  lotteryId?: string;
  reviewStatus: 'approved' | 'pending_review' | 'rejected';
  isPrediction: boolean;
}

export interface ParsedListing {
  categorySlug: string;
  page: number;
  hasNextPage: boolean;
  articles: Array<{
    sourceArticleId: string;
    title: string;
    url: string;
    issueNo?: number;
    archiveDate?: string;
  }>;
}

export interface CollectorParsingRules {
  articleLinkSelector: string;
  articleLinkAttribute?: string;
  titleSelector: string;
  bodySelector: string;
  dateSelector?: string;
  imageSelector?: string;
  imageAttribute?: string;
  imageSelectors?: string[];
  imageAttributes?: string[];
  imageMode?: 'article' | 'gallery' | 'carousel';
  parserMode?: 'article' | 'forum';
  forumPageMode?: 'single' | 'linked';
  issueSelector?: string;
  siteHost?: string;
  listScopeSelector?: string;
  staticBlockSelector?: string;
  staticBlockLimit?: number;
  imageOnlyBlockSelector?: string;
  contentPolicy?: 'none' | 'current-lottery';
  nextPageSelector?: string;
  nextPageAttribute?: string;
  maxPages?: number;
}

export interface CollectorResumeState {
  schemaVersion: 1;
  taskId: string;
  sourceId: string;
  columnId: string;
  pageUrl: string;
  articleIndex: number;
  attempt: number;
  reason: 'time-budget' | 'article-failure' | 'list-failure' | 'page-limit' | 'task-failure';
  updatedAt: string;
}

export interface CalendarRow {
  archiveDate: string;
  cloudStatus: string;
  cloudCompleteness: number;
  issueCount: number;
  articleCount: number;
  imageCount: number;
  failedTaskCount: number;
  pendingReviewCount: number;
  version: number;
  expiresAt?: string;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function beijingDate(input = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(input);
}

export function beijingHourMinute(input = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(input);
}

export function formatBeijingDateTime(value: string | number | Date | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}:${values.second}`;
}

export function beijingDayUtcRange(date: string): { start: string; end: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid Beijing date');
  const start = new Date(`${date}T00:00:00+08:00`);
  const end = new Date(`${addDays(date, 1)}T00:00:00+08:00`);
  return { start: start.toISOString(), end: end.toISOString() };
}

export function addDays(date: string, days: number): string {
  // Use a UTC calendar anchor so local timezone conversion cannot shift the date.
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function retentionWindow(date = beijingDate()): { start: string; end: string } {
  return { start: addDays(date, -(DEFAULT_RETENTION_DAYS - 1)), end: date };
}

export function isInRetentionWindow(date: string, today = beijingDate()): boolean {
  const window = retentionWindow(today);
  return date >= window.start && date <= window.end;
}

export function extractIssueNo(text: string): number | undefined {
  const matches = [...text.matchAll(/(?:第\s*)?(\d{1,4})\s*期/g)];
  const value = matches.map((m) => Number(m[1])).find((n) => n > 0 && n <= 9999);
  return value;
}

export function extractDate(text: string): string | undefined {
  const full = text.match(/(20\d{2})\s*[年\/-]\s*(\d{1,2})\s*[月\/-]\s*(\d{1,2})\s*日?/);
  if (full) return `${full[1]}-${full[2].padStart(2, '0')}-${full[3].padStart(2, '0')}`;
  return undefined;
}

export function sha256Hex(value: ArrayBuffer | string): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return crypto.subtle.digest('SHA-256', bytes).then((hash) =>
    [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join(''),
  );
}

export function jsonResponse(data: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

export function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ error: message }, status);
}

export function csvEscape(value: unknown): string {
  const text = String(value ?? '');
  return `"${text.replaceAll('"', '""')}"`;
}
