import {
  hashDigestStreamExperiment,
  hashIncrementalExperiment,
} from './image-hash-experiment';

function* fixtureChunks(size: number, chunkSize = 64 * 1024): Generator<Uint8Array> {
  for (let offset = 0; offset < size; offset += chunkSize) {
    const length = Math.min(chunkSize, size - offset);
    const chunk = new Uint8Array(length);
    for (let i = 0; i < length; i++) chunk[i] = ((offset + i) * 31 + (size >>> 8)) & 0xff;
    if (offset === 0 && length >= 4) chunk.set([0xff, 0xd8, 0xff, 0xe0], 0);
    if (offset + length === size && length >= 2) chunk.set([0xff, 0xd9], length - 2);
    yield chunk;
  }
}

async function* asyncChunks(size: number): AsyncGenerator<Uint8Array> {
  yield* fixtureChunks(size);
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const size = Number(url.searchParams.get('size') ?? 78 * 1024);
    if (!Number.isSafeInteger(size) || size < 1 || size > 10 * 1024 * 1024) {
      return Response.json({ ok: false, error: 'size must be between 1 and 10MiB' }, { status: 400 });
    }

    const digestStarted = performance.now();
    const digest = await hashDigestStreamExperiment(asyncChunks(size), size);
    const digestWallMs = performance.now() - digestStarted;

    const incrementalStarted = performance.now();
    const incremental = await hashIncrementalExperiment(asyncChunks(size), size);
    const incrementalWallMs = performance.now() - incrementalStarted;

    return Response.json({
      ok: true,
      size,
      digestStream: { sha256: digest.sha256, wallMs: Number(digestWallMs.toFixed(3)) },
      incremental: { sha256: incremental.sha256, wallMs: Number(incrementalWallMs.toFixed(3)) },
      equal: digest.sha256 === incremental.sha256,
      digestStreamBufferedPayloadBytes: digest.bufferedPayloadBytes,
      digestStreamPeakOwnedBufferBytes: digest.peakOwnedBufferBytes,
    }, { headers: { 'cache-control': 'no-store' } });
  },
};

