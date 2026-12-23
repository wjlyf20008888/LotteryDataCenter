import { randomUUID } from 'node:crypto';
import { Collector, type CollectorOptions, type CollectorPageBoundary, type ImageStorageResult } from '../collector.js';
import { parseCollectorJob } from '../task.js';
import type { DownloadedImage } from '../images/image-downloader.js';
import { InMemoryCollectorStore } from '../storage/memory-store.js';
import type { CollectorTask, CollectionRunResult, ResumeState, RunStatistics, TaskRunResult } from '../types.js';

export interface LeasedCollectorTask extends CollectorTask {
  leaseToken: string;
  leaseExpiresAt: string;
  leaseGeneration: number;
  rulesVersion: number;
}

export interface ControlPlaneClientOptions {
  baseUrl: string;
  token: string;
  workerId?: string;
  dispatchKey?: string;
  runId?: string;
  fetchImpl?: typeof fetch;
  collectorOptions?: Omit<CollectorOptions, 'onImage' | 'store'>;
  maxRequestRetries?: number;
  imageTransferTimeoutMs?: number;
  leaseHeartbeatMs?: number;
  workerVersion?: string;
}

export interface TaskExecutionResult {
  taskId: string;
  status: TaskRunResult['status'] | 'rejected';
  runId?: string;
  result?: TaskRunResult;
  error?: string;
}

export interface BatchExecutionResult {
  tasks: LeasedCollectorTask[];
  results: TaskExecutionResult[];
}

export class ControlPlaneError extends Error {
  constructor(readonly status: number, message: string, readonly diagnostic?: ControlPlaneDiagnostic) {
    super(diagnostic ? formatDiagnostic(diagnostic) : message);
    this.name = 'ControlPlaneError';
  }
}

export type ControlPlaneFailureStage = 'control-plane' | 'image-put' | 'image-confirm';

export interface ControlPlaneDiagnostic {
  stage: ControlPlaneFailureStage;
  name: string;
  code: string;
  networkClass?: 'DNS' | 'TLS' | 'NETWORK' | 'TIMEOUT' | 'HTTP' | 'UNKNOWN';
  httpStatus?: number;
  statusText?: string;
  message?: string;
  causeName?: string;
  causeMessage?: string;
  requestMs?: number;
  bodyBytes?: number;
  expectedBytes?: number;
  taskId?: string;
  grantId?: string;
  correlationId?: string;
  workerVersion?: string;
}

export class ControlPlaneDiagnosticError extends Error {
  constructor(readonly diagnostic: ControlPlaneDiagnostic) {
    super(formatDiagnostic(diagnostic));
    this.name = diagnostic.name;
  }
}

/**
 * Defense-in-depth check immediately before a task result is submitted.
 * The collector should stop scheduling before this point; if it does not,
 * fail closed instead of allowing an oversized result into the control plane.
 */
export function assertArticleLimit(taskId: string, articleLimit: number | undefined, articles: readonly unknown[]): void {
  if (articleLimit === undefined) return;
  if (!Number.isSafeInteger(articleLimit) || articleLimit < 1 || articleLimit > 100) {
    throw new ControlPlaneDiagnosticError({
      stage: 'control-plane',
      name: 'InvalidArticleLimit',
      code: 'INVALID_ARTICLE_LIMIT',
      networkClass: 'UNKNOWN',
      message: `invalid articleLimit for task ${taskId}`,
      taskId,
    });
  }
  if (articles.length > articleLimit) {
    throw new ControlPlaneDiagnosticError({
      stage: 'control-plane',
      name: 'ArticleLimitExceeded',
      code: 'ARTICLE_LIMIT_EXCEEDED',
      networkClass: 'UNKNOWN',
      message: `collector returned ${articles.length} articles for articleLimit ${articleLimit}`,
      taskId,
    });
  }
}

export function assertAutomaticBounds(task: CollectorTask, result: TaskRunResult): void {
  if (task.articleLimitMode !== 'auto' && task.imageLimitMode !== 'auto') return;
  const maxArticles = task.maxArticles ?? 100;
  const maxImages = task.maxImages ?? 100;
  const imageCount = result.articles.reduce((sum, article) => sum + article.images.length, 0);
  if (result.articles.length > maxArticles || imageCount > maxImages) {
    throw new ControlPlaneDiagnosticError({
      stage: 'control-plane', name: 'AutomaticSafetyLimitExceeded', code: 'AUTO_SAFETY_LIMIT_EXCEEDED',
      networkClass: 'UNKNOWN', message: `automatic safety limit exceeded for task ${task.taskId}`,
      taskId: task.taskId,
    });
  }
}

const diagnosticPrefix = 'COLLECTOR_DIAGNOSTIC:';

function safeDiagnosticMessage(value: string): string {
  return value
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
    .replace(/(?:authorization|x-image-grant|token|secret|password)[=:][^\s&,;]+/gi, '$1=[REDACTED]')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
}

function formatDiagnostic(diagnostic: ControlPlaneDiagnostic): string {
  return `${diagnosticPrefix}${JSON.stringify({
    stage: diagnostic.stage,
    name: diagnostic.name,
    code: diagnostic.code,
    ...(diagnostic.networkClass ? { networkClass: diagnostic.networkClass } : {}),
    ...(diagnostic.httpStatus !== undefined ? { httpStatus: diagnostic.httpStatus } : {}),
    ...(diagnostic.statusText ? { statusText: safeDiagnosticMessage(diagnostic.statusText) } : {}),
    ...(diagnostic.message ? { message: safeDiagnosticMessage(diagnostic.message) } : {}),
    ...(diagnostic.causeName ? { causeName: diagnostic.causeName } : {}),
    ...(diagnostic.causeMessage ? { causeMessage: safeDiagnosticMessage(diagnostic.causeMessage) } : {}),
    ...(diagnostic.requestMs !== undefined ? { requestMs: Math.max(0, Math.round(diagnostic.requestMs)) } : {}),
    ...(diagnostic.bodyBytes !== undefined ? { bodyBytes: diagnostic.bodyBytes } : {}),
    ...(diagnostic.expectedBytes !== undefined ? { expectedBytes: diagnostic.expectedBytes } : {}),
    ...(diagnostic.taskId ? { taskId: diagnostic.taskId } : {}),
    ...(diagnostic.grantId ? { grantId: diagnostic.grantId } : {}),
    ...(diagnostic.correlationId ? { correlationId: diagnostic.correlationId } : {}),
    ...(diagnostic.workerVersion ? { workerVersion: diagnostic.workerVersion } : {}),
  })}`;
}

function errorCause(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const cause = (value as { cause?: unknown }).cause;
  return cause && typeof cause === 'object' ? cause as Record<string, unknown> : undefined;
}

function errorString(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function networkClass(code: string | undefined, timedOut: boolean): ControlPlaneDiagnostic['networkClass'] {
  if (timedOut) return 'TIMEOUT';
  if (!code) return 'UNKNOWN';
  if (['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA'].includes(code)) return 'DNS';
  if (/TLS|SSL|CERT/i.test(code)) return 'TLS';
  if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) return 'NETWORK';
  return 'UNKNOWN';
}

function diagnosticFromError(value: unknown, stage: ControlPlaneFailureStage, metadata: RequestMetadata, timedOut = false): ControlPlaneDiagnostic {
  const error = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  const cause = errorCause(value);
  const name = typeof error?.name === 'string' && error.name ? error.name : 'Error';
  const code = timedOut ? 'TIMEOUT'
    : (typeof cause?.code === 'string' ? cause.code : typeof error?.code === 'string' ? error.code : name === 'AbortError' ? 'ABORT_ERR' : 'UNKNOWN');
  const causeMessage = typeof cause?.message === 'string' ? cause.message : errorString(value);
  return {
    stage,
    name,
    code,
    networkClass: networkClass(code, timedOut),
    message: safeDiagnosticMessage(errorString(value)),
    ...(typeof cause?.name === 'string' ? { causeName: cause.name } : {}),
    causeMessage: safeDiagnosticMessage(causeMessage),
    ...metadata,
  };
}

function diagnosticFromHttp(stage: ControlPlaneFailureStage, status: number, statusText: string, message: string, metadata: RequestMetadata): ControlPlaneDiagnostic {
  return {
    stage,
    name: 'HttpStatusError',
    code: `HTTP_${status}`,
    networkClass: 'HTTP',
    httpStatus: status,
    statusText: safeDiagnosticMessage(statusText),
    message: safeDiagnosticMessage(message),
    ...metadata,
  };
}

interface RequestMetadata {
  requestMs?: number;
  bodyBytes?: number;
  expectedBytes?: number;
  taskId?: string;
  grantId?: string;
  correlationId?: string;
  workerVersion?: string;
}

/**
 * Resolve only control-plane URLs. Upload grants are returned by Cloudflare,
 * but they must never be allowed to redirect the collector Bearer token to a
 * different origin.
 */
export function resolveControlPlaneUrl(baseUrl: URL, path: string): string {
  let resolved: URL;
  try {
    resolved = new URL(path, baseUrl);
  } catch {
    throw new ControlPlaneError(502, 'Cloudflare returned an invalid control-plane URL');
  }
  if (resolved.origin !== baseUrl.origin || (resolved.protocol !== 'https:' && resolved.protocol !== 'http:')
    || resolved.username || resolved.password) {
    throw new ControlPlaneError(502, 'Cloudflare returned an unsafe control-plane URL');
  }
  return resolved.toString();
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function taskStatistics(result: TaskRunResult): Pick<RunStatistics, 'requestCount' | 'requestWallMs' | 'articleCount' | 'skippedArticleCount' | 'imageCount' | 'reusedImageCount' | 'skippedImageCount' | 'downloadBytes' | 'failedCount' | 'retryCount' | 'wallTimeMs'> & Pick<RunStatistics, 'failureSamples'> {
  return {
    ...result.statistics,
    failureSamples: result.failures.slice(0, 20).map(({ stage, url, message, retryable }) => ({ stage, url, message, retryable })),
  };
}

function asLeasedTask(value: unknown): LeasedCollectorTask {
  if (!value || typeof value !== 'object') throw new ControlPlaneError(502, 'Cloudflare returned an invalid task');
  const raw = value as Record<string, unknown>;
  if (typeof raw.leaseToken !== 'string' || typeof raw.leaseExpiresAt !== 'string' || !Number.isSafeInteger(raw.leaseGeneration) || !Number.isSafeInteger(raw.rulesVersion)) {
    throw new ControlPlaneError(502, 'Cloudflare returned an incomplete task lease');
  }
  const autoMode = raw.articleLimitMode === 'auto';
  if (!autoMode && raw.articleLimit === undefined) throw new ControlPlaneError(502, 'Cloudflare returned a task without an explicit articleLimit');
  if (autoMode && (!Number.isSafeInteger(raw.maxPages) || !Number.isSafeInteger(raw.maxRequests)
    || !Number.isSafeInteger(raw.maxArticles) || !Number.isSafeInteger(raw.maxImages))) {
    throw new ControlPlaneError(502, 'Cloudflare returned an Auto task without safety limits');
  }
  const task = parseCollectorJob({ tasks: [value] }).tasks[0];
  return { ...task, leaseToken: raw.leaseToken, leaseExpiresAt: raw.leaseExpiresAt, leaseGeneration: Number(raw.leaseGeneration), rulesVersion: Number(raw.rulesVersion) };
}

export class CloudflareCollectorClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly workerId: string;
  private readonly dispatchKey?: string;
  private readonly runId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly collectorOptions: Omit<CollectorOptions, 'onImage' | 'store'>;
  private readonly maxRequestRetries: number;
  private readonly imageTransferTimeoutMs: number;
  private readonly leaseHeartbeatMs: number;
  private readonly workerVersion: string;

  constructor(options: ControlPlaneClientOptions) {
    this.baseUrl = new URL(options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`);
    if ((this.baseUrl.protocol !== 'https:' && this.baseUrl.protocol !== 'http:') || this.baseUrl.username || this.baseUrl.password) {
      throw new Error('Cloudflare control-plane URL must be HTTP(S) without embedded credentials');
    }
    this.token = options.token;
    this.workerId = options.workerId ?? `github-runner-${process.pid}-${randomUUID()}`;
    this.dispatchKey = options.dispatchKey;
    this.runId = options.runId ?? this.workerId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.collectorOptions = options.collectorOptions ?? {};
    this.maxRequestRetries = Math.max(0, Math.min(3, Math.floor(options.maxRequestRetries ?? 2)));
    this.imageTransferTimeoutMs = Math.max(100, Math.min(120_000, Math.floor(options.imageTransferTimeoutMs ?? 15_000)));
    this.leaseHeartbeatMs = Math.max(1, Math.min(60_000, Math.floor(options.leaseHeartbeatMs ?? 30_000)));
    this.workerVersion = options.workerVersion?.trim() || 'unknown';
    if (!this.token) throw new Error('Cloudflare collector token is required');
  }

  async claimTasks(maxTasks = 4): Promise<LeasedCollectorTask[]> {
    const payload = await this.request('/api/collector/tasks/claim', {
      method: 'POST',
      body: JSON.stringify({ workerId: this.workerId, maxTasks: Math.max(1, Math.min(8, Math.floor(maxTasks))),
        ...(this.dispatchKey ? { dispatchKey: this.dispatchKey } : {}) }),
    });
    if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { tasks?: unknown }).tasks)) {
      throw new ControlPlaneError(502, 'Cloudflare returned an invalid task list');
    }
    return (payload as { tasks: unknown[] }).tasks.map(asLeasedTask);
  }

  async runBatch(maxTasks = 4): Promise<BatchExecutionResult> {
    let started = false;
    try {
      if (this.dispatchKey) {
        await this.request('/api/collector/runs/queued', {
          method: 'POST',
          body: JSON.stringify({ dispatchKey: this.dispatchKey, runId: this.runId, runnerId: this.workerId }),
        });
        await this.request('/api/collector/runs/start', {
          method: 'POST',
          body: JSON.stringify({ dispatchKey: this.dispatchKey, runId: this.runId, runnerId: this.workerId }),
        });
        started = true;
      }
      const tasks = await this.claimTasks(maxTasks);
      const settled = await Promise.all(tasks.map(async (task): Promise<TaskExecutionResult> => {
        try {
          return await this.runTask(task);
        } catch (error) {
          return { taskId: task.taskId, status: 'rejected', error: error instanceof Error ? error.message : String(error) };
        }
      }));
      if (started) {
        const status = settled.some((result) => result.status === 'failed' || result.status === 'rejected')
          ? 'failed' : settled.some((result) => result.status === 'partial') ? 'partial' : 'completed';
        const failures = settled.filter((result) => result.status === 'failed' || result.status === 'rejected')
          .map((result) => `task ${result.taskId}: ${result.error ?? result.result?.failures?.[0]?.message ?? 'collector task failed'}`)
          .slice(0, 10)
          .join('; ');
        await this.reportRunStatus(status, failures || undefined);
      }
      return { tasks, results: settled };
    } catch (error) {
      if (started) await this.reportRunStatus('failed').catch(() => undefined);
      throw error;
    }
  }

  private async reportRunStatus(status: 'partial' | 'completed' | 'failed', error?: string): Promise<void> {
    await this.request('/api/collector/runs/status', {
      method: 'POST',
      body: JSON.stringify({ dispatchKey: this.dispatchKey, runId: this.runId, status, ...(error ? { error: error.slice(0, 1000) } : {}) }),
    });
  }

  private async runTask(task: LeasedCollectorTask): Promise<TaskExecutionResult> {
    const runId = randomUUID();
    await this.progress(task, runId, 'running');
    let heartbeatInFlight: Promise<void> | null = null;
    const sendHeartbeat = (): Promise<void> => {
      if (heartbeatInFlight) return heartbeatInFlight;
      heartbeatInFlight = this.progress(task, runId, 'running')
        .catch(() => undefined)
        .finally(() => { heartbeatInFlight = null; });
      return heartbeatInFlight;
    };
    const heartbeatTimer = setInterval(() => { void sendHeartbeat(); }, this.leaseHeartbeatMs);
    const collector = new Collector({
      ...this.collectorOptions,
      store: new InMemoryCollectorStore(task.knownArticles ?? []),
      onImage: (image) => this.uploadImage(task, image, runId),
      onPageBoundary: async (boundary: CollectorPageBoundary) => {
        await this.collectorOptions.onPageBoundary?.(boundary);
        await this.revalidateCurrentIssue(task, runId);
      },
    });
    let result: CollectionRunResult;
    try {
      result = await collector.run({ tasks: [task] });
    } catch (error) {
      clearInterval(heartbeatTimer);
      if (heartbeatInFlight) await heartbeatInFlight;
      await this.submitFailure(task, runId, error instanceof Error ? error.message : String(error));
        return { taskId: task.taskId, status: 'failed', runId, error: error instanceof Error ? error.message : String(error) };
    }
    clearInterval(heartbeatTimer);
    if (heartbeatInFlight) await heartbeatInFlight;
    const taskResult = result.results[0];
    if (!taskResult) {
      await this.submitFailure(task, runId, 'Collector returned no task result');
      return { taskId: task.taskId, status: 'failed', runId, error: 'Collector returned no task result' };
    }
    try {
      assertArticleLimit(task.taskId, task.articleLimit, taskResult.articles);
      assertAutomaticBounds(task, taskResult);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.submitFailure(task, runId, message);
      return { taskId: task.taskId, status: 'failed', runId, error: message };
    }
    const staleIssue = taskResult.failures.some((failure) => failure.message.includes('current_issue_changed'));
    if (taskResult.status !== 'failed') {
      try {
        await this.revalidateCurrentIssue(task, runId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('current_issue_changed')) {
          return { taskId: task.taskId, status: 'failed', runId, result: taskResult, error: message };
        }
        await this.submitFailure(task, runId, message).catch(() => undefined);
        return { taskId: task.taskId, status: 'failed', runId, result: taskResult, error: message };
      }
    }
    if (staleIssue) {
      const error = 'current_issue_changed';
      await this.submitFailure(task, runId, error).catch(() => undefined);
      return { taskId: task.taskId, status: 'failed', runId, result: taskResult, error };
    }
    const statistics = taskStatistics(taskResult);
    try {
      await this.progress(task, runId, taskResult.status, taskResult.resumeState, statistics);
      await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/result`, {
        method: 'POST',
        body: JSON.stringify({
          leaseToken: task.leaseToken,
          runId,
          status: taskResult.status,
          articles: taskResult.articles,
          resumeState: taskResult.resumeState,
          statistics,
          error: taskResult.failures[0]?.message,
        }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A result rejection must have an explicit terminal/retryable server-side
      // outcome. Otherwise the Actions run ends while the D1 Task/Run stays
      // running forever. The same runId preserves the Worker idempotency guard.
        await this.submitFailure(task, runId, `Result submission failed: ${message}`, statistics, taskResult.resumeState).catch(() => undefined);
      return { taskId: task.taskId, status: 'failed', runId, result: taskResult, error: message };
    }
    return { taskId: task.taskId, status: taskResult.status, runId, result: taskResult };
  }

  private async revalidateCurrentIssue(task: LeasedCollectorTask, runId: string): Promise<void> {
    if (task.requireCurrentIssue !== true || task.currentIssue === undefined) return;
    await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/current-issue`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId, expectedIssue: task.currentIssue }),
    });
  }

  private async submitFailure(task: LeasedCollectorTask, runId: string, message: string, statistics?: unknown, resumeState?: ResumeState): Promise<void> {
    await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'failed', articles: [], resumeState, statistics, error: message }),
    });
  }

  private async progress(task: LeasedCollectorTask, runId: string, progress: string, resumeState?: ResumeState, statistics?: unknown): Promise<void> {
    await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/progress`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId, dispatchRunId: this.dispatchKey ? this.runId : undefined,
        progress: progress.slice(0, 200), resumeState, statistics }),
    });
  }

  private async uploadImage(task: LeasedCollectorTask, image: DownloadedImage, taskRunId: string): Promise<ImageStorageResult> {
    const grantPayload = await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/image-grants`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, images: [{ sha256: image.sha256, contentType: image.contentType, byteSize: image.byteLength, sourceUrl: image.sourceUrl }] }),
    }) as { grants?: Array<{ grantId?: string; uploadToken: string; uploadUrl: string; completeUrl: string; objectKey: string }> };
    const grant = grantPayload.grants?.[0];
    if (!grant) throw new ControlPlaneError(502, 'Cloudflare returned no image grant');
    const bodyBytes = image.bytes.byteLength;
    const correlationId = `${taskRunId}:${task.taskId}:${grant.grantId ?? 'unknown'}`;
    const metadata: RequestMetadata = {
      bodyBytes,
      expectedBytes: image.byteLength,
      taskId: task.taskId,
      grantId: grant.grantId,
      correlationId,
      workerVersion: this.workerVersion,
    };
    if (!Number.isSafeInteger(image.byteLength) || image.byteLength < 1 || bodyBytes !== image.byteLength) {
      throw new ControlPlaneDiagnosticError({
        stage: 'image-put',
        name: 'BodyLengthMismatch',
        code: 'INVALID_BODY_LENGTH',
        networkClass: 'UNKNOWN',
        message: 'image payload length does not match metadata',
        ...metadata,
      });
    }
    await this.request(grant.uploadUrl, {
      method: 'PUT',
      body: image.bytes as unknown as BodyInit,
      headers: { 'content-type': image.contentType, 'x-image-grant': grant.uploadToken },
    }, { stage: 'image-put', timeoutMs: this.imageTransferTimeoutMs, maxRetries: 0, ...metadata });
    const completed = await this.request(grant.completeUrl, {
      method: 'POST',
      headers: { 'x-image-grant': grant.uploadToken },
    }, { stage: 'image-confirm', timeoutMs: this.imageTransferTimeoutMs, maxRetries: 0, ...metadata }) as { storageStatus?: string; objectKey?: string };
    if (completed.storageStatus !== 'uploaded' || typeof completed.objectKey !== 'string') {
      throw new ControlPlaneDiagnosticError({ stage: 'image-confirm', name: 'ControlPlaneResponseError', code: 'INVALID_RESPONSE', networkClass: 'HTTP', message: 'Cloudflare did not confirm the image upload', ...metadata });
    }
    return { storageStatus: 'uploaded', r2ObjectKey: completed.objectKey };
  }

  private resolve(path: string): string {
    return resolveControlPlaneUrl(this.baseUrl, path);
  }

  private async request(path: string, init: RequestInit, options: RequestOptions = {}): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${this.token}`);
    headers.set('accept', 'application/json');
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const stage = options.stage ?? 'control-plane';
    let lastError: unknown;
    const maxRetries = options.maxRetries ?? this.maxRequestRetries;
    const url = this.resolve(path);
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const started = performance.now();
      try {
        const controller = options.timeoutMs === undefined ? undefined : new AbortController();
        if (controller) timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs);
        const response = await this.fetchImpl(url, { ...init, headers, ...(controller ? { signal: controller.signal } : {}) });
        const text = await response.text();
        let payload: unknown = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
        if (response.ok) return payload;
        const message = payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
          ? String((payload as { error: string }).error) : `Cloudflare request failed with HTTP ${response.status}`;
        const diagnostic = diagnosticFromHttp(stage, response.status, response.statusText, message, {
          requestMs: performance.now() - started,
          bodyBytes: options.bodyBytes,
          expectedBytes: options.expectedBytes,
          taskId: options.taskId,
          grantId: options.grantId,
          correlationId: options.correlationId,
          workerVersion: options.workerVersion ?? this.workerVersion,
        });
        const failure = new ControlPlaneError(response.status, message, diagnostic);
        if (response.status < 500 && response.status !== 408 && response.status !== 429) throw failure;
        lastError = failure;
      } catch (error) {
        if (error instanceof ControlPlaneError && error.status < 500 && error.status !== 408 && error.status !== 429) throw error;
        if (error instanceof ControlPlaneError) {
          lastError = error;
        } else if (error instanceof ControlPlaneDiagnosticError) {
          lastError = error;
        } else {
          lastError = new ControlPlaneDiagnosticError(diagnosticFromError(error, stage, {
            requestMs: performance.now() - started,
            bodyBytes: options.bodyBytes,
            expectedBytes: options.expectedBytes,
            taskId: options.taskId,
            grantId: options.grantId,
            correlationId: options.correlationId,
            workerVersion: options.workerVersion ?? this.workerVersion,
          }, timedOut));
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (attempt < maxRetries) await sleep(25 * 2 ** attempt);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}

interface RequestOptions extends RequestMetadata {
  stage?: ControlPlaneFailureStage;
  timeoutMs?: number;
  maxRetries?: number;
}
