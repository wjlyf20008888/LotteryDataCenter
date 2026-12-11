import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ArticleRecord, ImageMetadata, KnownArticleSnapshot } from '../types.js';
import type { CollectorStore } from './memory-store.js';

interface StoreFile {
  articles: ArticleRecord[];
  images: ImageMetadata[];
}

export class JsonFileCollectorStore implements CollectorStore {
  private readonly articles = new Map<string, ArticleRecord>();
  private readonly imagesBySource = new Map<string, ImageMetadata>();
  private readonly imagesByHash = new Map<string, ImageMetadata>();
  private writeChain: Promise<void> = Promise.resolve();

  private constructor(private readonly filePath: string, initial: StoreFile) {
    for (const article of initial.articles) {
      this.articles.set(article.articleKey, article);
    }
    for (const image of initial.images) {
      const normalized = { ...image, storageStatus: image.storageStatus ?? 'local-only' };
      this.imagesByHash.set(normalized.sha256, normalized);
      this.imagesBySource.set(normalized.sourceUrl, normalized);
    }
  }

  static async open(filePath: string): Promise<JsonFileCollectorStore> {
    let initial: StoreFile = { articles: [], images: [] };
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreFile>;
      initial = {
        articles: Array.isArray(parsed.articles) ? parsed.articles : [],
        images: Array.isArray(parsed.images) ? parsed.images : [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    return new JsonFileCollectorStore(filePath, initial);
  }

  async hasArticle(articleKey: string): Promise<boolean> {
    return this.articles.has(articleKey);
  }

  async getArticle(articleKey: string): Promise<KnownArticleSnapshot | undefined> {
    return this.articles.get(articleKey);
  }

  async saveArticle(article: ArticleRecord): Promise<void> {
    this.articles.set(article.articleKey, article);
    await this.flush();
  }

  async getImageBySourceUrl(sourceUrl: string): Promise<ImageMetadata | undefined> {
    return this.imagesBySource.get(sourceUrl);
  }

  async getImageByHash(sha256: string): Promise<ImageMetadata | undefined> {
    return this.imagesByHash.get(sha256);
  }

  async saveImage(image: ImageMetadata): Promise<ImageMetadata> {
    const existing = this.imagesByHash.get(image.sha256);
    if (existing) {
      this.imagesBySource.set(image.sourceUrl, existing);
      await this.flush();
      return { ...existing, sourceUrl: image.sourceUrl, reused: true };
    }
    const stable = { ...image, reused: false };
    this.imagesByHash.set(stable.sha256, stable);
    this.imagesBySource.set(stable.sourceUrl, stable);
    await this.flush();
    return stable;
  }

  private async flush(): Promise<void> {
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporaryPath = `${this.filePath}.tmp-${process.pid}`;
      const payload: StoreFile = {
        articles: [...this.articles.values()],
        images: [...this.imagesByHash.values()],
      };
      await writeFile(temporaryPath, JSON.stringify(payload, null, 2), 'utf8');
      await rename(temporaryPath, this.filePath);
    });
    await this.writeChain;
  }
}
