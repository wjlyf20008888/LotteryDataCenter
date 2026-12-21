import type { Cheerio } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { normalizeText } from './title-parser.js';

const BLOCK_BODY_ELEMENTS = 'address,article,blockquote,div,dl,dt,dd,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,table,tbody,thead,tfoot,tr,ul';

function removeNonContentBodyNodes(copy: Cheerio<AnyNode>): void {
  copy.find('script,noscript,template,style,iframe,object,embed,form').remove();
  copy.find('*').each((_, element) => {
    const node = copy.find(element as never).first();
    const marker = `${node.attr('id') ?? ''} ${node.attr('class') ?? ''}`;
    if (/(^|[-_\s])(next|prev|previous|pagination|pager|advert|advertisement|ad)([-_\s]|$)/iu.test(marker)) node.remove();
  });
  copy.find('li,a').each((_, element) => {
    const node = copy.find(element as never).first();
    const text = normalizeText(node.text());
    if (/^(上一篇|下一篇|上一页|下一页|返回列表)/u.test(text)) {
      const item = node.closest('li');
      (item.length ? item : node).remove();
    }
  });
}

function readableBodyText(element: Cheerio<AnyNode>): string {
  const copy = element.clone();
  removeNonContentBodyNodes(copy);
  copy.find('br').each((_, node) => { copy.find(node as never).replaceWith('\n'); });
  copy.find('td,th').each((_, node) => { copy.find(node as never).append(' '); });
  copy.find(BLOCK_BODY_ELEMENTS).each((_, node) => { copy.find(node as never).append('\n'); });
  return normalizeText(copy.text());
}

export function extractReadableBodyContent(element: Cheerio<AnyNode>): { body: string; bodyHtml: string } {
  // Preserve tables, inline colour/highlight styles and images while removing
  // executable, navigation and advertisement nodes.
  const htmlCopy = element.clone();
  removeNonContentBodyNodes(htmlCopy);
  return { body: readableBodyText(element), bodyHtml: htmlCopy.html() ?? '' };
}
