import type { ArticleRecord, ImageMetadata } from '../types.js';

export interface CollectorStore {
  hasArticle(articleKey: string): Promise<boolean>;
  saveArticle(article: ArticleRecord): Promise<void>;
  getImageBySourceUrl(sourceUrl: string): Promise<ImageMetadata | undefined>;
  getImageByHash(sha256: string): Promise<ImageMetadata | undefined>;
  saveImage(image: ImageMetadata): Promise<ImageMetadata>;
}

export class InMemoryCollectorStore implements CollectorStore {
  private readonly articles = new Map<string, ArticleRecord>();
  private readonly imagesBySource = new Map<string, ImageMetadata>();
  private readonly imagesByHash = new Map<string, ImageMetadata>();

  async hasArticle(articleKey: string): Promise<boolean> {
    return this.articles.has(articleKey);
  }

  async saveArticle(article: ArticleRecord): Promise<void> {
    this.articles.set(article.articleKey, article);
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
      return { ...existing, sourceUrl: image.sourceUrl, reused: true };
    }
    const stable = { ...image, storageStatus: image.storageStatus ?? 'local-only', reused: false };
    this.imagesByHash.set(stable.sha256, stable);
    this.imagesBySource.set(stable.sourceUrl, stable);
    return stable;
  }

  snapshot(): { articles: ArticleRecord[]; images: ImageMetadata[] } {
    return {
      articles: [...this.articles.values()],
      images: [...this.imagesByHash.values()],
    };
  }
}
