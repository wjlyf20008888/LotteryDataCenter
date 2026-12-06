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
}

export interface FixtureTaskResult {
  taskId: string;
  runId: string;
  status: TaskRunResult['status'] | 'rejected';
  result?: TaskRunResult;
  error?: string;
}

export type FixtureRunStatus = 'running' | 'completed' | 'partial' | 'failed';

export interface FixtureBatchResult {
  status: FixtureRunStatus;
  tasks: FixtureTask[];
  results: FixtureTaskResult[];
  externalRequestCount: number;
}

export class FixtureControlPlaneError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'FixtureControlPlaneError';
  }
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

export class FixtureCollectorClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly workerId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRequestRetries: number;
  private readonly fixtureRoot?: string;

  constructor(options: FixtureClientOptions) {
    this.baseUrl = new URL(options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`);
    if (this.baseUrl.origin !== 'https://lottery-data-center-preview.liming12345688.workers.dev') throw new Error('Fixture client requires the approved preview origin');
    this.token = options.token;
    if (!this.token) throw new Error('Fixture collector token is required');
    this.workerId = options.workerId ?? `fixture-runner-${process.pid}-${randomUUID()}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRequestRetries = Math.max(0, Math.min(3, Math.floor(options.maxRequestRetries ?? 2)));
    this.fixtureRoot = options.fixtureRoot;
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
        results.push({ taskId: task.taskId, runId, status: taskResult.status, result: taskResult });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        let finalMessage = message;
        try {
          await this.submitFailure(task, runId, message);
        } catch (submitError) {
          finalMessage = `${message}; failed to record failure: ${submitError instanceof Error ? submitError.message : String(submitError)}`;
        }
        results.push({ taskId: task.taskId, runId, status: 'failed', error: finalMessage });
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
    await this.request(item.uploadUrl, { method: 'PUT', body: image.bytes as unknown as BodyInit, headers: { 'content-type': image.contentType, 'content-length': String(image.byteLength), 'x-image-grant': item.uploadToken } });
    const completed = await this.request(item.completeUrl, { method: 'POST', headers: { 'x-image-grant': item.uploadToken } }) as { storageStatus?: string; objectKey?: string };
    if (completed.storageStatus !== 'uploaded' || typeof completed.objectKey !== 'string') throw new Error('Cloudflare did not confirm the fixture image upload');
    return { storageStatus: 'uploaded', r2ObjectKey: completed.objectKey };
  }

  private async submitResult(task: FixtureTask, runId: string, taskResult: TaskRunResult, result: CollectionRunResult): Promise<void> {
    await this.request(`/api/collector/fixture/tasks/${encodeURIComponent(task.taskId)}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: taskResult.status, articles: taskResult.articles, resumeState: taskResult.resumeState, statistics: result.statistics, error: taskResult.failures[0]?.message }) });
  }

  private async submitFailure(task: FixtureTask, runId: string, message: string): Promise<void> {
    await this.request(`/api/collector/fixture/tasks/${encodeURIComponent(task.taskId)}/result`, { method: 'POST', body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'failed', articles: [], error: message }) });
  }

  private async request(path: string, init: RequestInit): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl.origin) throw new Error('Fixture control-plane URL escaped preview origin');
    const headers = new Headers(init.headers); headers.set('authorization', `Bearer ${this.token}`); headers.set('accept', 'application/json');
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRequestRetries; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, { ...init, headers });
        const text = await response.text();
        let payload: unknown = null; try { payload = text ? JSON.parse(text) : null; } catch { /* handled below */ }
        if (response.ok) return payload;
        const message = payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string' ? String((payload as { error: string }).error) : `Fixture control-plane HTTP ${response.status}`;
        if (response.status < 500 && response.status !== 408 && response.status !== 429) throw new FixtureControlPlaneError(response.status, message);
        lastError = new FixtureControlPlaneError(response.status, message);
      } catch (error) {
        if (error instanceof FixtureControlPlaneError && error.status < 500 && error.status !== 408 && error.status !== 429) throw error;
        lastError = error;
      }
      if (attempt < this.maxRequestRetries) await sleep(25 * 2 ** attempt);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}
