import type { CheerioAPI } from 'cheerio';

export function normalizeText(value: string): string {
  return value
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractArticleTitle($: CheerioAPI, selector: string): string {
  const preferred = $('.big-tit h1').first();
  if (preferred.length) {
    const value = normalizeText(preferred.text());
    if (value) return value.split('\n').map((line) => line.trim()).find(Boolean) ?? value;
  }
  const selected = $(selector);
  const heading = selected.filter((_, element) => $(element as never).is('h1')).first();
  const element = heading.length ? heading : selected.first();
  const value = normalizeText(element.text());
  return value.split('\n').map((line) => line.trim()).find(Boolean) ?? value;
}
