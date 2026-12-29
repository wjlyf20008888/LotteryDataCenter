import { describe, expect, it } from 'vitest';
import { ORGANIZER_PLAY_DEFINITIONS, ORGANIZER_COMBINATION_THRESHOLDS } from '../src/organizer-play-policy';
import { resolveVerificationPlay } from '../src/lottery-verification-rules';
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
});
