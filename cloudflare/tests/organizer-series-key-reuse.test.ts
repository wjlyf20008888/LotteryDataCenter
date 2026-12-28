import { describe, expect, it } from 'vitest';
import { canonicalGameplayName } from '../src/article-organizer-rule-library';
import { hasPendingOrganizerReuseEvidence, planOrganizerSeriesKeyReuse, type OrganizerKeyIdentity,
  type ExistingOrganizerKeyIdentity } from '../src/organizer-series-key-reuse';

const evidence = { articleId: 19, issueKey: '2026-362', pickText: '龙、马',
  sourceLabel: '杀一肖', direction: '排除' };
const old: ExistingOrganizerKeyIdentity = {
  id: 7, sourceId: 4, columnId: 28, seriesKey: '4|28|挂牌|杀肖|排除',
  normalizedTitle: '挂牌', gameplay: '杀肖', subPlay: '杀肖·一肖',
  direction: '排除', recognitionStatus: 'recognized', evidence: [evidence],
};
const next: OrganizerKeyIdentity = { ...old, seriesKey: '4|28|挂牌|生肖|排除',
  gameplay: '生肖', subPlay: '生肖·一肖' };
const plan = (incoming: OrganizerKeyIdentity[] = [next], existing: ExistingOrganizerKeyIdentity[] = [old],
  tombstones: { sourceId: number; columnId: number; seriesKey: string }[] = []) =>
  planOrganizerSeriesKeyReuse(incoming, existing, tombstones, canonicalGameplayName);

describe('organizer series key reuse planning', () => {
  it('reuses the unique old ID for the same labeled source prediction', () => {
    expect(plan()).toEqual([{ incomingIndex: 0, existingId: 7, persistedKey: old.seriesKey }]);
    // Once persisted under the new key, the ordinary exact-key path wins.
    expect(plan([next], [{ ...next, id: 7 }])).toEqual([]);
  });
  it('requires same source, column, title, direction and author scope', () => {
    for (const row of [
      { ...next, sourceId: 5, seriesKey: '5|28|挂牌|生肖|排除' },
      { ...next, columnId: 29, seriesKey: '4|29|挂牌|生肖|排除' },
      { ...next, normalizedTitle: '另一标题', seriesKey: '4|28|另一标题|生肖|排除' },
      { ...next, direction: '正选', seriesKey: '4|28|挂牌|生肖|正选' },
      { ...next, seriesKey: '4|28|挂牌|author:甲|生肖|排除' },
      { ...next, seriesKey: '4|28|错误标题|生肖|排除' },
    ]) expect(plan([row])).toEqual([]);
  });
  it('requires exact article, issue, pick and source label', () => {
    for (const e of [
      { ...evidence, articleId: 20 }, { ...evidence, issueKey: '2025-362' },
      { ...evidence, pickText: '羊' }, { ...evidence, sourceLabel: '平特肖' },
      { ...evidence, articleId: null }, { ...evidence, sourceLabel: '' },
    ]) expect(plan([{ ...next, evidence: [e] }])).toEqual([]);
  });
  it('rejects conflicting records even outside the shared issue', () => {
    expect(plan([{ ...next, evidence: [evidence, { ...evidence, articleId: null,
      issueKey: '2026-361', pickText: '甲', conflict: true }] }])).toEqual([]);
    expect(plan([{ ...next, evidence: [evidence, { ...evidence, pickText: '羊' }] }])).toEqual([]);
    expect(plan([next], [{ ...old, evidence: [evidence, { ...evidence, direction: '正选' }] }])).toEqual([]);
  });
  it('does not equate different subplays or unrecognized identities', () => {
    expect(plan([{ ...next, subPlay: '生肖·二肖' }])).toEqual([]);
    expect(plan([{ ...next, subPlay: '平特·一肖' }])).toEqual([]);
    expect(plan([{ ...next, recognitionStatus: 'pending_review' }])).toEqual([]);
    expect(plan([{ ...next, gameplay: '尾数' }])).toEqual([]);
  });
  it('rejects ambiguous targets, repeated incoming keys and existing exact keys', () => {
    expect(plan([next], [old, { ...old, id: 8, seriesKey: '4|28|挂牌|平特肖|排除',
      gameplay: '平特肖', subPlay: '平特肖·一肖' }])).toEqual([]);
    expect(plan([next, next])).toEqual([]);
    expect(plan([next], [old, { ...next, id: 8 }])).toEqual([]);
    expect(plan([next, { ...old }])).toEqual([]);
  });
  it('honors tombstones for both keys and preserves author scope', () => {
    expect(plan([next], [old], [old])).toEqual([]);
    expect(plan([next], [old], [next])).toEqual([]);
    const a = { ...old, seriesKey: '4|28|挂牌|author:甲|杀肖|排除' };
    const b = { ...next, seriesKey: '4|28|挂牌|author:甲|生肖|排除' };
    expect(plan([b], [a])).toEqual([{ incomingIndex: 0, existingId: 7, persistedKey: a.seriesKey }]);
  });

  it('preserves independent segment and author scopes when reusing a legacy key', () => {
    const a = { ...old, seriesKey: '4|28|挂牌|author:甲|label:三肖|杀肖|排除' };
    const b = { ...next, seriesKey: '4|28|挂牌|author:甲|label:三肖|生肖|排除' };
    expect(plan([b], [a])).toEqual([{ incomingIndex: 0, existingId: 7, persistedKey: a.seriesKey }]);
    expect(plan([{ ...b, seriesKey: b.seriesKey.replace('三肖', '一肖') }], [a])).toEqual([]);
    expect(plan([{ ...b, seriesKey: b.seriesKey.replace('甲', '乙') }], [a])).toEqual([]);
  });

  it('requires a shared source prediction to upgrade a pending identity', () => {
    const pending = { ...old, gameplay: '待识别', direction: '待核', recognitionStatus: 'pending_review',
      evidence: [{ ...evidence, direction: '待核' }] };
    expect(hasPendingOrganizerReuseEvidence(pending, next)).toBe(true);
    expect(hasPendingOrganizerReuseEvidence({ ...pending, evidence: [{ ...evidence, articleId: 20 }] }, next)).toBe(false);
    expect(hasPendingOrganizerReuseEvidence({ ...pending, evidence: [{ ...evidence, conflict: true }] }, next)).toBe(false);
  });
});
