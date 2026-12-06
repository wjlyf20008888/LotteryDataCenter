import { randomUUID } from 'node:crypto';
import { Collector, type ImageStorageResult } from './collector.js';
import { UrlPolicy } from './security/url-policy.js';
import { InMemoryCollectorStore } from './storage/memory-store.js';
import type { ArticleRecord, CollectionRunResult, TaskRunResult } from './types.js';
import { createFixtureFetch, fixtureUrl, loadFixture, type LoadedFixture } from './fixture-catalog.js';

export interface FixtureTask {
  taskId: string;
  executionMode: 'fixture';
  fixtureId: string;
  leaseToken: string;
  leaseExpiresAt: string;
  leaseGeneration: number;
  sourceId: string;
  columnId: string;
  rulesVersion: number;
  timeBudgetSeconds?: number;
}

export interface FixtureClientOptions {
  baseUrl: string;
  token: string;
  workerId?: string;
  maxRequestRetries?: number;
  fetchImpl?: typeof fetch;
  fixtureRoot?: string;
  imageTransferTimeoutMs?: number;
}

export type FixtureFailureStage = 'control-plane' | 'image-put' | 'image-confirm';

export interface FixtureDiagnostic {
  stage: FixtureFailureStage;
  name: string;
  code: string;
  httpStatus?: number;
  message?: string;
}

export interface FixtureTaskResult {
  taskId: string;
  runId: string;
  status: TaskRunResult['status'] | 'rejected';
  result?: TaskRunResult;
  error?: string;
  diagnostic?: FixtureDiagnostic;
}

export type FixtureRunStatus = 'running' | 'completed' | 'partial' | 'failed';

export interface FixtureBatchResult {
  status: FixtureRunStatus;
  tasks: FixtureTask[];
  results: FixtureTaskResult[];
  externalRequestCount: number;
}

export class FixtureControlPlaneError extends Error {
  readonly diagnostic: FixtureDiagnostic;

  constructor(readonly status: number, message: string, stage: FixtureFailureStage = 'control-plane') {
    const diagnostic: FixtureDiagnostic = {
      stage,
      name: 'FixtureControlPlaneError',
      code: `HTTP_${status}`,
      httpStatus: status,
      message: safeDiagnosticMessage(message),
    };
    super(formatDiagnostic(diagnostic));
    this.name = 'FixtureControlPlaneError';
    this.diagnostic = diagnostic;
  }
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

const diagnosticPrefix = 'FIXTURE_DIAGNOSTIC:';
const defaultImageTransferTimeoutMs = 15_000;

function safeDiagnosticMessage(value: string): string {
  return value
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
    .replace(/(?:authorization|x-image-grant|token|secret|password)[=:][^\s&]+/gi, '$1=[REDACTED]')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
}

function formatDiagnostic(diagnostic: FixtureDiagnostic): string {
  return `${diagnosticPrefix}${JSON.stringify(diagnostic)}`;
}

function parseDiagnostic(value: string | undefined): FixtureDiagnostic | undefined {
  if (!value?.startsWith(diagnosticPrefix)) return undefined;
  try {
    const parsed = JSON.parse(value.slice(diagnosticPrefix.length)) as FixtureDiagnostic;
    if (!['control-plane', 'image-put', 'image-confirm'].includes(parsed.stage)
      || typeof parsed.name !== 'string' || typeof parsed.code !== 'string') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function errorString(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function errorCause(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const cause = (value as { cause?: unknown }).cause;
  return cause && typeof cause === 'object' ? cause as Record<string, unknown> : undefined;
}

function diagnosticFromError(value: unknown, stage: FixtureFailureStage, timedOut = false): FixtureDiagnostic {
  const error = value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
  const cause = errorCause(value);
  const name = typeof error?.name === 'string' && error.name ? error.name : 'Error';
  const causeCode = typeof cause?.code === 'string' ? cause.code : undefined;
  const errorCode = typeof error?.code === 'string' ? error.code : undefined;
  const code = timedOut ? 'TIMEOUT' : (causeCode ?? errorCode ?? (name === 'AbortError' ? 'ABORT_ERR' : 'UNKNOWN'));
  const causeMessage = typeof cause?.message === 'string' ? cause.message : errorString(value);
  return { stage, name, code, message: safeDiagnosticMessage(causeMessage) };
}

function emitDiagnostic(diagnostic: FixtureDiagnostic): void {
  const safe = { stage: diagnostic.stage, name: diagnostic.name, code: diagnostic.code, ...(diagnostic.httpStatus ? { httpStatus: diagnostic.httpStatus } : {}) };
  console.error(JSON.stringify({ fixtureDiagnostic: safe }));
}

function retryableError(value: unknown): boolean {
  if (value instanceof FixtureControlPlaneError) return value.status >= 500 || value.status === 408 || value.status === 429;
  return value instanceof Error;
}

interface RequestOptions {
  stage?: FixtureFailureStage;
  timeoutMs?: number;
  maxRetries?: number;
}

export class FixtureCollectorClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly workerId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRequestRetries: number;
  private readonly fixtureRoot?: string;
  private readonly imageTransferTimeoutMs: number;

  constructor(options: FixtureClientOptions) {
    this.baseUrl = new URL(options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`);
    if (this.baseUrl.origin !== 'https://lottery-data-center-preview.liming12345688.workers.dev') throw new Error('Fixture client requires the approved preview origin');
    this.token = options.token;
    if (!this.token) throw new Error('Fixture collector token is required');
    this.workerId = options.workerId ?? `fixture-runner-${process.pid}-${randomUUID()}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRequestRetries = Math.max(0, Math.min(3, Math.floor(options.maxRequestRetries ?? 2)));
    this.fixtureRoot = options.fixtureRoot;
    this.imageTransferTimeoutMs = Math.max(100, Math.min(120_000, Math.floor(options.imageTransferTimeoutMs ?? defaultImageTransferTimeoutMs)));
  }

  async claimTasks(maxTasks = 8): Promise<FixtureTask[]> {
    const payload = await this.request('/api/collector/fixture/tasks/claim', { method: 'POST', body: JSON.stringify({ workerId: this.workerId, maxTasks: Math.max(1, Math.min(8, Math.floor(maxTasks))) }) }) as { tasks?: unknown[] };
    if (!Array.isArray(payload.tasks)) throw new Error('Cloudflare returned an invalid fixture task list');
    return payload.tasks.map((value) => this.parseTask(value));
  }

  async runBatch(maxTasks = 8): Promise<FixtureBatchResult> {
    if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > 8) throw new Error('Fixture batch size must be an integer from 1 to 8');
    const tasks = await this.claimTasks(maxTasks);
    const results: FixtureTaskResult[] = [];
    let externalRequestCount = 0;
    for (const task of tasks) {
      const requestLog: string[] = [];
      const runId = randomUUID();
      try {
        const fixture = await loadFixture(task.fixtureId, this.fixtureRoot);
        const localFetch = createFixtureFetch(fixture, requestLog);
        const policy = new UrlPolicy({ allowedHosts: ['fixture.invalid'], lookupHost: async () => ['93.184.216.34'] });
        const collector = new Collector({
          urlPolicy: policy,
          fetchImpl: localFetch,
          store: new InMemoryCollectorStore(),
          defaultTaskConcurrency: 1,
          onImage: (image) => this.uploadImage(task, image),
        });
        await this.progress(task, runId, 'fixture_running');
        const result = await collector.run({ tasks: [{
          taskId: task.taskId,
          sourceId: task.sourceId,
          columnId: task.columnId,
          listUrl: fixtureUrl(fixture),
          parsingRules: fixture.rules,
          timeBudgetSeconds: task.timeBudgetSeconds ?? 30,
          concurrencyLimit: 1,
          requestTimeoutMs: 1000,
          maxRetries: 0,
        }] });
        const taskResult = result.results[0];
        if (!taskResult) throw new Error('Fixture collector returned no task result');
        await this.progress(task, runId, taskResult.status, taskResult.resumeState, result.statistics);
        await this.submitResult(task, runId, taskResult, result);
        const diagnostic = taskResult.failures.map((failure) => parseDiagnostic(failure.message)).find((item): item is FixtureDiagnostic => Boolean(item));
        if (diagnostic) emitDiagnostic(diagnostic);
        results.push({ taskId: task.taskId, runId, status: taskResult.status, result: taskResult, ...(diagnostic ? { diagnostic } : {}) });
      } catch (error) {
        const diagnostic = error instanceof FixtureControlPlaneError
          ? error.diagnostic
          : diagnosticFromError(error, 'control-plane');
        emitDiagnostic(diagnostic);
        const message = formatDiagnostic(diagnostic);
        let finalMessage = message;
        try {
          await this.submitFailure(task, runId, message);
        } catch (submitError) {
          const submitDiagnostic = diagnosticFromError(submitError, 'control-plane');
          emitDiagnostic(submitDiagnostic);
          finalMessage = `${message}; ${formatDiagnostic(submitDiagnostic)}`;
        }
        results.push({ taskId: task.taskId, runId, status: 'failed', error: finalMessage, diagnostic });
      }
      externalRequestCount += requestLog.filter((url) => !url.startsWith('https://fixture.invalid/')).length;
    }
    const status: FixtureRunStatus = results.some((item) => item.status === 'failed' || item.status === 'rejected')
      ? 'failed'
      : results.some((item) => item.status === 'partial')
        ? 'partial'
        : results.length === tasks.length && results.every((item) => item.status === 'completed')
          ? 'completed'
          : 'running';
    return { status, tasks, results, externalRequestCount };
  }

  private parseTask(value: unknown): FixtureTask {
    if (!value || typeof value !== 'object') throw new Error('Cloudflare returned an invalid fixture task');
    const raw = value as Record<string, unknown>;
    if (raw.executionMode !== 'fixture' || typeof raw.fixtureId !== 'string' || typeof raw.taskId !== 'string' || typeof raw.leaseToken !== 'string'
      || typeof raw.sourceId !== 'string' || typeof raw.columnId !== 'string' || !Number.isSafeInteger(raw.leaseGeneration)) throw new Error('Cloudflare returned an incomplete fixture lease');
    return raw as unknown as FixtureTask;
  }

  private async progress(task: FixtureTask, runId: string, progress: string, resumeState?: unknown, statistics?: unknown): Promise<void> {
    await this.request(`/api/collector/fixture/tasks/${encodeURIComponent(task.taskId)}/progress`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, progress, resumeState, statistics }) });
  }

  private async uploadImage(task: FixtureTask, image: { sha256: string; contentType: string; byteLength: number; bytes: Buffer }): Promise<ImageStorageResult> {
    const grant = await this.request(`/api/collector/fixture/tasks/${encodeURIComponent(task.taskId)}/image-grants`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, images: [{ sha256: image.sha256, contentType: image.contentType, byteSize: image.byteLength }] }) }) as { grants?: Array<{ uploadToken: string; uploadUrl: string; completeUrl: string; objectKey: string }> };
    const item = grant.grants?.[0];
    if (!item) throw new Error('Cloudflare returned no fixture image grant');
    if (!Number.isSafeInteger(image.byteLength) || image.byteLength < 1 || image.byteLength !== image.bytes.byteLength) {
      throw new Error(formatDiagnostic({ stage: 'image-put', name: 'BodyLengthMismatch', code: 'INVALID_BODY_LENGTH', message: 'fixture image payload length does not match its metadata' }));
    }
    await this.request(item.uploadUrl, { method: 'PUT', body: image.bytes as unknown as BodyInit, headers: { 'content-type': image.contentType, 'x-image-grant': item.uploadToken } }, { stage: 'image-put', timeoutMs: this.imageTransferTimeoutMs, maxRetries: 0 });
    const completed = await this.request(item.completeUrl, { method: 'POST', headers: { 'x-image-grant': item.uploadToken } }, { stage: 'image-confirm', timeoutMs: this.imageTransferTimeoutMs, maxRetries: 0 }) as { storageStatus?: string; objectKey?: string };
    if (completed.storageStatus !== 'uploaded' || typeof completed.objectKey !== 'string') {
      throw new Error(formatDiagnostic({ stage: 'image-confirm', name: 'FixtureResponseError', code: 'INVALID_RESPONSE', message: 'Cloudflare did not confirm the fixture image upload' }));
    }
    return { storageStatus: 'uploaded', r2ObjectKey: completed.objectKey };
  }

  private async submitResult(task: FixtureTask, runId: string, taskResult: TaskRunResult, result: CollectionRunResult): Promise<void> {
    await this.request(`/api/collector/fixture/tasks/${encodeURIComponent(task.taskId)}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: taskResult.status, articles: taskResult.articles, resumeState: taskResult.resumeState, statistics: result.statistics, error: taskResult.failures[0]?.message }) });
  }

  private async submitFailure(task: FixtureTask, runId: string, message: string): Promise<void> {
    await this.request(`/api/collector/fixture/tasks/${encodeURIComponent(task.taskId)}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'failed', articles: [], error: message }) });
  }

  private async request(path: string, init: RequestInit, options: RequestOptions = {}): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl.origin) throw new Error('Fixture control-plane URL escaped preview origin');
    const headers = new Headers(init.headers); headers.set('authorization', `Bearer ${this.token}`); headers.set('accept', 'application/json');
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const stage = options.stage ?? 'control-plane';
    const maxRetries = options.maxRetries ?? this.maxRequestRetries;
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const controller = options.timeoutMs === undefined ? undefined : new AbortController();
        if (controller) timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs);
        const response = await this.fetchImpl(url, { ...init, headers, ...(controller ? { signal: controller.signal } : {}) });
        const text = await response.text();
        let payload: unknown = null; try { payload = text ? JSON.parse(text) : null; } catch { /* handled below */ }
        if (response.ok) return payload;
        const message = payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string' ? String((payload as { error: string }).error) : `Fixture control-plane HTTP ${response.status}`;
        const failure = new FixtureControlPlaneError(response.status, message, stage);
        if (response.status < 500 && response.status !== 408 && response.status !== 429) throw failure;
        lastError = failure;
      } catch (error) {
        const failure = error instanceof FixtureControlPlaneError
          ? error
          : new FixtureDiagnosticError(diagnosticFromError(error, stage, timedOut));
        if (failure instanceof FixtureControlPlaneError && failure.status < 500 && failure.status !== 408 && failure.status !== 429) throw failure;
        lastError = failure;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (attempt < maxRetries && retryableError(lastError)) await sleep(25 * 2 ** attempt);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}

export class FixtureDiagnosticError extends Error {
  constructor(readonly diagnostic: FixtureDiagnostic) {
    super(formatDiagnostic(diagnostic));
    this.name = diagnostic.name;
  }
}
