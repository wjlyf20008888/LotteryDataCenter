export type TaskRunStatus = 'completed' | 'partial' | 'failed';

export interface ParsingRules {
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
  /** Restrict article detail responses to the source site host. */
  siteHost?: string;
  /** Limit list discovery to a source-specific section of a shared homepage. */
  listScopeSelector?: string;
  /** Parse independent blocks embedded in a list page; never treats the page as one article. */
  staticBlockSelector?: string;
  /** Limit embedded blocks when the source exposes auxiliary/recommendation blocks after the primary block. */
  staticBlockLimit?: number;
  /** Parse explicitly configured image-only blocks as image containers. */
  imageOnlyBlockSelector?: string;
  /** Deterministic source policy; unknown values are rejected by task parsing. */
  contentPolicy?: 'none' | 'current-lottery';
  nextPageSelector?: string;
  nextPageAttribute?: string;
  maxPages?: number;
}

export interface CollectorTask {
  taskId: string;
  sourceId: string;
  columnId: string;
  listUrl: string;
  /** Control-plane archive date for this task; historical runs use this as the explicit evidence date. */
  archiveDate?: string;
  parsingRules: ParsingRules;
  incrementalCursor?: string;
  concurrencyLimit?: number;
  timeBudgetSeconds?: number;
  requestTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  /** Maximum number of article pages to commit for this task. */
  articleLimit?: number;
  /** Automatic discovery mode; fixed articleLimit is intentionally omitted. */
  articleLimitMode?: 'fixed' | 'auto';
  /** Current issue supplied by the control plane; never hard-coded by the collector. */
  currentIssue?: number;
  /** One-time historical target; must be paired with currentIssue and never changes control-plane state. */
  historicalTarget?: { issueYear: number; issueNo: number };
  /** Reject an article when its issue is unknown or does not equal currentIssue. */
  requireCurrentIssue?: boolean;
  /** Maximum number of accepted images to download for one article. */
  imageLimit?: number;
  /** Automatic image discovery mode; fixed imageLimit is intentionally omitted. */
  imageLimitMode?: 'fixed' | 'auto';
  /** Safety ceilings used only to stop an Auto run and resume it later. */
  maxPages?: number;
  maxRequests?: number;
  maxArticles?: number;
  maxImages?: number;
  knownArticles?: KnownArticleSnapshot[];
}

export interface KnownArticleSnapshot {
  articleKey: string;
  title: string;
  body: string;
  /** Optional for snapshots created before HTML preservation was enabled. */
  bodyHtml?: string;
  publishedAt?: string;
  images: ImageMetadata[];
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
  /** Original detail-body markup, including tables, inline styles and images. */
  bodyHtml?: string;
  publishedAt?: string;
  issueNo?: number;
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
  taskCount: number;
  completedTaskCount: number;
  partialTaskCount: number;
  failedTaskCount: number;
  wallTimeMs: number;
  cpuTimeMs?: number;
  failureSamples?: Array<Pick<RunFailure, 'stage' | 'url' | 'message' | 'retryable'>>;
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
  statistics: Pick<RunStatistics, 'requestCount' | 'requestWallMs' | 'articleCount' | 'skippedArticleCount' | 'candidateCount' | 'detectedIssueCounts' | 'issueMismatchCount' | 'unknownIssueCount' | 'externalDetailCount' | 'contentFilterCount' | 'noSubstantiveCount' | 'advertisementCount' | 'otherFilterCount' | 'duplicateArticleCount' | 'imageCount' | 'reusedImageCount' | 'skippedImageCount' | 'downloadBytes' | 'failedCount' | 'retryCount' | 'wallTimeMs'>;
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
  inlineArticles?: Array<{ sourceUrl: string; article: ParsedArticle }>;
}

export interface ParsedArticle {
  title: string;
  body: string;
  /** Original body markup; current-issue filtering never truncates this field. */
  bodyHtml?: string;
  publishedAt?: string;
  imageUrls: string[];
  issueNo?: number;
  imageCandidates?: ImageCandidate[];
  /** This record is an image container with no source text body. */
  imageOnly?: boolean;
}

export interface ImageCandidate {
  url: string;
  issueNo?: number;
  kind: 'article' | 'gallery' | 'carousel';
}

export interface IncrementalCursor {
  pageUrl: string;
  articleIndex: number;
}

export type ResumeReason = 'time-budget' | 'max-pages' | 'max-requests' | 'max-articles' | 'max-images'
  | 'article-failure' | 'list-failure' | 'page-limit' | 'task-failure';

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
