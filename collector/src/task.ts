import type { CollectorJob, CollectorTask, ParsingRules } from './types.js';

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
    nextPageSelector: rules.nextPageSelector === undefined ? undefined : requiredString(rules.nextPageSelector, 'parsingRules.nextPageSelector'),
    nextPageAttribute: rules.nextPageAttribute === undefined ? undefined : requiredString(rules.nextPageAttribute, 'parsingRules.nextPageAttribute'),
    maxPages,
  };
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
    parsingRules: parseRules(task.parsingRules),
    incrementalCursor: task.incrementalCursor === undefined ? undefined : requiredString(task.incrementalCursor, `tasks[${index}].incrementalCursor`),
    concurrencyLimit: optionalPositiveNumber(task.concurrencyLimit, `tasks[${index}].concurrencyLimit`),
    timeBudgetSeconds: optionalPositiveNumber(task.timeBudgetSeconds, `tasks[${index}].timeBudgetSeconds`),
    requestTimeoutMs: optionalPositiveNumber(task.requestTimeoutMs, `tasks[${index}].requestTimeoutMs`),
    maxRetries: optionalNonNegativeNumber(task.maxRetries, `tasks[${index}].maxRetries`),
    retryBaseDelayMs: optionalPositiveNumber(task.retryBaseDelayMs, `tasks[${index}].retryBaseDelayMs`),
    articleLimit: optionalPositiveInteger(task.articleLimit, `tasks[${index}].articleLimit`, 100),
    currentIssue: optionalPositiveInteger(task.currentIssue, `tasks[${index}].currentIssue`, 9999),
    requireCurrentIssue: task.requireCurrentIssue === undefined ? undefined : task.requireCurrentIssue === true,
    imageLimit: optionalPositiveInteger(task.imageLimit, `tasks[${index}].imageLimit`, 32),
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
