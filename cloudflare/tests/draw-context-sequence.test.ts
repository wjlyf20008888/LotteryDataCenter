import { describe, expect, it } from 'vitest';
import { resolveDrawContextYear, resolveDrawContextProof, resolveDrawContextSequence, type ContextSequenceDraw, type DrawContextSequenceInput } from '../src/draw-context-sequence';

const body = '362期 推荐甲 开 ??\n361期 推荐乙 开 30\n360期 推荐丙 开 17\n359期 推荐丁 开 20';
const draw = (issueNo: number, seventh: number, year = 2025): ContextSequenceDraw => ({
  issueId: year * 10000 + issueNo,
  issueYear: year, issueNo, drawDate: `${year}-03-${String(issueNo - 350).padStart(2, '0')}`,
  numbers: [1, 2, 3, 4, 5, 6, seventh], verification: 'source_verified',
});
const draws = [draw(361, 30), draw(360, 17), draw(359, 20)];
const input = (overrides: Partial<DrawContextSequenceInput> = {}): DrawContextSequenceInput => ({
  title: '362期 推荐', body, targetIssueNo: 362, uniqueFragment: '推荐甲', collectedAt: '2025-03-12T21:00:00+08:00', draws, ...overrides,
});

describe('resolveDrawContextYear', () => {
  it('proves the target from three preceding results and accepts verified public agreement', () => {
    expect(resolveDrawContextYear(input())).toBe(2025);
    expect(resolveDrawContextYear(input({ draws: draws.map((d) => ({ ...d, verification: 'public_corroborated' })) }))).toBe(2025);
    expect(resolveDrawContextYear(input({ body: body.replace(/\n/gu, '\r\n') }))).toBe(2025);
  });

  it('requires three consecutive same-paragraph sections, with the fragment in the target', () => {
    for (const text of [
      body.replace('\n359期 推荐丁 开 20', ''),
      body.replace('360期', '358期'),
      body.replace('\n360期', '\n\n360期'),
      body.replace('360期', '361期'),
      body.replace('推荐甲', '推荐乙'),
      `${body}\n\n推荐甲`,
      body.replace('推荐甲', '推荐戊').replace('推荐乙', '推荐甲'),
      body.replace('361期 推荐乙 开 30', '361期 推荐乙'),
    ]) expect(resolveDrawContextYear(input({ body: text }))).toBeNull();
  });

  it('rejects conflicting, unverified, incomplete and duplicate draw evidence', () => {
    for (const bad of [
      draws.slice(0, 2),
      draws.map((d) => d.issueNo === 360 ? { ...d, verification: 'unverified' as const } : d),
      draws.map((d) => d.issueNo === 360 ? { ...d, numbers: [1, 2, 3, 4, 5, 17, 6] } : d),
      draws.map((d) => d.issueNo === 360 ? { ...d, numbers: [1, 2, 3, 4, 5, 6] } : d),
      [...draws, draws[0]],
      [...draws, { ...draws[0], numbers: [1, 2, 3, 4, 5, 6, 31] }],
    ]) expect(resolveDrawContextYear(input({ draws: bad }))).toBeNull();
    expect(resolveDrawContextYear(input({ body: body.replace('开 ??', '开 ?? 开 12') }))).toBeNull();
    expect(resolveDrawContextYear(input({ body: body.replace('开 30', '开 300') }))).toBeNull();
    expect(resolveDrawContextYear(input({ body: body.replace('开 ??', '开 31') }))).toBeNull();
  });

  it('requires valid chronological dates available at collection in the Beijing calendar', () => {
    expect(resolveDrawContextYear(input({ collectedAt: '2025-03-10T15:59:59Z' }))).toBeNull();
    expect(resolveDrawContextYear(input({ collectedAt: '2025-03-10T16:00:00Z' }))).toBe(2025);
    expect(resolveDrawContextYear(input({ collectedAt: '2025-03-12T21:00:00' }))).toBeNull();
    expect(resolveDrawContextYear(input({ collectedAt: '2025-02-30T21:00:00+08:00' }))).toBeNull();
    expect(resolveDrawContextYear(input({ draws: draws.map((d) => d.issueNo === 360 ? { ...d, drawDate: '2025-03-12' } : d) }))).toBeNull();
    expect(resolveDrawContextYear(input({ draws: draws.map((d) => d.issueNo === 360 ? { ...d, drawDate: '2025-02-30' } : d) }))).toBeNull();
  });

  it('rejects ambiguous years and explicit cross-year boundaries', () => {
    const other = draws.map((d) => ({ ...d, issueYear: 2024, drawDate: d.drawDate.replace('2025', '2024') }));
    expect(resolveDrawContextYear(input({ draws: [...draws, ...other] }))).toBeNull();
    expect(resolveDrawContextYear(input({ body: body.replace('362期', '2025年第362期'), draws: [...draws, ...other] }))).toBe(2025);
    expect(resolveDrawContextYear(input({ body: body.replace('360期', '2024年第360期') }))).toBeNull();
    expect(resolveDrawContextYear(input({ body: body.replace('362期', '002期'), targetIssueNo: 2 }))).toBeNull();
  });

  it('checks all following sections and handles a target with a known result', () => {
    expect(resolveDrawContextYear(input({ body: `${body}\n358期 推荐戊 开 22` }))).toBe(2025);
    expect(resolveDrawContextYear(input({ body: `${body}\n358期 推荐戊 开 22`, draws: [...draws, draw(358, 23)] }))).toBeNull();
    expect(resolveDrawContextYear(input({ body: body.replace('开 ??', '开 25'), draws: [...draws, draw(362, 25)], collectedAt: '2025-03-13T00:00:00+08:00' }))).toBe(2025);
    expect(resolveDrawContextYear(input({ body: body.replace('开 ??', '开 25') }))).toBeNull();
  });

  it('returns exact dependencies for the Preview-shaped example without requiring a target draw', () => {
    const sample = input({ title: '362期', collectedAt: '2026-12-28T04:03:34.868Z', draws: [
      { issueId: 1, issueYear: 2026, issueNo: 361, drawDate: '2026-12-27', numbers: [1, 2, 3, 4, 5, 6, 30], verification: 'public_corroborated' },
      { issueId: 2, issueYear: 2026, issueNo: 360, drawDate: '2026-12-26', numbers: [1, 2, 3, 4, 5, 6, 17], verification: 'public_corroborated' },
      { issueId: 3, issueYear: 2026, issueNo: 359, drawDate: '2026-12-25', numbers: [1, 2, 3, 4, 5, 6, 20], verification: 'public_corroborated' },
    ] });
    expect(resolveDrawContextProof(sample)).toEqual({ year: 2026, issueNos: [362, 361, 360, 359] });
    expect(resolveDrawContextSequence(sample)).toEqual({ issueYear: 2026, dependencies: [
      { issueId: 1, issueNo: 361 }, { issueId: 2, issueNo: 360 }, { issueId: 3, issueNo: 359 },
    ] });
  });

  it('accepts older gaps and stops at unproven old rows after the anchor', () => {
    const extended = `${body}\n358期 推荐戊 开 22\n357期 推荐己 开 23\n355期 推荐庚 开 24`;
    const extra = [draw(358, 22), draw(357, 23), draw(355, 24)];
    expect(resolveDrawContextProof(input({ body: extended, draws: [...draws, ...extra] })))
      .toEqual({ year: 2025, issueNos: [362, 361, 360, 359, 358, 357, 355] });
    expect(resolveDrawContextProof(input({ body: extended, draws: [...draws, { ...extra[0], verification: 'unverified' }] })))
      .toEqual({ year: 2025, issueNos: [362, 361, 360, 359] });
    expect(resolveDrawContextProof(input({ body: `${body}\n358期 旧行 开 99 开 22` })))
      .toEqual({ year: 2025, issueNos: [362, 361, 360, 359] });
    expect(resolveDrawContextProof(input({ body: extended.replace('358期', '2024年第358期') }))).toBeNull();
    expect(resolveDrawContextProof(input({ body: extended, draws: [...draws, draw(358, 21)] }))).toBeNull();
    expect(resolveDrawContextProof(input({ body: extended, draws: [...draws, draw(355, 24)] })))
      .toEqual({ year: 2025, issueNos: [362, 361, 360, 359] });
  });

  it('allows targets inside or at the end of a trusted run and checks published target results', () => {
    const middle = input({ title: '362期', targetIssueNo: 360, uniqueFragment: '推荐丙' });
    expect(resolveDrawContextProof(middle)).toEqual({ year: 2025, issueNos: [361, 360, 359] });
    const end = input({ title: '362期', targetIssueNo: 359, uniqueFragment: '推荐丁' });
    expect(resolveDrawContextProof(end)).toEqual({ year: 2025, issueNos: [361, 360, 359] });
    expect(resolveDrawContextProof({ ...end, draws: [draw(361, 30), draw(360, 17), draw(359, 21)] })).toBeNull();
    expect(resolveDrawContextProof({ ...end, draws: draws.slice(0, 2) })).toBeNull();
  });

  it('requires one title identity and rejects explicit year conflicts even on unused older lines', () => {
    for (const title of ['361期', '362期与361期', '362期 362期', '2024年第362期']) {
      expect(resolveDrawContextProof(input({ title }))).toBeNull();
    }
    expect(resolveDrawContextProof(input({ body: `${body}\n2024年第355期 推荐庚 开 24` }))).toBeNull();
    expect(resolveDrawContextProof(input({ body: `${body}\n001期 开 10\n365期 开 24` }))).toBeNull();
    expect(resolveDrawContextProof(input({ uniqueFragment: '推荐乙' }))).toBeNull();
  });

  it('skips only an exact repeated title before the latest issue section', () => {
    const title = '362期 参考预测';
    const repeated = `${title}\n${body}`;
    const end = input({ title, body: repeated, targetIssueNo: 359, uniqueFragment: '推荐丁' });
    expect(resolveDrawContextProof(end)).toEqual({ year: 2025, issueNos: [361, 360, 359] });
    expect(resolveDrawContextProof({ ...end, targetIssueNo: 362, uniqueFragment: '推荐甲' }))
      .toEqual({ year: 2025, issueNos: [362, 361, 360, 359] });
    for (const bad of [
      `362期 参考预测修改\n${body}`,
      `362期 参考预测 开 25\n${body}`,
      `${title}\n362期 开 25\n${body}`,
      `${title}\n${body.replace('361期', '362期')}`,
    ]) expect(resolveDrawContextProof({ ...end, body: bad })).toBeNull();
    expect(resolveDrawContextProof({ ...end, title: '358期' })).toBeNull();
    expect(resolveDrawContextProof({ ...end, title: '363期' })).toBeNull();
  });
});
