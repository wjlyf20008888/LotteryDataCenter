/**
 * Extract issue records from one article body.
 *
 * This module deliberately does not build a ten-issue window and does not
 * manufacture missing records. It only returns issue blocks that are present
 * in the supplied article and contain substantive body text.
 */

export type FullTenPlusRecordMark = 'prediction' | 'observed';

export interface FullTenPlusArticleInput {
  issueNo: number;
  title?: string;
  bodyText?: string;
  body?: string;
  bodyHtml?: string;
}

export interface FullTenPlusRecord {
  issueNo: number;
  mark: FullTenPlusRecordMark;
  /** Body content with the issue heading removed. */
  bodyText: string;
  /** The source block, including its issue heading, after safe HTML cleanup. */
  rawText: string;
  /** One-based source block position before duplicate resolution. */
  sourceIndex: number;
}

export type FullTenPlusIgnoredReason =
  | 'invalid_issue'
  | 'empty_body'
  | 'issue_reference_only'
  | 'placeholder'
  | 'navigation';

export interface FullTenPlusIgnoredBlock {
  issueNo?: number;
  reason: FullTenPlusIgnoredReason;
  rawText: string;
  sourceIndex: number;
}

export interface FullTenPlusExtraction {
  articleIssueNo: number;
  records: FullTenPlusRecord[];
  issueNos: number[];
  duplicateIssueNos: number[];
  ignored: FullTenPlusIgnoredBlock[];
  isTenPlus: boolean;
}

interface ParsedBlock {
  issueNo: number;
  issueYear?: number;
  heading: string;
  contentLines: string[];
  rawLines: string[];
  sourceIndex: number;
}

interface Candidate extends FullTenPlusRecord {
  score: number;
}

const ISSUE_HEADER = /^\s*(?:(20\d{2})\s*年\s*)?(?:第\s*)?(\d{1,4})\s*期(?:\s*[：:、,，|｜\-—]?\s*(.*))?\s*$/u;
const NAVIGATION = /^(?:上一篇|下一篇|上篇|下篇)\s*(?:[：:]|$)/u;
const PLACEHOLDER_ONLY = /^(?:暂无(?:资料|内容|记录)?|待(?:更新|补|采集|确认)|缺(?:期|失|资料)?|漏(?:期|采)?|无(?:资料|内容|记录)?|空|[-—_.…]+|n\/a)$/iu;
const ISSUE_REFERENCE_ONLY = /^(?:(?:第\s*)?\d{1,4}\s*期(?:资料|内容|文章)?|(?:请\s*)?(?:参阅|参考|查看|详见|见)\s*(?:(?:第\s*)?\d{1,4}\s*期)?|同上|上期|上一期|下期|下一期)$/u;

function cleanSourceText(value: string): string {
  return value
    .replace(/\r\n?/gu, '\n')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/giu, '\n')
    .replace(/<[^>]*>/gu, '')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'");
}

function normalizeLine(value: string): string {
  return value.replace(/[\u200b\u200c\u200d\ufeff]/gu, '').trim();
}

function meaningfulContent(lines: string[]): { text: string; reason?: FullTenPlusIgnoredReason } {
  const normalized = lines.map(normalizeLine).filter(Boolean);
  if (!normalized.length) return { text: '', reason: 'empty_body' };

  const compact = normalized.join(' ').replace(/[\s\u3000]+/gu, ' ').trim();
  if (!compact) return { text: '', reason: 'empty_body' };
  if (normalized.every((line) => ISSUE_REFERENCE_ONLY.test(line))) {
    return { text: '', reason: 'issue_reference_only' };
  }
  if (normalized.every((line) => PLACEHOLDER_ONLY.test(line))) {
    return { text: '', reason: 'placeholder' };
  }

  // A block that only says it is a missing/omitted issue is not a real body
  // record. Do not turn this into a synthetic missing slot.
  if (normalized.length === 1 && /^(?:漏期|缺期|漏采|未采集|未更新|暂无内容|暂无资料)$/u.test(compact)) {
    return { text: '', reason: 'placeholder' };
  }

  const substantive = compact
    .replace(/(?:第\s*)?\d{1,4}\s*期/gu, '')
    .replace(/[\s\u3000:：,，。.!！?？;；、|｜()（）[\]【】{}「」『』\-—_]+/gu, '');
  if (!substantive) return { text: '', reason: 'issue_reference_only' };
  return { text: normalized.join('\n') };
}

function bodySource(article: FullTenPlusArticleInput): string {
  if (typeof article.bodyText === 'string') return article.bodyText;
  if (typeof article.body === 'string') return article.body;
  return typeof article.bodyHtml === 'string' ? article.bodyHtml : '';
}

function parseBlocks(article: FullTenPlusArticleInput): { blocks: ParsedBlock[]; ignored: FullTenPlusIgnoredBlock[]; encounteredIssueNos: number[] } {
  const lines = cleanSourceText(bodySource(article)).split('\n');
  const blocks: ParsedBlock[] = [];
  const ignored: FullTenPlusIgnoredBlock[] = [];
  const encounteredIssueNos: number[] = [];
  let current: ParsedBlock | undefined;

  const finish = () => {
    if (!current) return;
    const rawText = current.rawLines.map(normalizeLine).filter(Boolean).join('\n');
    const content = meaningfulContent(current.contentLines);
    if (content.reason) {
      ignored.push({ issueNo: current.issueNo, reason: content.reason, rawText, sourceIndex: current.sourceIndex });
    } else {
      current.contentLines = [content.text];
      blocks.push(current);
    }
    current = undefined;
  };

  for (const rawLine of lines) {
    const line = normalizeLine(rawLine);
    if (!line) continue;
    if (NAVIGATION.test(line)) {
      finish();
      ignored.push({ reason: 'navigation', rawText: line, sourceIndex: lines.indexOf(rawLine) + 1 });
      break;
    }
    const match = line.match(ISSUE_HEADER);
    if (match) {
      finish();
      const issueNo = Number(match[2]);
      if (!Number.isSafeInteger(issueNo) || issueNo <= 0 || issueNo > 9999) {
        ignored.push({ reason: 'invalid_issue', rawText: line, sourceIndex: lines.indexOf(rawLine) + 1 });
        continue;
      }
      encounteredIssueNos.push(issueNo);
      const tail = (match[3] ?? '').trim();
      current = {
        issueNo,
        issueYear: match[1] ? Number(match[1]) : undefined,
        heading: line,
        contentLines: tail ? [tail] : [],
        rawLines: [line],
        sourceIndex: lines.indexOf(rawLine) + 1,
      };
      continue;
    }
    if (current) {
      current.contentLines.push(line);
      current.rawLines.push(line);
    }
  }
  finish();
  return { blocks, ignored, encounteredIssueNos };
}

function candidateScore(value: string): number {
  const compact = value.replace(/[\s\u3000]+/gu, '');
  // Articles commonly repeat their title as a second header for the current
  // issue.  That title can be longer than the actual prediction line, but it
  // is not the prediction block.  Prefer a block with an explicit prediction
  // result marker and a label/value separator, while retaining length as the
  // tie-breaker for real duplicate content.
  const resultMarker = /(?:开|開)\s*(?:\?{1,2}|？{1,2}|\d{1,2}|准|準|对|對)/u.test(value) ? 10000 : 0;
  const labeledValue = /[：:]\s*[【\[][^】\]]+[】\]]/u.test(value) ? 2000 : 0;
  return resultMarker + labeledValue + compact.length + Math.min(20, value.split('\n').length * 2);
}

/**
 * Extract all valid issue blocks from one article. The result is intentionally
 * not capped at ten: callers can distinguish exactly-ten from ten-plus data,
 * while non-consecutive issue numbers remain visible without invented gaps.
 */
export function extractFullTenPlusRecords(article: FullTenPlusArticleInput): FullTenPlusExtraction {
  const articleIssueNo = Number(article.issueNo);
  const parsed = parseBlocks(article);
  const duplicateIssueNos: number[] = [];
  const seenDuplicates = new Set<number>();
  const encounteredCounts = new Map<number, number>();
  for (const issueNo of parsed.encounteredIssueNos) encounteredCounts.set(issueNo, (encounteredCounts.get(issueNo) ?? 0) + 1);
  for (const issueNo of parsed.encounteredIssueNos) {
    if ((encounteredCounts.get(issueNo) ?? 0) > 1 && !seenDuplicates.has(issueNo)) {
      seenDuplicates.add(issueNo);
      duplicateIssueNos.push(issueNo);
    }
  }
  const candidates = new Map<number, Candidate>();

  for (const block of parsed.blocks) {
    const bodyText = block.contentLines[0];
    const candidate: Candidate = {
      issueNo: block.issueNo,
      mark: block.issueNo === articleIssueNo ? 'prediction' : 'observed',
      bodyText,
      rawText: [block.heading, bodyText].filter(Boolean).join('\n'),
      sourceIndex: block.sourceIndex,
      score: candidateScore(bodyText),
    };
    const existing = candidates.get(block.issueNo);
    if (!existing) {
      candidates.set(block.issueNo, candidate);
    } else {
      if (!seenDuplicates.has(block.issueNo)) {
        seenDuplicates.add(block.issueNo);
        duplicateIssueNos.push(block.issueNo);
      }
      // Prefer the more substantive duplicate; keep the first position so
      // output order still follows the article body.
      if (candidate.score > existing.score) {
        candidates.set(block.issueNo, { ...candidate, sourceIndex: existing.sourceIndex });
      }
    }
  }

  const records = [...candidates.values()]
    .sort((left, right) => left.sourceIndex - right.sourceIndex)
    .map(({ score: _score, ...record }) => record);
  return {
    articleIssueNo,
    records,
    issueNos: records.map((record) => record.issueNo),
    duplicateIssueNos,
    ignored: parsed.ignored,
    isTenPlus: records.length >= 10,
  };
}

// Descriptive aliases keep the module easy to consume without coupling it to
// the broader organizer's series/window implementation.
export const extractSingleArticleTenPlusRecords = extractFullTenPlusRecords;
export const extractArticleFullTenPlusRecords = extractFullTenPlusRecords;
