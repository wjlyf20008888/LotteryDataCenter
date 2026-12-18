import type { ParsingRules } from '../types.js';

export const JINNIU_SOURCE_KEY = 'jinniu-cyou-17466';
export const JINNIU_SOURCE_NAME = '金牛版来源站';
export const JINNIU_BASE_URL = 'https://wuujou.8onmt-kne3l-yqdoqc.cyou:17466/';
export const JINNIU_HOST = 'wuujou.8onmt-kne3l-yqdoqc.cyou';

export type JinniuActivation = 'candidate' | 'excluded';
export type JinniuCandidateMode = 'direct' | 'filtered' | 'not-ingested';

export interface JinniuColumnProfile {
  key: string;
  name: string;
  listUrl: string;
  homepageSection: string;
  activation: JinniuActivation;
  candidateMode: JinniuCandidateMode;
  parsingRules: ParsingRules;
  safety: {
    articleLimitMode: 'auto';
    imageLimitMode: 'auto';
    maxPages: number;
    maxRequests: number;
    maxArticles: number;
    maxImages: number;
    timeBudgetSeconds: number;
  };
}

const currentLotteryRules = (section: string): ParsingRules => ({
  articleLinkSelector: 'a[href*="/topic/"]',
  titleSelector: '.big-tit h1,h1,.article-title,.post-title,.title:not(.topbar .title)',
  bodySelector: '.big-con,.article-content,.post-content,.dz_content,.topic-content,article,main',
  dateSelector: '.publish-time,.post-time,.article-time,.date,.time,time',
  imageSelector: '.big-con img,.article-content img,.post-content img,.topic-content img,article img',
  imageMode: 'article',
  parserMode: 'article',
  issueSelector: '.big-tit h1,h1,.article-title,.post-title,.title:not(.topbar .title)',
  listScopeSelector: section,
  siteHost: JINNIU_HOST,
  contentPolicy: 'current-lottery',
  maxPages: 20,
});

const primaryArticleSelectors: Readonly<Record<string, string>> = {
  '挂牌解析': '.list04 a[href*="/topic/"]',
  '金牛秘报': '.box a[href*="/topic/"]',
  '高手资料': '.zzhl a[href*="/topic/"]',
  '平码专区': '.zzhl a[href*="/topic/"]',
};

const safety = {
  articleLimitMode: 'auto' as const,
  imageLimitMode: 'auto' as const,
  maxPages: 20,
  maxRequests: 500,
  maxArticles: 100,
  maxImages: 100,
  timeBudgetSeconds: 600,
};

function profile(key: string, name: string, section: string, candidateMode: JinniuCandidateMode, staticBlockSelector?: string, imageOnlyBlockSelector?: string): JinniuColumnProfile {
  const primaryArticleSelector = primaryArticleSelectors[key];
  return {
    key,
    name,
    listUrl: JINNIU_BASE_URL,
    homepageSection: section,
    activation: candidateMode === 'not-ingested' ? 'excluded' : 'candidate',
    candidateMode,
    parsingRules: {
      ...currentLotteryRules(section),
      ...(primaryArticleSelector ? { articleLinkSelector: primaryArticleSelector, staticBlockSelector: '.dz_content', staticBlockLimit: 1 } : {}),
      ...(staticBlockSelector ? { staticBlockSelector } : {}),
      ...(imageOnlyBlockSelector ? { imageOnlyBlockSelector } : {}),
    },
    safety,
  };
}

/**
 * This is a versioned, non-activating template. It does not write D1 and it
 * intentionally keeps the source homepage as the list URL because the site
 * exposes the 20 sections on one page. listScopeSelector prevents cross-section
 * links from being collected when a source column is later created.
 */
export const JINNIU_ORDINARY_COLUMNS: readonly JinniuColumnProfile[] = [
  profile('挂牌解析', '挂牌解析', '#top_10', 'direct'),
  profile('金牛秘报', '金牛秘报', '#top_11', 'direct'),
  profile('高手资料', '高手资料', '#top_12', 'direct'),
  profile('平码专区', '平码专区', '#top_13', 'direct'),
  profile('长沙淼哥', '长沙淼哥', '#top_1', 'direct'),
  profile('大神公式', '大神公式', '#top_15', 'direct'),
  profile('东南漫画', '东南漫画', '#top_2', 'direct'),
  profile('幽默视频', '幽默视频', '#top_18', 'filtered'),
  profile('看图找特', '看图找特', '#top_5', 'filtered', undefined, 'table.dz_title:first-of-type + div'),
  profile('红字解析', '红字解析', '#top_4', 'filtered', '.topic-item,.list-item,li[data-issue],li'),
  profile('传真三肖', '传真三肖', '#top_14', 'filtered', '.dz_content,.topic-item,.list-item,li[data-issue]', 'table.dz_title:first-of-type + a[href*="/openimg.html"]'),
  profile('无错杀料', '无错杀料', '#top_21', 'filtered'),
] as const;

export const JINNIU_EXCLUDED_COLUMNS: readonly JinniuColumnProfile[] = [
  profile('一语中特', '一语中特', '#top_16', 'not-ingested'),
  profile('精选平特', '精选平特', '#top_17', 'not-ingested'),
  profile('三期计划', '三期计划', '#top_3', 'not-ingested'),
  profile('二字经解', '二字经解', '#top_19', 'not-ingested'),
  profile('正版图库', '正版图库', '#top_20', 'not-ingested'),
  profile('正版玄机', '正版玄机', '#top_22', 'not-ingested'),
  profile('冷肖冷码', '冷肖冷码', '#top_23', 'not-ingested'),
] as const;

export interface JinniuCommentProfile {
  key: '多说评论';
  name: '多说评论';
  listUrl: string;
  rootSelector: '#lgyPl_v2_id';
  itemSelector: '.ecomment';
  authorSelector: '.ecommentauthor';
  timeSelector: '.ecommenttime';
  bodySelector: '.ecommentcontent';
  totalSelector: '#lgyPl_v2_comment_total';
  pageSize: 2000;
  serviceSiteId: '67';
  pollMode: 'worker-internal-incremental';
  pollMustNotCreateGithubTask: true;
}

export const JINNIU_COMMENT_PROFILE: JinniuCommentProfile = {
  key: '多说评论',
  name: '多说评论',
  listUrl: `${JINNIU_BASE_URL}pinglun.html`,
  rootSelector: '#lgyPl_v2_id',
  itemSelector: '.ecomment',
  authorSelector: '.ecommentauthor',
  timeSelector: '.ecommenttime',
  bodySelector: '.ecommentcontent',
  totalSelector: '#lgyPl_v2_comment_total',
  pageSize: 2000,
  serviceSiteId: '67',
  pollMode: 'worker-internal-incremental',
  pollMustNotCreateGithubTask: true,
};

export function jinniuProfile(key: string): JinniuColumnProfile | undefined {
  return [...JINNIU_ORDINARY_COLUMNS, ...JINNIU_EXCLUDED_COLUMNS].find((item) => item.key === key);
}
