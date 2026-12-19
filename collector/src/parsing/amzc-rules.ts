import type { ParsingRules } from '../types.js';

/**
 * 澳门中彩网 uses the same list.aspx/article.aspx family as the existing
 * 993345 adapter, but its detail page is image-led: the primary block has a
 * title table followed by the actual image and previous/next links. The
 * selector deliberately excludes the footer, zodiac panel and ad containers.
 */
export const AMZC_CANONICAL_HOST = 'b.amzc.cc';
export const AMZC_FALLBACK_HOST = 'www.amzc.cc';

export interface AmzcColumnRule {
  key: string;
  name: string;
  listUrl: string;
  parsingRules: ParsingRules;
}

// The page has an outer .box containing the whole navigation tree. Requiring
// a direct title table with a <b> and no direct navigation anchor keeps the
// selector on the article block and away from the outer navigation, zodiac
// panel and footer.
const detailBlock = 'div.box:has(> table td b):not(:has(> table td a))';
const detailImage = 'div.box:has(> table td b):not(:has(> table td a)) img';

function column(key: string, name: string, id: number): AmzcColumnRule {
  return {
    key,
    name,
    listUrl: `https://${AMZC_CANONICAL_HOST}/list.aspx?id=${id}`,
    parsingRules: {
      articleLinkSelector: '.ui-list a[href*="article.aspx"],a[href*="article.aspx"]',
      titleSelector: `${detailBlock} table b,${detailBlock} h1,${detailBlock} h2`,
      bodySelector: detailBlock,
      imageSelector: detailImage,
      imageMode: 'article',
      siteHost: AMZC_CANONICAL_HOST,
      contentPolicy: 'current-lottery',
      nextPageSelector: '.ui-page a[href*="list.aspx"]',
      maxPages: 20,
    },
  };
}

export const AMZC_COLUMNS: readonly AmzcColumnRule[] = [
  column('gold-color', '金牌彩图', 102),
  column('premium-images', '精版好图', 96),
  column('advanced-images', '高级彩图', 109),
  column('hanging-color', '挂牌彩图', 112),
] as const;
