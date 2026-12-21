import { describe, expect, it } from 'vitest';
import { classifyLottery, parseArticle, parseListing } from '../src/parsers/993345';

const baseUrl = 'https://993345.com';

describe('993345 parser', () => {
  it('parses ASP list links and pagination', () => {
    const html = `<div><a href="article.aspx?id=2147464449">338期:澳门正版图文挂牌[挂08]</a><a href="list.aspx?id=1&page=2">下一页</a></div>`;
    const result = parseListing(html, baseUrl, '挂牌图文', 1);
    expect(result.articles[0]).toMatchObject({ sourceArticleId: '2147464449', issueNo: 338 });
    expect(result.hasNextPage).toBe(true);
  });

  it('extracts article body and HTTPS images', () => {
    const html = `<div class="big-con"><div class="big-tit"><h1>338期:澳门正版图文挂牌[挂08]</h1></div><p>新澳门 2026年12月04日</p><a href="https://amgp.vip/amgp/338.jpg"><img src="https://amgp.vip/amgp/338.jpg"></a><section class="next-prev"><ul><li><a href="old">上一篇：旧文</a></li><li><a href="new">下一篇：新文</a></li></ul></section></div>`;
    const result = parseArticle(html, '2147464449', baseUrl, '挂牌图文');
    expect(result.title).toContain('338期');
    expect(result.imageUrls).toEqual(['https://amgp.vip/amgp/338.jpg']);
    expect(result.lotteryId).toBe('new_macau_mark_six');
    expect(result.archiveDate).toBe('2026-12-04');
    expect(result.bodyText).not.toContain('上一篇');
    expect(result.bodyText).not.toContain('下一篇');
    expect(result.bodyHtml).not.toContain('next-prev');
  });

  it('does not silently accept ambiguous or old/HK content', () => {
    expect(classifyLottery('澳门六合彩挂牌')).toBe('pending_review');
    expect(classifyLottery('香港六合彩资料')).toBe('rejected');
    expect(classifyLottery('新澳门六合彩资料')).toBe('approved');
  });
});

