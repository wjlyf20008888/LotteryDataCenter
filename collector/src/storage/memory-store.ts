import type { ArticleRecord, ImageMetadata, KnownArticleSnapshot } from '../types.js';

export interface CollectorStore {
  hasArticle(articleKey: string): Promise<boolean>;
  getArticle(articleKey: string): Promise<KnownArticleSnapshot | undefined>;
  saveArticle(article: ArticleRecord): Promise<void>;
  getImageBySourceUrl(sourceUrl: string): Promise<ImageMetadata | undefined>;
  getImageByHash(sha256: string): Promise<ImageMetadata | undefined>;
  saveImage(image: ImageMetadata): Promise<ImageMetadata>;
}

export class InMemoryCollectorStore implements CollectorStore {
  private readonly articles = new Map<string, KnownArticleSnapshot>();
  private readonly imagesBySource = new Map<string, ImageMetadata>();
  private readonly imagesByHash = new Map<string, ImageMetadata>();

  constructor(initialArticles: readonly KnownArticleSnapshot[] = []) {
    for (const article of initialArticles) {
      this.articles.set(article.articleKey, article);
      for (const image of article.images) {
        this.imagesByHash.set(image.sha256, image);
        this.imagesBySource.set(image.sourceUrl, image);
      }
    }
  }

  async hasArticle(articleKey: string): Promise<boolean> {
    return this.articles.has(articleKey);
  }

  async getArticle(articleKey: string): Promise<KnownArticleSnapshot | undefined> {
    return this.articles.get(articleKey);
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

  snapshot(): { articles: Array<ArticleRecord | KnownArticleSnapshot>; images: ImageMetadata[] } {
    return {
      articles: [...this.articles.values()],
      images: [...this.imagesByHash.values()],
    };
  }
}
