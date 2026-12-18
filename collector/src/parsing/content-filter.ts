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
  const next = matches.find((match) => (match.index ?? 0) > start);
  return clean(body.slice(start, next?.index ?? body.length));
}

function isPlaceholderOnly(body: string): boolean {
  const withoutIssueMarkers = body.replace(/(?:第\s*)?\d{1,4}\s*期/g, '');
  const compact = withoutIssueMarkers.replace(/[\s，。,.、:：;；!！?？_\-()（）\[\]【】]/g, '');
  return compact.length === 0 || /^[?？0]+$/.test(compact);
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
  if (isPlaceholderOnly(body)) return { accepted: false, reason: 'placeholder-only', body };
  if (isAdvertisementOnly(body)) return { accepted: false, reason: 'advertisement-only', body };

  const issue = input.detectedIssue ?? resolveIssue(`${input.title}\n${body}`);
  if (input.currentIssue !== undefined && issue === undefined) return { accepted: false, reason: 'current-issue-block-missing', body };
  if (!/[\d]/.test(body) && !lotterySignals.some((signal) => body.includes(signal))) {
    return { accepted: false, reason: 'no-lottery-signal', body };
  }
  return { accepted: true, body };
}

