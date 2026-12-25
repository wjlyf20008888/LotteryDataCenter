import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArticlePage, parseListPage } from '../src/parsing/html-parser.js';
import { parseForumPostPage } from '../src/parsing/forum-parser.js';
import { resolveGalleryIssue } from '../src/parsing/gallery-issue-resolver.js';
import { forumArticleIdentity } from '../src/collector.js';
import type { CollectorTask } from '../src/types.js';

const rules = {
  articleLinkSelector: 'a.detail',
  titleSelector: '.big-tit,h1',
  bodySelector: '.big-con',
  imageSelector: '.big-con img',
} as const;

test('prefers .big-tit h1 and excludes a page announcement from the title', () => {
  const parsed = parseArticlePage('<div class="big-tit">页面提示语<h1>341期：&amp; 精选</h1></div><h1>网站公告</h1><div class="big-con">正文</div>', 'https://993345.com/article.aspx?id=1', rules);
  assert.equal(parsed.title, '341期：& 精选');
});

test('title fallback handles missing preferred node, whitespace and multiple h1 elements', () => {
  const parsed = parseArticlePage('<h1>  341期：普通标题  </h1><h1>其他标题</h1><div class="big-con">正文</div>', 'https://993345.com/article.aspx?id=2', rules);
  assert.equal(parsed.title, '341期：普通标题');
  assert.throws(() => parseArticlePage('<div class="big-con">正文</div>', 'https://993345.com/article.aspx?id=3', rules), /title/);
});

test('derives a safe issue title when a script-hydrated article has no title node', () => {
  const parsed = parseArticlePage(
    '<title>金牛版-唯一官网</title><div class="big-con">350期挂牌资料：正文内容</div>',
    'https://wuujou.8onmt-kne3l-yqdoqc.cyou:17466/topic/160628.html',
    { ...rules, bodySelector: '.big-con', contentPolicy: 'current-lottery' },
  );
  assert.equal(parsed.title, '350期资料');
  assert.equal(parsed.issueNo, 350);
});

test('normalizes a published timestamp as UTC while parsing the source local time as Beijing time', () => {
  const parsed = parseArticlePage(
    '<div class="big-tit"><h1>341期：日期测试</h1></div><time class="date">2026年12月07日 08:02</time><div class="big-con">正文</div>',
    'https://993345.com/article.aspx?id=3',
    { ...rules, dateSelector: '.date' },
  );
  assert.equal(parsed.publishedAt, '2026-12-07T00:02:00.000Z');
  const withoutDate = parseArticlePage('<h1>341期：无日期</h1><div class="big-con">正文</div>', 'https://993345.com/article.aspx?id=4', rules);
  assert.equal(withoutDate.publishedAt, undefined);
  const explicitUtc = parseArticlePage('<h1>341期：UTC日期</h1><time class="date">2026-12-07T08:02:00.000Z</time><div class="big-con">正文</div>', 'https://993345.com/article.aspx?id=5', { ...rules, dateSelector: '.date' });
  assert.equal(explicitUtc.publishedAt, '2026-12-07T08:02:00.000Z');
});

test('forum parser supports a single text-only post and current issue filtering', () => {
  const forumRules = { ...rules, parserMode: 'forum' as const, forumPageMode: 'single' as const };
  const html = '<div class="big-tit"><h1>341期：精华帖子</h1></div><div class="big-con">第一段&nbsp;正文<br>第二段</div>';
  assert.deepEqual(parseListPage(html, 'https://993345.com/bbs.aspx?id=001', forumRules).articleUrls, ['https://993345.com/bbs.aspx?id=001']);
  const parsed = parseForumPostPage(html, 'https://993345.com/bbs.aspx?id=001', forumRules);
  assert.equal(parsed.issueNo, 341);
  assert.match(parsed.body, /第一段/);
  assert.equal(parsed.imageCandidates?.length, 0);
});

test('forum single mode expands an index page before parsing child pages', () => {
  const forumRules = { ...rules, parserMode: 'forum' as const, forumPageMode: 'single' as const };
  const html = '<a class="detail" href="/bbs.aspx?id=001">精华一</a><a class="detail" href="/bbs.aspx?id=002">精华二</a>';
  assert.deepEqual(parseListPage(html, 'https://993345.com/', forumRules).articleUrls, [
    'https://993345.com/bbs.aspx?id=001',
    'https://993345.com/bbs.aspx?id=002',
  ]);
});

test('forum parser resolves the newest issue in a cumulative single post', () => {
  const forumRules = { ...rules, parserMode: 'forum' as const, forumPageMode: 'single' as const };
  const html = '<div class="big-tit"><h1>资料汇总</h1></div><div class="big-con">第345期：旧记录<br>第346期：当前记录</div>';
  const parsed = parseForumPostPage(html, 'https://993345.com/bbs.aspx?id=001', forumRules);
  assert.equal(parsed.issueNo, 346);
});

test('forum rolling listing identity includes the detected issue and cannot overwrite a prior issue', () => {
  const task = { parsingRules: { parserMode: 'forum', forumPageMode: 'single' } } as CollectorTask;
  const url = 'https://993345.com/bbs.aspx?id=001';
  assert.equal(forumArticleIdentity(task, url, 346), `${url}#issue-346`);
  assert.notEqual(forumArticleIdentity(task, url, 347), forumArticleIdentity(task, url, 346));
  assert.equal(forumArticleIdentity({ parsingRules: {} } as CollectorTask, url, 346), url);
});

test('current-lottery article pages also use an issue-scoped identity when URLs roll forward', () => {
  const task = { parsingRules: { parserMode: 'article', contentPolicy: 'current-lottery' } } as CollectorTask;
  const url = 'https://b.amzc.cc/article.aspx?id=1438';
  assert.equal(forumArticleIdentity(task, url, 359), `${url}#issue-359`);
  assert.equal(forumArticleIdentity(task, url, undefined), url);
});

test('strict gallery resolver accepts visible matching evidence and rejects URL-only evidence', () => {
  assert.equal(resolveGalleryIssue({ currentIssue: 341, pageText: '标题 341期', imageText: '341期 图片' }).accepted, true);
  assert.equal(resolveGalleryIssue({ currentIssue: 341, pageText: '标题 341期', imageText: '图片文件' }).reason, 'unknown-image-issue');
  assert.equal(resolveGalleryIssue({ currentIssue: 341, pageText: '标题 341期', imageText: '340期 图片' }).reason, 'issue-mismatch');
  assert.equal(resolveGalleryIssue({ currentIssue: 341, pageText: '标题', imageText: 'https://tk.tutu.finance/aomen/2026/col/341/x.jpg' }).reason, 'unknown-page-issue');
});
