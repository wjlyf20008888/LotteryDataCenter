import { createHash } from 'node:crypto';
import { readResponseText, HttpClient, HttpStatusError, TimeBudgetExceededError, type RequestEvent } from './http/client.js';
import { ImageDownloader, ImageDownloadError, type DownloadedImage } from './images/image-downloader.js';
import {
  decodeDocumentWritelnScript,
  extractExternalScriptUrls,
  hasHydratedArticleBody,
  hasHydratedSectionBoundary,
  parseArticlePage,
  parseListPage,
} from './parsing/html-parser.js';
import { filterCurrentLotteryContent } from './parsing/content-filter.js';
import { evaluateIssue } from './current-issue.js';
import { UrlPolicy } from './security/url-policy.js';
import { parseIncrementalCursor, serializeIncrementalCursor } from './task.js';
import { InMemoryCollectorStore, type CollectorStore } from './storage/memory-store.js';
import type {
  ArticleRecord,
  CollectionRunResult,
  CollectorJob,
  CollectorTask,
  ImageMetadata,
  IncrementalCursor,
  RunFailure,
  ResumeReason,
  RunStatistics,
  TaskRunResult,
  ParsedArticle,
} from './types.js';

export interface ImageStorageResult {
  storageStatus: ImageMetadata['storageStatus'];
  r2ObjectKey?: string;
}

export interface CollectorPageBoundary {
  task: CollectorTask;
  pageUrl: string;
  nextPageUrl?: string;
  pageNumber: number;
}

export interface CollectorOptions {
  urlPolicy?: UrlPolicy;
  store?: CollectorStore;
  fetchImpl?: typeof fetch;
  maxImageBytes?: number;
  maxHtmlBytes?: number;
  defaultRequestTimeoutMs?: number;
  defaultMaxRetries?: number;
  defaultRetryBaseDelayMs?: number;
  defaultTaskConcurrency?: number;
  onImage?: (image: DownloadedImage, task: CollectorTask) => Promise<ImageStorageResult | undefined>;
  /** Called after a page is processed and before the next page or result is accepted. */
  onPageBoundary?: (boundary: CollectorPageBoundary) => Promise<void>;
}

interface TaskLocalStatistics {
  requestCount: number;
  requestWallMs: number;
  articleCount: number;
  skippedArticleCount: number;
  candidateCount: number;
  detectedIssueCounts: Record<string, number>;
  issueMismatchCount: number;
  unknownIssueCount: number;
  externalDetailCount: number;
  contentFilterCount: number;
  noSubstantiveCount: number;
  advertisementCount: number;
  otherFilterCount: number;
  duplicateArticleCount: number;
  imageCount: number;
  reusedImageCount: number;
  skippedImageCount: number;
  downloadBytes: number;
  failedCount: number;
  retryCount: number;
  wallTimeMs: number;
}

function isStaticLibraryUrl(rawUrl: string): boolean {
  try {
    return /\/static\/label\//iu.test(new URL(rawUrl).pathname);
  } catch {
    return false;
  }
}

type PageItemResult = { kind: 'success' | 'skipped' | 'failed' | 'pending'; index: number };

class StageError extends Error {
  constructor(readonly stage: RunFailure['stage'], readonly targetUrl: string | undefined, message: string, readonly retryable: boolean) {
    super(message);
    this.name = 'StageError';
  }
}

class SafetyLimitExceededError extends Error {
  constructor(readonly reason: 'max-pages' | 'max-requests' | 'max-articles' | 'max-images' | 'time-budget') {
    super(`collection safety limit reached: ${reason}`);
    this.name = 'SafetyLimitExceededError';
  }
}

function safetyResumeReason(reason: SafetyLimitExceededError['reason']): ResumeReason {
  return reason;
}

class TaskContext {
  private readonly deadline: number;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(timeBudgetSeconds: number) {
    const durationMs = Math.max(1, timeBudgetSeconds * 1000);
    this.deadline = Date.now() + durationMs;
    this.timer = setTimeout(() => this.controller.abort(new TimeBudgetExceededError()), durationMs);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  isAvailable(): boolean {
    return Date.now() < this.deadline;
  }

  ensureAvailable(): void {
    if (!this.isAvailable()) {
      throw new TimeBudgetExceededError();
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

function clampInteger(value: number | undefined, fallback: number, max: number): number {
  return Math.max(1, Math.min(max, Math.floor(value ?? fallback)));
}

function clampNonNegativeInteger(value: number | undefined, fallback: number, max: number): number {
  return Math.max(0, Math.min(max, Math.floor(value ?? fallback)));
}

function emptyTaskStats(): TaskLocalStatistics {
  return {
    requestCount: 0,
    requestWallMs: 0,
    articleCount: 0,
    skippedArticleCount: 0,
    candidateCount: 0,
    detectedIssueCounts: {},
    issueMismatchCount: 0,
    unknownIssueCount: 0,
    externalDetailCount: 0,
    contentFilterCount: 0,
    noSubstantiveCount: 0,
    advertisementCount: 0,
    otherFilterCount: 0,
    duplicateArticleCount: 0,
    imageCount: 0,
    reusedImageCount: 0,
    skippedImageCount: 0,
    downloadBytes: 0,
    failedCount: 0,
    retryCount: 0,
    wallTimeMs: 0,
  };
}

function mergeIssueCounts(counts: Array<Record<string, number> | undefined>): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const entry of counts) {
    for (const [issue, count] of Object.entries(entry ?? {})) {
      if (Number.isFinite(count) && count > 0) merged[issue] = (merged[issue] ?? 0) + count;
    }
  }
  return merged;
}

function summarizeError(error: unknown): { message: string; retryable: boolean } {
  if (error instanceof ImageDownloadError) {
    return { message: error.message, retryable: error.retryable };
  }
  if (error instanceof HttpStatusError) {
    return { message: error.message, retryable: error.status >= 500 || error.status === 429 || error.status === 408 };
  }
  return { message: error instanceof Error ? error.message : String(error), retryable: true };
}

function isNonSubstantiveArticleParseError(error: StageError): boolean {
  return error.stage === 'article'
    && /Article (?:title|body) not found with selector:/u.test(error.message);
}

/**
 * Some source pages reuse the same detail URL for every lottery issue. Keep
 * the source URL unchanged for fetching, but include the detected issue in
 * the business identity so a new issue cannot overwrite the previous issue's
 * article row. Forum issue tables were the first known case; current-lottery
 * article columns use the same identity rule even when their parser mode is
 * `article` (for example, AMZC list.aspx/article.aspx pages).
 */
export function forumArticleIdentity(task: CollectorTask, articleUrl: string, issueNo?: number): string {
  if (task.historicalTarget && Number.isSafeInteger(issueNo) && issueNo === task.historicalTarget.issueNo) {
    return `${articleUrl}#issue-${task.historicalTarget.issueYear}-${issueNo}`;
  }
  const rollingIssuePage = task.parsingRules.contentPolicy === 'current-lottery'
    || (task.parsingRules.parserMode === 'forum' && task.parsingRules.forumPageMode === 'single');
  if (rollingIssuePage && Number.isSafeInteger(issueNo) && Number(issueNo) > 0) {
    return `${articleUrl}#issue-${Number(issueNo)}`;
  }
  return articleUrl;
}

async function runWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) {
        return;
      }
      await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker()));
}

export class Collector {
  private readonly urlPolicy: UrlPolicy;
  private readonly store: CollectorStore;
  private readonly fetchImpl?: typeof fetch;
  private readonly maxImageBytes: number;
  private readonly maxHtmlBytes: number;
  private readonly defaultRequestTimeoutMs: number;
  private readonly defaultMaxRetries: number;
  private readonly defaultRetryBaseDelayMs: number;
  private readonly defaultTaskConcurrency: number;
  private readonly onImage?: CollectorOptions['onImage'];
  private readonly onPageBoundary?: CollectorOptions['onPageBoundary'];
  private readonly inFlightImages = new Map<string, Promise<ImageMetadata>>();

  constructor(options: CollectorOptions = {}) {
    this.urlPolicy = options.urlPolicy ?? new UrlPolicy();
    this.store = options.store ?? new InMemoryCollectorStore();
    this.fetchImpl = options.fetchImpl;
    this.maxImageBytes = Math.max(1, Math.min(10 * 1024 * 1024, Math.floor(options.maxImageBytes ?? 10 * 1024 * 1024)));
    this.maxHtmlBytes = Math.max(1024, Math.min(8 * 1024 * 1024, Math.floor(options.maxHtmlBytes ?? 4 * 1024 * 1024)));
    this.defaultRequestTimeoutMs = Math.max(100, options.defaultRequestTimeoutMs ?? 15_000);
    this.defaultMaxRetries = clampNonNegativeInteger(options.defaultMaxRetries, 2, 5);
    this.defaultRetryBaseDelayMs = Math.max(10, options.defaultRetryBaseDelayMs ?? 250);
    this.defaultTaskConcurrency = clampInteger(options.defaultTaskConcurrency, 2, 4);
    this.onImage = options.onImage;
    this.onPageBoundary = options.onPageBoundary;
  }

  async run(job: CollectorJob): Promise<CollectionRunResult> {
    const started = performance.now();
    const cpuStarted = process.cpuUsage();
    // Keep the public result order stable even when tasks finish out of order.
    // Aggregated statistics are order-independent, but callers use the result
    // position to associate a task with its original input record.
    const results: TaskRunResult[] = new Array(job.tasks.length);
    await runWithConcurrency(job.tasks, clampInteger(job.taskConcurrencyLimit, this.defaultTaskConcurrency, 4), async (task, index) => {
      const result = await this.runTask(task);
      results[index] = result;
    });

    const failures = results.flatMap((result) => result.failures);
    const statistics: RunStatistics = {
      requestCount: results.reduce((sum, result) => sum + result.statistics.requestCount, 0),
      requestWallMs: results.reduce((sum, result) => sum + result.statistics.requestWallMs, 0),
      articleCount: results.reduce((sum, result) => sum + result.statistics.articleCount, 0),
      skippedArticleCount: results.reduce((sum, result) => sum + result.statistics.skippedArticleCount, 0),
      candidateCount: results.reduce((sum, result) => sum + result.statistics.candidateCount, 0),
      detectedIssueCounts: mergeIssueCounts(results.map((result) => result.statistics.detectedIssueCounts)),
      issueMismatchCount: results.reduce((sum, result) => sum + result.statistics.issueMismatchCount, 0),
      unknownIssueCount: results.reduce((sum, result) => sum + result.statistics.unknownIssueCount, 0),
      externalDetailCount: results.reduce((sum, result) => sum + result.statistics.externalDetailCount, 0),
      contentFilterCount: results.reduce((sum, result) => sum + result.statistics.contentFilterCount, 0),
      noSubstantiveCount: results.reduce((sum, result) => sum + result.statistics.noSubstantiveCount, 0),
      advertisementCount: results.reduce((sum, result) => sum + result.statistics.advertisementCount, 0),
      otherFilterCount: results.reduce((sum, result) => sum + result.statistics.otherFilterCount, 0),
      duplicateArticleCount: results.reduce((sum, result) => sum + result.statistics.duplicateArticleCount, 0),
      imageCount: results.reduce((sum, result) => sum + result.statistics.imageCount, 0),
      reusedImageCount: results.reduce((sum, result) => sum + result.statistics.reusedImageCount, 0),
      skippedImageCount: results.reduce((sum, result) => sum + result.statistics.skippedImageCount, 0),
      downloadBytes: results.reduce((sum, result) => sum + result.statistics.downloadBytes, 0),
      failedCount: results.reduce((sum, result) => sum + result.statistics.failedCount, 0),
      retryCount: results.reduce((sum, result) => sum + result.statistics.retryCount, 0),
      taskCount: results.length,
      completedTaskCount: results.filter((result) => result.status === 'completed').length,
      partialTaskCount: results.filter((result) => result.status === 'partial').length,
      failedTaskCount: results.filter((result) => result.status === 'failed').length,
      wallTimeMs: performance.now() - started,
      cpuTimeMs: (() => {
        const cpu = process.cpuUsage(cpuStarted);
        return (cpu.user + cpu.system) / 1000;
      })(),
    };
    const status = statistics.failedTaskCount > 0
      ? (statistics.completedTaskCount > 0 || statistics.partialTaskCount > 0 ? 'partial' : 'failed')
      : statistics.partialTaskCount > 0 ? 'partial' : 'completed';
    return { status, results, failures, statistics };
  }

  private async runTask(task: CollectorTask): Promise<TaskRunResult> {
    const started = performance.now();
    const local = emptyTaskStats();
    const failures: RunFailure[] = [];
    const articles: ArticleRecord[] = [];
    const context = new TaskContext(task.timeBudgetSeconds ?? 90);
    // A source may reuse the same static document.writeln payload scripts on
    // every detail page. Cache only decoded static payloads for this run so
    // repeated article hydration cannot consume the request safety budget.
    const dynamicScriptCache = new Map<string, Promise<string>>();
    const client = new HttpClient({
      urlPolicy: this.urlPolicy,
      fetchImpl: this.fetchImpl,
      defaultTimeoutMs: task.requestTimeoutMs ?? this.defaultRequestTimeoutMs,
      onRequest: (event: RequestEvent) => {
        local.requestCount += 1;
        local.requestWallMs += event.durationMs;
      },
    });
    const imageDownloader = new ImageDownloader(client, { maxBytes: this.maxImageBytes });
    const maxRetries = clampNonNegativeInteger(task.maxRetries, this.defaultMaxRetries, 5);
    const retryBaseDelayMs = task.retryBaseDelayMs ?? this.defaultRetryBaseDelayMs;
    const articleConcurrency = clampInteger(task.concurrencyLimit, 2, 4);
    const articleLimit = task.articleLimit;
    const autoMode = task.articleLimitMode === 'auto' || articleLimit === undefined;
    const maxPages = task.maxPages ?? task.parsingRules.maxPages ?? 20;
    const maxRequests = task.maxRequests;
    const maxArticles = autoMode ? (task.maxArticles ?? 100) : undefined;
    const maxImages = autoMode ? task.maxImages : undefined;
    const imageBudget = task.imageLimitMode === 'auto' || task.imageLimit === undefined
      ? undefined
      : { remaining: task.imageLimit };
    let cursor = parseIncrementalCursor(task.incrementalCursor, task.listUrl);
    let firstFailureCursor: IncrementalCursor | undefined;
    let resumeReason: ResumeReason | undefined;
    let status: TaskRunResult['status'] = 'completed';
    let pageCount = 0;
    const visitedPages = new Set<string>();

    const addFailure = (stage: RunFailure['stage'], targetUrl: string | undefined, error: unknown, retryableOverride?: boolean): void => {
      const summary = summarizeError(error);
      local.failedCount += 1;
      failures.push({
        taskId: task.taskId,
        sourceId: task.sourceId,
        columnId: task.columnId,
        stage,
        url: targetUrl,
        message: summary.message,
        retryable: retryableOverride ?? summary.retryable,
      });
    };

    const rememberResume = (candidate: IncrementalCursor, reason: ResumeReason): void => {
      if (!firstFailureCursor || (firstFailureCursor.pageUrl === candidate.pageUrl && candidate.articleIndex < firstFailureCursor.articleIndex)) {
        firstFailureCursor = candidate;
        resumeReason = reason;
      }
    };

    try {
      while (context.isAvailable() && pageCount < maxPages) {
        const pageUrl = (await this.urlPolicy.validate(cursor.pageUrl)).href;
        if (visitedPages.has(pageUrl)) {
          addFailure('list', pageUrl, new Error('Pagination loop detected'), false);
          status = 'partial';
          rememberResume(cursor, 'list-failure');
          break;
        }
        visitedPages.add(pageUrl);
        context.ensureAvailable();
        let listHtml: string;
        try {
          listHtml = (await this.fetchText(client, pageUrl, task, context, local, maxRetries, retryBaseDelayMs)).text;
        } catch (error) {
          if (error instanceof TimeBudgetExceededError || error instanceof SafetyLimitExceededError) {
            status = 'partial';
            rememberResume(cursor, error instanceof SafetyLimitExceededError ? safetyResumeReason(error.reason) : 'time-budget');
            break;
          }
          addFailure('list', pageUrl, error);
          status = 'failed';
          rememberResume(cursor, 'list-failure');
          break;
        }

        const hydratedListHtml = await this.hydrateDynamicListHtml(
          listHtml,
          pageUrl,
          client,
          task,
          context,
          local,
          maxRetries,
          retryBaseDelayMs,
          dynamicScriptCache,
        );
        const page = parseListPage(hydratedListHtml, pageUrl, task.parsingRules, task.currentIssue);
        local.candidateCount += page.articleUrls.length + (page.inlineArticles?.length ?? 0);
        const pageResults: Array<PageItemResult | undefined> = new Array(page.articleUrls.length);
        let nextIndex = cursor.articleIndex;
        let stopScheduling = false;
        let stopReason: ResumeReason = 'time-budget';
        const runArticle = async (articleUrl: string, index: number): Promise<void> => {
          if (stopScheduling || !context.isAvailable()) {
            return;
          }
          try {
            const canonicalUrl = (await this.urlPolicy.validate(articleUrl, pageUrl)).href;
            const knownKey = task.currentIssue !== undefined
              ? forumArticleIdentity(task, canonicalUrl, task.currentIssue)
              : canonicalUrl;
            const known = await this.store.getArticle(knownKey);
            const article = await this.processArticle(task, canonicalUrl, client, imageDownloader, context, local, maxRetries, retryBaseDelayMs, imageBudget, known, undefined, dynamicScriptCache);
            if (!article) {
              local.skippedArticleCount += 1;
              pageResults[index] = { kind: 'skipped', index };
              return;
            }
            articles.push(article);
            local.articleCount += 1;
            pageResults[index] = { kind: 'success', index };
          } catch (error) {
            if (error instanceof TimeBudgetExceededError || error instanceof SafetyLimitExceededError) {
              stopScheduling = true;
              if (error instanceof SafetyLimitExceededError) stopReason = safetyResumeReason(error.reason);
              pageResults[index] = { kind: 'pending', index };
              return;
            }
            const stageError = error instanceof StageError ? error : new StageError('article', articleUrl, error instanceof Error ? error.message : String(error), true);
            if (isNonSubstantiveArticleParseError(stageError)) {
              local.skippedArticleCount += 1;
              local.contentFilterCount += 1;
              local.noSubstantiveCount += 1;
              pageResults[index] = { kind: 'skipped', index };
              return;
            }
            addFailure(stageError.stage, stageError.targetUrl, stageError, stageError.retryable);
            pageResults[index] = { kind: 'failed', index };
          }
        };

        let processedArticleCount = articles.length + local.skippedArticleCount;
        const processingLimit = articleLimit ?? maxArticles;
        if (page.inlineArticles?.length) {
          for (const inline of page.inlineArticles) {
            if (processingLimit !== undefined && articles.length + local.skippedArticleCount >= processingLimit) break;
            try {
              const article = await this.processArticle(task, inline.sourceUrl, client, imageDownloader, context, local, maxRetries, retryBaseDelayMs, imageBudget, undefined, inline.article, dynamicScriptCache);
              if (!article) local.skippedArticleCount += 1;
              else {
                articles.push(article);
                local.articleCount += 1;
              }
              processedArticleCount += 1;
            } catch (error) {
              if (error instanceof TimeBudgetExceededError || error instanceof SafetyLimitExceededError) {
                status = 'partial';
                rememberResume({ pageUrl, articleIndex: page.articleUrls.length }, error instanceof SafetyLimitExceededError ? safetyResumeReason(error.reason) : 'time-budget');
                break;
              }
              const stageError = error instanceof StageError ? error : new StageError('article', inline.sourceUrl, error instanceof Error ? error.message : String(error), true);
              if (isNonSubstantiveArticleParseError(stageError)) {
                local.skippedArticleCount += 1;
                local.contentFilterCount += 1;
                local.noSubstantiveCount += 1;
                processedArticleCount += 1;
                continue;
              }
              addFailure(stageError.stage, stageError.targetUrl, stageError, stageError.retryable);
              status = 'partial';
              rememberResume({ pageUrl, articleIndex: page.articleUrls.length }, 'article-failure');
            }
          }
        }
        if (processingLimit !== undefined && processedArticleCount >= processingLimit) {
          if (autoMode && articleLimit === undefined) {
            const hasMoreCandidates = nextIndex < page.articleUrls.length || Boolean(page.nextPageUrl);
            if (hasMoreCandidates) {
              status = 'partial';
              const resume = nextIndex < page.articleUrls.length
                ? { pageUrl, articleIndex: Math.max(cursor.articleIndex, nextIndex) }
                : { pageUrl: page.nextPageUrl as string, articleIndex: 0 };
              rememberResume(resume, 'page-limit');
            }
          }
          break;
        }
        const remainingLimit = processingLimit === undefined ? undefined : processingLimit - processedArticleCount;
        const scheduledEnd = remainingLimit === undefined
          ? page.articleUrls.length
          : Math.min(page.articleUrls.length, cursor.articleIndex + remainingLimit);
        const remaining = page.articleUrls.slice(cursor.articleIndex, scheduledEnd);
        await runWithConcurrency(remaining, articleConcurrency, async (articleUrl, remainingIndex) => {
          const index = cursor.articleIndex + remainingIndex;
          if (stopScheduling || !context.isAvailable()) {
            return;
          }
          nextIndex = Math.max(nextIndex, index + 1);
          await runArticle(articleUrl, index);
        });

        const pendingIndex = pageResults.findIndex((result, index) => index >= cursor.articleIndex && index < scheduledEnd && (!result || result.kind === 'pending'));
        const failedIndex = pageResults.findIndex((result, index) => index >= cursor.articleIndex && index < scheduledEnd && result?.kind === 'failed');
        if (failedIndex >= 0) {
          const candidate = { pageUrl, articleIndex: failedIndex };
          rememberResume(candidate, 'article-failure');
        }
        if (pendingIndex >= 0 || !context.isAvailable()) {
          status = 'partial';
          rememberResume({ pageUrl, articleIndex: pendingIndex >= 0 ? pendingIndex : Math.max(cursor.articleIndex, nextIndex) }, stopReason);
          break;
        }

        if (articleLimit !== undefined && articles.length + local.skippedArticleCount >= articleLimit) {
          break;
        }
        if (autoMode && maxArticles !== undefined && articles.length + local.skippedArticleCount >= maxArticles) {
          const hasMoreCandidates = nextIndex < page.articleUrls.length || Boolean(page.nextPageUrl);
          if (hasMoreCandidates) {
            status = 'partial';
            const resume = nextIndex < page.articleUrls.length
              ? { pageUrl, articleIndex: Math.max(cursor.articleIndex, nextIndex) }
              : { pageUrl: page.nextPageUrl as string, articleIndex: 0 };
            rememberResume(resume, 'page-limit');
          }
          break;
        }

        if (this.onPageBoundary) {
          await this.onPageBoundary({ task, pageUrl, nextPageUrl: page.nextPageUrl, pageNumber: pageCount + 1 });
        }
        pageCount += 1;
        if (!page.nextPageUrl) {
          break;
        }
        if (pageCount >= maxPages) {
          status = 'partial';
          rememberResume({ pageUrl: page.nextPageUrl, articleIndex: 0 }, 'page-limit');
          break;
        }
        cursor = { pageUrl: page.nextPageUrl, articleIndex: 0 };
      }
      if (!context.isAvailable() && status === 'completed') {
        status = 'partial';
        rememberResume(cursor, 'time-budget');
      }
    } catch (error) {
      if (error instanceof TimeBudgetExceededError || error instanceof SafetyLimitExceededError) {
        status = 'partial';
        rememberResume(cursor, error instanceof SafetyLimitExceededError ? safetyResumeReason(error.reason) : 'time-budget');
      } else {
        addFailure('task', cursor.pageUrl, error);
        status = 'failed';
        rememberResume(cursor, 'task-failure');
      }
    }

    if (status === 'completed' && firstFailureCursor) {
      status = 'partial';
    }
    try {
      await client.close();
    } catch (error) {
      addFailure('task', cursor.pageUrl, error, true);
      status = status === 'completed' ? 'failed' : 'partial';
      rememberResume(cursor, 'task-failure');
    }
    context.dispose();
    local.wallTimeMs = performance.now() - started;
    const result: TaskRunResult = {
      taskId: task.taskId,
      sourceId: task.sourceId,
      columnId: task.columnId,
      status,
      articles,
      incrementalCursor: status === 'completed' ? undefined : firstFailureCursor ? serializeIncrementalCursor(firstFailureCursor.pageUrl, firstFailureCursor.articleIndex) : cursor.pageUrl,
      resumeState: firstFailureCursor ? {
        schemaVersion: 1,
        taskId: task.taskId,
        sourceId: task.sourceId,
        columnId: task.columnId,
        pageUrl: firstFailureCursor.pageUrl,
        articleIndex: firstFailureCursor.articleIndex,
        attempt: 0,
        reason: resumeReason ?? 'task-failure',
        updatedAt: new Date().toISOString(),
      } : undefined,
      failures,
      statistics: local,
    };
    return result;
  }

  private async fetchText(client: HttpClient, url: string, task: CollectorTask, context: TaskContext, local: TaskLocalStatistics, maxRetries: number, retryBaseDelayMs: number): Promise<{ text: string; finalUrl: string }> {
    context.ensureAvailable();
    if (task.maxRequests !== undefined && local.requestCount >= task.maxRequests) {
      throw new SafetyLimitExceededError('max-requests');
    }
    try {
      const managed = await client.requestWithRetry(url, {
        timeoutMs: task.requestTimeoutMs ?? this.defaultRequestTimeoutMs,
        signal: context.signal,
        maxRetries,
        retryBaseDelayMs,
        shouldContinue: () => context.isAvailable(),
        onRetry: () => { local.retryCount += 1; },
      });
      try {
        if (!managed.response.ok) {
          await managed.response.body?.cancel().catch(() => undefined);
          throw new HttpStatusError(managed.response.status, managed.finalUrl);
        }
        return { text: await readResponseText(managed.response, this.maxHtmlBytes, managed.finalUrl), finalUrl: managed.finalUrl };
      } finally {
        managed.release();
      }
    } catch (error) {
      if (!context.isAvailable() || context.signal.aborted) {
        throw new TimeBudgetExceededError();
      }
      throw error;
    }
  }

  /**
   * Some source homepages return only a script shell. Decode only the source's
   * explicit static document.writeln(base64) payloads; never execute remote JS.
   * Stop once the requested section and the following section boundary exist,
   * so an ordinary page does not spend its whole request budget on scripts.
   */
  private async hydrateDynamicListHtml(
    html: string,
    pageUrl: string,
    client: HttpClient,
    task: CollectorTask,
    context: TaskContext,
    local: TaskLocalStatistics,
    maxRetries: number,
    retryBaseDelayMs: number,
    dynamicScriptCache: Map<string, Promise<string>>,
  ): Promise<string> {
    const selector = task.parsingRules.listScopeSelector;
    if (!selector || hasHydratedSectionBoundary(html, selector)) return html;
    const scriptUrls = extractExternalScriptUrls(html, pageUrl).filter((url) => !isStaticLibraryUrl(url));
    if (scriptUrls.length < 10) return html;

    let hydrated = html;
    for (const scriptUrl of scriptUrls) {
      if (!context.isAvailable()) break;
      try {
        const decoded = await this.getDynamicScriptPayload(scriptUrl, client, task, context, local, maxRetries, retryBaseDelayMs, dynamicScriptCache);
        if (decoded) hydrated += `\n${decoded}`;
        if (hasHydratedSectionBoundary(hydrated, selector)) break;
      } catch (error) {
        if (error instanceof TimeBudgetExceededError || error instanceof SafetyLimitExceededError) break;
        // A single third-party asset is not allowed to hide other static source chunks.
      }
    }
    return hydrated;
  }

  private async hydrateDynamicArticleHtml(
    html: string,
    pageUrl: string,
    client: HttpClient,
    task: CollectorTask,
    context: TaskContext,
    local: TaskLocalStatistics,
    maxRetries: number,
    retryBaseDelayMs: number,
    dynamicScriptCache: Map<string, Promise<string>>,
  ): Promise<string> {
    const bodySelector = task.parsingRules.bodySelector;
    if (hasHydratedArticleBody(html, bodySelector, task.parsingRules.siteHost)) return html;
    const scriptUrls = extractExternalScriptUrls(html, pageUrl).filter((url) => !isStaticLibraryUrl(url));
    let hydrated = html;
    for (const scriptUrl of scriptUrls) {
      if (!context.isAvailable()) break;
      try {
        const decoded = await this.getDynamicScriptPayload(scriptUrl, client, task, context, local, maxRetries, retryBaseDelayMs, dynamicScriptCache);
        if (decoded) hydrated += `\n${decoded}`;
        if (hasHydratedArticleBody(hydrated, bodySelector, task.parsingRules.siteHost)) break;
      } catch (error) {
        if (error instanceof TimeBudgetExceededError || error instanceof SafetyLimitExceededError) break;
        // A non-content asset must not prevent later static content chunks from
        // being inspected; the article parser reports a real missing-body error
        // if no usable payload exists.
      }
    }
    return hydrated;
  }

  private async getDynamicScriptPayload(
    scriptUrl: string,
    client: HttpClient,
    task: CollectorTask,
    context: TaskContext,
    local: TaskLocalStatistics,
    maxRetries: number,
    retryBaseDelayMs: number,
    dynamicScriptCache: Map<string, Promise<string>>,
  ): Promise<string> {
    let pending = dynamicScriptCache.get(scriptUrl);
    if (!pending) {
      pending = this.fetchText(client, scriptUrl, task, context, local, maxRetries, retryBaseDelayMs)
        .then((script) => decodeDocumentWritelnScript(script.text));
      dynamicScriptCache.set(scriptUrl, pending);
    }
    try {
      return await pending;
    } catch (error) {
      // A transient payload failure must not poison future attempts in this
      // run; successful in-flight requests remain deduplicated.
      if (dynamicScriptCache.get(scriptUrl) === pending) dynamicScriptCache.delete(scriptUrl);
      throw error;
    }
  }

  private async processArticle(task: CollectorTask, articleUrl: string, client: HttpClient, imageDownloader: ImageDownloader, context: TaskContext, local: TaskLocalStatistics, maxRetries: number, retryBaseDelayMs: number, imageBudget?: { remaining: number }, known?: import('./types.js').KnownArticleSnapshot, parsedOverride?: ParsedArticle, dynamicScriptCache?: Map<string, Promise<string>>): Promise<ArticleRecord | undefined> {
    let finalArticleUrl = articleUrl;
    let parsed: ParsedArticle;
    if (parsedOverride) {
      parsed = parsedOverride;
    } else {
      let html: string;
      try {
        const fetched = await this.fetchText(client, articleUrl, task, context, local, maxRetries, retryBaseDelayMs);
        html = await this.hydrateDynamicArticleHtml(
          fetched.text,
          fetched.finalUrl,
          client,
          task,
          context,
          local,
          maxRetries,
          retryBaseDelayMs,
          dynamicScriptCache ?? new Map<string, Promise<string>>(),
        );
        finalArticleUrl = fetched.finalUrl;
      } catch (error) {
        if (error instanceof TimeBudgetExceededError || error instanceof SafetyLimitExceededError) {
          throw error;
        }
        const summary = summarizeError(error);
        throw new StageError('article', articleUrl, summary.message, summary.retryable);
      }
      try {
        parsed = parseArticlePage(html, articleUrl, task.parsingRules);
      } catch (error) {
        throw new StageError('article', articleUrl, error instanceof Error ? error.message : String(error), false);
      }
    }

    const issueDecision = evaluateIssue({
      currentIssue: task.currentIssue,
      detectedIssue: parsed.issueNo,
      requireCurrentIssue: task.requireCurrentIssue,
    });
    if (issueDecision.accepted && task.historicalTarget) {
      const publishedYear = parsed.publishedAt ? Number(parsed.publishedAt.slice(0, 4)) : undefined;
      const missingPublishedAtAllowed = task.archiveDate === '2027-01-01' && parsed.publishedAt === undefined;
      if (parsed.issueNo !== task.historicalTarget.issueNo
        || (publishedYear !== undefined && publishedYear !== task.historicalTarget.issueYear)
        || (publishedYear === undefined && !missingPublishedAtAllowed)) {
        local.issueMismatchCount += 1;
        local.detectedIssueCounts[String(parsed.issueNo)] = (local.detectedIssueCounts[String(parsed.issueNo)] ?? 0) + 1;
        return undefined;
      }
    }
    const detectedIssueKey = parsed.issueNo === undefined ? 'unknown' : String(parsed.issueNo);
    local.detectedIssueCounts[detectedIssueKey] = (local.detectedIssueCounts[detectedIssueKey] ?? 0) + 1;
    if (!issueDecision.accepted) {
      // A stale or unclassifiable candidate is a safe skip, not a task-wide
      // failure. Continue scanning the remaining pages for valid current data.
      if (issueDecision.reason === 'issue-mismatch') local.issueMismatchCount += 1;
      else local.unknownIssueCount += 1;
      return undefined;
    }

    const contentDecision = filterCurrentLotteryContent({
      title: parsed.title,
      body: parsed.body,
      sourceUrl: articleUrl,
      finalUrl: finalArticleUrl,
      siteHost: task.parsingRules.siteHost,
      currentIssue: task.currentIssue,
      detectedIssue: parsed.issueNo,
      imageOnly: parsed.imageOnly,
      imageCount: parsed.imageCandidates?.length ?? parsed.imageUrls.length,
      policy: task.parsingRules.contentPolicy,
    });
    if (!contentDecision.accepted) {
      local.contentFilterCount += 1;
      if (contentDecision.reason === 'external-detail') local.externalDetailCount += 1;
      else if (contentDecision.reason === 'advertisement-only') local.advertisementCount += 1;
      else if (contentDecision.reason === 'empty-body' || contentDecision.reason === 'placeholder-only'
        || contentDecision.reason === 'no-lottery-signal' || contentDecision.reason === 'current-issue-block-missing') local.noSubstantiveCount += 1;
      else local.otherFilterCount += 1;
      return undefined;
    }
    parsed = { ...parsed, body: contentDecision.body };

    const images: ImageMetadata[] = [];
    const candidates: Array<{ url: string; issueNo?: number; kind: 'article' | 'gallery' | 'carousel' }> = parsed.imageCandidates?.length
      ? parsed.imageCandidates
      : parsed.imageUrls.map((url) => ({ url, kind: 'article' as const }));
    const acceptedCandidates = candidates.filter((candidate) => evaluateIssue({
      currentIssue: task.currentIssue,
      detectedIssue: candidate.issueNo,
      requireCurrentIssue: task.requireCurrentIssue,
    }).accepted);
    const validatedCandidates = [] as Array<{ url: string; issueNo?: number; kind: 'article' | 'gallery' | 'carousel' }>;
    for (const candidate of acceptedCandidates) {
      validatedCandidates.push({ ...candidate, url: (await this.urlPolicy.validate(candidate.url, articleUrl)).href });
    }
    if (known && known.bodyHtml !== undefined && known.title === parsed.title && known.body === parsed.body
      && known.bodyHtml === (parsed.bodyHtml ?? '') && known.publishedAt === parsed.publishedAt
      && known.images.length === validatedCandidates.length
      && validatedCandidates.every((candidate, index) => known.images[index]?.sourceUrl === candidate.url)) {
      local.duplicateArticleCount += 1;
      return undefined;
    }
    const imageCandidates = imageBudget
      ? validatedCandidates.slice(0, imageBudget.remaining)
      : task.imageLimitMode === 'auto' || task.imageLimit === undefined
        ? validatedCandidates
        : validatedCandidates.slice(0, task.imageLimit);
    if (imageBudget) imageBudget.remaining -= imageCandidates.length;
    for (const candidate of imageCandidates) {
      context.ensureAvailable();
      if (task.maxImages !== undefined && local.imageCount + local.reusedImageCount >= task.maxImages) {
        throw new SafetyLimitExceededError('max-images');
      }
      const imageUrl = candidate.url;
      const cached = await this.store.getImageBySourceUrl(imageUrl);
      if (cached) {
        local.skippedImageCount += 1;
        local.reusedImageCount += 1;
        images.push({ ...cached, sourceUrl: imageUrl, reused: true });
        continue;
      }
      try {
        const outcome = await this.downloadAndPersistImage(task, imageUrl, imageDownloader, context, local, maxRetries, retryBaseDelayMs);
        if (!outcome.downloaded) {
          local.skippedImageCount += 1;
          local.reusedImageCount += 1;
        } else if (outcome.image.reused) {
          local.reusedImageCount += 1;
        }
        images.push({ ...outcome.image, sourceUrl: imageUrl });
      } catch (error) {
        if (error instanceof TimeBudgetExceededError || error instanceof SafetyLimitExceededError) {
          throw error;
        }
        const summary = summarizeError(error);
        throw new StageError('image', imageUrl, summary.message, summary.retryable);
      }
    }

    const article: ArticleRecord = {
      articleKey: forumArticleIdentity(task, articleUrl, parsed.issueNo),
      sourceId: task.sourceId,
      columnId: task.columnId,
      title: parsed.title,
      body: parsed.body,
      bodyHtml: parsed.bodyHtml ?? '',
      publishedAt: parsed.publishedAt,
      issueNo: parsed.issueNo,
      sourceUrl: task.parsingRules.contentPolicy === 'current-lottery' ? finalArticleUrl : articleUrl,
      images,
      contentHash: createHash('sha256').update(JSON.stringify({
        title: parsed.title,
        body: parsed.body,
        bodyHtml: parsed.bodyHtml ?? '',
        publishedAt: parsed.publishedAt ?? null,
        imageHashes: images.map((image) => image.sha256),
      })).digest('hex'),
      ingestIdempotencyKey: '',
    };
    article.ingestIdempotencyKey = createHash('sha256')
      .update(`article-v1\0${task.sourceId}\0${task.columnId}\0${article.articleKey}\0${article.contentHash}`)
      .digest('hex');
    await this.store.saveArticle(article);
    return article;
  }

  private async downloadAndPersistImage(task: CollectorTask, imageUrl: string, imageDownloader: ImageDownloader, context: TaskContext, local: TaskLocalStatistics, maxRetries: number, retryBaseDelayMs: number): Promise<{ image: ImageMetadata; downloaded: boolean }> {
    const existingFlight = this.inFlightImages.get(imageUrl);
    if (existingFlight) {
      return { image: await existingFlight, downloaded: false };
    }

    const flight = (async (): Promise<ImageMetadata> => {
      const downloaded = await imageDownloader.download(imageUrl, {
        signal: context.signal,
        maxRetries,
        retryBaseDelayMs,
        shouldContinue: () => context.isAvailable(),
        onRetry: () => { local.retryCount += 1; },
      });
      local.imageCount += 1;
      local.downloadBytes += downloaded.byteLength;
      const existing = await this.store.getImageByHash(downloaded.sha256);
      if (existing) {
        return { ...existing, sourceUrl: imageUrl, finalUrl: downloaded.finalUrl, reused: true };
      }
      const stored = await this.onImage?.(downloaded, task);
      const { bytes: _bytes, ...metadata } = downloaded;
      return this.store.saveImage({ ...metadata, storageStatus: stored?.storageStatus ?? 'local-only', r2ObjectKey: stored?.r2ObjectKey, reused: false });
    })();
    this.inFlightImages.set(imageUrl, flight);
    try {
      return { image: await flight, downloaded: true };
    } finally {
      if (this.inFlightImages.get(imageUrl) === flight) {
        this.inFlightImages.delete(imageUrl);
      }
    }
  }
}

