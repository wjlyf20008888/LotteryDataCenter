import { describe, expect, it } from 'vitest';
import { normalizeCollectorRules, validateColumnInput, validateParsingRules, validateSourceInput } from '../src/collection-config';

const baseUrl = 'https://wuujou.8onmt-kne3l-yqdoqc.cyou:17466/';

describe('Jinniu source registration contract', () => {
  it('keeps non-default HTTPS ports denied unless explicitly allowlisted', () => {
    expect(() => validateSourceInput({ sourceKey: 'jinniu', name: '金牛版', baseUrl })).toThrow(/public HTTPS URL/);
    const source = validateSourceInput(
      { sourceKey: 'jinniu', name: '金牛版', baseUrl },
      { allowPublicHttpsPorts: [17466], allowPublicHttpsHosts: ['wuujou.8onmt-kne3l-yqdoqc.cyou'] },
    );
    expect(source.baseUrl).toBe(baseUrl);
    expect(() => validateSourceInput(
      { sourceKey: 'other', name: 'other', baseUrl: 'https://other.example:17466/' },
      { allowPublicHttpsPorts: [17466], allowPublicHttpsHosts: ['wuujou.8onmt-kne3l-yqdoqc.cyou'] },
    )).toThrow(/public HTTPS URL/);
  });

  it('preserves source section and current-lottery filtering rules in rules_json', () => {
    const rules = validateParsingRules({
      articleLinkSelector: 'a[href*="/topic/"]',
      titleSelector: 'h1',
      bodySelector: 'article',
      siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou',
      listScopeSelector: '#top_10',
      staticBlockSelector: '.topic-item',
      contentPolicy: 'current-lottery',
    });
    expect(rules).toMatchObject({ siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou', listScopeSelector: '#top_10', staticBlockSelector: '.topic-item', contentPolicy: 'current-lottery' });
  });

  it('applies the exact host and port allowlist to column list URLs too', () => {
    const column = validateColumnInput({
      columnKey: '挂牌解析',
      name: '挂牌解析',
      listUrl: baseUrl,
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'article' },
    }, { allowPublicHttpsPorts: [17466], allowPublicHttpsHosts: ['wuujou.8onmt-kne3l-yqdoqc.cyou'] });
    expect(column.listUrl).toBe(baseUrl);
    expect(() => validateColumnInput({
      columnKey: 'bad', name: 'bad', listUrl: 'https://other.example:17466/',
      parsingRules: { articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'article' },
    }, { allowPublicHttpsPorts: [17466], allowPublicHttpsHosts: ['wuujou.8onmt-kne3l-yqdoqc.cyou'] })).toThrow(/public HTTPS URL/);
  });
  it('normalizes simplified Jinniu rows before building a Collector task', () => {
    const rules = normalizeCollectorRules('传真三肖', {
      articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'article',
    });
    expect(rules).toMatchObject({
      articleLinkSelector: 'a[href*="/topic/"]', parserMode: 'article', imageMode: 'article',
      listScopeSelector: '#top_14', siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou',
      contentPolicy: 'current-lottery', staticBlockSelector: '.dz_content,.topic-item,.list-item,li[data-issue]',
      imageOnlyBlockSelector: 'table.dz_title:first-of-type + a[href*="/openimg.html"]', maxPages: 20,
    });
  });

  it('keeps primary Jinniu sections separate from recommendation blocks', () => {
    expect(normalizeCollectorRules('挂牌解析', {
      articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'article',
    })).toMatchObject({
      articleLinkSelector: '.list04 a[href*="/topic/"]',
      listScopeSelector: '#top_10',
      staticBlockSelector: '.dz_content',
      staticBlockLimit: 1,
    });
    expect(normalizeCollectorRules('金牛秘报', {
      articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'article',
    }).articleLinkSelector).toBe('.box a[href*="/topic/"]');
  });

  it('leaves the dedicated comment column out of article normalization', () => {
    const rules = { articleLinkSelector: '.ecomment', titleSelector: '.ecommentauthor', bodySelector: '.ecommentcontent' };
    expect(normalizeCollectorRules('多说评论', rules)).toEqual(rules);
  });

  it('normalizes all namespaced AMZC columns to the real list and primary detail block', () => {
    for (const key of ['amzc-gold-color', 'amzc-premium-images', 'amzc-advanced-images', 'amzc-hanging-color']) {
      expect(normalizeCollectorRules(key, {
        articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'article',
      })).toMatchObject({
        articleLinkSelector: 'a[href*="article.aspx?id="]',
        bodySelector: 'div.box:has(> table td b):not(:has(> table td a))',
        imageSelector: 'div.box:has(> table td b):not(:has(> table td a)) img',
        listScopeSelector: 'div.white-box:has(> .list-title)',
        siteHost: 'b.amzc.cc', contentPolicy: 'current-lottery', imageMode: 'article',
      });
    }
  });

  it('reuses the AMZC adapter for newly registered namespaced columns', () => {
    const rules = normalizeCollectorRules('amzc-gallery-86', {
      articleLinkSelector: 'a', titleSelector: 'h1', bodySelector: 'body',
    });
    expect(rules).toMatchObject({
      articleLinkSelector: 'a[href*="article.aspx?id="]',
      listScopeSelector: 'div.white-box:has(> .list-title)',
      siteHost: 'b.amzc.cc',
      contentPolicy: 'current-lottery',
      imageMode: 'article',
    });
  });
});
