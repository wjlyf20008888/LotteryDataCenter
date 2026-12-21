import { load, type Cheerio, type CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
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
  if (siteHost?.toLowerCase().replace(/\.$/u, '') !== JINNIU_HOST) return selector;
  const selectors = `${selector},${fallback}`
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set(selectors)].join(',');
}

function bodyContent(element: Cheerio<AnyNode>): { body: string; bodyHtml: string } {
  // Preserve the source markup (tables, inline colour/highlight styles and
  // images) while removing executable containers from the stored body.
  const copy = element.clone();
  copy.find('script,noscript,template').remove();
  return {
    body: normalizeText(copy.text()),
    bodyHtml: copy.html() ?? '',
  };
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
 * 金牛版首页是服务端输出的脚本壳：正文通过外部脚本里的
 * document.writeln(utf8to16(strdecode("base64"))) 拼回 DOM。Collector
 * 不执行远程 JavaScript，只提取这个明确的静态编码载荷，避免执行不可信脚本。
 */
export function extractExternalScriptUrls(html: string, baseUrl: string): string[] {
  const $ = load(html);
  const seen = new Set<string>();
  const urls: string[] = [];
  $('script[src]').each((_, element) => {
    const raw = $(element).attr('src');
    if (!raw) return;
    const url = resolveUrl(raw, baseUrl);
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  });
  return urls;
}

export function decodeDocumentWritelnScript(script: string): string {
  if (!/document\.writeln\s*\(/iu.test(script)) return '';
  const decoded: string[] = [];
  const pattern = /strdecode\(\s*["']([A-Za-z0-9+/=]+)["']\s*\)/gu;
  for (const match of script.matchAll(pattern)) {
    try {
      decoded.push(Buffer.from(match[1], 'base64').toString('utf8'));
    } catch {
      // Ignore malformed third-party payloads; other static chunks may remain usable.
    }
  }
  return decoded.join('\n');
}

function sectionId(selector: string | undefined): string | undefined {
  const match = selector?.match(/^#([A-Za-z0-9_-]+)$/u);
  return match?.[1];
}

export function hasHydratedSectionBoundary(html: string, selector: string | undefined): boolean {
  const id = sectionId(selector);
  if (!id) return false;
  const start = new RegExp(`(?:id|name)\\s*=\\s*["']${id}["']`, 'iu').exec(html);
  if (!start || start.index === undefined) return false;
  const rest = html.slice(start.index + start[0].length);
  return /(?:id|name)\s*=\s*["']top_[A-Za-z0-9_-]+["']/iu.test(rest);
}

/**
 * Detail pages from the same source use the same static script-shell pattern
 * as the homepage, but do not contain the article DOM until their external
 * document.writeln payloads have been decoded. This never executes remote JS.
 */
export function hasHydratedArticleBody(html: string, selector: string | undefined, siteHost?: string): boolean {
  if (!selector) return false;
  const $ = load(html);
  const normalizedHost = siteHost?.toLowerCase().replace(/\.$/u, '');
  const selectors = selector.split(',').map((item) => item.trim()).filter(Boolean);
  // Jinniu detail pages are script shells. Their initial <main>/<article>
  // contains navigation text, so it must not be treated as hydrated content.
  // Wait for a real content block (including the decoded topic-content).
  const effectiveSelector = normalizedHost === JINNIU_HOST
    ? [...selectors.filter((item) => item !== 'main' && item !== 'article'), JINNIU_DETAIL_BODY_FALLBACK]
    : selectors;
  return [...new Set(effectiveSelector)].some((item) => $(item).toArray()
    .some((element) => normalizeText($(element).text()).length > 0));
}

function parseInlineArticleBlock(elementHtml: string, baseUrl: string, rules: ParsingRules, index: number): { sourceUrl: string; article: ParsedArticle } | undefined {
  const block$ = load(elementHtml);
  const expectedHost = rules.siteHost?.toLowerCase().replace(/\.$/u, '');
  // Keep presentational markup (including inline style/highlight spans) in the
  // stored body HTML. Only executable or non-content containers are removed.
  block$('script,noscript,template').remove();
  block$('a[href]').each((_, element) => {
    const raw = block$(element).attr('href');
    try {
      const host = new URL(raw ?? '', baseUrl).hostname.toLowerCase().replace(/\.$/u, '');
      if (expectedHost && host !== expectedHost) block$(element).remove();
    } catch {
      block$(element).remove();
    }
  });
  const body = normalizeText(block$.root().text());
  const detectedIssue = resolveIssue(body);
  const title = normalizeText(block$('h1,h2,h3,h4,h5,caption,.title,.article-title,.post-title').first().text())
    || (detectedIssue === undefined ? '' : `${detectedIssue}期资料`);
  if (!title || !body) return undefined;
  const blockHtml = block$.html() ?? elementHtml;
  const imageCandidates = parseArticleImageCandidates(blockHtml, baseUrl, 'img');
  const imageUrls = imageCandidates.map((candidate) => candidate.url);
  // Fragments are intentionally rejected by the Worker source-url policy: they
  // are client-side locations, not a stable same-origin resource identity.
  // Keep each inline block distinct with a query parameter instead.
  const source = new URL(baseUrl);
  source.hash = '';
  source.searchParams.set('__lcd_inline_block', String(index + 1));
  const section = sectionId(rules.listScopeSelector);
  if (section) source.searchParams.set('__lcd_inline_section', section);
  const sourceUrl = source.href;
  return {
    sourceUrl,
    article: {
      title,
      body,
      bodyHtml: block$.html() ?? elementHtml,
      imageUrls,
      imageCandidates,
      issueNo: detectedIssue ?? resolveIssue(`${title}\n${body}`),
    },
  };
}

function parseImageOnlyBlock(elementHtml: string, baseUrl: string, rules: ParsingRules, index: number, currentIssue?: number): { sourceUrl: string; article: ParsedArticle } | undefined {
  const imageCandidates = parseArticleImageCandidates(elementHtml, baseUrl, 'img');
  if (!imageCandidates.length) return undefined;
  const source = new URL(baseUrl);
  source.hash = '';
  source.searchParams.set('__lcd_image_block', String(index + 1));
  const section = sectionId(rules.listScopeSelector);
  if (section) source.searchParams.set('__lcd_inline_section', section);
  const candidates = imageCandidates.map((candidate) => ({ ...candidate, issueNo: currentIssue ?? candidate.issueNo }));
  return {
    sourceUrl: source.href,
    article: {
      title: currentIssue === undefined ? '图片资料' : `${currentIssue}期资料`,
      body: '',
      bodyHtml: elementHtml,
      imageUrls: candidates.map((candidate) => candidate.url),
      imageCandidates: candidates,
      issueNo: currentIssue,
      imageOnly: true,
    },
  };
}

function parseLeadingSectionImages(section$: CheerioAPI, staticBlockSelector: string | undefined, baseUrl: string): ReturnType<typeof parseArticleImageCandidates> {
  if (!staticBlockSelector) return [];
  const firstBlock = section$(staticBlockSelector).first();
  if (!firstBlock.length) return [];
  const html = firstBlock.prevAll().toArray().reverse()
    .map((sibling) => section$.html(sibling as never) ?? '').join('');
  return html ? parseArticleImageCandidates(`<div>${html}</div>`, baseUrl, 'img') : [];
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

function issueContext($: CheerioAPI, bodyElement: Cheerio<AnyNode>, titleSelector: string, body: string): string {
  const context: string[] = [body];
  const title = normalizeText($(titleSelector).first().text());
  if (title) context.push(title);
  const node = bodyElement.get(0);
  if (node) {
    let parent = $(node).parent();
    for (let depth = 0; depth < 3 && parent.length; depth += 1) {
      const text = normalizeText(parent.text());
      if (text) context.push(text);
      parent = parent.parent();
    }
  }
  const documentTitle = normalizeText($('title').first().text());
  if (documentTitle) context.push(documentTitle);
  return context.join('\n');
}

export function parseListPage(html: string, baseUrl: string, rules: ParsingRules, currentIssue?: number): ListPage {
  const $ = load(html);
  const section$ = resolveSectionDocument($, rules.listScopeSelector);
  // Image-only columns must not fall through to ordinary article-link or
  // static-block discovery. Some source pages place historical text blocks,
  // topic links, and advertisements beside the current image. Treating those
  // as articles both creates false records and can consume the safety budget
  // before the image result is committed.
  const imageOnlyColumn = Boolean(rules.imageOnlyBlockSelector);
  // Forum child pages are themselves the article. Forum index pages, such as
  // 993345.com's homepage, contain links to many child pages and must be
  // expanded before the child-page parser is applied. This keeps the existing
  // single-page issue extraction while allowing full forum discovery.
  if (rules.parserMode === 'forum' && rules.forumPageMode === 'single'
    && $(rules.articleLinkSelector).length === 0) return { articleUrls: [baseUrl] };
  const inlineArticles: Array<{ sourceUrl: string; article: ParsedArticle }> = [];
  if (rules.imageOnlyBlockSelector && currentIssue !== undefined) {
    const scope = section$
      ? section$(rules.imageOnlyBlockSelector)
      : rules.listScopeSelector ? $(rules.listScopeSelector).find(rules.imageOnlyBlockSelector) : $(rules.imageOnlyBlockSelector);
    scope.each((index, element) => {
      try {
        const parsed = parseImageOnlyBlock($.html(element), baseUrl, rules, index, currentIssue);
        if (parsed) inlineArticles.push(parsed);
      } catch {
        // Ignore malformed image-only blocks; other candidates remain processable.
      }
    });
  }
  const staticBlockSelector = imageOnlyColumn ? undefined : rules.staticBlockSelector
    ?? (section$ && section$('.dz_content').length > 0 ? '.dz_content' : undefined);
  if (staticBlockSelector) {
    const scope = section$
      ? section$(staticBlockSelector)
      : rules.listScopeSelector ? $(rules.listScopeSelector).find(staticBlockSelector) : $(staticBlockSelector);
    scope.each((index, element) => {
      if (rules.staticBlockLimit !== undefined && index >= rules.staticBlockLimit) return;
      try {
        const parsed = parseInlineArticleBlock($.html(element), baseUrl, rules, index);
        if (parsed) inlineArticles.push(parsed);
      } catch {
        // A malformed/empty block is skipped; the enclosing homepage is never
        // promoted to a synthetic article.
      }
    });
  }
  if (section$ && staticBlockSelector && inlineArticles.length) {
    const leadingImages = parseLeadingSectionImages(section$, staticBlockSelector, baseUrl);
    if (leadingImages.length) {
      const fallbackIssue = inlineArticles[0].article.issueNo;
      const existing = inlineArticles[0].article.imageCandidates ?? [];
      const merged = [...existing, ...leadingImages.map((candidate) => ({
        ...candidate,
        issueNo: candidate.issueNo ?? fallbackIssue,
      }))].filter((candidate, index, all) => all.findIndex((item) => item.url === candidate.url) === index);
      inlineArticles[0].article = {
        ...inlineArticles[0].article,
        imageCandidates: merged,
        imageUrls: merged.map((candidate) => candidate.url),
      };
    }
  }
  const articleUrls: string[] = [];
  const seen = new Set<string>();
  if (!imageOnlyColumn) {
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
  }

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
  const bodyElement = $(bodySelector).first();
  const content = bodyContent(bodyElement);
  const body = content.body;
  let title = extractArticleTitle($, titleSelector);
  // Some static script-shell pages expose useful issue content in a body block
  // but have no article title node (their document title is only the site
  // brand). Keep the record attributable without inventing content: derive a
  // compact title only when the same body already contains a concrete issue
  // number. The normal issue/content/site filters still run after parsing.
  if (!title && body) {
    const issueNo = resolveIssue(body);
    if (issueNo !== undefined) title = `${issueNo}期资料`;
  }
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
  const selectedIssueText = issueSelector ? normalizeText($(issueSelector).first().text()) : '';
  const issueText = selectedIssueText || issueContext($, bodyElement, titleSelector, body);
  return {
    title,
    body,
    bodyHtml: content.bodyHtml,
    publishedAt,
    imageUrls,
    imageCandidates: candidates,
    issueNo: resolveIssue(issueText) ?? candidates.find((candidate) => candidate.issueNo !== undefined)?.issueNo,
  };
}
