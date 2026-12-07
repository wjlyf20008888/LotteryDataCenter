import { readFile, readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { cleanupOrphanImageObjects } from '../src/lifecycle';
import { withCollectionBudget } from '../src/collection-db';
import { sha256Hex, type Env } from '../src/domain';
import { IncrementalSha256, digestToHex } from '../src/incremental-sha256';
import { storeImage } from '../src/collector';

const origin = 'https://source.invalid';
const maxBytes = 10 * 1024 * 1024;

function imageBytes(type: 'jpeg' | 'png' | 'webp', size = 1024): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 17) & 0xff;
  if (type === 'jpeg') {
    bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
    bytes.set([0xff, 0xd9], bytes.length - 2);
  } else if (type === 'png') {
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  } else {
    bytes.set([0x52, 0x49, 0x46, 0x46], 0);
    bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  }
  return bytes;
}

function chunked(bytes: Uint8Array, chunkSize = 64 * 1024): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) chunks.push(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  return chunks;
}

function streamResponse(chunks: Uint8Array[], headers: Record<string, string>, failure?: Error): Response {
  let index = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
        return;
      }
      if (failure) controller.error(failure);
      else controller.close();
    },
  }), { headers });
}

describe('bounded image download, hash dedupe and R2 recovery', () => {
  let local: PlatformProxy<Env>;
  let env: Env;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    local = await getPlatformProxy<Env>({ configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false });
    const migrations = new URL('../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(file, migrations), 'utf8');
      await local.env.DB.batch(unstable_splitSqlQuery(sql).map((statement) => local.env.DB.prepare(statement)));
    }
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    env = {
      ...local.env,
      SOURCE_BASE_URL: origin,
      SOURCE_KEY: 'fixture',
      IMAGE_ALLOWED_HOSTS: 'source.invalid',
      IMAGE_MAX_BYTES: String(maxBytes),
      IMAGE_CONNECT_TIMEOUT_MS: '500',
      IMAGE_TOTAL_TIMEOUT_MS: '2000',
      IMAGE_READ_IDLE_TIMEOUT_MS: '100',
      IMAGE_MAX_REDIRECTS: '3',
    };
  }, 30_000);

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await local?.dispose();
  });

  function respond(bytes: Uint8Array, contentType: string, contentLength?: string): Response {
    return streamResponse(chunked(bytes), {
      'content-type': contentType,
      ...(contentLength === undefined ? {} : { 'content-length': contentLength }),
    });
  }

  async function imageCount(): Promise<number> {
    return (await env.DB.prepare('SELECT COUNT(*) AS count FROM images WHERE is_deleted=0').first<number>('count')) ?? 0;
  }

  it('hashes incrementally and accepts JPEG, PNG, WebP, including missing Content-Length', async () => {
    const vectors = [
      ['jpeg', 'image/jpeg'] as const,
      ['png', 'image/png'] as const,
      ['webp', 'image/webp'] as const,
    ];
    for (const [type, contentType] of vectors) {
      const bytes = imageBytes(type);
      fetchMock.mockResolvedValueOnce(respond(bytes, contentType));
      const stored = await storeImage(env, `${origin}/${type}.img`);
      expect(stored.bytes).toBe(bytes.byteLength);
      expect(stored.sha256).toBe(await sha256Hex(bytes.slice().buffer));
      expect(stored.peakBufferedBytes).toBeLessThanOrEqual(5 * 1024 * 1024);
    }
    expect(await imageCount()).toBe(3);

    const incremental = new IncrementalSha256();
    const vector = imageBytes('png', 1_000_003);
    for (const chunk of chunked(vector, 97)) incremental.update(chunk);
    expect(digestToHex(incremental.digest())).toBe(await sha256Hex(vector.slice().buffer));
  });

  it('deduplicates identical bytes from different URLs and concurrent tasks', async () => {
    const bytes = imageBytes('png', 120_000);
    fetchMock.mockImplementation(async (url: string) => respond(bytes, 'image/png', String(bytes.byteLength)));
    const first = await storeImage(env, `${origin}/one.png`);
    const second = await storeImage(env, `${origin}/two.png`);
    expect(second.imageId).toBe(first.imageId);
    expect(second.objectKey).toBe(first.objectKey);
    expect(await imageCount()).toBe(1);

    const fresh = imageBytes('webp', 180_000);
    fetchMock.mockImplementation(async () => respond(fresh, 'image/webp', String(fresh.byteLength)));
    const concurrent = await Promise.all([
      storeImage(env, `${origin}/concurrent-a.webp`),
      storeImage(env, `${origin}/concurrent-b.webp`),
    ]);
    expect(concurrent[0].sha256).toBe(concurrent[1].sha256);
    expect(concurrent[0].imageId).toBe(concurrent[1].imageId);
    expect(await imageCount()).toBe(2);
    expect((await env.IMAGES_BUCKET.list({ prefix: 'images/' })).objects).toHaveLength(2);
  });

  it('keeps a new image store operation at three D1 binding calls (four including the task stage lookup)', async () => {
    const bytes = imageBytes('png', 32_000);
    fetchMock.mockResolvedValueOnce(respond(bytes, 'image/png', String(bytes.byteLength)));
    const metrics = vi.spyOn(console, 'info');
    await withCollectionBudget(env, 'queue', (counted) => storeImage(counted, `${origin}/budget.png`));
    expect(metrics).toHaveBeenCalledWith('collection.d1', { kind: 'queue', queries: 3, limit: 16 });
    metrics.mockRestore();
  });

  it('rejects oversized, malformed, inaccurate and unsafe downloads before publication', async () => {
    const small = imageBytes('jpeg', 100);
    fetchMock.mockResolvedValueOnce(respond(small, 'image/jpeg', String(maxBytes + 1)));
    await expect(storeImage(env, `${origin}/too-large.jpg`)).rejects.toThrow('Content-Length');

    fetchMock.mockResolvedValueOnce(respond(small, 'image/jpeg', String(small.byteLength - 1)));
    await expect(storeImage(env, `${origin}/short.jpg`)).rejects.toThrow('Content-Length');

    fetchMock.mockResolvedValueOnce(respond(small, 'image/jpeg', String(small.byteLength + 1)));
    await expect(storeImage(env, `${origin}/long.jpg`)).rejects.toThrow('Content-Length');

    fetchMock.mockResolvedValueOnce(respond(small, 'image/jpeg', 'not-a-number'));
    await expect(storeImage(env, `${origin}/invalid-length.jpg`)).rejects.toThrow('Content-Length is invalid');

    fetchMock.mockResolvedValueOnce(respond(new Uint8Array(maxBytes + 1), 'image/jpeg'));
    await expect(storeImage(env, `${origin}/oversize-body.jpg`)).rejects.toThrow('configured limit');

    fetchMock.mockResolvedValueOnce(respond(small, 'text/html', String(small.byteLength)));
    await expect(storeImage(env, `${origin}/not-image.html`)).rejects.toThrow('Unsupported image content type');

    fetchMock.mockResolvedValueOnce(respond(new Uint8Array(small.byteLength), 'image/png', String(small.byteLength)));
    await expect(storeImage(env, `${origin}/bad-signature.png`)).rejects.toThrow('do not match');

    await expect(storeImage(env, 'http://source.invalid/image.jpg')).rejects.toThrow('HTTPS');
    await expect(storeImage(env, 'https://127.0.0.1/image.jpg')).rejects.toThrow('not allowlisted');
    await expect(storeImage(env, 'https://evil.invalid/image.jpg')).rejects.toThrow('not allowlisted');
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(await imageCount()).toBe(0);
  });

  it('revalidates every redirect and recovers a mid-stream disconnect and timeout', async () => {
    const bytes = imageBytes('png', 1000);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://evil.invalid/image.png' } }));
    await expect(storeImage(env, `${origin}/redirect.png`)).rejects.toThrow('not allowlisted');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(streamResponse([bytes.subarray(0, 100)], { 'content-type': 'image/png' }, new Error('connection reset')));
    await expect(storeImage(env, `${origin}/reset.png`)).rejects.toThrow('connection reset');

    const hanging = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) });
    fetchMock.mockResolvedValueOnce(new Response(hanging, { headers: { 'content-type': 'image/png' } }));
    await expect(storeImage(env, `${origin}/hang.png`)).rejects.toThrow('stalled');
    expect(await imageCount()).toBe(0);
    expect((await env.IMAGES_BUCKET.list({ prefix: 'tmp/images/' })).objects).toHaveLength(0);
  });

  it('keeps a failed R2 upload unpublished and handles R2-success/D1-failure recovery', async () => {
    const bytes = imageBytes('jpeg', 200_000);
    fetchMock.mockResolvedValueOnce(respond(bytes, 'image/jpeg', String(bytes.byteLength)));
    const brokenBucket = new Proxy(env.IMAGES_BUCKET as unknown as object, {
      get(target, property, receiver) {
        if (property === 'createMultipartUpload') return async () => { throw new Error('R2 upload failed'); };
        return Reflect.get(target, property, receiver);
      },
    }) as unknown as R2Bucket;
    await expect(storeImage({ ...env, IMAGES_BUCKET: brokenBucket }, `${origin}/r2-fail.jpg`)).rejects.toThrow('R2 upload failed');
    expect(await imageCount()).toBe(0);

    await env.DB.prepare(`CREATE TRIGGER reject_image_commit BEFORE INSERT ON images
      BEGIN SELECT RAISE(ABORT,'test image D1 commit failure'); END`).run();
    fetchMock.mockResolvedValueOnce(respond(bytes, 'image/jpeg', String(bytes.byteLength)));
    await expect(storeImage(env, `${origin}/d1-fail.jpg`)).rejects.toThrow('test image D1 commit failure');
    expect(await imageCount()).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM image_uploads WHERE status='staged'").first<number>('count')).toBe(1);
    expect((await env.IMAGES_BUCKET.list({ prefix: 'images/' })).objects).toHaveLength(1);
    expect((await env.IMAGES_BUCKET.list({ prefix: 'tmp/images/' })).objects.length).toBeGreaterThan(0);

    await env.DB.prepare('DROP TRIGGER reject_image_commit').run();
    fetchMock.mockResolvedValueOnce(respond(bytes, 'image/jpeg', String(bytes.byteLength)));
    const recovered = await storeImage(env, `${origin}/d1-fail.jpg`);
    expect(recovered.bytes).toBe(bytes.byteLength);
    expect(await imageCount()).toBe(1);
    expect(await env.DB.prepare("SELECT status FROM image_uploads WHERE sha256=?").bind(recovered.sha256).first<string>('status')).toBe('committed');
    const cleanup = await cleanupOrphanImageObjects(env, new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString());
    expect(cleanup.temporary).toBeGreaterThanOrEqual(1);
    expect((await env.IMAGES_BUCKET.list({ prefix: 'tmp/images/' })).objects).toHaveLength(0);
    expect((await env.IMAGES_BUCKET.list({ prefix: 'images/' })).objects).toHaveLength(1);
  });

  it('does not delete a shared formal image and reports bounded CPU/buffer measurements', async () => {
    const sizes = [64 * 1024, 1024 * 1024, 8 * 1024 * 1024];
    const measurements: Array<Record<string, number>> = [];
    for (const [index, size] of sizes.entries()) {
      const bytes = imageBytes(index === 0 ? 'png' : 'webp', size);
      fetchMock.mockResolvedValueOnce(respond(bytes, index === 0 ? 'image/png' : 'image/webp', String(bytes.byteLength)));
      const cpuBefore = process.cpuUsage();
      const wallBefore = performance.now();
      const result = await storeImage(env, `${origin}/measure-${size}.img`);
      const cpuAfter = process.cpuUsage(cpuBefore);
      measurements.push({
        size,
        cpuMs: (cpuAfter.user + cpuAfter.system) / 1000,
        wallMs: performance.now() - wallBefore,
        peakChunkBytes: result.peakChunkBytes,
        peakBufferedBytes: result.peakBufferedBytes,
      });
      expect(result.peakBufferedBytes).toBeLessThanOrEqual(5 * 1024 * 1024);
    }
    console.warn('image-benchmark', measurements);

    const shared = await env.DB.prepare('SELECT id,object_key AS objectKey FROM images ORDER BY id LIMIT 1').first<{ id: number; objectKey: string }>();
    const source = await env.DB.prepare("INSERT INTO sources(source_key,name,base_url,license_status,created_at,updated_at) VALUES('shared','Shared',?,'approved',datetime('now'),datetime('now')) RETURNING id")
      .bind(origin).first<number>('id');
    for (const article of ['shared-a', 'shared-b']) {
      const row = await env.DB.prepare(`INSERT INTO articles(source_id,source_article_id,title,source_url,collected_at,updated_at,content_hash)
        VALUES(?,?,?, ?,datetime('now'),datetime('now'),?) RETURNING id`)
        .bind(source, article, article, origin, article).first<number>('id');
      await env.DB.prepare('INSERT INTO article_images(article_id,image_id) VALUES(?,?)').bind(row, shared?.id).run();
    }
    const cleanup = await cleanupOrphanImageObjects(env, new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString());
    expect(cleanup.formal).toBe(0);
    expect(await env.IMAGES_BUCKET.head(shared!.objectKey)).not.toBeNull();
  });
});
