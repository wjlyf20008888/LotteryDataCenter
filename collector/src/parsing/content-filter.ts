import { resolveIssue } from '../current-issue.js';

export type ContentFilterReason =
  | 'external-detail'
  | 'empty-body'
  | 'placeholder-only'
  | 'advertisement-only'
  | 'no-lottery-signal'
  | 'current-issue-block-missing';

export interface ContentFilterInput {
  title: string;
  body: string;
  sourceUrl: string;
  finalUrl: string;
  siteHost?: string;
  currentIssue?: number;
  detectedIssue?: number;
  imageOnly?: boolean;
  imageCount?: number;
  policy?: 'none' | 'current-lottery';
}

export interface ContentFilterResult {
  accepted: boolean;
  reason?: ContentFilterReason;
  body: string;
}

const lotterySignals = [
  '特码', '生肖', '号码', '单双', '波色', '六肖', '六肖', '必中', '二中', '公式', '解码', '漫画', '三肖', '特肖', '平特一肖',
];
const advertisingSignals = ['点击投注', '立即投注', '下载', '客服', '扫码', '推广', '广告', '备用网址', '开户链接'];

function hostOf(value: string): string | undefined {
  try { return new URL(value).hostname.toLowerCase().replace(/\.$/, ''); } catch { return undefined; }
}

function clean(value: string): string {
  return value.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Keep only the block that starts at the requested issue and ends before the
 * next explicit issue marker. This is deliberately structural: it does not
 * interpret poems, predict numbers, or invent content.
 */
export function selectCurrentIssueBlock(body: string, currentIssue: number | undefined): string {
  if (currentIssue === undefined) return clean(body);
  const marker = /(?:第\s*)?(\d{1,4})\s*期/g;
  const matches = [...body.matchAll(marker)];
  const start = matches.find((match) => Number(match[1]) === currentIssue)?.index;
  if (start === undefined) return clean(body);
  // A detail page commonly repeats the current issue in its heading and at
  // the beginning of the actual body.  Only a different issue starts the
  // next historical block; treating the repeated current marker as a
  // boundary truncates the body to the title alone.
  const next = matches.find((match) => (match.index ?? 0) > start && Number(match[1]) !== currentIssue);
  return clean(body.slice(start, next?.index ?? body.length));
}

function compactContent(value: string): string {
  return value
    .replace(/(?:第\s*)?\d{1,4}\s*期/g, '')
    .replace(/(?:已公开|已发布|资料|正文)/g, '')
    .replace(/[\s，。,.、:：;；!！?？_\-()（）\[\]【】「」“”]+/g, '');
}

function isPlaceholderOnly(body: string, title: string): boolean {
  const withoutIssueMarkers = body.replace(/(?:第\s*)?\d{1,4}\s*期/g, '');
  const compact = compactContent(body);
  if (compact.length === 0 || /^[?？0０]+$/.test(compact)) return true;

  // The source uses short status posts such as "四肖八码开？00准" while the
  // real content is published in the primary block/detail.  Keep concrete
  // predictions (for example a zodiac value) but reject these metadata-only
  // placeholders and bodies that merely repeat the title.
  const statusMatch = withoutIssueMarkers.match(/(?:开|出|结果)?[?？0０]+(?:准|中|赢|对|错|√|×)*\s*$/u);
  if (!statusMatch) return false;
  const payload = compactContent(withoutIssueMarkers.slice(0, statusMatch.index));
  const titlePayload = compactContent(title);
  if (!payload || (titlePayload && (payload === titlePayload || payload.includes(titlePayload)))) return true;
  return /^(?:买啥开啥|四肖八码|绝杀三肖|18码中特|三肖四尾|波色\d{1,2}码|精选平特|女王特尾|平特[一二三四]?肖|平特一肖|无错杀料)$/u.test(payload);
}

function isAdvertisementOnly(body: string): boolean {
  const compact = body.replace(/\s/g, '');
  if (!advertisingSignals.some((signal) => compact.includes(signal))) return false;
  const withoutAds = compact.replace(new RegExp(advertisingSignals.join('|'), 'g'), '').replace(/[\p{P}\p{S}\d]+/gu, '');
  return withoutAds.length < 8;
}

export function filterCurrentLotteryContent(input: ContentFilterInput): ContentFilterResult {
  if (input.policy !== 'current-lottery') return { accepted: true, body: input.body };
  const body = selectCurrentIssueBlock(input.body, input.currentIssue);

  const expectedHost = input.siteHost?.toLowerCase().replace(/\.$/, '');
  const finalHost = hostOf(input.finalUrl);
  if (expectedHost && finalHost !== expectedHost) return { accepted: false, reason: 'external-detail', body };
  if (!body) {
    if (input.imageOnly && (input.imageCount ?? 0) > 0 && input.currentIssue !== undefined && input.detectedIssue === input.currentIssue) {
      return { accepted: true, body };
    }
    return { accepted: false, reason: 'empty-body', body };
  }
  if (isPlaceholderOnly(body, input.title)) return { accepted: false, reason: 'placeholder-only', body };
  if (isAdvertisementOnly(body)) return { accepted: false, reason: 'advertisement-only', body };

  const issue = input.detectedIssue ?? resolveIssue(`${input.title}\n${body}`);
  if (input.currentIssue !== undefined && issue === undefined) return { accepted: false, reason: 'current-issue-block-missing', body };
  if (!/[\d]/.test(body) && !lotterySignals.some((signal) => body.includes(signal))) {
    return { accepted: false, reason: 'no-lottery-signal', body };
  }
  return { accepted: true, body };
}

