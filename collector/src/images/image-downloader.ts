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
      const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
      if (!contentType.startsWith('image/')) {
        await response.body?.cancel().catch(() => undefined);
        throw new ImageDownloadError(`Image response has invalid Content-Type: ${contentType || '(missing)'}`);
      }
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
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {
        sourceUrl,
        finalUrl: managed.finalUrl,
        contentType,
        byteLength: bytes.byteLength,
        sha256,
        bytes,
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
