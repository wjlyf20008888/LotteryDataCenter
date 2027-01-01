import { describe, expect, it } from 'vitest';
import { issuesContent } from '../src/admin-view';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';

describe('开奖页面号码属性展示', () => {
  it('按六平码加特码渲染波色球和生肖', () => {
    const rows = Array.from({ length: 49 }, (_, index) => ({
      number: index + 1,
      values: { 生肖: '马', 波色: index % 3 === 0 ? '红波' : index % 3 === 1 ? '蓝波' : '绿波' },
      statuses: { 生肖: 'verified', 波色: 'verified' },
    }));
    const html = issuesContent([{
      issueNo: '2026-361', issueYear: 2026, ruleYear: 2026,
      numbersJson: '[1,2,3,4,5,6,49]', numberAttributes: rows,
    }], 'csrf');

    expect(html).toContain('draw-number-plus');
    expect(html).toContain('平码');
    expect(html).toContain('特码');
    expect(html).toContain('wave-red');
    expect(html).toContain('wave-blue');
    expect(html).toContain('wave-green');
    expect(html).toContain('红波 · 马');
    expect(html).toContain('蓝波 · 马');
    expect(html).toContain('绿波 · 马');
    expect(html).toContain('<dt>生肖</dt><dd>马</dd>');
  });

  it('2027-001 uses its explicitly recorded 2026 mapping and provides a management entry', () => {
    const rows = lotteryManagerBaselineAttributes(2026);
    const html = issuesContent([{ issueNo: '2027-001', issueYear: 2027, ruleYear: 2026, ruleYearBinding: 'recorded',
      numbersJson: '[1,2,3,4,5,6,49]', numberAttributes: rows }], 'csrf');
    expect(html).toContain('开奖年度 2027；适用规则年度 2026');
    expect(html).toContain('管理生效规则年度');
    expect(html).toContain('href="/admin/article-organizer?tab=rules"');
    expect(html).toMatch(/number-ball wave-(red|blue|green)/);
    expect(html).not.toContain('待核验 · 待核验');
  });

  it('规则年度不一致时不显示可信波色球', () => {
    const html = issuesContent([{
      issueNo: '2026-361', issueYear: 2026, ruleYear: 2027,
      numbersJson: '[1,2,3,4,5,6,49]',
      numberAttributes: [{ number: 1, values: { 生肖: '马', 波色: '红波' }, statuses: { 生肖: 'verified', 波色: 'verified' } }],
    }], 'csrf');
    expect(html).toContain('开奖年度 2026 与当前手动规则年度 2027 不一致');
    expect(html).toContain('待核验 · 待核验');
    expect(html).not.toContain('wave-red');
  });
});
