import type { CollectorJob, CollectorTask, ImageMetadata, KnownArticleSnapshot, ParsingRules } from './types.js';

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function optionalPositiveNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${field} must be a positive number`);
  }
  return value;
}

function optionalNonNegativeNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a non-negative number`);
  }
  return value;
}

function optionalPositiveInteger(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${field} must be an integer from 1 to ${max}`);
  }
  return value;
}

function parseLimitMode(value: unknown, field: string): 'fixed' | 'auto' | undefined {
  if (value === undefined) return undefined;
  if (value !== 'fixed' && value !== 'auto') throw new Error(`${field} must be fixed or auto`);
  return value;
}

function parseKnownArticles(value: unknown): KnownArticleSnapshot[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 500) throw new Error('knownArticles must contain at most 500 items');
  return value.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error(`knownArticles[${index}] must be an object`);
    const raw = item as Record<string, unknown>;
    if (typeof raw.articleKey !== 'string' || typeof raw.title !== 'string' || typeof raw.body !== 'string' || !Array.isArray(raw.images)) {
      throw new Error(`knownArticles[${index}] is invalid`);
    }
    const images = (raw.images as unknown[]).map((image, imageIndex) => {
      if (!image || typeof image !== 'object') throw new Error(`knownArticles[${index}].images[${imageIndex}] is invalid`);
      const value = image as Record<string, unknown>;
      if (typeof value.sourceUrl !== 'string' || typeof value.finalUrl !== 'string' || typeof value.sha256 !== 'string'
        || typeof value.contentType !== 'string' || !Number.isSafeInteger(value.byteLength)
        || (value.storageStatus !== 'uploaded' && value.storageStatus !== 'local-only' && value.storageStatus !== 'upload-pending')) {
        throw new Error(`knownArticles[${index}].images[${imageIndex}] is invalid`);
      }
      return value as unknown as ImageMetadata;
    });
    return {
      articleKey: raw.articleKey,
      title: raw.title,
      body: raw.body,
      bodyHtml: typeof raw.bodyHtml === 'string' ? raw.bodyHtml : undefined,
      publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : undefined,
      images,
    };
  });
}
function parseRules(value: unknown): ParsingRules {
  if (!value || typeof value !== 'object') {
    throw new Error('parsingRules must be an object');
  }
  const rules = value as Record<string, unknown>;
  const maxPages = optionalPositiveNumber(rules.maxPages, 'parsingRules.maxPages');
  return {
    articleLinkSelector: requiredString(rules.articleLinkSelector, 'parsingRules.articleLinkSelector'),
    articleLinkAttribute: rules.articleLinkAttribute === undefined
      ? undefined
      : requiredString(rules.articleLinkAttribute, 'parsingRules.articleLinkAttribute'),
    titleSelector: requiredString(rules.titleSelector, 'parsingRules.titleSelector'),
    bodySelector: requiredString(rules.bodySelector, 'parsingRules.bodySelector'),
    dateSelector: rules.dateSelector === undefined ? undefined : requiredString(rules.dateSelector, 'parsingRules.dateSelector'),
    imageSelector: rules.imageSelector === undefined ? undefined : requiredString(rules.imageSelector, 'parsingRules.imageSelector'),
    imageAttribute: rules.imageAttribute === undefined ? undefined : requiredString(rules.imageAttribute, 'parsingRules.imageAttribute'),
    imageSelectors: rules.imageSelectors === undefined ? undefined : parseStringArray(rules.imageSelectors, 'parsingRules.imageSelectors'),
    imageAttributes: rules.imageAttributes === undefined ? undefined : parseStringArray(rules.imageAttributes, 'parsingRules.imageAttributes'),
    imageMode: rules.imageMode === undefined ? undefined : parseImageMode(rules.imageMode),
    parserMode: rules.parserMode === undefined ? undefined : parseParserMode(rules.parserMode),
    forumPageMode: rules.forumPageMode === undefined ? undefined : parseForumPageMode(rules.forumPageMode),
    issueSelector: rules.issueSelector === undefined ? undefined : requiredString(rules.issueSelector, 'parsingRules.issueSelector'),
    siteHost: rules.siteHost === undefined ? undefined : requiredString(rules.siteHost, 'parsingRules.siteHost').toLowerCase(),
    listScopeSelector: rules.listScopeSelector === undefined ? undefined : requiredString(rules.listScopeSelector, 'parsingRules.listScopeSelector'),
    staticBlockSelector: rules.staticBlockSelector === undefined ? undefined : requiredString(rules.staticBlockSelector, 'parsingRules.staticBlockSelector'),
    staticBlockLimit: optionalPositiveInteger(rules.staticBlockLimit, 'parsingRules.staticBlockLimit', 20),
    imageOnlyBlockSelector: rules.imageOnlyBlockSelector === undefined ? undefined : requiredString(rules.imageOnlyBlockSelector, 'parsingRules.imageOnlyBlockSelector'),
    contentPolicy: rules.contentPolicy === undefined ? undefined : parseContentPolicy(rules.contentPolicy),
    nextPageSelector: rules.nextPageSelector === undefined ? undefined : requiredString(rules.nextPageSelector, 'parsingRules.nextPageSelector'),
    nextPageAttribute: rules.nextPageAttribute === undefined ? undefined : requiredString(rules.nextPageAttribute, 'parsingRules.nextPageAttribute'),
    maxPages,
  };
}

function parseContentPolicy(value: unknown): ParsingRules['contentPolicy'] {
  if (value !== 'none' && value !== 'current-lottery') throw new Error('parsingRules.contentPolicy is invalid');
  return value;
}

function parseStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || item.trim().length === 0)) throw new Error(`${field} must be a non-empty string array`);
  return value.map((item) => (item as string).trim());
}

function parseImageMode(value: unknown): ParsingRules['imageMode'] {
  if (value !== 'article' && value !== 'gallery' && value !== 'carousel') throw new Error('parsingRules.imageMode is invalid');
  return value;
}

function parseParserMode(value: unknown): ParsingRules['parserMode'] {
  if (value !== 'article' && value !== 'forum') throw new Error('parsingRules.parserMode is invalid');
  return value;
}

function parseForumPageMode(value: unknown): ParsingRules['forumPageMode'] {
  if (value !== 'single' && value !== 'linked') throw new Error('parsingRules.forumPageMode is invalid');
  return value;
}

function parseTask(value: unknown, index: number): CollectorTask {
  if (!value || typeof value !== 'object') {
    throw new Error(`tasks[${index}] must be an object`);
  }
  const task = value as Record<string, unknown>;
  const taskId = requiredString(task.taskId, `tasks[${index}].taskId`);
  const sourceId = requiredString(task.sourceId, `tasks[${index}].sourceId`);
  const columnId = requiredString(task.columnId, `tasks[${index}].columnId`);
  const listUrl = requiredString(task.listUrl, `tasks[${index}].listUrl`);
  try {
    new URL(listUrl);
  } catch {
    throw new Error(`tasks[${index}].listUrl must be an absolute URL`);
  }
  return {
    taskId,
    sourceId,
    columnId,
    listUrl,
    archiveDate: task.archiveDate === undefined ? undefined : requiredString(task.archiveDate, `tasks[${index}].archiveDate`),
    parsingRules: parseRules(task.parsingRules),
    incrementalCursor: task.incrementalCursor === undefined ? undefined : requiredString(task.incrementalCursor, `tasks[${index}].incrementalCursor`),
    concurrencyLimit: optionalPositiveNumber(task.concurrencyLimit, `tasks[${index}].concurrencyLimit`),
    timeBudgetSeconds: optionalPositiveNumber(task.timeBudgetSeconds, `tasks[${index}].timeBudgetSeconds`),
    requestTimeoutMs: optionalPositiveNumber(task.requestTimeoutMs, `tasks[${index}].requestTimeoutMs`),
    maxRetries: optionalNonNegativeNumber(task.maxRetries, `tasks[${index}].maxRetries`),
    retryBaseDelayMs: optionalPositiveNumber(task.retryBaseDelayMs, `tasks[${index}].retryBaseDelayMs`),
    articleLimit: optionalPositiveInteger(task.articleLimit, `tasks[${index}].articleLimit`, 100),
    articleLimitMode: parseLimitMode(task.articleLimitMode, `tasks[${index}].articleLimitMode`),
    currentIssue: optionalPositiveInteger(task.currentIssue, `tasks[${index}].currentIssue`, 9999),
    historicalTarget: task.historicalTarget === undefined ? undefined : (() => {
      const value = task.historicalTarget as { issueYear?: unknown; issueNo?: unknown };
      if (value.issueYear !== 2027 || value.issueNo !== 1 || task.currentIssue !== 1 || task.requireCurrentIssue !== false) {
        throw new Error(`tasks[${index}].historicalTarget must be the isolated 2027-001 target`);
      }
      return { issueYear: 2027, issueNo: 1 };
    })(),
    requireCurrentIssue: task.requireCurrentIssue === undefined ? undefined : task.requireCurrentIssue === true,
    imageLimit: optionalPositiveInteger(task.imageLimit, `tasks[${index}].imageLimit`, 32),
    imageLimitMode: parseLimitMode(task.imageLimitMode, `tasks[${index}].imageLimitMode`),
    maxPages: optionalPositiveInteger(task.maxPages, `tasks[${index}].maxPages`, 100),
    maxRequests: optionalPositiveInteger(task.maxRequests, `tasks[${index}].maxRequests`, 1000),
    maxArticles: optionalPositiveInteger(task.maxArticles, `tasks[${index}].maxArticles`, 500),
    maxImages: task.maxImages === undefined ? undefined : (() => {
      if (typeof task.maxImages !== 'number' || !Number.isSafeInteger(task.maxImages) || task.maxImages < 0 || task.maxImages > 100) throw new Error(`tasks[${index}].maxImages must be an integer from 0 to 100`);
      return task.maxImages;
    })(),
    knownArticles: parseKnownArticles(task.knownArticles),
  };
}

export function parseCollectorJob(value: unknown): CollectorJob {
  if (!value || typeof value !== 'object') {
    throw new Error('collector job must be an object');
  }
  const job = value as Record<string, unknown>;
  if (!Array.isArray(job.tasks) || job.tasks.length === 0) {
    throw new Error('collector job must contain a non-empty tasks array');
  }
  return {
    tasks: job.tasks.map(parseTask),
    taskConcurrencyLimit: optionalPositiveNumber(job.taskConcurrencyLimit, 'taskConcurrencyLimit'),
  };
}

export function parseIncrementalCursor(raw: string | undefined, fallbackUrl: string): { pageUrl: string; articleIndex: number } {
  if (!raw) {
    return { pageUrl: fallbackUrl, articleIndex: 0 };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<{ pageUrl: unknown; articleIndex: unknown }>;
    if (typeof parsed.pageUrl === 'string' && typeof parsed.articleIndex === 'number' && Number.isInteger(parsed.articleIndex) && parsed.articleIndex >= 0) {
      return { pageUrl: parsed.pageUrl, articleIndex: parsed.articleIndex };
    }
  } catch {
    // Backward-compatible simple cursor: a URL means start at that page.
  }
  return { pageUrl: raw, articleIndex: 0 };
}

export function serializeIncrementalCursor(pageUrl: string, articleIndex: number): string {
  return JSON.stringify({ pageUrl, articleIndex });
}
