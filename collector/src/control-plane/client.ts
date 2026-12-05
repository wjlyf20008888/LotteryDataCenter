import { randomUUID } from 'node:crypto';
import { Collector, type CollectorOptions, type ImageStorageResult } from '../collector.js';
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
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ControlPlaneError';
  }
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

function taskStatistics(result: TaskRunResult): Pick<RunStatistics, 'requestCount' | 'requestWallMs' | 'articleCount' | 'skippedArticleCount' | 'imageCount' | 'reusedImageCount' | 'skippedImageCount' | 'downloadBytes' | 'failedCount' | 'retryCount' | 'wallTimeMs'> {
  return result.statistics;
}

function asLeasedTask(value: unknown): LeasedCollectorTask {
  if (!value || typeof value !== 'object') throw new ControlPlaneError(502, 'Cloudflare returned an invalid task');
  const raw = value as Record<string, unknown>;
  if (typeof raw.leaseToken !== 'string' || typeof raw.leaseExpiresAt !== 'string' || !Number.isSafeInteger(raw.leaseGeneration) || !Number.isSafeInteger(raw.rulesVersion)) {
    throw new ControlPlaneError(502, 'Cloudflare returned an incomplete task lease');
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
    if (!this.token) throw new Error('Cloudflare collector token is required');
  }

  async claimTasks(maxTasks = 4): Promise<LeasedCollectorTask[]> {
    const payload = await this.request('/api/collector/tasks/claim', {
      method: 'POST',
      body: JSON.stringify({ workerId: this.workerId, maxTasks: Math.max(1, Math.min(8, Math.floor(maxTasks))) }),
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
        await this.reportRunStatus(status);
      }
      return { tasks, results: settled };
    } catch (error) {
      if (started) await this.reportRunStatus('failed').catch(() => undefined);
      throw error;
    }
  }

  private async reportRunStatus(status: 'partial' | 'completed' | 'failed'): Promise<void> {
    await this.request('/api/collector/runs/status', {
      method: 'POST',
      body: JSON.stringify({ dispatchKey: this.dispatchKey, runId: this.runId, status }),
    });
  }

  private async runTask(task: LeasedCollectorTask): Promise<TaskExecutionResult> {
    const runId = randomUUID();
    await this.progress(task, runId, 'running');
    const collector = new Collector({
      ...this.collectorOptions,
      store: new InMemoryCollectorStore(),
      onImage: (image) => this.uploadImage(task, image),
    });
    let result: CollectionRunResult;
    try {
      result = await collector.run({ tasks: [task] });
    } catch (error) {
      await this.submitFailure(task, runId, error instanceof Error ? error.message : String(error));
        return { taskId: task.taskId, status: 'failed', runId, error: error instanceof Error ? error.message : String(error) };
    }
    const taskResult = result.results[0];
    if (!taskResult) {
      await this.submitFailure(task, runId, 'Collector returned no task result');
      return { taskId: task.taskId, status: 'failed', runId, error: 'Collector returned no task result' };
    }
    await this.progress(task, runId, taskResult.status, taskResult.resumeState, taskStatistics(taskResult));
    await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/result`, {
      method: 'POST',
      body: JSON.stringify({
        leaseToken: task.leaseToken,
        runId,
        status: taskResult.status,
        articles: taskResult.articles,
        resumeState: taskResult.resumeState,
        statistics: result.statistics,
        error: taskResult.failures[0]?.message,
      }),
    });
    return { taskId: task.taskId, status: taskResult.status, runId, result: taskResult };
  }

  private async submitFailure(task: LeasedCollectorTask, runId: string, message: string): Promise<void> {
    await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/result`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId, status: 'failed', articles: [], error: message }),
    });
  }

  private async progress(task: LeasedCollectorTask, runId: string, progress: string, resumeState?: ResumeState, statistics?: unknown): Promise<void> {
    await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/progress`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, runId, dispatchRunId: this.dispatchKey ? this.runId : undefined,
        progress: progress.slice(0, 200), resumeState, statistics }),
    });
  }

  private async uploadImage(task: LeasedCollectorTask, image: DownloadedImage): Promise<ImageStorageResult> {
    const grantPayload = await this.request(`/api/collector/tasks/${encodeURIComponent(task.taskId)}/image-grants`, {
      method: 'POST',
      body: JSON.stringify({ leaseToken: task.leaseToken, images: [{ sha256: image.sha256, contentType: image.contentType, byteSize: image.byteLength }] }),
    }) as { grants?: Array<{ uploadToken: string; uploadUrl: string; completeUrl: string; objectKey: string }> };
    const grant = grantPayload.grants?.[0];
    if (!grant) throw new ControlPlaneError(502, 'Cloudflare returned no image grant');
    await this.request(grant.uploadUrl, {
      method: 'PUT',
      body: image.bytes as unknown as BodyInit,
      headers: { 'content-type': image.contentType, 'content-length': String(image.byteLength), 'x-image-grant': grant.uploadToken },
    });
    const completed = await this.request(grant.completeUrl, {
      method: 'POST',
      headers: { 'x-image-grant': grant.uploadToken },
    }) as { storageStatus?: string; objectKey?: string };
    if (completed.storageStatus !== 'uploaded' || typeof completed.objectKey !== 'string') {
      throw new ControlPlaneError(502, 'Cloudflare did not confirm the image upload');
    }
    return { storageStatus: 'uploaded', r2ObjectKey: completed.objectKey };
  }

  private resolve(path: string): string {
    return resolveControlPlaneUrl(this.baseUrl, path);
  }

  private async request(path: string, init: RequestInit): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${this.token}`);
    headers.set('accept', 'application/json');
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRequestRetries; attempt += 1) {
      try {
        const response = await this.fetchImpl(this.resolve(path), { ...init, headers });
        const text = await response.text();
        let payload: unknown = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
        if (response.ok) return payload;
        const message = payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
          ? String((payload as { error: string }).error) : `Cloudflare request failed with HTTP ${response.status}`;
        if (response.status < 500 && response.status !== 408 && response.status !== 429) throw new ControlPlaneError(response.status, message);
        lastError = new ControlPlaneError(response.status, message);
      } catch (error) {
        if (error instanceof ControlPlaneError && error.status < 500 && error.status !== 408 && error.status !== 429) throw error;
        lastError = error;
      }
      if (attempt < this.maxRequestRetries) await sleep(25 * 2 ** attempt);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}
