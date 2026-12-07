import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { readFile, readdir } from 'node:fs/promises';
import type { Env } from '../src/domain';
import { storeImage } from '../src/collector';
import { withCollectionBudget } from '../src/collection-db';
import {
  chooseHybridHashStrategy,
  chooseWorkersHashStrategy,
  hashIncrementalExperiment,
  hashWebCryptoExperiment,
  type HashResult,
} from '../src/image-hash-experiment';

type Timing = { cpuMs: number; wallMs: number; waitMs: number };
type TimedResult = Timing & { result: HashResult; arrayBufferDeltaBytes: number; loops: number };

function fixture(size: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed) & 0xff;
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  bytes.set([0xff, 0xd9], bytes.length - 2);
  return bytes;
}

async function* chunks(bytes: Uint8Array, chunkSize = 64 * 1024): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    yield bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
  }
}

function memoryArrayBuffers(): number {
  return process.memoryUsage().arrayBuffers;
}

async function timedMany(work: () => Promise<HashResult>, loops: number): Promise<TimedResult> {
  const beforeBuffers = memoryArrayBuffers();
  const cpuBefore = process.cpuUsage();
  const wallBefore = performance.now();
  let result: HashResult | undefined;
  for (let i = 0; i < loops; i++) result = await work();
  const wallMs = (performance.now() - wallBefore) / loops;
  const cpu = process.cpuUsage(cpuBefore);
  const cpuMs = (cpu.user + cpu.system) / 1000 / loops;
  return {
    result: result!,
    cpuMs,
    wallMs,
    waitMs: Math.max(0, wallMs - cpuMs),
    arrayBufferDeltaBytes: memoryArrayBuffers() - beforeBuffers,
    loops,
  };
}

function summarize(value: TimedResult): Record<string, unknown> {
  return {
    cpuMs: Number(value.cpuMs.toFixed(3)),
    wallMs: Number(value.wallMs.toFixed(3)),
    waitMs: Number(value.waitMs.toFixed(3)),
    loops: value.loops,
    arrayBufferDeltaBytes: value.arrayBufferDeltaBytes,
    bytes: value.result.bytes,
    sha256: value.result.sha256,
    bufferedPayloadBytes: value.result.bufferedPayloadBytes,
    peakOwnedBufferBytes: value.result.peakOwnedBufferBytes,
    peakAllocatedBytes: value.result.peakAllocatedBytes,
  };
}

function imageResponse(bytes: Uint8Array): Response {
  return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, {
    headers: { 'content-type': 'image/jpeg', 'content-length': String(bytes.byteLength) },
  });
}

function countedBucket(bucket: R2Bucket): { bucket: R2Bucket; counts: Record<string, number> } {
  const counts: Record<string, number> = {};
  const count = (name: string): void => { counts[name] = (counts[name] ?? 0) + 1; };
  const uploadProxy = (upload: R2MultipartUpload): R2MultipartUpload => new Proxy(upload, {
    get(target, property, receiver) {
      if (property === 'uploadPart' || property === 'complete' || property === 'abort') {
        return async (...args: unknown[]) => {
          count(String(property));
          const method = Reflect.get(target, property, target) as (...methodArgs: unknown[]) => unknown;
          return method.apply(target, args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const proxy = new Proxy(bucket, {
    get(target, property, receiver) {
      const name = String(property);
      if (['createMultipartUpload', 'head', 'get', 'put', 'delete'].includes(name)) {
        return async (...args: unknown[]) => {
          count(name);
          const method = Reflect.get(target, property, target) as (...methodArgs: unknown[]) => unknown;
          const result = await method.apply(target, args);
          return name === 'createMultipartUpload' ? uploadProxy(result as R2MultipartUpload) : result;
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  return { bucket: proxy, counts };
}

describe('round four image hash prototypes', () => {
  let local: PlatformProxy<Env>;

  beforeAll(async () => {
    // Keep a real local workerd-backed D1/R2 proxy in this experiment. The
    // hash microbenchmarks do not use remote bindings or real source URLs.
    local = await getPlatformProxy<Env>({
      configPath: 'wrangler.collector-local.toml',
      persist: false,
      remoteBindings: false,
    });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    await local.env.IMAGES_BUCKET.head('round-four-local-probe');
  }, 30_000);

  afterAll(async () => {
    await local?.dispose();
  });

  it('keeps Web Crypto and incremental SHA-256 byte-for-byte identical across sizes and length modes', async () => {
    const sizes: Array<[string, number]> = [
      ['78KiB', 78 * 1024],
      ['256KiB', 256 * 1024],
      ['512KiB', 512 * 1024],
      ['1MiB', 1024 * 1024],
      ['2MiB', 2 * 1024 * 1024],
      ['5MiB', 5 * 1024 * 1024],
      ['10MiB', 10 * 1024 * 1024],
    ];
    const report: Record<string, unknown> = {};
    for (const [label, size] of sizes) {
      const bytes = fixture(size, size >>> 8);
      const loops = size <= 512 * 1024 ? 16 : size <= 1024 * 1024 ? 8 : size <= 2 * 1024 * 1024 ? 4 : 2;
      const incrementalKnown = await timedMany(() => hashIncrementalExperiment(chunks(bytes), bytes.byteLength), loops);
      const incrementalUnknown = await timedMany(() => hashIncrementalExperiment(chunks(bytes)), loops);
      const webCryptoKnown = await timedMany(() => hashWebCryptoExperiment(chunks(bytes), bytes.byteLength), loops);
      const webCryptoUnknown = await timedMany(() => hashWebCryptoExperiment(chunks(bytes)), loops);

      expect(incrementalUnknown.result.sha256).toBe(incrementalKnown.result.sha256);
      expect(webCryptoKnown.result.sha256).toBe(incrementalKnown.result.sha256);
      expect(webCryptoUnknown.result.sha256).toBe(incrementalKnown.result.sha256);
      expect(incrementalKnown.result.bytes).toBe(size);
      expect(webCryptoKnown.result.bytes).toBe(size);
      expect(webCryptoUnknown.result.bytes).toBe(size);

      report[label] = {
        bytes: size,
        loops,
        incrementalKnown: summarize(incrementalKnown),
        incrementalUnknown: summarize(incrementalUnknown),
        webCryptoKnown: summarize(webCryptoKnown),
        webCryptoUnknown: summarize(webCryptoUnknown),
        hybridAt512KiB: chooseHybridHashStrategy(size, 512 * 1024),
        hybridUnknownLength: chooseHybridHashStrategy(undefined, 512 * 1024),
      };
    }
    console.error('ROUND4_HASH_PERF', JSON.stringify(report, null, 2));
  }, 30_000);

  it('rejects mismatched lengths and never selects whole-buffer Web Crypto for unknown length', () => {
    expect(chooseHybridHashStrategy(undefined)).toBe('incremental');
    expect(chooseHybridHashStrategy(512 * 1024)).toBe('webcrypto');
    expect(chooseHybridHashStrategy(512 * 1024 + 1)).toBe('incremental');
    expect(() => chooseHybridHashStrategy(10 * 1024 * 1024 + 1)).toThrow();
    expect(chooseWorkersHashStrategy(true, undefined)).toBe('webcrypto-stream');
    expect(chooseWorkersHashStrategy(true, 10 * 1024 * 1024)).toBe('webcrypto-stream');
    expect(chooseWorkersHashStrategy(false, undefined)).toBe('incremental');
  });

  it('profiles the existing local R2 path without changing collector behavior', async () => {
    const baseEnv: Env = {
      ...local.env,
      SOURCE_BASE_URL: 'https://source.invalid',
      SOURCE_KEY: 'round-four-r2-profile',
      IMAGE_ALLOWED_HOSTS: 'source.invalid',
      IMAGE_MAX_BYTES: String(10 * 1024 * 1024),
      IMAGE_CONNECT_TIMEOUT_MS: '5000',
      IMAGE_TOTAL_TIMEOUT_MS: '30000',
      IMAGE_READ_IDLE_TIMEOUT_MS: '5000',
      IMAGE_MAX_REDIRECTS: '3',
    };
    const originalFetch = globalThis.fetch;
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const report: Record<string, unknown> = {};
    try {
      for (const [label, size] of [['2MiB', 2 * 1024 * 1024], ['5MiB', 5 * 1024 * 1024], ['10MiB', 10 * 1024 * 1024]] as const) {
        const bytes = fixture(size, size >>> 9);
        const counted = countedBucket(baseEnv.IMAGES_BUCKET);
        vi.stubGlobal('fetch', vi.fn(async () => imageResponse(bytes)));
        const cpuBefore = process.cpuUsage();
        const wallBefore = performance.now();
        const stored = await withCollectionBudget(
          { ...baseEnv, IMAGES_BUCKET: counted.bucket },
          'queue',
          (countedEnv) => storeImage(countedEnv, `https://source.invalid/round4-${label}.jpg`),
        );
        const cpu = process.cpuUsage(cpuBefore);
        const d1Calls = info.mock.calls
          .slice()
          .reverse()
          .find((args) => args[0] === 'collection.d1')?.[1] as { queries?: number } | undefined;
        report[label] = {
          bytes: size,
          cpuMs: Number(((cpu.user + cpu.system) / 1000).toFixed(3)),
          wallMs: Number((performance.now() - wallBefore).toFixed(3)),
          d1Calls: d1Calls?.queries ?? null,
          peakBufferedBytes: stored.peakBufferedBytes,
          r2Calls: counted.counts,
        };
        vi.unstubAllGlobals();
      }
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllGlobals();
      info.mockRestore();
    }
    console.error('ROUND4_R2_PATH_PERF', JSON.stringify(report, null, 2));
  }, 30_000);
});

