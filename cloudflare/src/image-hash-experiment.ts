import { IncrementalSha256, digestToHex } from './incremental-sha256';

export const imageHashHardMaxBytes = 10 * 1024 * 1024;
export const defaultHybridThresholdBytes = 512 * 1024;

export type HashStrategy = 'incremental' | 'webcrypto' | 'webcrypto-stream';

export interface HashResult {
  sha256: string;
  bytes: number;
  strategy: HashStrategy;
  contentLengthKnown: boolean;
  bufferedPayloadBytes: number;
  peakOwnedBufferBytes: number;
  peakAllocatedBytes: number;
}

function validateLength(length: number | undefined, maxBytes: number): void {
  if (length === undefined) return;
  if (!Number.isSafeInteger(length) || length < 0 || length > maxBytes) {
    throw new Error('Image Content-Length is outside the experiment limit');
  }
}

function validateChunk(chunk: Uint8Array): void {
  if (!(chunk instanceof Uint8Array)) throw new Error('Image chunk is not a Uint8Array');
}

/**
 * The baseline path. It never retains the image and only owns SHA state,
 * while the caller owns the currently yielded input chunk.
 */
export async function hashIncrementalExperiment(
  input: AsyncIterable<Uint8Array>,
  advertisedLength?: number,
  maxBytes = imageHashHardMaxBytes,
): Promise<HashResult> {
  validateLength(advertisedLength, maxBytes);
  const hasher = new IncrementalSha256();
  let bytes = 0;
  for await (const chunk of input) {
    validateChunk(chunk);
    bytes += chunk.byteLength;
    if (bytes > maxBytes || (advertisedLength !== undefined && bytes > advertisedLength)) {
      throw new Error('Image bytes exceed the experiment limit');
    }
    hasher.update(chunk);
  }
  if (advertisedLength !== undefined && bytes !== advertisedLength) {
    throw new Error('Image Content-Length does not match the bytes read');
  }
  // state (32) + working block (64) + message schedule (256) + digest (32)
  const stateBytes = 32 + 64 + 64 * 4 + 32;
  return {
    sha256: digestToHex(hasher.digest()),
    bytes,
    strategy: 'incremental',
    contentLengthKnown: advertisedLength !== undefined,
    bufferedPayloadBytes: 0,
    peakOwnedBufferBytes: stateBytes,
    peakAllocatedBytes: stateBytes,
  };
}

interface CollectedBytes {
  bytes: Uint8Array;
  peakAllocatedBytes: number;
}

async function collectForWebCrypto(
  input: AsyncIterable<Uint8Array>,
  advertisedLength: number | undefined,
  maxBytes: number,
): Promise<CollectedBytes> {
  validateLength(advertisedLength, maxBytes);
  if (advertisedLength !== undefined) {
    const target = new Uint8Array(advertisedLength);
    let offset = 0;
    for await (const chunk of input) {
      validateChunk(chunk);
      if (offset + chunk.byteLength > advertisedLength) throw new Error('Image bytes exceed Content-Length');
      target.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (offset !== advertisedLength) throw new Error('Image Content-Length does not match the bytes read');
    return { bytes: target, peakAllocatedBytes: target.byteLength };
  }

  // This branch is intentionally experimental. It demonstrates why an
  // unknown-length Web Crypto path has a larger peak: growth briefly retains
  // both the old and new backing arrays, then creates an exact-size copy.
  let capacity = 64 * 1024;
  let buffer = new Uint8Array(capacity);
  let offset = 0;
  let peakAllocatedBytes = capacity;
  for await (const chunk of input) {
    validateChunk(chunk);
    if (offset + chunk.byteLength > maxBytes) throw new Error('Image bytes exceed the experiment limit');
    while (capacity < offset + chunk.byteLength) {
      const nextCapacity = Math.min(maxBytes, Math.max(offset + chunk.byteLength, capacity * 2));
      const expanded = new Uint8Array(nextCapacity);
      expanded.set(buffer.subarray(0, offset));
      peakAllocatedBytes = Math.max(peakAllocatedBytes, capacity + nextCapacity);
      buffer = expanded;
      capacity = nextCapacity;
    }
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const exact = buffer.byteLength === offset ? buffer : buffer.slice(0, offset);
  peakAllocatedBytes = Math.max(peakAllocatedBytes, buffer.byteLength + exact.byteLength);
  return { bytes: exact, peakAllocatedBytes };
}

/**
 * Experimental whole-buffer Web Crypto path. It is deliberately not used by
 * the collector: subtle.digest() cannot resume from a partial SHA state.
 */
export async function hashWebCryptoExperiment(
  input: AsyncIterable<Uint8Array>,
  advertisedLength?: number,
  maxBytes = imageHashHardMaxBytes,
): Promise<HashResult> {
  const collected = await collectForWebCrypto(input, advertisedLength, maxBytes);
  const digest = await crypto.subtle.digest('SHA-256', collected.bytes.buffer as ArrayBuffer);
  const digestBytes = new Uint8Array(digest);
  return {
    sha256: digestToHex(digestBytes),
    bytes: collected.bytes.byteLength,
    strategy: 'webcrypto',
    contentLengthKnown: advertisedLength !== undefined,
    bufferedPayloadBytes: collected.bytes.byteLength,
    peakOwnedBufferBytes: collected.bytes.byteLength + digestBytes.byteLength,
    peakAllocatedBytes: collected.peakAllocatedBytes + digestBytes.byteLength,
  };
}

/**
 * Cloudflare Workers' streaming Web Crypto extension. This is separate from
 * subtle.digest(): DigestStream consumes a WritableStream and does not retain
 * the complete image. It is not available in the Node test runtime, so the
 * local Workerd worker exercises this function separately.
 */
export async function hashDigestStreamExperiment(
  input: AsyncIterable<Uint8Array>,
  advertisedLength?: number,
  maxBytes = imageHashHardMaxBytes,
): Promise<HashResult> {
  validateLength(advertisedLength, maxBytes);
  const iterator = input[Symbol.asyncIterator]();
  let bytes = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          if (advertisedLength !== undefined && bytes !== advertisedLength) {
            controller.error(new Error('Image Content-Length does not match the bytes read'));
          } else {
            controller.close();
          }
          return;
        }
        validateChunk(next.value);
        bytes += next.value.byteLength;
        if (bytes > maxBytes || (advertisedLength !== undefined && bytes > advertisedLength)) {
          controller.error(new Error('Image bytes exceed the experiment limit'));
          await iterator.return?.();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
  // workers-types declares the constructor globally but older DOM lib
  // versions do not merge it onto Crypto, so keep the feature access explicit.
  const DigestStreamConstructor = (crypto as unknown as { DigestStream: typeof DigestStream }).DigestStream;
  if (typeof DigestStreamConstructor !== 'function') throw new Error('DigestStream is unavailable in this runtime');
  const digestStream = new DigestStreamConstructor('SHA-256');
  await stream.pipeTo(digestStream);
  const digest = new Uint8Array(await digestStream.digest);
  // DigestStream owns its digest result but does not retain the image payload.
  return {
    sha256: digestToHex(digest),
    bytes,
    strategy: 'webcrypto-stream',
    contentLengthKnown: advertisedLength !== undefined,
    bufferedPayloadBytes: 0,
    peakOwnedBufferBytes: digest.byteLength,
    peakAllocatedBytes: digest.byteLength,
  };
}

export function chooseHybridHashStrategy(
  advertisedLength: number | undefined,
  thresholdBytes = defaultHybridThresholdBytes,
  maxBytes = imageHashHardMaxBytes,
): HashStrategy {
  validateLength(advertisedLength, maxBytes);
  if (advertisedLength !== undefined && advertisedLength <= thresholdBytes) return 'webcrypto';
  return 'incremental';
}

export function chooseWorkersHashStrategy(
  digestStreamAvailable: boolean,
  advertisedLength: number | undefined,
  subtleThresholdBytes = defaultHybridThresholdBytes,
  maxBytes = imageHashHardMaxBytes,
): HashStrategy {
  validateLength(advertisedLength, maxBytes);
  if (digestStreamAvailable) return 'webcrypto-stream';
  return chooseHybridHashStrategy(advertisedLength, subtleThresholdBytes, maxBytes);
}

