import { extractDate, extractIssueNo, LOTTERY_ID, ParsedArticle, ParsedListing } from '../domain';

const normalize = (value: string): string => value
  .replace(/&nbsp;|&#160;/gi, ' ')
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/<script[\s\S]*?<\/script>/gi, '')
  .replace(/<style[\s\S]*?<\/style>/gi, '')
  .replace(/<\s*br\s*\/?>/gi, '\n')
  .replace(/<\s*\/\s*(?:p|div|section|article|li|tr|table|ul|ol|blockquote|h[1-6])\s*>/gi, '\n')
  .replace(/<\s*(?:td|th)\b[^>]*>/gi, ' ')
  .replace(/<[^>]+>/g, '')
  .replace(/\r/g, '')
  .replace(/[ \t]+/g, ' ')
  .replace(/\s*\n\s*/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

const decodeHtml = (value: string): string => value
  .replace(/&quot;/gi, '"')
  .replace(/&#39;|&apos;/gi, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

function stripArticleNavigation(value: string): string {
  let result = value;
  result = result.replace(/<([a-z][a-z0-9]*)\b[^>]*(?:class|id)\s*=\s*["'][^"']*(?:next[-_]prev|prev[-_]next|pagination|pager|previous|next)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi, '');
  return result.replace(/<(?:li|a)\b[^>]*>[\s\S]*?(?:上一篇|下一篇|上一页|下一页|返回列表)[\s\S]*?<\/(?:li|a)>/gi, '');
}

function resolve(baseUrl: string, raw: string): string {
  return new URL(decodeHtml(raw), baseUrl).toString();
}

export function classifyLottery(text: string): ParsedArticle['reviewStatus'] {
  const normalized = text.replace(/\s+/g, '');
  if (/老澳门|香港六合彩|香港资料/.test(normalized)) return 'rejected';
  if (/新澳门/.test(normalized)) return 'approved';
  return 'pending_review';
}

export function parseListing(html: string, baseUrl: string, categorySlug: string, page: number): ParsedListing {
  const articles: ParsedListing['articles'] = [];
  const linkPattern = /<a\b[^>]*href=["']([^"']*article\.aspx\?id=([0-9]+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(linkPattern)) {
    const title = normalize(decodeHtml(match[3]));
    if (!title || articles.some((item) => item.sourceArticleId === match[2])) continue;
    articles.push({
      sourceArticleId: match[2],
      title,
      url: resolve(baseUrl, match[1]),
      issueNo: extractIssueNo(title),
      archiveDate: extractDate(title),
    });
  }
  return {
    categorySlug,
    page,
    hasNextPage: /list\.aspx\?[^"']*page=\d+/i.test(html),
    articles,
  };
}

export function parseArticle(html: string, articleId: string, baseUrl: string, categorySlug: string): ParsedArticle {
  const titleMatch = html.match(/<div[^>]*class=["'][^"']*big-tit[^"']*["'][^>]*>[\s\S]*?<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const blockMatch = html.match(/<div[^>]*class=["'][^"']*big-con[^"']*["'][^>]*>([\s\S]*?)<div[^>]*class=["'][^"']*next-prev/i);
  const bodyHtml = (blockMatch?.[1] ?? html).replace(/<div[^>]*class=["'][^"']*big-tit[^"']*["'][\s\S]*?<\/div>/i, '').trim();
  const cleanedBodyHtml = stripArticleNavigation(bodyHtml).trim();
  const title = normalize(decodeHtml(titleMatch?.[1] ?? '')) || `来源文章 ${articleId}`;
  const bodyText = normalize(decodeHtml(cleanedBodyHtml));
  const sourceUrl = `${baseUrl.replace(/\/$/, '')}/article.aspx?id=${articleId}`;
  const context = `${title} ${bodyText}`;
  const classification = classifyLottery(context);
  const imageUrls: string[] = [];
  const imagePattern = /<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi;
  for (const match of cleanedBodyHtml.matchAll(imagePattern)) {
    const absolute = resolve(baseUrl, match[1]);
    if (/^https:\/\//i.test(absolute) && !imageUrls.includes(absolute)) imageUrls.push(absolute);
  }
  return {
    sourceArticleId: articleId,
    title,
    bodyHtml: cleanedBodyHtml,
    bodyText,
    sourceUrl,
    issueNo: extractIssueNo(context),
    publishedDate: extractDate(context),
    archiveDate: extractDate(context),
    imageUrls,
    categorySlug,
    lotteryId: classification === 'approved' ? LOTTERY_ID : undefined,
    reviewStatus: classification,
    isPrediction: !/开奖结果|开奖号码|正码|特码/.test(context),
  };
}

export function buildListUrl(baseUrl: string, categoryId: number, page: number): string {
  const url = new URL('/list.aspx', baseUrl);
  url.searchParams.set('id', String(categoryId));
  if (page > 1) url.searchParams.set('page', String(page));
  return url.toString();
}

export function findNextPageUrl(html: string, baseUrl: string): string | undefined {
  const match = html.match(/<a\b[^>]*href=["']([^"']*list\.aspx\?[^"']*page=\d+[^"']*)["'][^>]*>\s*下一页/i);
  return match ? resolve(baseUrl, match[1]) : undefined;
}

