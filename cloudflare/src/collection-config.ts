import { nowIso, type CollectorParsingRules, type Env } from './domain';

export interface SourceConfig {
  id: number;
  sourceKey: string;
  name: string;
  baseUrl: string;
  homepageUrl: string;
  lotteryId: string | null;
  licenseStatus: string;
  accessStatus: string;
  isEnabled: number;
  requestTimeoutMs: number;
  concurrencyLimit: number;
  retryLimit: number;
  rulesVersion: number;
  createdAt: string;
  updatedAt: string;
}
export interface ColumnConfig {
  id: number;
  sourceId: number;
  columnKey: string;
  name: string;
  listUrl: string;
  rules: CollectorParsingRules;
  schedule: CollectionScheduleConfig;
  articleLimit: number;
  imageLimit: number;
  articleLimitMode: LimitMode;
  imageLimitMode: LimitMode;
  autoScheduleEnabled: number;
  isEnabled: number;
  rulesVersion: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SourceOverview extends SourceConfig {
  columns: ColumnConfig[];
}

export interface SourceInput {
  sourceKey: string;
  name: string;
  baseUrl: string;
  homepageUrl?: string;
  lotteryId?: string;
  licenseStatus?: LicenseStatus;
  accessStatus?: string;
  isEnabled?: boolean;
  requestTimeoutMs?: number;
  concurrencyLimit?: number;
  retryLimit?: number;
}

interface UrlValidationOptions {
  allowLocalTestEndpoints?: boolean;
  /** Explicitly configured public HTTPS ports; empty by default preserves 443-only registration. */
  allowPublicHttpsPorts?: readonly number[];
  /** Exact hostnames paired with the non-default port allowlist. */
  allowPublicHttpsHosts?: readonly string[];
}

export type LicenseStatus = 'approved' | 'pending_review' | 'rejected' | 'suspended' | 'expired';
export const sourceLicenseStatuses: readonly LicenseStatus[] = ['approved', 'pending_review', 'rejected', 'suspended', 'expired'];

export interface ColumnInput {
  columnKey: string;
  name: string;
  listUrl: string;
  parsingRules: CollectorParsingRules;
  schedule?: Record<string, unknown>;
  articleLimit?: number;
  imageLimit?: number;
  articleLimitMode?: LimitMode;
  imageLimitMode?: LimitMode;
  autoScheduleEnabled?: boolean;
  isEnabled?: boolean;
}

export interface CollectionScheduleConfig {
  times?: string[];
  intervalMinutes: number;
  startTime: string;
  endTime: string;
  timezone: 'Asia/Shanghai';
  articleLimit: number;
  imageLimit: number;
  maxPages?: number;
  maxRequests?: number;
  timeBudgetSeconds?: number;
  maxImages?: number;
  maxArticles?: number;
  autoScheduleEnabled: boolean;
}

export type LimitMode = 'fixed' | 'auto';

const autoForumColumns = new Set(['gold-color', 'white-sister-color', 'image-code', 'mystery-gallery', 'four-looks', 'featured-posts', 'expert-posts']);
const forumColumns = new Set(['featured-posts', 'expert-posts']);
const jinniuSections: Readonly<Record<string, string>> = {
  '挂牌解析': '#top_10', '金牛秘报': '#top_11', '高手资料': '#top_12', '平码专区': '#top_13',
  '长沙淼哥': '#top_1', '大神公式': '#top_15', '东南漫画': '#top_2', '幽默视频': '#top_18',
  '看图找特': '#top_5', '红字解析': '#top_4', '传真三肖': '#top_14', '无错杀料': '#top_21',
};
const jinniuImageOnlySelectors: Readonly<Record<string, string>> = {
  '看图找特': 'table.dz_title:first-of-type + div',
  '传真三肖': 'table.dz_title:first-of-type + a[href*="/openimg.html"]',
};
// These are the primary content containers observed in the live decoded
// homepage.  The same sections also contain recommendation/auxiliary blocks;
// restricting discovery here prevents those blocks from becoming articles.
const jinniuPrimaryArticleSelectors: Readonly<Record<string, string>> = {
  '挂牌解析': '.list04 a[href*="/topic/"]',
  '金牛秘报': '.box a[href*="/topic/"]',
  '高手资料': '.zzhl a[href*="/topic/"]',
  '平码专区': '.zzhl a[href*="/topic/"]',
};
const jinniuHost = 'wuujou.8onmt-kne3l-yqdoqc.cyou';

// 澳门中彩网 publishes the target lists as server-rendered list.aspx pages
// and the actual article body as the first table-backed .box on article.aspx.
// Keep these keys namespaced so they cannot collide with the existing forum
// column keys (for example, the old `gold-color` column).
const amzcHost = 'b.amzc.cc';
const amzcColumns = new Set(['amzc-gold-color', 'amzc-premium-images', 'amzc-advanced-images', 'amzc-hanging-color']);
function isAmzcColumn(columnKey: string): boolean {
  return amzcColumns.has(columnKey) || columnKey.startsWith('amzc-');
}
const amzcPrimaryDetailBlock = 'div.box:has(> table td b):not(:has(> table td a))';
const amzcPrimaryDetailImage = `${amzcPrimaryDetailBlock} img`;

// The stored forum landing pages are individual child pages. The live site
// publishes the current featured/expert post links on its homepage, so route
// new manual and scheduled runs to that index without mutating the stored
// source record.
export function normalizeCollectorListUrl(columnKey: string, listUrl: string): string {
  if ((columnKey === 'featured-posts' || columnKey === 'expert-posts') && /993345\.com\//.test(listUrl)) {
    return 'https://993345.com/';
  }
  return listUrl;
}

/** Keep the two 993345 forum columns safe when an older D1 rule snapshot is incomplete. */
export function normalizeCollectorRules(columnKey: string, value: CollectorParsingRules): CollectorParsingRules {
  const jinniuSection = jinniuSections[columnKey];
  if (jinniuSection) {
    return {
      ...value,
      articleLinkSelector: jinniuPrimaryArticleSelectors[columnKey] ?? 'a[href*="/topic/"]',
      titleSelector: value.titleSelector || '.big-tit h1,h1,.article-title,.post-title',
      bodySelector: value.bodySelector || '.big-con,.article-content,.post-content,article,main',
      dateSelector: value.dateSelector || '.publish-time,.post-time,.article-time,.date,.time,time',
      imageSelector: value.imageSelector || '.big-con img,.article-content img,.post-content img,article img',
      imageMode: 'article', parserMode: 'article',
      issueSelector: value.issueSelector || '.big-tit h1,h1,.article-title,.post-title',
      listScopeSelector: jinniuSection, siteHost: jinniuHost, contentPolicy: 'current-lottery', maxPages: value.maxPages ?? 20,
      ...(jinniuImageOnlySelectors[columnKey] ? { imageOnlyBlockSelector: jinniuImageOnlySelectors[columnKey] } : {}),
      ...(jinniuPrimaryArticleSelectors[columnKey] ? { staticBlockSelector: '.dz_content', staticBlockLimit: 1 } : {}),
      ...(columnKey === '红字解析' || columnKey === '传真三肖'
        ? { staticBlockSelector: '.dz_content,.topic-item,.list-item,li[data-issue]' } : {}),
    };
  }
  if (isAmzcColumn(columnKey)) {
    return {
      ...value,
      articleLinkSelector: 'a[href*="article.aspx?id="]',
      titleSelector: `${amzcPrimaryDetailBlock} table b,${amzcPrimaryDetailBlock} h1,${amzcPrimaryDetailBlock} h2`,
      bodySelector: amzcPrimaryDetailBlock,
      imageSelector: amzcPrimaryDetailImage,
      imageMode: 'article', parserMode: 'article',
      issueSelector: `${amzcPrimaryDetailBlock} table b,${amzcPrimaryDetailBlock}`,
      siteHost: amzcHost,
      listScopeSelector: 'div.white-box:has(> .list-title)',
      contentPolicy: 'current-lottery',
      maxPages: value.maxPages ?? 20,
    };
  }
  if (!forumColumns.has(columnKey)) return value;
  const articleLinkSelector = columnKey === 'featured-posts'
    ? 'a[href*="/bbs.aspx"]'
    : 'a[href*="/gsb.aspx"],a[href*="/gsb1.aspx"]';
  return {
    ...value,
    articleLinkSelector,
    parserMode: 'forum',
    forumPageMode: 'single',
    titleSelector: '.big-tit h1,h1',
    bodySelector: '.big-con',
    imageSelector: '.big-con img',
    imageMode: 'article',
  };
}

function text(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${field} is invalid`);
  return value.trim();
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  return a === 0 || a === 10 || a === 127 || a === 169 && b === 254
    || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168
    || a === 100 && b >= 64 && b <= 127 || a >= 224;
}

function isUnsafeRegistrationHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!normalized || normalized === 'localhost' || normalized === 'local' || normalized === 'internal'
    || normalized.endsWith('.localhost') || normalized.endsWith('.local') || normalized.endsWith('.internal')
    || normalized === 'metadata.google.internal' || normalized === 'metadata.google'
    || normalized === 'instance-data.ec2.internal' || normalized.includes(':')) return true;
  return isPrivateIpv4(normalized);
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function url(value: unknown, field: string, options: UrlValidationOptions = {}): string {
  const parsed = new URL(text(value, field, 2048));
  const localTestEndpoint = options.allowLocalTestEndpoints === true && parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);
  const nonDefaultHttpsPort = parsed.protocol === 'https:' && parsed.port && parsed.port !== '443';
  const explicitPublicPort = nonDefaultHttpsPort
    && options.allowPublicHttpsPorts?.includes(Number(parsed.port))
    && options.allowPublicHttpsHosts?.some((host) => host.toLowerCase() === parsed.hostname.toLowerCase());
  if ((!localTestEndpoint && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.hash
    || (!localTestEndpoint && nonDefaultHttpsPort && !explicitPublicPort)
    || (!localTestEndpoint && isUnsafeRegistrationHostname(parsed.hostname))) throw new Error(`${field} must be a public HTTPS URL`);
  return parsed.toString();
}

function configuredPublicHttpsPorts(env: Env): readonly number[] {
  return (env.SOURCE_ALLOWED_HTTPS_PORTS ?? '').split(',').map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value >= 1 && value <= 65535);
}

function configuredPublicHttpsHosts(env: Env): readonly string[] {
  return (env.SOURCE_ALLOWED_HTTPS_HOSTS ?? '').split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => /^[a-z0-9.-]+$/.test(value));
}

function positiveInt(value: unknown, field: string, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > max) throw new Error(`${field} is invalid`);
  return Number(value);
}

function boundedInt(value: unknown, field: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`${field} is invalid`);
  return Number(value);
}

function licenseStatus(value: unknown, field = 'licenseStatus'): LicenseStatus {
  if (typeof value !== 'string' || !sourceLicenseStatuses.includes(value as LicenseStatus)) throw new Error(`${field} is invalid`);
  return value as LicenseStatus;
}

export function validateParsingRules(value: unknown): CollectorParsingRules {
  if (!value || typeof value !== 'object') throw new Error('parsingRules is invalid');
  const rules = value as Record<string, unknown>;
  const required = (key: string) => text(rules[key], `parsingRules.${key}`, 500);
  const result: CollectorParsingRules = {
    articleLinkSelector: required('articleLinkSelector'),
    titleSelector: required('titleSelector'),
    bodySelector: required('bodySelector'),
  };
  for (const key of ['articleLinkAttribute', 'dateSelector', 'imageSelector', 'imageAttribute', 'nextPageSelector', 'nextPageAttribute', 'siteHost', 'listScopeSelector', 'staticBlockSelector', 'imageOnlyBlockSelector'] as const) {
    if (rules[key] !== undefined) result[key] = text(rules[key], `parsingRules.${key}`, 500);
  }
  if (rules.staticBlockLimit !== undefined) result.staticBlockLimit = positiveInt(rules.staticBlockLimit, 'parsingRules.staticBlockLimit', 1, 20);
  if (rules.contentPolicy !== undefined) {
    if (rules.contentPolicy !== 'none' && rules.contentPolicy !== 'current-lottery') throw new Error('parsingRules.contentPolicy is invalid');
    result.contentPolicy = rules.contentPolicy;
  }
  for (const key of ['imageSelectors', 'imageAttributes'] as const) {
    if (rules[key] !== undefined) {
      if (!Array.isArray(rules[key]) || rules[key].length === 0 || rules[key].some((item) => typeof item !== 'string' || !item.trim())) throw new Error(`parsingRules.${key} is invalid`);
      result[key] = (rules[key] as string[]).map((item) => item.trim());
    }
  }
  if (rules.imageMode !== undefined) {
    if (rules.imageMode !== 'article' && rules.imageMode !== 'gallery' && rules.imageMode !== 'carousel') throw new Error('parsingRules.imageMode is invalid');
    result.imageMode = rules.imageMode;
  }
  if (rules.parserMode !== undefined) {
    if (rules.parserMode !== 'article' && rules.parserMode !== 'forum') throw new Error('parsingRules.parserMode is invalid');
    result.parserMode = rules.parserMode;
  }
  if (rules.forumPageMode !== undefined) {
    if (rules.forumPageMode !== 'single' && rules.forumPageMode !== 'linked') throw new Error('parsingRules.forumPageMode is invalid');
    result.forumPageMode = rules.forumPageMode;
  }
  if (rules.issueSelector !== undefined) result.issueSelector = text(rules.issueSelector, 'parsingRules.issueSelector', 500);
  if (rules.maxPages !== undefined) result.maxPages = positiveInt(rules.maxPages, 'parsingRules.maxPages', 1, 100);
  return result;
}

export function validateSchedule(value: unknown): CollectionScheduleConfig {
  if (value === undefined) return {
    intervalMinutes: 30, startTime: '08:00', endTime: '20:30', timezone: 'Asia/Shanghai',
    articleLimit: 1, imageLimit: 1, autoScheduleEnabled: true,
    maxPages: 20, maxRequests: 500, timeBudgetSeconds: 600, maxImages: 100, maxArticles: 100,
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('schedule is invalid');
  const schedule = value as Record<string, unknown>;
  const times = schedule.times;
  if (times !== undefined && (!Array.isArray(times) || times.some((item) => typeof item !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(item)))) throw new Error('schedule.times is invalid');
  if (schedule.intervalMinutes !== undefined) positiveInt(schedule.intervalMinutes, 'schedule.intervalMinutes', 30, 1440);
  for (const key of ['startTime', 'endTime'] as const) {
    if (schedule[key] !== undefined && (typeof schedule[key] !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule[key] as string))) throw new Error(`schedule.${key} is invalid`);
  }
  if (schedule.timezone !== undefined && schedule.timezone !== 'Asia/Shanghai') throw new Error('Only Asia/Shanghai is supported');
  const articleLimit = boundedInt(schedule.articleLimit, 'schedule.articleLimit', 1, 1, 100);
  const imageLimit = boundedInt(schedule.imageLimit, 'schedule.imageLimit', 1, 0, 100);
  let maxPages = positiveInt(schedule.maxPages, 'schedule.maxPages', 20, 100);
  let maxRequests = positiveInt(schedule.maxRequests, 'schedule.maxRequests', 500, 1000);
  let timeBudgetSeconds = positiveInt(schedule.timeBudgetSeconds, 'schedule.timeBudgetSeconds', 600, 900);
  let maxImages = boundedInt(schedule.maxImages, 'schedule.maxImages', 100, 0, 100);
  let maxArticles = positiveInt(schedule.maxArticles, 'schedule.maxArticles', 100, 500);
  // Existing Preview rows created with the original defaults used this exact
  // safety tuple. Treat that tuple as a legacy default so new manual and
  // scheduled tasks do not silently inherit the old 120-request/180-second
  // cap. Any explicitly changed value remains untouched.
  if (maxPages === 20 && maxRequests === 120 && timeBudgetSeconds === 180 && maxImages === 32 && maxArticles === 100) {
    maxRequests = 500;
    timeBudgetSeconds = 600;
    maxImages = 100;
  }
  const storedAutoSchedule = schedule.autoScheduleEnabled;
  if (storedAutoSchedule !== undefined && storedAutoSchedule !== true && storedAutoSchedule !== false && storedAutoSchedule !== 0 && storedAutoSchedule !== 1) {
    throw new Error('schedule.autoScheduleEnabled is invalid');
  }
  return {
    ...schedule,
    intervalMinutes: positiveInt(schedule.intervalMinutes, 'schedule.intervalMinutes', 30, 1440),
    startTime: typeof schedule.startTime === 'string' ? schedule.startTime : '08:00',
    endTime: typeof schedule.endTime === 'string' ? schedule.endTime : '20:30',
    timezone: 'Asia/Shanghai', articleLimit, imageLimit,
    maxPages, maxRequests, timeBudgetSeconds, maxImages, maxArticles,
    // Older Preview rows stored this flag as SQLite-style 0/1 inside JSON.
    // Normalize both representations so one malformed legacy row cannot make
    // the entire Source Management page return an internal error.
    autoScheduleEnabled: storedAutoSchedule === undefined ? true : storedAutoSchedule === true || storedAutoSchedule === 1,
  };
}

export function validateSourceInput(input: SourceInput, options: UrlValidationOptions = {}): Required<SourceInput> {
  if (input.isEnabled !== undefined && typeof input.isEnabled !== 'boolean') throw new Error('isEnabled must be boolean');
  if (input.accessStatus !== undefined) text(input.accessStatus, 'accessStatus', 40);
  return {
    sourceKey: text(input.sourceKey, 'sourceKey', 80).toLowerCase(),
    name: text(input.name, 'name', 120),
    baseUrl: url(input.baseUrl, 'baseUrl', options),
    homepageUrl: url(input.homepageUrl ?? input.baseUrl, 'homepageUrl', options),
    lotteryId: input.lotteryId ? text(input.lotteryId, 'lotteryId', 100) : '',
    licenseStatus: input.licenseStatus === undefined ? 'approved' : licenseStatus(input.licenseStatus),
    accessStatus: input.accessStatus === undefined ? 'unknown' : text(input.accessStatus, 'accessStatus', 40),
    isEnabled: input.isEnabled ?? true,
    requestTimeoutMs: positiveInt(input.requestTimeoutMs, 'requestTimeoutMs', 15000, 120000),
    concurrencyLimit: positiveInt(input.concurrencyLimit, 'concurrencyLimit', 1, 8),
    retryLimit: positiveInt(input.retryLimit, 'retryLimit', 1, 5),
  };
}

export function validateColumnInput(input: ColumnInput, options: UrlValidationOptions = {}): {
  columnKey: string; name: string; listUrl: string; rulesJson: string; scheduleJson: string;
  articleLimit: number; imageLimit: number; articleLimitMode: LimitMode; imageLimitMode: LimitMode;
  autoScheduleEnabled: number; isEnabled: number;
} {
  if (input.isEnabled !== undefined && typeof input.isEnabled !== 'boolean') throw new Error('isEnabled must be boolean');
  if (input.autoScheduleEnabled !== undefined && typeof input.autoScheduleEnabled !== 'boolean') throw new Error('autoScheduleEnabled must be boolean');
  const schedule = validateSchedule(input.schedule);
  const normalizedColumnKey = text(input.columnKey, 'columnKey', 80).toLowerCase();
  const articleLimitMode = input.articleLimitMode ?? (autoForumColumns.has(normalizedColumnKey) ? 'auto' : 'fixed');
  const imageLimitMode = input.imageLimitMode ?? (autoForumColumns.has(normalizedColumnKey) ? 'auto' : 'fixed');
  if (articleLimitMode !== 'fixed' && articleLimitMode !== 'auto') throw new Error('articleLimitMode is invalid');
  if (imageLimitMode !== 'fixed' && imageLimitMode !== 'auto') throw new Error('imageLimitMode is invalid');
  const articleLimit = boundedInt(input.articleLimit ?? schedule.articleLimit, 'articleLimit', 1, 1, 100);
  const imageLimit = boundedInt(input.imageLimit ?? schedule.imageLimit, 'imageLimit', 1, 0, 100);
  // Comment synchronization has its own global operator switch. Keep the
  // legacy per-column field disabled for this special column so there is only
  // one comment scheduling switch in the admin UI and scheduler semantics.
  const autoScheduleEnabled = normalizedColumnKey === '多说评论' ? false : input.autoScheduleEnabled ?? schedule.autoScheduleEnabled;
  const normalizedSchedule = { ...schedule, articleLimit, imageLimit, articleLimitMode, imageLimitMode, autoScheduleEnabled };
  return {
    columnKey: normalizedColumnKey,
    name: text(input.name, 'name', 120),
    listUrl: url(input.listUrl, 'listUrl', options),
    rulesJson: JSON.stringify(validateParsingRules(input.parsingRules)),
    scheduleJson: JSON.stringify(normalizedSchedule),
    articleLimit, imageLimit, articleLimitMode, imageLimitMode, autoScheduleEnabled: autoScheduleEnabled ? 1 : 0,
    isEnabled: input.isEnabled === false ? 0 : 1,
  };
}

function parseColumn(row: Record<string, unknown>): ColumnConfig {
  let rules: CollectorParsingRules;
  let schedule: CollectionScheduleConfig;
  try { rules = validateParsingRules(JSON.parse(String(row.rulesJson))); } catch { throw new Error(`Column ${row.id} has invalid rules`); }
  try { schedule = validateSchedule(JSON.parse(String(row.scheduleJson))); } catch { throw new Error(`Column ${row.id} has invalid schedule`); }
  return {
    id: Number(row.id), sourceId: Number(row.sourceId), columnKey: String(row.columnKey), name: String(row.name), listUrl: String(row.listUrl),
    rules, schedule, articleLimit: Number(row.articleLimit ?? schedule.articleLimit), imageLimit: Number(row.imageLimit ?? schedule.imageLimit),
    articleLimitMode: row.articleLimitMode === 'auto' ? 'auto' : 'fixed',
    imageLimitMode: row.imageLimitMode === 'auto' ? 'auto' : 'fixed',
    autoScheduleEnabled: Number(row.autoScheduleEnabled ?? (schedule.autoScheduleEnabled ? 1 : 0)),
    isEnabled: Number(row.isEnabled), rulesVersion: Number(row.rulesVersion), lastRunAt: row.lastRunAt ? String(row.lastRunAt) : null,
    nextRunAt: row.nextRunAt ? String(row.nextRunAt) : null, createdAt: String(row.createdAt), updatedAt: String(row.updatedAt),
  };
}

export async function listSourceOverviews(env: Env): Promise<SourceOverview[]> {
  const sources = await env.DB.prepare(`SELECT id,source_key AS sourceKey,name,base_url AS baseUrl,homepage_url AS homepageUrl,
    lottery_id AS lotteryId,license_status AS licenseStatus,access_status AS accessStatus,is_enabled AS isEnabled,
    request_timeout_ms AS requestTimeoutMs,concurrency_limit AS concurrencyLimit,retry_limit AS retryLimit,rules_version AS rulesVersion,
    created_at AS createdAt,updated_at AS updatedAt FROM sources ORDER BY id`).all<Record<string, unknown>>();
  const columns = await env.DB.prepare(`SELECT id,source_id AS sourceId,column_key AS columnKey,name,list_url AS listUrl,rules_json AS rulesJson,
    schedule_json AS scheduleJson,article_limit AS articleLimit,image_limit AS imageLimit,
    article_limit_mode AS articleLimitMode,image_limit_mode AS imageLimitMode,auto_schedule_enabled AS autoScheduleEnabled,
    is_enabled AS isEnabled,rules_version AS rulesVersion,last_run_at AS lastRunAt,next_run_at AS nextRunAt,
    created_at AS createdAt,updated_at AS updatedAt FROM source_columns ORDER BY source_id,id`).all<Record<string, unknown>>();
  const bySource = new Map<number, ColumnConfig[]>();
  for (const row of columns.results ?? []) {
    const column = parseColumn(row);
    const list = bySource.get(column.sourceId) ?? [];
    list.push(column);
    bySource.set(column.sourceId, list);
  }
  return (sources.results ?? []).map((row) => ({
    id: Number(row.id), sourceKey: String(row.sourceKey), name: String(row.name), baseUrl: String(row.baseUrl), homepageUrl: String(row.homepageUrl ?? row.baseUrl),
    lotteryId: row.lotteryId ? String(row.lotteryId) : null, licenseStatus: String(row.licenseStatus), accessStatus: String(row.accessStatus), isEnabled: Number(row.isEnabled),
    requestTimeoutMs: Number(row.requestTimeoutMs), concurrencyLimit: Number(row.concurrencyLimit), retryLimit: Number(row.retryLimit), rulesVersion: Number(row.rulesVersion),
    createdAt: String(row.createdAt), updatedAt: String(row.updatedAt), columns: bySource.get(Number(row.id)) ?? [],
  }));
}

export async function createSource(env: Env, input: SourceInput): Promise<number> {
  const value = validateSourceInput(input, { allowLocalTestEndpoints: env.WORKER_ENVIRONMENT === 'local', allowPublicHttpsPorts: configuredPublicHttpsPorts(env), allowPublicHttpsHosts: configuredPublicHttpsHosts(env) });
  const now = nowIso();
  const row = await env.DB.prepare(`INSERT INTO sources(source_key,name,base_url,homepage_url,lottery_id,license_status,access_status,is_enabled,
    request_timeout_ms,concurrency_limit,retry_limit,rules_version,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`)
    .bind(value.sourceKey, value.name, value.baseUrl, value.homepageUrl, value.lotteryId || null, value.licenseStatus, value.accessStatus,
      value.isEnabled ? 1 : 0, value.requestTimeoutMs, value.concurrencyLimit, value.retryLimit, 1, now, now)
    .first<{ id: number }>();
  if (!row) throw new Error('source was not created');
  return row.id;
}

export async function updateSource(env: Env, id: number, input: SourceInput): Promise<void> {
  const value = validateSourceInput(input, { allowLocalTestEndpoints: env.WORKER_ENVIRONMENT === 'local', allowPublicHttpsPorts: configuredPublicHttpsPorts(env), allowPublicHttpsHosts: configuredPublicHttpsHosts(env) });
  const existing = await env.DB.prepare('SELECT license_status AS licenseStatus, access_status AS accessStatus FROM sources WHERE id=?').bind(id).first<{ licenseStatus: string; accessStatus: string }>();
  if (!existing) throw new Error('source not found');
  const result = await env.DB.prepare(`UPDATE sources SET source_key=?,name=?,base_url=?,homepage_url=?,lottery_id=?,license_status=?,access_status=?,is_enabled=?,request_timeout_ms=?,
    concurrency_limit=?,retry_limit=?,rules_version=rules_version+1,updated_at=? WHERE id=?`)
    .bind(value.sourceKey, value.name, value.baseUrl, value.homepageUrl, value.lotteryId || null,
      input.licenseStatus === undefined ? existing.licenseStatus : value.licenseStatus,
      input.accessStatus === undefined ? existing.accessStatus : value.accessStatus,
      value.isEnabled ? 1 : 0, value.requestTimeoutMs, value.concurrencyLimit, value.retryLimit, nowIso(), id).run();
  if (result.meta.changes !== 1) throw new Error('source not found');
}

export async function setSourceEnabled(env: Env, id: number, enabled: boolean): Promise<void> {
  const result = await env.DB.prepare('UPDATE sources SET is_enabled=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, nowIso(), id).run();
  if (result.meta.changes !== 1) throw new Error('source not found');
}

export async function createColumn(env: Env, sourceId: number, input: ColumnInput): Promise<number> {
  const value = validateColumnInput(input, { allowLocalTestEndpoints: env.WORKER_ENVIRONMENT === 'local', allowPublicHttpsPorts: configuredPublicHttpsPorts(env), allowPublicHttpsHosts: configuredPublicHttpsHosts(env) });
  const source = await env.DB.prepare('SELECT id FROM sources WHERE id=?').bind(sourceId).first<{ id: number }>();
  if (!source) throw new Error('source not found');
  const now = nowIso();
  const row = await env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,article_limit,image_limit,article_limit_mode,image_limit_mode,auto_schedule_enabled,is_enabled,rules_version,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).bind(sourceId, value.columnKey, value.name, value.listUrl, value.rulesJson, value.scheduleJson,
    value.articleLimit, value.imageLimit, value.articleLimitMode, value.imageLimitMode, value.autoScheduleEnabled, value.isEnabled, 1, now, now).first<{ id: number }>();
  if (!row) throw new Error('column was not created');
  return row.id;
}

/**
 * Create a validated group of columns in one D1 batch. This is an admin-only
 * helper used by the source-management bulk registration form; it does not
 * create tasks or enable scheduling.
 */
export async function createColumns(env: Env, sourceId: number, inputs: ColumnInput[]): Promise<number[]> {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 120) throw new Error('columns must contain 1-120 items');
  const source = await env.DB.prepare('SELECT id FROM sources WHERE id=?').bind(sourceId).first<{ id: number }>();
  if (!source) throw new Error('source not found');
  const options = { allowLocalTestEndpoints: env.WORKER_ENVIRONMENT === 'local', allowPublicHttpsPorts: configuredPublicHttpsPorts(env), allowPublicHttpsHosts: configuredPublicHttpsHosts(env) };
  const values = inputs.map((input) => validateColumnInput(input, options));
  const keys = values.map((value) => value.columnKey);
  if (new Set(keys).size !== keys.length) throw new Error('duplicate columnKey in bulk request');
  const existing = await env.DB.prepare(`SELECT column_key AS columnKey FROM source_columns WHERE source_id=? AND column_key IN (${keys.map(() => '?').join(',')})`)
    .bind(sourceId, ...keys).all<{ columnKey: string }>();
  const existingKeys = new Set((existing.results ?? []).map((row) => String(row.columnKey)));
  const duplicate = keys.find((key) => existingKeys.has(key));
  if (duplicate) throw new Error(`column already exists: ${duplicate}`);
  const now = nowIso();
  const results = await env.DB.batch(values.map((value) => env.DB.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,article_limit,image_limit,article_limit_mode,image_limit_mode,auto_schedule_enabled,is_enabled,rules_version,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).bind(sourceId, value.columnKey, value.name, value.listUrl, value.rulesJson, value.scheduleJson,
    value.articleLimit, value.imageLimit, value.articleLimitMode, value.imageLimitMode, value.autoScheduleEnabled, value.isEnabled, 1, now, now)));
  return results.map((result) => Number((result as { results?: Array<{ id?: unknown }> }).results?.[0]?.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
}

export async function updateColumn(env: Env, id: number, input: ColumnInput): Promise<void> {
  const value = validateColumnInput(input, { allowLocalTestEndpoints: env.WORKER_ENVIRONMENT === 'local', allowPublicHttpsPorts: configuredPublicHttpsPorts(env), allowPublicHttpsHosts: configuredPublicHttpsHosts(env) });
  const result = await env.DB.prepare(`UPDATE source_columns SET column_key=?,name=?,list_url=?,rules_json=?,schedule_json=?,article_limit=?,image_limit=?,article_limit_mode=?,image_limit_mode=?,auto_schedule_enabled=?,is_enabled=?,rules_version=rules_version+1,updated_at=? WHERE id=?`)
    .bind(value.columnKey, value.name, value.listUrl, value.rulesJson, value.scheduleJson, value.articleLimit, value.imageLimit, value.articleLimitMode, value.imageLimitMode, value.autoScheduleEnabled, value.isEnabled, nowIso(), id).run();
  if (result.meta.changes !== 1) throw new Error('column not found');
}

export async function setColumnEnabled(env: Env, id: number, enabled: boolean): Promise<void> {
  const result = await env.DB.prepare('UPDATE source_columns SET is_enabled=?,updated_at=? WHERE id=?').bind(enabled ? 1 : 0, nowIso(), id).run();
  if (result.meta.changes !== 1) throw new Error('column not found');
}

async function dependentCount(env: Env, table: string, column: string, id: number): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column}=?`).bind(id).first<{ count: number }>();
  return Number(row?.count ?? 0);
}

export async function deleteSource(env: Env, id: number): Promise<void> {
  const counts = await Promise.all([
    dependentCount(env, 'collection_tasks', 'source_id', id),
    dependentCount(env, 'articles', 'source_id', id),
    dependentCount(env, 'issues', 'source_id', id),
    dependentCount(env, 'collector_ingest_ledger', 'source_id', id),
  ]);
  if (counts.some((count) => count > 0)) throw new Error('source has dependent records and cannot be deleted');
  const result = await env.DB.prepare('DELETE FROM sources WHERE id=?').bind(id).run();
  if (result.meta.changes !== 1) throw new Error('source not found');
}

export async function deleteColumn(env: Env, id: number): Promise<void> {
  const counts = await Promise.all([
    dependentCount(env, 'collection_tasks', 'column_id', id),
    dependentCount(env, 'collector_ingest_ledger', 'column_id', id),
  ]);
  if (counts.some((count) => count > 0)) throw new Error('column has dependent records and cannot be deleted');
  const result = await env.DB.prepare('DELETE FROM source_columns WHERE id=?').bind(id).run();
  if (result.meta.changes !== 1) throw new Error('column not found');
}
