import { describe, expect, it } from 'vitest';
import { ORGANIZER_PLAY_DEFINITIONS, ORGANIZER_COMBINATION_THRESHOLDS, organizerExplicitDrawScopes } from '../src/organizer-play-policy';
import { resolveVerificationPlay, resolveVerificationPlayDetailed } from '../src/lottery-verification-rules';
import { resolveReverificationPlay } from '../src/draw-reverification';

describe('organizer play definitions', () => {
  it('keeps the observed names unique and identifies unresolved source definitions', () => {
    const names = ORGANIZER_PLAY_DEFINITIONS.map(rule => rule.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter(name => name !== '待识别')).toHaveLength(28);
    expect(ORGANIZER_PLAY_DEFINITIONS.find(rule => rule.name === '平特肖')?.scopePolicy).toBe('source_required');
    expect(ORGANIZER_COMBINATION_THRESHOLDS['三中二']).toEqual([3, 2]);
  });
  it('uses the same explicit scope and combination rules in both verification paths', () => {
    const input = { gameplay: '号码', subPlay: '', sourceLabel: '平码三中二', direction: '正选' };
    expect(resolveVerificationPlay(input)).toEqual({ scope: 'front_six', selectionCount: 3, requiredHitCount: 2 });
    expect(resolveReverificationPlay(input)).toEqual(resolveVerificationPlay(input));
    expect(resolveReverificationPlay({ ...input, sourceLabel: '平码三中二', direction: '排除' })).toBeUndefined();
    expect(resolveVerificationPlay({ ...input, sourceLabel: '平特肖' })).toBeUndefined();
    expect(resolveVerificationPlay({ ...input, sourceLabel: '平码/特码' })).toBeUndefined();
    expect(resolveVerificationPlay({ ...input, sourceLabel: '全七位', direction: '不中' }))
      .toEqual({ scope: 'all_7', requiredHitCount: 1 });
  });

  it('records the evidence source for every configured play definition', () => {
    expect(ORGANIZER_PLAY_DEFINITIONS.filter(rule => rule.scopeEvidence === 'source_label').length).toBeGreaterThan(0);
    expect(ORGANIZER_PLAY_DEFINITIONS.find(rule => rule.name === '平码组合')?.scopeEvidence).toBe('combination_label');
    expect(ORGANIZER_PLAY_DEFINITIONS.find(rule => rule.name === '平特肖')?.scopeEvidence).toBe('unresolved');
  });

  it('normalizes traditional labels without inventing a draw scope', () => {
    expect(organizerExplicitDrawScopes('平碼三中二')).toEqual(['front_six']);
    expect(organizerExplicitDrawScopes('特碼范围')).toEqual(['seventh']);
    expect(organizerExplicitDrawScopes('全部7位开奖号码')).toEqual(['all_7']);
    expect(organizerExplicitDrawScopes('八码中平')).toEqual([]);
    expect(organizerExplicitDrawScopes('平特一尾 / 363期平特一尾 / 尾数')).toEqual(['seventh']);
  });

  it('returns traceable reasons for missing, ambiguous, and conflicting scope evidence', () => {
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '八码中平', direction: '正选' }))
      .toMatchObject({ rule: undefined, reasonCode: 'missing_scope', scopeEvidence: 'none' });
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '平码/特码', direction: '正选' }))
      .toMatchObject({ rule: undefined, reasonCode: 'ambiguous_scope', sourceScopes: expect.arrayContaining(['seventh', 'front_six']) });
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '平码', title: '特码预测', direction: '正选' }))
      .toMatchObject({ rule: undefined, reasonCode: 'ambiguous_scope', evidenceScopes: expect.arrayContaining(['front_six', 'seventh']) });
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '杀平码', direction: '正选' }))
      .toMatchObject({ rule: undefined, reasonCode: 'direction_conflict' });
  });

  it('keeps positive, exclusion, and no-hit directions on the explicit scope', () => {
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '平码', direction: '正选' }).rule)
      .toEqual({ scope: 'front_six', requiredHitCount: 1 });
    expect(resolveVerificationPlayDetailed({ gameplay: '杀码', subPlay: '', sourceLabel: '特码', direction: '排除' }).rule)
      .toEqual({ scope: 'seventh', requiredHitCount: 1 });
    expect(resolveVerificationPlayDetailed({ gameplay: '不中', subPlay: '', sourceLabel: '全七位', direction: '不中' }).rule)
      .toEqual({ scope: 'all_7', requiredHitCount: 1 });
  });

  it('accepts only registered front-six combinations and rejects unsafe variants', () => {
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '平码三中二', direction: '正选' }))
      .toMatchObject({ reasonCode: 'valid', scopeEvidence: 'combination_label', rule: { scope: 'front_six', selectionCount: 3, requiredHitCount: 2 } });
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '特码三中二', direction: '正选' }))
      .toMatchObject({ reasonCode: 'combination_scope' });
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '平码四中二', direction: '正选' }))
      .toMatchObject({ reasonCode: 'combination_scope' });
    expect(resolveVerificationPlayDetailed({ gameplay: '号码', subPlay: '', sourceLabel: '平码三中二', direction: '排除' }))
      .toMatchObject({ reasonCode: 'combination_direction' });
  });
});
