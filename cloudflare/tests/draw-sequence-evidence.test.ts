import { describe, expect, it } from 'vitest';
import { resolveAnchoredSequence, type SequenceArticle, type SequenceDraw, type SequenceState, type SequenceTarget } from '../src/draw-sequence-evidence';
import { LOTTERY_ID } from '../src/domain';

const source = 'https://macaumarksix.com/api/macaujc2.com';
const state: SequenceState = { issueNo: 363, latestDraw: 362, openTime: '2026-12-12T20:00:00+08:00',
  observedAt: '2026-12-12T20:10:00+08:00', status: 'confirmed', source };
const article: SequenceArticle = { id: 1, sourceId: 1, columnId: 1, issueNo: 363, title: '363期',
  body: '362期 特码47【特】开47准\n361期 特码48【特】开48准\n360期 特码49【特】开49准',
  sourceArticleId: 'article-363', sourceUrl: null, collectedAt: '2026-12-12T20:05:00+08:00', updatedAt: '2026-12-12T20:06:00+08:00' };
const target: SequenceTarget = { issueNo: 360, issueYear: null, issueKey: '360', issueEpoch: null,
  pick: '特码49', fragment: '360期 特码49【特】开49准', sourceId: 1, columnId: 1, articleId: 1 };
const draws: SequenceDraw[] = [360, 361, 362].map((no, i) => ({ id: no, lotteryId: LOTTERY_ID,
  issueYear: 2026, issueNo: no, drawDate: `2026-12-${10 + i}`, drawTime: `2026-12-${10 + i}T20:00:00+08:00`,
  numbersJson: JSON.stringify([1, 2, 3, 4, 5, 6, 49 - i]), sourceRef: source }));

describe('anchored draw sequence', () => {
  it('requires the same article, confirmed state and matching contiguous draws', () => {
    expect(resolveAnchoredSequence(target, article, state, draws, LOTTERY_ID)).toBe(2026);
    expect(resolveAnchoredSequence(target, article, { ...state, status: 'stale' }, draws, LOTTERY_ID)).toBeNull();
    expect(resolveAnchoredSequence(target, article, state, draws.slice(1), LOTTERY_ID)).toBeNull();
    expect(resolveAnchoredSequence(target, article, state, draws.map(d => d.issueNo === 361 ? { ...d, numbersJson: '[1,2,3,4,5,6,46]' } : d), LOTTERY_ID)).toBeNull();
    expect(resolveAnchoredSequence(target, { ...article, collectedAt: '2026-12-12T19:59:00+08:00' }, state, draws, LOTTERY_ID)).toBeNull();
    expect(resolveAnchoredSequence(target, { ...article, body: article.body.split('\n').reverse().join('\n') }, state, draws, LOTTERY_ID)).toBeNull();
    expect(resolveAnchoredSequence(target, { ...article, body: article.body.replace('361期', '355期 extra\n361期') }, state, draws, LOTTERY_ID)).toBeNull();
    expect(resolveAnchoredSequence(target, { ...article, body: article.body + '\n' + target.fragment }, state, draws, LOTTERY_ID)).toBeNull();
    expect(resolveAnchoredSequence({ ...target, issueYear: 2025 }, article, state, draws, LOTTERY_ID)).toBeNull();
  });
});
