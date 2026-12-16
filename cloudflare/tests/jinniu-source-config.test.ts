import { describe, expect, it } from 'vitest';
import { validateColumnInput, validateParsingRules, validateSourceInput } from '../src/collection-config';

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
});
