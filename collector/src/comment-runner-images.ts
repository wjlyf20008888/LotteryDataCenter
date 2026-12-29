import { createHash } from 'node:crypto';
import { HttpClient } from './http/client.js';
import { UrlPolicy } from './security/url-policy.js';
import { ImageDownloader, type DownloadedImage } from './images/image-downloader.js';
import { allowedCommentAttachmentUrl, type RunnerComment } from './comment-runner-parser.js';

export const COMMENT_IMAGE_BYTES = 8 * 1024 * 1024;
export interface CommentImagePayload {
  url: string;
  sha256: string;
  contentType: string;
  base64: string;
}

function imageSignature(bytes: Buffer): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

export type CommentImageDownload = (url: string, signal: AbortSignal) => Promise<DownloadedImage>;

/** Download public, explicitly allowlisted attachments without control-plane credentials. */
export class CommentImages {
  private readonly images = new Map<string, CommentImagePayload>();
  private readonly http?: HttpClient;
  private readonly download: CommentImageDownload;
  private bytes = 0;

  constructor(private readonly allowedHosts: readonly string[], private readonly deadline: number, download?: CommentImageDownload) {
    if (download) this.download = download;
    else {
      this.http = new HttpClient({ urlPolicy: new UrlPolicy({ allowedProtocols: ['https:'], maxRedirects: 0 }),
        defaultTimeoutMs: 10000, userAgent: 'LotteryDataCenter-CommentRunner/1.0' });
      const downloader = new ImageDownloader(this.http, { maxBytes: COMMENT_IMAGE_BYTES });
      this.download = (url, signal) => downloader.download(url, { signal, maxRetries: 0 });
    }
  }

  async prepare(comment: RunnerComment): Promise<boolean> {
    const pending = new Map<string, CommentImagePayload>();
    let bytes = 0;
    for (const raw of comment.imageUrls) {
      const url = allowedCommentAttachmentUrl(raw, comment.sourceUrl, this.allowedHosts.map((host) => host.toLowerCase()));
      if (!url || url !== raw) throw new Error('comment_image_url_rejected');
      if (this.images.has(url) || pending.has(url)) continue;
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) throw new Error('comment_time_budget_exceeded');
      let result: DownloadedImage;
      try { result = await this.download(url, AbortSignal.timeout(Math.max(1, remaining))); }
      catch {
        if (Date.now() >= this.deadline - 100) return false;
        throw new Error('comment_image_download_failed');
      }
      const signature = imageSignature(result.bytes);
      if (!signature || result.contentType !== signature || result.bytes.length > COMMENT_IMAGE_BYTES) {
        throw new Error('comment_image_invalid');
      }
      bytes += result.bytes.length;
      if (this.bytes + bytes > COMMENT_IMAGE_BYTES || this.images.size + pending.size >= 10) return false;
      pending.set(url, { url, contentType: signature, sha256: createHash('sha256').update(result.bytes).digest('hex'),
        base64: result.bytes.toString('base64') });
    }
    for (const [url, image] of pending) this.images.set(url, image);
    this.bytes += bytes;
    return true;
  }

  payload(): CommentImagePayload[] { return [...this.images.values()]; }
  async close(): Promise<void> { await this.http?.close(); }
}
