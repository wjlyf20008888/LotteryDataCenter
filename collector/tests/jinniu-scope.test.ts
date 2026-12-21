import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeDocumentWritelnScript, hasHydratedArticleBody, hasHydratedSectionBoundary, parseArticlePage, parseListPage } from '../src/parsing/html-parser.js';
import { filterCurrentLotteryContent } from '../src/parsing/content-filter.js';
import { JINNIU_BASE_URL, JINNIU_COMMENT_PROFILE, JINNIU_ORDINARY_COLUMNS, JINNIU_EXCLUDED_COLUMNS } from '../src/parsing/jinniu-rules.js';
import { advanceJinniuCommentCursor, parseJinniuCommentPage } from '../src/comments/jinniu-comments.js';

test('Jinniu scope contains exactly 12 ordinary candidates and seven explicit exclusions', () => {
  assert.equal(JINNIU_ORDINARY_COLUMNS.length, 12);
  assert.equal(JINNIU_ORDINARY_COLUMNS.filter((item) => item.candidateMode === 'direct').length, 7);
  assert.equal(JINNIU_ORDINARY_COLUMNS.filter((item) => item.candidateMode === 'filtered').length, 5);
  assert.equal(JINNIU_EXCLUDED_COLUMNS.length, 7);
  for (const column of JINNIU_ORDINARY_COLUMNS) {
    assert.equal(column.listUrl, JINNIU_BASE_URL);
    assert.equal(column.parsingRules.contentPolicy, 'current-lottery');
    assert.equal(column.parsingRules.siteHost, 'wuujou.8onmt-kne3l-yqdoqc.cyou');
    assert.equal(column.safety.articleLimitMode, 'auto');
    assert.equal(column.safety.imageLimitMode, 'auto');
  }
});

test('homepage section scope does not discover links from another section', () => {
  const html = `<section id="top_10"><div class="list04"><a href="/topic/160693.html">挂牌</a></div></section><section id="top_11"><div class="box"><a href="/topic/216309.html">金牛</a></div></section>`;
  const rules = JINNIU_ORDINARY_COLUMNS[0].parsingRules;
  assert.deepEqual(parseListPage(html, JINNIU_BASE_URL, rules).articleUrls, [`${JINNIU_BASE_URL}topic/160693.html`]);
});

test('empty homepage anchors scope the sibling section until the next anchor', () => {
  const html = `<div id="top_10"></div><table class="dz_title"><tr><td>挂牌解析</td></tr></table><div class="list04"><a href="/topic/350.html">350期挂牌</a></div><div id="top_11"></div><a href="/topic/other.html">其他栏目</a>`;
  const rules = JINNIU_ORDINARY_COLUMNS[0].parsingRules;
  assert.deepEqual(parseListPage(html, JINNIU_BASE_URL, rules).articleUrls, [`${JINNIU_BASE_URL}topic/350.html`]);
});

test('decodes only the source static document.writeln payload and detects the hydrated section', () => {
  const fragment = `<div id="top_10"></div><div class="dz_content"><h3>350期挂牌《托诸空言》</h3><p>350期有效挂牌资料</p></div><div id="top_11"></div>`;
  const encoded = Buffer.from(fragment, 'utf8').toString('base64');
  const decoded = decodeDocumentWritelnScript(`document.writeln(utf8to16(strdecode("${encoded}")));`);
  assert.match(decoded, /350期挂牌/);
  assert.equal(hasHydratedSectionBoundary(decoded, '#top_10'), true);
  assert.equal(decodeDocumentWritelnScript('window.eval("document.writeln(strdecode(\"not-static\"))")'), '');
});

test('does not treat a Jinniu shell main element as hydrated article content', () => {
  assert.equal(hasHydratedArticleBody('<main>导航和页面壳</main>', '.dz_content,article,main', 'wuujou.8onmt-kne3l-yqdoqc.cyou'), false);
  assert.equal(hasHydratedArticleBody('<main>导航</main><div class="topic-content">352期正文</div>', '.dz_content,article,main', 'wuujou.8onmt-kne3l-yqdoqc.cyou'), true);
});

test('hydrated Jinniu static blocks discover current and historical articles without collecting external ads', () => {
  const rules = JINNIU_ORDINARY_COLUMNS[0].parsingRules;
  const html = `<div id="top_10"></div>
    <div class="dz_title"><h3>挂牌解析</h3></div>
    <div class="dz_content"><h3>350期挂牌《托诸空言》</h3><p>350期 本期挂牌资料 特码 12 生肖牛</p><a href="https://ad.example/bet">投注广告</a></div>
    <div class="dz_content"><h3>349期挂牌旧资料</h3><p>349期历史内容 特码 08</p></div>
    <div id="top_11"></div>`;
  const parsed = parseListPage(html, JINNIU_BASE_URL, rules);
  assert.equal(parsed.articleUrls.length, 0);
  assert.equal(parsed.inlineArticles?.length, 1);
  assert.equal(parsed.inlineArticles?.[0]?.article.issueNo, 350);
  assert.match(parsed.inlineArticles?.[0]?.article.body ?? '', /350期/);
  assert.doesNotMatch(parsed.inlineArticles?.[0]?.article.body ?? '', /投注广告/);
  assert.equal(new URL(parsed.inlineArticles?.[0]?.sourceUrl ?? '').hash, '');
  assert.equal(new URL(parsed.inlineArticles?.[0]?.sourceUrl ?? '').searchParams.get('__lcd_inline_block'), '1');
  assert.equal(parsed.inlineArticles?.[1], undefined);
});

test('Jinniu primary containers exclude recommendation links and auxiliary blocks', () => {
  const rules = JINNIU_ORDINARY_COLUMNS.find((item) => item.name === '金牛秘报')!.parsingRules;
  const parsed = parseListPage(`<div id="top_11"></div>
    <div class="box"><a href="/topic/primary.html">352期正一特</a><a href="/topic/primary-2.html">352期正二特</a></div>
    <div class="sj01"><a href="/topic/recommended.html">352期推荐帖子</a></div>
    <div class="dz_content"><h3>352期主内容</h3><p>352期当前资料 特码 12 生肖牛</p></div>
    <div class="dz_content"><h3>352期辅助内容</h3><p>352期辅助资料</p></div>
    <div id="top_12"></div>`, JINNIU_BASE_URL, rules);
  assert.deepEqual(parsed.articleUrls, [`${JINNIU_BASE_URL}topic/primary.html`, `${JINNIU_BASE_URL}topic/primary-2.html`]);
  assert.equal(parsed.inlineArticles?.length, 1);
  assert.match(parsed.inlineArticles?.[0]?.article.body ?? '', /当前资料/);
});

test('static content blocks produce separate articles and never promote the homepage itself', () => {
  const rules = { ...JINNIU_ORDINARY_COLUMNS.find((item) => item.name === '红字解析')!.parsingRules };
  const parsed = parseListPage(`<section id="top_4"><li class="topic-item"><h1>349期红字</h1><div class="article-content">349期有效正文 特码 12</div></li><li class="topic-item"><h1>348期旧资料</h1><div class="article-content">348期历史内容</div></li></section><section id="top_11"><li class="topic-item"><h1>349期其他栏目</h1><div class="article-content">不应采集</div></li></section>`, JINNIU_BASE_URL, rules);
  assert.equal(parsed.articleUrls.length, 0);
  assert.equal(parsed.inlineArticles?.length, 2);
  assert.equal(parsed.inlineArticles?.[0]?.article.title, '349期红字');
});

test('Fax Three Xiao ignores adjacent decoded text blocks because the column is image-only', () => {
  const rules = JINNIU_ORDINARY_COLUMNS.find((item) => item.name === '传真三肖')!.parsingRules;
  const parsed = parseListPage(`<div id="top_14"></div><table class="dz_title"><tr><td>内幕传真图</td></tr></table><a href="/openimg.html?url=https://daai04.example.invalid/current-image"><img data-original="https://daai04.example.invalid/current-image"></a><div class="dz_content"><table><tr><td>352期传真三肖文字块不应建文章</td></tr></table></div><div id="top_15"></div>`, JINNIU_BASE_URL, rules, 352);
  assert.equal(parsed.articleUrls.length, 0);
  assert.equal(parsed.inlineArticles?.length, 1);
  assert.equal(parsed.inlineArticles?.[0]?.article.imageOnly, true);
  assert.deepEqual(parsed.inlineArticles?.[0]?.article.imageUrls, ['https://daai04.example.invalid/current-image']);
});

test('Jinniu image-only section does not fall back to adjacent dz_content', () => {
  const rules = JINNIU_ORDINARY_COLUMNS.find((item) => item.name === '看图找特')!.parsingRules;
  const parsed = parseListPage(`<div id="top_5"></div>
    <table class="dz_title"><tr><td>看图找特</td></tr></table>
    <div><a href="https://external-gallery.invalid/item"><img class="lazyload" data-original="https://daai02.example.invalid/current-image"></a></div>
    <div class="dz_content"><p>352期看图找特文字块不应建文章</p></div>
    <div id="top_6"></div>`, JINNIU_BASE_URL, rules);
  const article = parsed.inlineArticles?.[0]?.article;
  assert.equal(article, undefined);
  assert.deepEqual(parsed.articleUrls, []);
  const parsedWithIssue = parseListPage(`<div id="top_5"></div><table class="dz_title"><tr><td>看图找特</td></tr></table><div><a href="https://external-gallery.invalid/item"><img class="lazyload" data-original="https://daai02.example.invalid/current-image"></a></div><div class="dz_content"><p>352期看图找特文字块不应建文章</p></div><div id="top_6"></div>`, JINNIU_BASE_URL, rules, 352);
  const imageArticle = parsedWithIssue.inlineArticles?.[0]?.article;
  assert.equal(imageArticle?.imageOnly, true);
  assert.equal(imageArticle?.issueNo, 352);
  assert.deepEqual(imageArticle?.imageUrls, ['https://daai02.example.invalid/current-image']);
  assert.equal(imageArticle?.imageCandidates?.length, 1);
  assert.match(parsedWithIssue.inlineArticles?.[0]?.sourceUrl ?? '', /__lcd_inline_section=top_5/u);
});

test('Jinniu image-only sections create current-issue image containers', () => {
  const imageRules = JINNIU_ORDINARY_COLUMNS.find((item) => item.name === '看图找特')!.parsingRules;
  const imageOnly = parseListPage(`<div id="top_5"></div>
    <table class="dz_title"><tr><td>澳门金牛论坛『看图找特』</td></tr></table>
    <div><a href="https://external-gallery.invalid/item"><img class="lazyload" data-original="https://daai02.example.invalid/current-image"></a></div>
    <div id="top_6"></div>`, JINNIU_BASE_URL, imageRules, 352);
  assert.equal(imageOnly.inlineArticles?.length, 1);
  assert.equal(imageOnly.inlineArticles?.[0]?.article.imageOnly, true);
  assert.equal(imageOnly.inlineArticles?.[0]?.article.issueNo, 352);
  assert.equal(imageOnly.inlineArticles?.[0]?.article.body, '');
  assert.deepEqual(imageOnly.inlineArticles?.[0]?.article.imageUrls, ['https://daai02.example.invalid/current-image']);

  const faxRules = JINNIU_ORDINARY_COLUMNS.find((item) => item.name === '传真三肖')!.parsingRules;
  const fax = parseListPage(`<div id="top_14"></div>
    <table class="dz_title"><tr><td>澳门金牛论坛『内幕传真图』</td></tr></table>
    <a href="/openimg.html?url=https://daai04.example.invalid/current-image"><img class="lazyload" data-original="https://daai04.example.invalid/current-image"></a>
    <div id="top_15"></div>`, JINNIU_BASE_URL, faxRules, 352);
  assert.equal(fax.inlineArticles?.length, 1);
  assert.equal(fax.inlineArticles?.[0]?.article.imageOnly, true);
  assert.equal(fax.inlineArticles?.[0]?.article.issueNo, 352);
  assert.deepEqual(fax.inlineArticles?.[0]?.article.imageUrls, ['https://daai04.example.invalid/current-image']);
});

test('image-only Jinniu columns ignore adjacent topic links and text blocks', () => {
  const faxRules = JINNIU_ORDINARY_COLUMNS.find((item) => item.name === '传真三肖')!.parsingRules;
  const parsed = parseListPage(`<div id="top_14"></div>
    <table class="dz_title"><tr><td>澳门金牛论坛『内幕传真图』</td></tr></table>
    <a href="/openimg.html?url=https://daai04.example.invalid/current-image"><img data-original="https://daai04.example.invalid/current-image"></a>
    <div class="dz_content"><h3>352期文字块不应建文章</h3><p>外围历史说明</p></div>
    <a href="/topic/390166.html">推荐稳定六肖</a>
    <div id="top_15"></div>`, JINNIU_BASE_URL, faxRules, 352);
  assert.deepEqual(parsed.articleUrls, []);
  assert.equal(parsed.inlineArticles?.length, 1);
  assert.equal(parsed.inlineArticles?.[0]?.article.imageOnly, true);
  assert.deepEqual(parsed.inlineArticles?.[0]?.article.imageUrls, ['https://daai04.example.invalid/current-image']);
});

test('Jinniu detail content without an article heading gets a current-issue title', () => {
  const rules = JINNIU_ORDINARY_COLUMNS[0].parsingRules;
  const parsed = parseArticlePage(
    '<div class="dz_content"><table><tr><td><strong>350期18码</strong>：13.37.49</td></tr></table></div>',
    JINNIU_BASE_URL,
    rules,
  );
  assert.equal(parsed.title, '350期资料');
  assert.match(parsed.body, /350期18码/);
  assert.equal(parsed.issueNo, 350);
});

test('Jinniu topic detail pages use title and topic-content instead of legacy selectors', () => {
  const rules = {
    ...JINNIU_ORDINARY_COLUMNS[0].parsingRules,
    titleSelector: '.big-tit h1,h1,.article-title,.post-title',
    bodySelector: '.big-con,.article-content,.post-content,.dz_content,article,main',
    issueSelector: '.big-tit h1,h1,.article-title,.post-title',
    imageSelector: '.big-con img,.article-content img,.post-content img,article img',
  };
  const parsed = parseArticlePage(
    `<div class="topbar"><div class="title">查看帖子</div></div>
     <div class="title"><p><span class="badge">高手帖</span>351期<span class="title">【琴棋书画】中中中</span></p></div>
     <div class="topic-content"><p>346期历史记录</p><p>351期当前正文 特码 12 生肖牛</p><img src="/images/current.jpg"></div>`,
    `${JINNIU_BASE_URL}topic/453620.html`,
    rules,
  );
  assert.equal(parsed.title, '高手帖351期【琴棋书画】中中中');
  assert.equal(parsed.issueNo, 351);
  assert.match(parsed.body, /351期当前正文/);
  assert.deepEqual(parsed.imageUrls, [`${JINNIU_BASE_URL}images/current.jpg`]);
});

test('Jinniu detail issue detection falls back to parent context when legacy selectors are absent', () => {
  const rules = {
    ...JINNIU_ORDINARY_COLUMNS.find((item) => item.name === '看图找特')!.parsingRules,
    titleSelector: '.legacy-title',
    bodySelector: '.legacy-body,.topic-content',
    issueSelector: '.legacy-issue',
  };
  const parsed = parseArticlePage(
    `<div class="page-title">看图找特栏目</div>
     <article><div class="topic-content"><p>351期看图找特</p><p>本期有效正文 特码 12 生肖牛</p></div></article>`,
    `${JINNIU_BASE_URL}topic/351.html`,
    rules,
  );
  assert.equal(parsed.issueNo, 351);
  assert.match(parsed.body, /351期看图找特/);
});

test('current issue filter preserves historical records and rejects placeholders', () => {
  const accepted = filterCurrentLotteryContent({
    title: '349期挂牌解析',
    body: '349期\n本期特码 12，生肖牛\n348期历史结果 08',
    sourceUrl: `${JINNIU_BASE_URL}topic/1.html`,
    finalUrl: `${JINNIU_BASE_URL}topic/1.html`,
    siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou',
    currentIssue: 349,
    detectedIssue: 349,
    policy: 'current-lottery',
  });
  assert.equal(accepted.accepted, true);
  assert.match(accepted.body, /349期/);
  assert.match(accepted.body, /348期历史结果 08/);

  const placeholder = filterCurrentLotteryContent({
    title: '349期正版玄机',
    body: '349期\n？00',
    sourceUrl: `${JINNIU_BASE_URL}topic/2.html`,
    finalUrl: `${JINNIU_BASE_URL}topic/2.html`,
    siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou',
    currentIssue: 349,
    detectedIssue: 349,
    policy: 'current-lottery',
  });
  assert.equal(placeholder.accepted, false);
  assert.equal(placeholder.reason, 'placeholder-only');

  const sourcePlaceholder = filterCurrentLotteryContent({
    title: '352期四肖八码',
    body: '352期:四肖八码开？00准',
    sourceUrl: `${JINNIU_BASE_URL}topic/3.html`,
    finalUrl: `${JINNIU_BASE_URL}topic/3.html`,
    siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou',
    currentIssue: 352,
    detectedIssue: 352,
    policy: 'current-lottery',
  });
  assert.equal(sourcePlaceholder.accepted, false);
  assert.equal(sourcePlaceholder.reason, 'placeholder-only');

  const concrete = filterCurrentLotteryContent({
    title: '352期平特一肖',
    body: '352期:平特①肖【兔】开00准',
    sourceUrl: `${JINNIU_BASE_URL}topic/4.html`,
    finalUrl: `${JINNIU_BASE_URL}topic/4.html`,
    siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou',
    currentIssue: 352,
    detectedIssue: 352,
    policy: 'current-lottery',
  });
  assert.equal(concrete.accepted, true);
});

test('current issue filter accepts an explicitly selected image-only current block', () => {
  const result = filterCurrentLotteryContent({
    title: '352期资料',
    body: '',
    sourceUrl: `${JINNIU_BASE_URL}?__lcd_image_block=1`,
    finalUrl: `${JINNIU_BASE_URL}?__lcd_image_block=1`,
    siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou',
    currentIssue: 352,
    detectedIssue: 352,
    imageOnly: true,
    imageCount: 1,
    policy: 'current-lottery',
  });
  assert.equal(result.accepted, true);
  assert.equal(result.body, '');
});

test('current issue filter rejects an external final detail page but permits external CDN images later', () => {
  const result = filterCurrentLotteryContent({
    title: '349期资料',
    body: '349期 特码 12 生肖牛',
    sourceUrl: `${JINNIU_BASE_URL}topic/3.html`,
    finalUrl: 'https://external.example/details/3',
    siteHost: 'wuujou.8onmt-kne3l-yqdoqc.cyou',
    currentIssue: 349,
    detectedIssue: 349,
    policy: 'current-lottery',
  });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'external-detail');
});

test('comment parser keeps rendered .ecomment data and ignores outer-page promotions', () => {
  const html = `<div id="lgyPl_v2_id"><span id="lgyPl_v2_comment_total">39642</span>
    <a href="https://ad.example/">推广</a>
    <div class="ecomment"><span class="ecommentauthor">关注者</span><span class="ecommenttime">17分钟前</span><div class="ecommentcontent">349期 特码 12，值得继续观察。</div></div>
    <div class="ecomment"><span class="ecommentauthor">广告号</span><span class="ecommenttime">16分钟前</span><div class="ecommentcontent">点击投注 https://ad.example</div></div>
    <a href="/pinglun.html?page=2">2</a></div>`;
  const parsed = parseJinniuCommentPage(html, `${JINNIU_BASE_URL}pinglun.html?page=1`, JINNIU_COMMENT_PROFILE, { currentIssue: 349 });
  assert.equal(parsed.visibleTotal, 39642);
  assert.equal(parsed.comments.length, 1);
  assert.equal(parsed.comments[0].author, '关注者');
  assert.equal(parsed.comments[0].category, 'current-lottery');
  assert.equal(parsed.nextPageUrl, `${JINNIU_BASE_URL}pinglun.html?page=2`);
  const cursor = advanceJinniuCommentCursor(parsed, `${JINNIU_BASE_URL}pinglun.html?page=1`, '2026-12-15T12:00:00.000Z');
  assert.equal(cursor.pageUrl, `${JINNIU_BASE_URL}pinglun.html?page=2`);
  assert.equal(cursor.schemaVersion, 1);
});

test('comment filters support nickname, watchlist, blocklist and keyword selection', () => {
  const html = `<div id="lgyPl_v2_id"><div class="ecomment"><span class="ecommentauthor">名单用户</span><span class="ecommenttime">现在</span><div class="ecommentcontent">关注 349期 特码 12</div></div><div class="ecomment"><span class="ecommentauthor">屏蔽用户</span><span class="ecommenttime">现在</span><div class="ecommentcontent">349期 特码 13</div></div></div>`;
  const parsed = parseJinniuCommentPage(html, `${JINNIU_BASE_URL}pinglun.html`, JINNIU_COMMENT_PROFILE, { currentIssue: 349, watchlist: ['名单用户'], blocklist: ['屏蔽用户'], includeKeywords: ['关注'] });
  assert.equal(parsed.comments.length, 1);
  assert.equal(parsed.comments[0].author, '名单用户');
});

test('comment categories distinguish current, prior and future issues', () => {
  const html = `<div id="lgyPl_v2_id">
    <div class="ecomment"><span class="ecommentauthor">本期</span><span class="ecommenttime">现在</span><div class="ecommentcontent">355期 特码 12</div></div>
    <div class="ecomment"><span class="ecommentauthor">往期</span><span class="ecommenttime">现在</span><div class="ecommentcontent">350期 特码 12</div></div>
    <div class="ecomment"><span class="ecommentauthor">未来</span><span class="ecommenttime">现在</span><div class="ecommentcontent">356期 特码 12</div></div>
  </div>`;
  const parsed = parseJinniuCommentPage(html, `${JINNIU_BASE_URL}pinglun.html`, JINNIU_COMMENT_PROFILE, { currentIssue: 355 });
  assert.deepEqual(parsed.comments.map((item) => item.category), ['current-lottery']);
});
