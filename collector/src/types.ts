export type TaskRunStatus = 'completed' | 'partial' | 'failed';

export interface ParsingRules {
  articleLinkSelector: string;
  articleLinkAttribute?: string;
  titleSelector: string;
  bodySelector: string;
  dateSelector?: string;
  imageSelector?: string;
  imageAttribute?: string;
  nextPageSelector?: string;
  nextPageAttribute?: string;
  maxPages?: number;
}

export interface CollectorTask {
  taskId: string;
  sourceId: string;
  columnId: string;
  listUrl: string;
  parsingRules: ParsingRules;
  incrementalCursor?: string;
  concurrencyLimit?: number;
  timeBudgetSeconds?: number;
  requestTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  /** Maximum number of article pages to commit for this task. */
  articleLimit?: number;
}

export interface CollectorJob {
  tasks: CollectorTask[];
  taskConcurrencyLimit?: number;
}

export interface ImageMetadata {
  sourceUrl: string;
  finalUrl: string;
  sha256: string;
  contentType: string;
  byteLength: number;
  reused: boolean;
  storageStatus: 'local-only' | 'upload-pending' | 'uploaded';
  r2ObjectKey?: string;
}

export interface ArticleRecord {
  articleKey: string;
  sourceId: string;
  columnId: string;
  title: string;
  body: string;
  publishedAt?: string;
  sourceUrl: string;
  images: ImageMetadata[];
  contentHash: string;
  ingestIdempotencyKey: string;
}

export interface RunFailure {
  taskId: string;
  sourceId: string;
  columnId: string;
  stage: 'list' | 'article' | 'image' | 'task';
  url?: string;
  message: string;
  retryable: boolean;
}

export interface RunStatistics {
  requestCount: number;
  requestWallMs: number;
  articleCount: number;
  skippedArticleCount: number;
  imageCount: number;
  reusedImageCount: number;
  skippedImageCount: number;
  downloadBytes: number;
  failedCount: number;
  retryCount: number;
  taskCount: number;
  completedTaskCount: number;
  partialTaskCount: number;
  failedTaskCount: number;
  wallTimeMs: number;
  cpuTimeMs?: number;
}

export interface TaskRunResult {
  taskId: string;
  sourceId: string;
  columnId: string;
  status: TaskRunStatus;
  articles: ArticleRecord[];
  incrementalCursor?: string;
  resumeState?: ResumeState;
  failures: RunFailure[];
  statistics: Pick<RunStatistics, 'requestCount' | 'requestWallMs' | 'articleCount' | 'skippedArticleCount' | 'imageCount' | 'reusedImageCount' | 'skippedImageCount' | 'downloadBytes' | 'failedCount' | 'retryCount' | 'wallTimeMs'>;
}

export interface CollectionRunResult {
  status: TaskRunStatus;
  results: TaskRunResult[];
  failures: RunFailure[];
  statistics: RunStatistics;
}

export interface ListPage {
  articleUrls: string[];
  nextPageUrl?: string;
}

export interface ParsedArticle {
  title: string;
  body: string;
  publishedAt?: string;
  imageUrls: string[];
}

export interface IncrementalCursor {
  pageUrl: string;
  articleIndex: number;
}

export type ResumeReason = 'time-budget' | 'article-failure' | 'list-failure' | 'page-limit' | 'task-failure';

export interface ResumeState {
  schemaVersion: 1;
  taskId: string;
  sourceId: string;
  columnId: string;
  pageUrl: string;
  articleIndex: number;
  attempt: number;
  reason: ResumeReason;
  updatedAt: string;
}
