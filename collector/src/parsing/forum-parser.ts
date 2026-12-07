import { load } from 'cheerio';
import type { ParsedArticle, ParsingRules } from '../types.js';
import { resolveLatestIssue } from '../current-issue.js';
import { parseArticleImageCandidates, parseCarouselImageCandidates, parseGalleryImageCandidates } from './image-parsers.js';
import { extractArticleTitle, normalizeText } from './title-parser.js';
import { parsePublishedAt } from './published-date.js';

export function parseForumPostPage(html: string, baseUrl: string, rules: ParsingRules): ParsedArticle {
  const $ = load(html);
  const title = extractArticleTitle($, rules.titleSelector);
  const body = normalizeText($(rules.bodySelector).first().text());
  if (!title) throw new Error(`Forum post title not found with selector: ${rules.titleSelector}`);
  if (!body) throw new Error(`Forum post body not found with selector: ${rules.bodySelector}`);
  const publishedAt = rules.dateSelector ? parsePublishedAt(normalizeText($(rules.dateSelector).first().text())) : undefined;
  const selector = rules.imageSelector || rules.imageSelectors?.join(',');
  const candidates = rules.imageMode === 'gallery'
    ? parseGalleryImageCandidates(html, baseUrl)
    : rules.imageMode === 'carousel'
      ? parseCarouselImageCandidates(html, baseUrl)
      : selector ? parseArticleImageCandidates(html, baseUrl, selector) : [];
  const issueText = rules.issueSelector ? normalizeText($(rules.issueSelector).first().text()) : `${title}\n${body}`;
  return { title, body, publishedAt, imageUrls: candidates.map((candidate) => candidate.url), imageCandidates: candidates, issueNo: resolveLatestIssue(issueText) };
}
