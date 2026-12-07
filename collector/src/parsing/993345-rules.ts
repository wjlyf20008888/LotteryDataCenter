export interface SiteChannelRule {
  key: string;
  name: string;
  listUrl: string;
  mode: 'article' | 'gallery' | 'carousel';
  articleLinkSelector: string;
  titleSelector: string;
  bodySelector: string;
  dateSelector?: string;
  imageSelector?: string;
  imageMode?: 'article' | 'gallery' | 'carousel';
  maxPages: number;
  articleLimit: number;
  imageLimit: number;
  requireCurrentIssue: true;
  parserMode?: 'article' | 'forum';
  forumPageMode?: 'single' | 'linked';
  relatedListUrls?: readonly string[];
}

export const NINE_NINE_THREE_THREE_FOUR_FIVE_HOSTS = ['993345.com', 'a.993345.com', 'xamtu.49tu.vip'] as const;
const publishedDateSelector = '.publish-time,.post-time,.article-time,.date,.time,time';

export const NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS: readonly SiteChannelRule[] = [
  { key: 'gold-color', name: '金牌彩图', listUrl: 'https://993345.com/list.aspx?id=102', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit h1,h1', bodySelector: '.big-con,body', dateSelector: publishedDateSelector, imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'white-sister-color', name: '白姐彩图', listUrl: 'https://993345.com/list.aspx?id=88', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit h1,h1', bodySelector: '.big-con,body', dateSelector: publishedDateSelector, imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'image-code', name: '看图解码', listUrl: 'https://993345.com/list.aspx?id=86', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit h1,h1', bodySelector: '.big-con,body', dateSelector: publishedDateSelector, imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'mystery-gallery', name: '玄机图库', listUrl: 'https://993345.com/list.aspx?id=89', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit h1,h1', bodySelector: '.big-con,body', dateSelector: publishedDateSelector, imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'four-looks', name: '四不像图', listUrl: 'https://993345.com/list.aspx?id=108', mode: 'article', articleLinkSelector: 'a[href*="article.aspx"]', titleSelector: '.big-tit h1,h1', bodySelector: '.big-con,body', dateSelector: publishedDateSelector, imageSelector: '.big-con img', imageMode: 'article', maxPages: 3, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'featured-posts', name: '精华帖子', listUrl: 'https://993345.com/bbs.aspx?id=001', mode: 'article', articleLinkSelector: 'a[href*="bbs.aspx"]', titleSelector: '.big-tit h1,h1', bodySelector: '.big-con,body', dateSelector: publishedDateSelector, imageSelector: '.big-con img', imageMode: 'article', parserMode: 'forum', forumPageMode: 'single', maxPages: 1, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
  { key: 'expert-posts', name: '高手精帖', listUrl: 'https://993345.com/gsb.aspx?id=5261', mode: 'article', articleLinkSelector: 'a[href*="gsb.aspx"],a[href*="gsb1.aspx"]', titleSelector: '.big-tit h1,h1', bodySelector: '.big-con,body', dateSelector: publishedDateSelector, imageSelector: '.big-con img', imageMode: 'article', parserMode: 'forum', forumPageMode: 'single', relatedListUrls: ['https://993345.com/gsb1.aspx?id=1614'], maxPages: 1, articleLimit: 1, imageLimit: 16, requireCurrentIssue: true },
] as const;

export const NINE_NINE_THREE_THREE_FOUR_FIVE_FORUM_CHANNELS = [
  NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS.find((channel) => channel.key === 'featured-posts')!,
  NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS.find((channel) => channel.key === 'expert-posts')!,
  { ...NINE_NINE_THREE_THREE_FOUR_FIVE_CHANNELS.find((channel) => channel.key === 'expert-posts')!, key: 'expert-posts-zone2', listUrl: 'https://993345.com/gsb1.aspx?id=1614', name: '高手精帖二区', relatedListUrls: undefined },
] as const;
