import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import worker from '../src/index';
import { createColumn, createSource } from '../src/collection-config';
import { createSinglePreviewFixtureTask, FIXTURE_LIST_URL } from '../src/fixture-task-seed';
import type { Env } from '../src/domain';
import { FixtureCollectorClient } from '../../github-collector/collector/src/fixture-client.js';
import { createFixtureFetch, loadFixture } from '../../github-collector/collector/src/fixture-catalog.js';

const fixtureToken = 'local-fixture-integration-token';
const previewOrigin = 'https://lottery-data-center-preview.liming12345688.workers.dev';
const fixtureRoot = fileURLToPath(new URL('../../github-collector/collector/fixtures', import.meta.url));

class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expectedLength: number) {
    let bytes = 0;
    super({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > expectedLength) throw new Error('fixed length exceeded');
        controller.enqueue(chunk);
      },
      flush() {
        if (bytes !== expectedLength) throw new Error(`fixed length mismatch: ${bytes}/${expectedLength}`);
      },
    });
  }
}

describe('offline Cloudflare and Fixture Collector integration', () => {
  let local: PlatformProxy<Env>;
  let env: Env;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrationDir = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrationDir)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrationDir), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = {
      ...local.env,
      WORKER_ENVIRONMENT: 'preview',
      FIXTURE_API_ENABLED: 'true',
      COLLECTOR_FIXTURE_TOKEN: fixtureToken,
      SCHEDULED_JOBS_ENABLED: 'false',
      DYNAMIC_SCHEDULER_ENABLED: 'false',
      GITHUB_ACTIONS_DISPATCH_ENABLED: 'false',
    };
    const sourceId = await createSource(env, { sourceKey: 'fixture-preview', name: 'Preview Fixture', baseUrl: 'https://fixture.invalid', homepageUrl: 'https://fixture.invalid' });
    await createColumn(env, sourceId, {
      columnKey: 'sample-page-v1', name: 'sample-page-v1', listUrl: FIXTURE_LIST_URL,
      parsingRules: { articleLinkSelector: 'a.article', titleSelector: 'h1', bodySelector: '.body', dateSelector: '.date', imageSelector: '.article-image', imageAttribute: 'src', maxPages: 1 },
    });
    await createSinglePreviewFixtureTask(env, '2026-12-06T00:00:00.000Z');
  }, 30_000);

  afterEach(async () => { await local?.dispose(); });

  it('completes the real fixture client and Worker image/article chain offline', async () => {
    const fixture = await loadFixture('sample-page-v1', fixtureRoot);
    const fixtureRequests: string[] = [];
    const controlRequests: string[] = [];
    const fixtureFetch = createFixtureFetch(fixture, fixtureRequests);
    const controlFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === 'https://fixture.invalid') return fixtureFetch(url, init);
      controlRequests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      return worker.fetch(new Request(url.href, init), env);
    };
    const client = new FixtureCollectorClient({
      baseUrl: previewOrigin,
      token: fixtureToken,
      workerId: 'offline-fixture-integration',
      fetchImpl: controlFetch,
      fixtureRoot,
      maxRequestRetries: 0,
    });

    const baseBucket = env.IMAGES_BUCKET;
    env = {
      ...env,
      IMAGES_BUCKET: new Proxy(baseBucket, {
        get(target, property, receiver) {
          if (property === 'put') {
            return async (key: string, value: unknown, options?: R2PutOptions) => {
              const body = value instanceof ReadableStream ? await new Response(value).arrayBuffer() : value;
              return target.put(key, body as ArrayBuffer | ArrayBufferView | string | ReadableStream, options);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as unknown as R2Bucket,
    };

    vi.stubGlobal('FixedLengthStream', TestFixedLengthStream);
    try {
      const batch = await client.runBatch(1);
      expect(batch.status).toBe('completed');
      expect(batch.tasks).toHaveLength(1);
      expect(batch.results).toHaveLength(1);
      expect(batch.results[0].runId).toBeTruthy();
      expect(batch.results[0].status).toBe('completed');
      expect(fixtureRequests.every((url) => url.startsWith('https://fixture.invalid/'))).toBe(true);
      expect(controlRequests.some((request) => request.includes('/image-grants'))).toBe(true);
      expect(controlRequests.some((request) => request.startsWith('PUT /api/collector/fixture/images/'))).toBe(true);
      expect(controlRequests.some((request) => request.startsWith('POST /api/collector/fixture/images/') && request.endsWith('/complete'))).toBe(true);
      expect(controlRequests.some((request) => request.endsWith('/result'))).toBe(true);
      expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM articles WHERE source_id=1").first<number>('count')).toBe(1);
      expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM images').first<number>('count')).toBe(1);
      expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM article_images').first<number>('count')).toBe(1);
      expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM image_upload_grants WHERE status='uploaded'").first<number>('count')).toBe(1);
      expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_ingest_ledger WHERE status=\'committed\'').first<number>('count')).toBe(1);
      expect(await env.DB.prepare('SELECT COUNT(*) AS count FROM collector_runs WHERE task_id=1').first<number>('count')).toBe(1);
      expect(await env.DB.prepare("SELECT status,progress FROM collection_tasks WHERE id=1").first<{ status: string; progress: string }>()).toEqual({ status: 'succeeded', progress: 'result_committed' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
