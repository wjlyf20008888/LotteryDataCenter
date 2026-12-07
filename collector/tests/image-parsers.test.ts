import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArticleImageCandidates, parseCarouselImageCandidates, parseGalleryImageCandidates } from '../src/parsing/image-parsers.js';

const html = `<div class="big-con"><p>341期正文</p><img data-src="https://xamtu.49tu.vip/UploadFiles/pic/341.png" alt="341期彩图"><img src="https://gg.3gx.cc/ad.jpg" class="banner"></div><div class="carousel"><img src="https://tk.tutu.finance/aomen/2026/col/341/a.jpg" alt="341期"><img src="https://tk.tutu.finance/aomen/2026/col/340/b.jpg" alt="340期"></div>`;

test('article parser handles lazy attributes and skips ad images', () => {
  const candidates = parseArticleImageCandidates(html, 'https://993345.com/article.aspx?id=1', '.big-con img');
  assert.deepEqual(candidates.map((item) => item.url), ['https://xamtu.49tu.vip/UploadFiles/pic/341.png']);
  assert.equal(candidates[0].issueNo, 341);
});

test('gallery and carousel parsers expose candidates without downloading bytes', () => {
  assert.equal(parseGalleryImageCandidates(html, 'https://993345.com/tk.aspx?id=040').length, 3);
  const carousel = parseCarouselImageCandidates(html, 'https://993345.com/tk.aspx?id=040');
  assert.deepEqual(carousel.map((item) => item.issueNo), [341, 340]);
});

test('independent gallery parsing never treats an image URL path as issue evidence', () => {
  const candidates = parseGalleryImageCandidates('<img src="https://tk.tutu.finance/aomen/2026/col/341/djyc.jpg" alt="刘半仙">', 'https://993345.com/tk.aspx?id=040');
  assert.equal(candidates[0]?.issueNo, undefined);
});
