import { describe, expect, it } from 'vitest';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import {
  recognizeOrganizerRuleEvidence,
  recognizeOrganizerRuleShape,
  resolveOrganizerRuleShape,
} from '../src/article-organizer-rule-recognition';

describe('article organizer rule recognition 2026-12-29', () => {
  it('keeps size, tail and sum gameplay separate from changing values', () => {
    const sizeA = recognizeOrganizerRuleShape('大小', '大', '361期大小');
    const sizeB = recognizeOrganizerRuleShape('大小', '小', '362期大小');
    expect(sizeA).toMatchObject({ gameplay: '大小', subPlay: '大小', values: ['大'], direction: '正选' });
    expect(sizeB.stableKey).toBe(sizeA.stableKey);

    const tailA = recognizeOrganizerRuleShape('尾数', '3、8', '361期尾数');
    const tailB = recognizeOrganizerRuleShape('尾数', '1、9', '362期尾数');
    expect(tailA).toMatchObject({ gameplay: '尾数', subPlay: '尾数', values: ['3', '8'] });
    expect(tailB.stableKey).toBe(tailA.stableKey);
    expect(resolveOrganizerRuleShape(tailA)).toMatchObject({ status: 'resolved', numbers: [3, 8, 13, 18, 23, 28, 33, 38, 43, 48] });

    const sumA = recognizeOrganizerRuleShape('合数', '3、7', '361期合数');
    const sumB = recognizeOrganizerRuleShape('合数', '9、12', '362期合数');
    expect(sumA).toMatchObject({ gameplay: '合数', subPlay: '合数', values: ['3', '7'] });
    expect(sumB.stableKey).toBe(sumA.stableKey);
    expect(resolveOrganizerRuleShape(sumA).status).toBe('resolved');
  });

  it('recognizes explicit composite size values without making them part of the key', () => {
    const first = recognizeOrganizerRuleShape('大小', '大单、小单、小双', '361期大小');
    const second = recognizeOrganizerRuleShape('大小', '大双、小单', '362期大小');
    expect(first).toMatchObject({ gameplay: '大小单双', subPlay: '大小单双', values: ['大单', '小单', '小双'] });
    expect(second.stableKey).toBe(first.stableKey);
  });

  it('normalizes exclusion synonyms while preserving 不中 as its own direction', () => {
    expect(recognizeOrganizerRuleShape('不取三尾', '3', '资料')).toMatchObject({ gameplay: '尾数', direction: '排除' });
    expect(recognizeOrganizerRuleShape('不选合数', '3', '资料')).toMatchObject({ gameplay: '合数', direction: '排除' });
    expect(recognizeOrganizerRuleShape('五不中', '01、02', '资料')).toMatchObject({ gameplay: '号码', direction: '不中' });
    expect(recognizeOrganizerRuleShape('正尾', '3', '资料')).toMatchObject({ gameplay: '尾数', direction: '正选' });
    expect(recognizeOrganizerRuleShape('杀合单', '合单', '资料')).toMatchObject({ gameplay: '合数单双', direction: '排除' });
  });

  it('splits aligned multi-play evidence and keeps each direction independent', () => {
    const evidence = recognizeOrganizerRuleEvidence(
      '不取三尾 / 合数 / 大小 / 五不中',
      '3；3；大；01、02',
      '资料',
    );
    expect(evidence.map((item) => item.shape.gameplay)).toEqual(['尾数', '合数', '大小', '号码']);
    expect(evidence.map((item) => item.shape.direction)).toEqual(['排除', '正选', '正选', '不中']);
    expect(evidence.map((item) => item.shape.values)).toEqual([['3'], ['3'], ['大'], ['01', '02']]);
    expect(new Set(evidence.map((item) => item.shape.stableKey)).size).toBe(4);
  });

  it('does not split mismatched or invalid multi-play boundaries', () => {
    const mismatched = recognizeOrganizerRuleEvidence('尾数 / 合数', '12；3；7', '资料');
    expect(mismatched).toHaveLength(1);
    expect(mismatched[0].shape.direction).toBe('待核');
    expect(mismatched[0].shape.status).toBe('pending_review');
  });

  it('recognizes stable number combination shapes without using the picked numbers', () => {
    const first = recognizeOrganizerRuleShape('三中三', '01、18、27', '361期三中三');
    const second = recognizeOrganizerRuleShape('三中三', '04、22、49', '362期三中三');
    expect(first).toMatchObject({ gameplay: '号码', subPlay: '三中三', values: ['01', '18', '27'] });
    expect(second.stableKey).toBe(first.stableKey);
  });
});
// Compact source labels remain values of the same play.
it('resolves compact and labelled wave values without inventing source-defined zodiac groups', () => {
  const rows = lotteryManagerBaselineAttributes(2026);
  for (const pick of ['红绿', '蓝波红波', '主：红。防：绿。']) {
    const shape = recognizeOrganizerRuleShape('波色', pick);
    expect(resolveOrganizerRuleShape(shape, rows).status, pick).toBe('resolved');
  }
  expect(recognizeOrganizerRuleShape('', '地肖').gameplay).toBe('待识别');
});
