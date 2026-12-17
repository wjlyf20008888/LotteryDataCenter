import { load, type CheerioAPI } from 'cheerio';
import type { ListPage, ParsedArticle, ParsingRules } from '../types.js';
import { parseArticleImageCandidates, parseCarouselImageCandidates, parseGalleryImageCandidates } from './image-parsers.js';
import { resolveIssue } from '../current-issue.js';
import { parseForumPostPage } from './forum-parser.js';
import { extractArticleTitle, normalizeText } from './title-parser.js';
import { parsePublishedAt } from './published-date.js';
import { JINNIU_HOST } from './jinniu-rules.js';

const JINNIU_DETAIL_TITLE_FALLBACK = '.title:not(.topbar .title)';
const JINNIU_DETAIL_BODY_FALLBACK = '.topic-content';
const JINNIU_DETAIL_IMAGE_FALLBACK = '.topic-content img';

function detailSelector(selector: string, siteHost: string | undefined, fallback: string): string {
  return siteHost?.toLowerCase().replace(/\.$/u, '') === JINNIU_HOST
    ? selector ? `${selector},${fallback}` : fallback
    : selector;
}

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

/**
 * Some Jinniu pages render navigation anchors as empty `top_*` elements and
 * place the actual section content after the anchor, up to the next anchor.
 * Keep the persisted selector contract (`#top_10`, etc.) but materialize that
 * sibling range for the parser instead of treating the empty anchor as the
 * section itself.
 */
function resolveSectionDocument($: CheerioAPI, selector: string | undefined): CheerioAPI | undefined {
  if (!selector) return undefined;
  const selected = $(selector);
  if (selected.length !== 1) return undefined;
  const node = selected.get(0);
  if (!node) return undefined;
  const id = $(node).attr('id');
  if (!id || !/^top_[a-z0-9_-]+$/i.test(id)) return undefined;
  if ($(node).children().length > 0) return undefined;
  const parent = node.parent as { children?: unknown[] } | null;
  const siblings = parent?.children ?? [];
  const start = siblings.indexOf(node);
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < siblings.length) {
    const sibling = siblings[end] as { type?: string; name?: string; attribs?: Record<string, string> } | undefined;
    const siblingId = sibling?.type === 'tag' ? sibling.attribs?.id : undefined;
    if (siblingId && /^top_[a-z0-9_-]+$/i.test(siblingId)) break;
    end += 1;
  }
  const html = siblings.slice(start + 1, end).map((sibling) => $.html(sibling as never)).join('');
  return load(`<div data-source-section="${id}">${html}</div>`);
}

export function parseListPage(html: string, baseUrl: string, rules: ParsingRules): ListPage {
  const $ = load(html);
  const section$ = resolveSectionDocument($, rules.listScopeSelector);
  // Forum child pages are themselves the article. Forum index pages, such as
  // 993345.com's homepage, contain links to many child pages and must be
  // expanded before the child-page parser is applied. This keeps the existing
  // single-page issue extraction while allowing full forum discovery.
  if (rules.parserMode === 'forum' && rules.forumPageMode === 'single'
    && $(rules.articleLinkSelector).length === 0) return { articleUrls: [baseUrl] };
  const inlineArticles: Array<{ sourceUrl: string; article: ParsedArticle }> = [];
  if (rules.staticBlockSelector) {
    const scope = section$
      ? section$(rules.staticBlockSelector)
      : rules.listScopeSelector ? $(rules.listScopeSelector).find(rules.staticBlockSelector) : $(rules.staticBlockSelector);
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
  const links = section$
    ? section$(rules.articleLinkSelector)
    : rules.listScopeSelector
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
  const bodySelector = detailSelector(rules.bodySelector, rules.siteHost, JINNIU_DETAIL_BODY_FALLBACK);
  const titleSelector = detailSelector(rules.titleSelector, rules.siteHost, JINNIU_DETAIL_TITLE_FALLBACK);
  const issueSelector = rules.issueSelector
    ? detailSelector(rules.issueSelector, rules.siteHost, JINNIU_DETAIL_TITLE_FALLBACK)
    : undefined;
  const imageSelector = detailSelector(
    rules.imageSelector || rules.imageSelectors?.join(',') || '',
    rules.siteHost,
    JINNIU_DETAIL_IMAGE_FALLBACK,
  );
  const title = extractArticleTitle($, titleSelector);
  const body = normalizeText($(bodySelector).first().text());
  if (!title) {
    throw new Error(`Article title not found with selector: ${titleSelector}`);
  }
  if (!body) {
    throw new Error(`Article body not found with selector: ${bodySelector}`);
  }

  const publishedAt = rules.dateSelector ? parsePublishedAt(normalizeText($(rules.dateSelector).first().text())) : undefined;
  const imageUrls: string[] = [];
  const seen = new Set<string>();
  const selector = imageSelector || undefined;
  if (selector) {
    $(selector).each((_, element) => {
      const raw = $(element).attr(rules.imageAttribute ?? 'src')?.trim();
      if (!raw) return;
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
  const issueText = issueSelector ? normalizeText($(issueSelector).first().text()) : `${title}\n${body}`;
  return { title, body, publishedAt, imageUrls, imageCandidates: candidates, issueNo: resolveIssue(issueText) ?? candidates.find((candidate) => candidate.issueNo !== undefined)?.issueNo };
}
