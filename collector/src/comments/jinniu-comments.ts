import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { resolveIssue } from '../current-issue.js';
import type { JinniuCommentProfile } from '../parsing/jinniu-rules.js';

export type CommentCategory = 'current-lottery' | 'historical' | 'conversation' | 'advertisement' | 'unknown';

export interface JinniuCommentFilter {
  currentIssue?: number;
  nicknameQuery?: string;
  watchlist?: readonly string[];
  blocklist?: readonly string[];
  includeKeywords?: readonly string[];
  excludeKeywords?: readonly string[];
}

export interface JinniuCommentRecord {
  commentKey: string;
  author: string;
  postedAt: string;
  body: string;
  issueNo?: number;
  category: CommentCategory;
  sourceUrl: string;
}

export interface JinniuCommentPage {
  comments: JinniuCommentRecord[];
  nextPageUrl?: string;
  visibleTotal?: number;
}

export interface JinniuCommentCursor {
  schemaVersion: 1;
  pageUrl: string;
  lastCommentKey?: string;
  updatedAt: string;
}

function normalize(value: string): string {
  return value.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isAd(body: string, elementHtml: string): boolean {
  return /https?:\/\/|点击投注|立即投注|下载|客服|扫码|推广|广告|备用网址|开户链接/i.test(`${body}\n${elementHtml}`);
}

function hasAny(value: string, list: readonly string[] | undefined): boolean {
  return Boolean(list?.some((item) => item && value.includes(item)));
}

function category(body: string, issueNo: number | undefined, currentIssue: number | undefined, ad: boolean): CommentCategory {
  if (ad) return 'advertisement';
  if (currentIssue !== undefined && issueNo !== undefined && issueNo !== currentIssue) return 'historical';
  if (currentIssue !== undefined && issueNo === currentIssue) return 'current-lottery';
  if (issueNo !== undefined) return 'historical';
  if (body.length < 8) return 'conversation';
  return 'unknown';
}

function accepted(record: JinniuCommentRecord, filter: JinniuCommentFilter): boolean {
  if (record.category === 'advertisement' || record.category === 'historical') return false;
  if (filter.currentIssue !== undefined && record.issueNo !== undefined && record.issueNo !== filter.currentIssue) return false;
  if (hasAny(record.author, filter.blocklist)) return false;
  if (filter.nicknameQuery && !record.author.includes(filter.nicknameQuery)) return false;
  if (filter.watchlist?.length && !filter.watchlist.includes(record.author)) return false;
  if (hasAny(record.body, filter.excludeKeywords)) return false;
  if (filter.includeKeywords?.length && !hasAny(`${record.author}\n${record.body}`, filter.includeKeywords)) return false;
  return true;
}

export function parseJinniuCommentPage(
  html: string,
  pageUrl: string,
  profile: JinniuCommentProfile,
  filter: JinniuCommentFilter = {},
): JinniuCommentPage {
  const $ = load(html);
  const root = $(profile.rootSelector);
  const comments: JinniuCommentRecord[] = [];
  root.find(profile.itemSelector).each((_, element) => {
    const item = $(element);
    const author = normalize(item.find(profile.authorSelector).first().text());
    const postedAt = normalize(item.find(profile.timeSelector).first().text());
    const body = normalize(item.find(profile.bodySelector).first().text());
    if (!author || !body) return;
    const issueNo = resolveIssue(`${author}\n${body}`);
    const ad = isAd(body, item.html() ?? '');
    const record: JinniuCommentRecord = {
      commentKey: hash(`${pageUrl}\0${author}\0${postedAt}\0${body}`),
      author,
      postedAt,
      body,
      issueNo,
      category: category(body, issueNo, filter.currentIssue, ad),
      sourceUrl: pageUrl,
    };
    if (accepted(record, filter)) comments.push(record);
  });

  const currentPage = Number(new URL(pageUrl).searchParams.get('page') ?? '1');
  const next = root.find('a').toArray().map((element) => {
    const text = normalize($(element).text());
    const href = $(element).attr('href');
    return { text, href };
  }).find((item) => item.href && /^\d+$/.test(item.text) && Number(item.text) > currentPage);
  const nextPageUrl = next?.href ? new URL(next.href, pageUrl).toString() : undefined;
  const totalText = $(profile.totalSelector).first().text().replace(/[^\d]/g, '');
  return { comments, nextPageUrl, visibleTotal: totalText ? Number(totalText) : undefined };
}

/**
 * Cursor state is intentionally independent from CollectorTask. A Worker-side
 * poller can persist this value and call the same page parser without creating
 * a GitHub Actions task for every poll.
 */
export function advanceJinniuCommentCursor(page: JinniuCommentPage, pageUrl: string, now = new Date().toISOString()): JinniuCommentCursor {
  return {
    schemaVersion: 1,
    pageUrl: page.nextPageUrl ?? pageUrl,
    lastCommentKey: page.comments.at(-1)?.commentKey,
    updatedAt: now,
  };
}
