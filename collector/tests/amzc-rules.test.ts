import test from 'node:test';
import assert from 'node:assert/strict';
import { AMZC_CANONICAL_HOST, AMZC_COLUMNS, AMZC_FALLBACK_HOST } from '../src/parsing/amzc-rules.js';
import { filterCurrentLotteryContent } from '../src/parsing/content-filter.js';
import { parseArticlePage, parseListPage } from '../src/parsing/html-parser.js';

test('AMZC rules keep the four configured columns on one canonical source', () => {
  assert.equal(AMZC_CANONICAL_HOST, 'b.amzc.cc');
  assert.equal(AMZC_FALLBACK_HOST, 'www.amzc.cc');
  assert.deepEqual(AMZC_COLUMNS.map((item) => item.name), ['金牌彩图', '精版好图', '高级彩图', '挂牌彩图']);
  assert.ok(AMZC_COLUMNS.every((item) => item.parsingRules.siteHost === AMZC_CANONICAL_HOST
    && item.parsingRules.contentPolicy === 'current-lottery'
    && item.parsingRules.articleLinkSelector.includes('article.aspx')));
});

test('AMZC list and image-led detail parse only the primary block', () => {
  const rules = AMZC_COLUMNS[0].parsingRules;
  const listing = parseListPage(`
    <div class="ui-list"><a href="/article.aspx?id=1569">353期开心特码</a></div>
    <div class="footer"><a href="https://ads.invalid/">推广</a><img src="/ad.jpg"></div>`,
  AMZC_COLUMNS[0].listUrl, rules, 353);
  assert.deepEqual(listing.articleUrls, ['https://b.amzc.cc/article.aspx?id=1569']);
  const article = parseArticlePage(`
    <div class="box"><table><tr><td><b>353期开心特码</b></td></tr></table>
      <p style="color:red"><span style="background:yellow">353期往期记录 352期验证内容</span></p>
      <span><img src="http://xamtu.49tu.vip/UploadFiles/pic/2/3763.jpg"></span>
    </div>
    <div class="box"><div class="list-title">生肖属性</div><img src="https://gg.3gx.cc/sx/sxsx1.jpg"></div>
    <div class="footer"><img src="/ad.jpg"></div>`,
  'https://b.amzc.cc/article.aspx?id=1569', rules);
  assert.equal(article.title, '353期开心特码');
  assert.equal(article.issueNo, 353);
  assert.deepEqual(article.imageUrls, ['http://xamtu.49tu.vip/UploadFiles/pic/2/3763.jpg']);
  assert.match(article.body, /353期往期记录 352期验证内容/);
  assert.match(article.bodyHtml ?? '', /<table>/i);
  assert.match(article.bodyHtml ?? '', /color:red/i);
  assert.match(article.bodyHtml ?? '', /background:yellow/i);
  assert.match(article.bodyHtml ?? '', /3763\.jpg/);
});

test('current issue filtering keeps historical records inside a current article', () => {
  const result = filterCurrentLotteryContent({
    title: '354期：葡京赌侠',
    body: '354期：葡京赌侠\n354期 葡京赌侠平特四肖：鼠鸡猴狗 开准\n上一篇：354期：葡京赌侠平特四尾\n353期 葡京赌侠历史内容',
    sourceUrl: 'https://b.amzc.cc/article.aspx?id=11990',
    finalUrl: 'https://b.amzc.cc/article.aspx?id=11990',
    siteHost: AMZC_CANONICAL_HOST,
    currentIssue: 354,
    detectedIssue: 354,
    policy: 'current-lottery',
  });

  assert.equal(result.accepted, true);
  assert.match(result.body, /354期 葡京赌侠平特四肖/);
  assert.match(result.body, /353期 葡京赌侠历史内容/);
});
