import { load } from 'cheerio';
import type { ParsedArticle, ParsingRules } from '../types.js';
import { resolveIssue, resolveLatestIssue } from '../current-issue.js';
import { parseArticleImageCandidates, parseCarouselImageCandidates, parseGalleryImageCandidates } from './image-parsers.js';
import { extractArticleTitle, normalizeText } from './title-parser.js';
import { parsePublishedAt } from './published-date.js';
import { extractReadableBodyContent } from './body-content.js';

export function parseForumPostPage(html: string, baseUrl: string, rules: ParsingRules): ParsedArticle {
  const $ = load(html);
  const title = extractArticleTitle($, rules.titleSelector);
  const bodyElement = $(rules.bodySelector).first();
  const content = extractReadableBodyContent(bodyElement);
  const body = content.body;
  const bodyHtml = content.bodyHtml;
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
  // A single-page forum entry is a chronological data table: its last visible
  // issue is the current row. Linked forum posts must use explicit title/label
  // evidence and must never infer an issue from historical body text.
  const issueNo = rules.forumPageMode === 'single'
    ? resolveLatestIssue(issueText)
    : resolveIssue(rules.issueSelector ? issueText : title);
  return { title, body, bodyHtml, publishedAt, imageUrls: candidates.map((candidate) => candidate.url), imageCandidates: candidates, issueNo };
}
