import { load, type CheerioAPI } from 'cheerio';
import { resolveIssue } from '../current-issue.js';
import type { ImageCandidate } from '../types.js';

const AD_HOSTS = new Set(['gg.3gx.cc', 'gac007.com', 'www.gac007.com']);
const DATA_ATTRIBUTES = ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-image'];

function resolveUrl(raw: string, baseUrl: string): string {
  try {
    const value = new URL(raw, baseUrl);
    value.hash = '';
    return value.protocol === 'http:' || value.protocol === 'https:' ? value.href : '';
  } catch { return ''; }
}

function fromSrcset(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim().split(/\s+/)[0]).filter(Boolean);
}

function isAdOrDecoration($: CheerioAPI, element: unknown, url: string): boolean {
  try {
    const parsed = new URL(url);
    if (AD_HOSTS.has(parsed.hostname.toLowerCase())) return true;
  } catch { return true; }
  if ($(element as never).closest('.advert,.advertisement,.ad,.ads,.banner,.sponsor').length > 0) return true;
  const text = `${$(element as never).attr('class') ?? ''} ${$(element as never).attr('id') ?? ''} ${$(element as never).attr('alt') ?? ''}`.toLowerCase();
  return /(?:^|[\s_-])(?:logo|icon|avatar|banner|ad|advert|sponsor|qrcode)(?:$|[\s_-])/u.test(text)
    || /(二维码|广告|装饰)/u.test(text);
}

function candidatesFromElements($: CheerioAPI, elements: ReturnType<CheerioAPI>, baseUrl: string, kind: ImageCandidate['kind'], includeUrlIssueEvidence = true): ImageCandidate[] {
  const output: ImageCandidate[] = [];
  const seen = new Set<string>();
  elements.each((_, element) => {
    const node = $(element as never);
    const rawValues = DATA_ATTRIBUTES.flatMap((attribute) => [node.attr(attribute) ?? '', ...(attribute === 'src' ? fromSrcset(node.attr('srcset')) : [])]).filter(Boolean);
    const style = node.attr('style')?.match(/url\((?:['"]?)([^'")]+)(?:['"]?)\)/iu)?.[1];
    if (style) rawValues.push(style);
    for (const raw of rawValues) {
      const url = resolveUrl(raw, baseUrl);
      if (!url || seen.has(url) || isAdOrDecoration($, element, url)) continue;
      seen.add(url);
      const context = includeUrlIssueEvidence ? `${node.attr('alt') ?? ''} ${node.parent().text()} ${url}` : `${node.attr('alt') ?? ''} ${node.parent().text()}`;
      output.push({ url, issueNo: resolveIssue(context), kind });
    }
  });
  return output;
}

export function parseArticleImageCandidates(html: string, baseUrl: string, selector = 'img'): ImageCandidate[] {
  const $ = load(html);
  return candidatesFromElements($, $(selector), baseUrl, 'article');
}

export function parseGalleryImageCandidates(html: string, baseUrl: string): ImageCandidate[] {
  const $ = load(html);
  const selector = '.gallery img, .photo-list img, .image-list img, [data-gallery] img, a[href*=".jpg"] img, a[href*=".png"] img, img';
  return candidatesFromElements($, $(selector), baseUrl, 'gallery', false);
}

export function parseCarouselImageCandidates(html: string, baseUrl: string): ImageCandidate[] {
  const $ = load(html);
  const selector = '.carousel img, .swiper-slide img, .slides img, [data-carousel] img, [data-slide] img';
  return candidatesFromElements($, $(selector), baseUrl, 'carousel');
}
