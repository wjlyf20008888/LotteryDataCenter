import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { withCollectionBudget } from '../src/collection-db';
import { sha256Hex, type Env } from '../src/domain';
import { IncrementalSha256, digestToHex } from '../src/incremental-sha256';
import { storeImage } from '../src/collector';

type Timing = { cpuMs: number; wallMs: number; waitMs: number };
type Measurement = Timing & { d1Calls?: number };

const imageOrigin = 'https://source.invalid';
const capturedImagePath = 'D:/LotteryDataCenter/cloudflare/.wrangler/collector-cpu-review-20261204/image-338.jpg';

function imageFixture(size: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 + seed) & 0xff;
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  bytes.set([0xff, 0xd9], bytes.length - 2);
  return bytes;
}

function split(bytes: Uint8Array, chunkSize = 64 * 1024): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) chunks.push(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  return chunks;
}

function delayedResponse(bytes: Uint8Array, delayMs = 1): Response {
  const chunks = split(bytes);
  let index = 0;
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      controller.enqueue(chunks[index++]);
    },
  }), { headers: { 'content-type': 'image/jpeg', 'content-length': String(bytes.byteLength) } });
}

async function measure<T>(work: () => Promise<T>): Promise<Timing & { value: T }> {
  const cpuBefore = process.cpuUsage();
  const wallBefore = performance.now();
  const value = await work();
  const wallMs = performance.now() - wallBefore;
  const cpu = process.cpuUsage(cpuBefore);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  return { value, cpuMs, wallMs, waitMs: Math.max(0, wallMs - cpuMs) };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function benchmarkMany(work: () => Promise<unknown>, repeats = 3): Promise<Timing> {
  const results: Timing[] = [];
  for (let i = 0; i < repeats; i++) {
    const result = await measure(work);
    results.push(result);
  }
  return {
    cpuMs: median(results.map((result) => result.cpuMs)),
    wallMs: median(results.map((result) => result.wallMs)),
    waitMs: median(results.map((result) => result.waitMs)),
  };
}

async function benchmarkCpuPhase(work: () => Promise<unknown>, loops = 8): Promise<Timing> {
  const result = await measure(async () => {
    for (let i = 0; i < loops; i++) await work();
  });
  return {
    cpuMs: result.cpuMs / loops,
    wallMs: result.wallMs / loops,
    waitMs: result.waitMs / loops,
  };
}

async function readOnlyDownload(bytes: Uint8Array): Promise<number> {
  const response = delayedResponse(bytes, 1);
  const reader = response.body!.getReader();
  let count = 0;
  while (true) {
    const result = await reader.read();
    if (result.done) return count;
    count += result.value.byteLength;
  }
}

async function incrementalHash(bytes: Uint8Array): Promise<string> {
  const hasher = new IncrementalSha256();
  for (const chunk of split(bytes)) hasher.update(chunk);
  return digestToHex(hasher.digest());
}

async function webCryptoHash(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes.slice().buffer);
}

describe('local image phase performance baseline', () => {
  let local: PlatformProxy<Env>;
  let env: Env;

  beforeAll(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    env = {
      ...local.env,
      SOURCE_BASE_URL: imageOrigin,
      SOURCE_KEY: 'performance-fixture',
      IMAGE_ALLOWED_HOSTS: 'source.invalid',
      IMAGE_MAX_BYTES: String(10 * 1024 * 1024),
      IMAGE_CONNECT_TIMEOUT_MS: '5000',
      IMAGE_TOTAL_TIMEOUT_MS: '30000',
      IMAGE_READ_IDLE_TIMEOUT_MS: '5000',
      IMAGE_MAX_REDIRECTS: '3',
    };
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }, 30_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await local?.dispose();
  });

  it('reports phase CPU, wall-clock and non-CPU wait baselines', async () => {
    const captured = new Uint8Array(await readFile(capturedImagePath));
    const sizes: Array<[string, Uint8Array]> = [
      ['78KB-real-capture', captured],
      ['256KB', imageFixture(256 * 1024, 11)],
      ['1MiB', imageFixture(1024 * 1024, 23)],
      ['2MiB', imageFixture(2 * 1024 * 1024, 47)],
    ];
    const report: Record<string, unknown> = {};
    for (const [label, bytes] of sizes) {
      const incremental = await benchmarkCpuPhase(() => incrementalHash(bytes));
      const webCrypto = await benchmarkCpuPhase(() => webCryptoHash(bytes));
      const download = await benchmarkMany(async () => readOnlyDownload(bytes));
      const r2 = await benchmarkMany(async () => {
        const key = `tmp/perf/${label}/${crypto.randomUUID()}`;
        const multipart = await env.IMAGES_BUCKET.createMultipartUpload(key, { httpMetadata: { contentType: 'image/jpeg' } });
        const part = await multipart.uploadPart(1, bytes);
        await multipart.complete([part]);
        await env.IMAGES_BUCKET.delete(key);
      });
      const d1 = await benchmarkMany(async () => {
        const suffix = crypto.randomUUID();
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(`INSERT INTO images(sha256,object_key,content_type,byte_size,source_url,created_at)
            VALUES(?,?,?,?,?,?) ON CONFLICT(sha256) DO UPDATE SET byte_size=excluded.byte_size`)
            .bind(`perf-${label}-${suffix}`, `images/perf/${suffix}`, 'image/jpeg', bytes.byteLength, imageOrigin, now),
          env.DB.prepare(`INSERT INTO image_uploads(sha256,temp_key,object_key,content_type,byte_size,source_url,status,created_at,updated_at)
            VALUES(?,?,?,?,?,?,'committed',?,?)`)
            .bind(`ledger-${label}-${suffix}`, null, `images/perf/${suffix}`, 'image/jpeg', bytes.byteLength, imageOrigin, now, now),
        ]);
      });
      const d1Calls: number[] = [];
      const info = console.info as unknown as { mock: { calls: unknown[][] } };
      const beforeCalls = info.mock.calls.length;
      const fetchMock = vi.fn(async () => delayedResponse(bytes, 0));
      vi.stubGlobal('fetch', fetchMock);
      const full = await measure(async () => withCollectionBudget(env, 'queue', (counted) => storeImage(counted, `${imageOrigin}/full-${label}-${crypto.randomUUID()}.jpg`)));
      for (const args of info.mock.calls.slice(beforeCalls)) {
        if (args[0] === 'collection.d1') d1Calls.push((args[1] as { queries: number }).queries);
      }
      vi.unstubAllGlobals();
      report[label] = {
        bytes: bytes.byteLength,
        incrementalSha256: incremental,
        webCryptoSha256: webCrypto,
        download,
        incrementalSha256Cpu: incremental.cpuMs,
        webCryptoCpu: webCrypto.cpuMs,
        r2MultipartUpload: r2,
        d1BatchWrite: d1,
        fullImageStore: { cpuMs: full.cpuMs, wallMs: full.wallMs, waitMs: full.waitMs, d1Calls: d1Calls.at(-1) ?? null },
      };
    }
    console.error('IMAGE_PHASE_PERF', JSON.stringify(report, null, 2));
  }, 30_000);
});
