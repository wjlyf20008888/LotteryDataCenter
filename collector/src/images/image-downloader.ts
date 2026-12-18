import { createHash } from 'node:crypto';
import { BodyTooLargeError, HttpClient, HttpStatusError, readResponseBytes } from '../http/client.js';

export interface DownloadedImage {
  sourceUrl: string;
  finalUrl: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  bytes: Buffer;
}

export interface ImageDownloaderOptions {
  maxBytes?: number;
}

export class ImageDownloadError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'ImageDownloadError';
    this.retryable = retryable;
  }
}

function sniffImageContentType(bytes: Buffer): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

/**
 * The source site serves images as application/octet-stream and decodes them
 * in its public blob loader.  The loader uses the first eight bytes as a
 * repeating XOR key, then removes that key prefix before creating the Blob.
 * Keep this as a bounded byte transform; never execute source-site script.
 */
function decodeSourceSiteImage(bytes: Buffer): { bytes: Buffer; contentType: string } | undefined {
  if (bytes.length <= 8) return undefined;

  const key = bytes.subarray(0, 8);
  const decoded = Buffer.allocUnsafe(bytes.length - 8);
  for (let index = 8; index < bytes.length; index += 1) {
    decoded[index - 8] = bytes[index] ^ key[(index - 8) % key.length];
  }
  const contentType = sniffImageContentType(decoded);
  return contentType ? { bytes: decoded, contentType } : undefined;
}

export class ImageDownloader {
  private readonly maxBytes: number;

  constructor(private readonly http: HttpClient, options: ImageDownloaderOptions = {}) {
    this.maxBytes = Math.max(1, Math.min(10 * 1024 * 1024, Math.floor(options.maxBytes ?? 10 * 1024 * 1024)));
  }

  async download(sourceUrl: string, options: { signal?: AbortSignal; maxRetries?: number; retryBaseDelayMs?: number; shouldContinue?: () => boolean; onRetry?: () => void } = {}): Promise<DownloadedImage> {
    let managed;
    try {
      managed = await this.http.requestWithRetry(sourceUrl, options);
    } catch (error) {
      if (error instanceof HttpStatusError) {
        throw new ImageDownloadError(error.message, error.status >= 500 || error.status === 429);
      }
      if (error instanceof BodyTooLargeError) {
        throw new ImageDownloadError(error.message, false);
      }
      throw new ImageDownloadError(error instanceof Error ? error.message : String(error), true);
    }

    try {
      const { response } = managed;
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new ImageDownloadError(`HTTP ${response.status} for image ${sourceUrl}`, response.status >= 500 || response.status === 429);
      }
      const declaredContentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
      const declaredLength = response.headers.get('content-length');
      if (declaredLength !== null) {
        const parsedLength = Number(declaredLength);
        if (!Number.isInteger(parsedLength) || parsedLength < 0) {
          await response.body?.cancel().catch(() => undefined);
          throw new ImageDownloadError(`Invalid Content-Length for image: ${declaredLength}`);
        }
        if (parsedLength > this.maxBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new ImageDownloadError(`Image Content-Length exceeds ${this.maxBytes} bytes`);
        }
      }

      const bytes = await readResponseBytes(response, this.maxBytes, sourceUrl);
      const sniffedContentType = sniffImageContentType(bytes);
      const decodedSourceImage = sniffedContentType === undefined && declaredContentType === 'application/octet-stream'
        ? decodeSourceSiteImage(bytes)
        : undefined;
      const imageBytes = decodedSourceImage?.bytes ?? bytes;
      const declaredImageContentType = /^image\/(?:jpeg|png|gif|webp)$/u.test(declaredContentType) ? declaredContentType : undefined;
      const contentType = sniffedContentType ?? decodedSourceImage?.contentType ?? declaredImageContentType;
      if (!contentType) {
        throw new ImageDownloadError(`Image response is not a supported image: ${declaredContentType || '(missing)'}`);
      }
      const sha256 = createHash('sha256').update(imageBytes).digest('hex');
      return {
        sourceUrl,
        finalUrl: managed.finalUrl,
        contentType,
        byteLength: imageBytes.byteLength,
        sha256,
        bytes: imageBytes,
      };
    } catch (error) {
      if (error instanceof ImageDownloadError) {
        throw error;
      }
      if (error instanceof BodyTooLargeError) {
        throw new ImageDownloadError(error.message, false);
      }
      throw new ImageDownloadError(error instanceof Error ? error.message : String(error), false);
    } finally {
      managed.release();
    }
  }
}
