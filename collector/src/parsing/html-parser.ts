import { load, type CheerioAPI } from 'cheerio';
import type { ListPage, ParsedArticle, ParsingRules } from '../types.js';
import { parseArticleImageCandidates, parseCarouselImageCandidates, parseGalleryImageCandidates } from './image-parsers.js';
import { resolveIssue } from '../current-issue.js';
import { parseForumPostPage } from './forum-parser.js';
import { extractArticleTitle, normalizeText } from './title-parser.js';
import { parsePublishedAt } from './published-date.js';

function readAttribute($: CheerioAPI, element: unknown, selector: string, attribute: string | undefined): string | undefined {
  const value = attribute ? $(element as never).attr(attribute) : $(element as never).attr('href');
  return value?.trim() || undefined;
}

function resolveUrl(raw: string, baseUrl: string): string {
  try {
    const url = new URL(raw, baseUrl);
    url.hash = '';
    return url.href;
  } catch {
    return '';
  }
}

export function parseListPage(html: string, baseUrl: string, rules: ParsingRules): ListPage {
  const $ = load(html);
  // Forum child pages are themselves the article. Forum index pages, such as
  // 993345.com's homepage, contain links to many child pages and must be
  // expanded before the child-page parser is applied. This keeps the existing
  // single-page issue extraction while allowing full forum discovery.
  if (rules.parserMode === 'forum' && rules.forumPageMode === 'single'
    && $(rules.articleLinkSelector).length === 0) return { articleUrls: [baseUrl] };
  const inlineArticles: Array<{ sourceUrl: string; article: ParsedArticle }> = [];
  if (rules.staticBlockSelector) {
    const scope = rules.listScopeSelector ? $(rules.listScopeSelector).find(rules.staticBlockSelector) : $(rules.staticBlockSelector);
    scope.each((index, element) => {
      const blockHtml = $.html(element);
      try {
        const article = parseArticlePage(blockHtml, baseUrl, { ...rules, staticBlockSelector: undefined });
        const rawHref = $(element).find('a[href]').first().attr('href');
        const sourceUrl = rawHref ? resolveUrl(rawHref, baseUrl) : `${baseUrl}#static-block-${index + 1}`;
        if (sourceUrl) inlineArticles.push({ sourceUrl, article });
      } catch {
        // A malformed/empty block is skipped; the enclosing homepage is never
        // promoted to a synthetic article.
      }
    });
  }
  const articleUrls: string[] = [];
  const seen = new Set<string>();
  const links = rules.listScopeSelector
    ? $(rules.listScopeSelector).find(rules.articleLinkSelector)
    : $(rules.articleLinkSelector);
  links.each((_, element) => {
    const raw = readAttribute($, element, rules.articleLinkSelector, rules.articleLinkAttribute);
    if (!raw) {
      return;
    }
    const url = resolveUrl(raw, baseUrl);
    if (url && !seen.has(url)) {
      seen.add(url);
      articleUrls.push(url);
    }
  });

  let nextPageUrl: string | undefined;
  if (rules.nextPageSelector) {
    const nextElement = $(rules.nextPageSelector).first();
    const raw = rules.nextPageAttribute
      ? nextElement.attr(rules.nextPageAttribute)
      : nextElement.attr('href');
    if (raw) {
      nextPageUrl = resolveUrl(raw, baseUrl) || undefined;
    }
  }
  return { articleUrls, nextPageUrl, ...(inlineArticles.length ? { inlineArticles } : {}) };
}

export function parseArticlePage(html: string, baseUrl: string, rules: ParsingRules): ParsedArticle {
  if (rules.parserMode === 'forum') return parseForumPostPage(html, baseUrl, rules);
  const $ = load(html);
  const title = extractArticleTitle($, rules.titleSelector);
  const body = normalizeText($(rules.bodySelector).first().text());
  if (!title) {
    throw new Error(`Article title not found with selector: ${rules.titleSelector}`);
  }
  if (!body) {
    throw new Error(`Article body not found with selector: ${rules.bodySelector}`);
  }

  const publishedAt = rules.dateSelector ? parsePublishedAt(normalizeText($(rules.dateSelector).first().text())) : undefined;
  const imageUrls: string[] = [];
  const seen = new Set<string>();
  const selector = rules.imageSelector || rules.imageSelectors?.join(',');
  if (selector) {
    $(selector).each((_, element) => {
      const raw = $(element).attr(rules.imageAttribute ?? 'src')?.trim();
      if (!raw) {
        return;
      }
      const url = resolveUrl(raw, baseUrl);
      if (url && !seen.has(url)) {
        seen.add(url);
        imageUrls.push(url);
      }
    });
  }
  const candidates = rules.imageMode === 'gallery'
    ? parseGalleryImageCandidates(html, baseUrl)
    : rules.imageMode === 'carousel'
      ? parseCarouselImageCandidates(html, baseUrl)
      : selector ? parseArticleImageCandidates(html, baseUrl, selector) : [];
  const issueText = rules.issueSelector ? normalizeText($(rules.issueSelector).first().text()) : `${title}\n${body}`;
  return { title, body, publishedAt, imageUrls, imageCandidates: candidates, issueNo: resolveIssue(issueText) ?? candidates.find((candidate) => candidate.issueNo !== undefined)?.issueNo };
}
