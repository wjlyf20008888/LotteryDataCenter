export interface SiteChannelRule {
  key: string;
  name: string;
  listUrl: string;
  mode: 'article' | 'gallery' | 'carousel';
  articleLinkSelector: string;
  titleSelector: string;
  bodySelector: string;
  imageSelector?: string;
  imageMode?: 'article' | 'gallery' | 'carousel';
  maxPages: number;
  articleLimit: number;
  imageLimit: number;
  requireCurrentIssue: true;
}

export const NINE_NINE_THREE_THREE_FOUR_FIVE_HOSTS = ['993345.com', 'a.993345.com', 'xamtu.49tu.vip', 'tk.tutu.finance'] as const;

export const NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS: readonly SiteChannelRule[] = [
  { key: 'gold-color', name: '金牌彩图', listUrl: 'https://993345.com/list.aspx?id=102', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit,h1', bodySelector: '.big-con,body', imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'white-sister-color', name: '白姐彩图', listUrl: 'https://993345.com/list.aspx?id=88', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit,h1', bodySelector: '.big-con,body', imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'image-code', name: '看图解码', listUrl: 'https://993345.com/list.aspx?id=86', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit,h1', bodySelector: '.big-con,body', imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'twelve-code-gallery', name: '十二码中特图', listUrl: 'https://993345.com/tk.aspx?id=040', mode: 'gallery', articleLinkSelector: 'a[href*="tk.aspx"]', titleSelector: 'title', bodySelector: 'body', imageMode: 'gallery', maxPages: 1, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'mystery-gallery', name: '玄机图库', listUrl: 'https://993345.com/list.aspx?id=89', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit,h1', bodySelector: '.big-con,body', imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'four-looks', name: '四不像图', listUrl: 'https://993345.com/list.aspx?id=108', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit,h1', bodySelector: '.big-con,body', imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'featured-posts', name: '精华帖子及高手精帖', listUrl: 'https://993345.com/', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit,h1', bodySelector: '.big-con,body', imageSelector: '.big-con img', imageMode: 'article', maxPages: 1, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
] as const;
