import { describe, expect, it } from 'vitest';
import { articleOrganizerContent } from '../src/admin-view';
import type { OrganizerData } from '../src/article-organizer';
import { extractFullTenPlusRecords } from '../src/full-ten-plus-extractor';
import {
  summarizeVerificationBatch,
  toDrawRecord,
  verifyPredictionWithSourceState,
} from '../src/lottery-verification';

const ISSUES = [360, 361, 362, 363, 364] as const;
const DRAW_NUMBERS = [3, 18, 27, 31, 36, 42, 49] as const;

function organizerFixture(currentIssue = 364): OrganizerData {
  return {
    currentIssue,
    lastRun: null,
    automaticEnabled: false,
    series: [],
    records: [],
    frequency: [],
    rules: [],
    currentPredictions: [],
    scopeStats: {
      rawMaterials: 0,
      validTextMaterials: 0,
      excludedImageMaterials: 0,
      excludedCommentMaterials: 0,
      recognizedGameplayCount: 0,
      seriesCount: 0,
      readySeriesCount: 0,
      insufficientSeriesCount: 0,
      pendingRecognitionSeriesCount: 0,
    },
  } as OrganizerData;
}

function bodyFor(issueNo: number): string {
  return Array.from({ length: 10 }, (_, index) => {
    const historicalIssue = issueNo - index * 2;
    return `${historicalIssue}期：特码：49`;
  }).join('\n');
}

function drawFor(issueNo: number) {
  const day = String(issueNo - 334).padStart(2, '0');
  return toDrawRecord({
    issueKey: `2026:${issueNo}`,
    issueNo,
    issueYear: 2026,
    drawDate: `2026-12-${day}`,
    status: 'confirmed',
    numbersJson: JSON.stringify(DRAW_NUMBERS),
  });
}

function predictionFor(issueNo: number, scope: 'front_six' | 'seventh' | 'all_7' = 'seventh') {
  return {
    issueKey: `2026:${issueNo}`,
    issueNo,
    issueYear: 2026,
    numbers: [49],
    direction: '正选' as const,
    drawScope: scope,
    recordStatus: 'observed' as const,
    collectionTiming: 'pre_draw' as const,
  };
}

describe('十期及以上资料 360–364 隔离回归', () => {
  it('keeps every action button bound to the selected issue number', () => {
    for (const issueNo of ISSUES) {
      const html = articleOrganizerContent(
        organizerFixture(),
        'csrf-fixture',
        'overview',
        '',
        new URLSearchParams(`tab=overview&issueNo=${issueNo}`),
      );

      expect(html).toContain(`name="issueNo" min="1" required value="${issueNo}"`);
      expect(html).toContain(`<form id="ten-plus-run-form" class="inline-form" method="post" action="/admin/article-organizer/ten-plus/run">`);
      expect(html).toContain(`<form class="inline-form" method="post" action="/admin/article-organizer/ten-plus/verify">`);
      expect(html).toMatch(new RegExp(`action="/admin/article-organizer/ten-plus/verify"[\\s\\S]*?name="issueNo" value="${issueNo}"`));
      expect(html).toMatch(new RegExp(`action="/admin/article-organizer/ten-plus/run"[\\s\\S]*?name="issueNo" value="${issueNo}"`));
    }
  });

  it('parses ten distinct body issue records for each selected issue without filling gaps', () => {
    for (const issueNo of ISSUES) {
      const result = extractFullTenPlusRecords({
        issueNo,
        title: `${issueNo}期隔离资料`,
        bodyText: bodyFor(issueNo),
      });

      expect(result.isTenPlus).toBe(true);
      expect(result.records).toHaveLength(10);
      expect(result.issueNos).toEqual(Array.from({ length: 10 }, (_, index) => issueNo - index * 2));
      expect(new Set(result.issueNos).size).toBe(10);
      expect(result.records[0]).toMatchObject({ issueNo, mark: 'prediction' });
      expect(result.records.slice(1).every((record) => record.mark === 'observed')).toBe(true);
    }
  });

  it('compares each article only with its existing seven-number draw', () => {
    for (const issueNo of ISSUES) {
      const draw = drawFor(issueNo);
      const special = verifyPredictionWithSourceState(predictionFor(issueNo, 'seventh'), draw, {
        sourceVerified: 1,
        subjectKey: `article:${issueNo}:special`,
      });
      const front = verifyPredictionWithSourceState(predictionFor(issueNo, 'front_six'), draw, {
        sourceVerified: 1,
        subjectKey: `article:${issueNo}:front`,
      });
      const all = verifyPredictionWithSourceState(predictionFor(issueNo, 'all_7'), draw, {
        sourceVerified: 1,
        subjectKey: `article:${issueNo}:all`,
      });
      const wrongIssue = verifyPredictionWithSourceState(predictionFor(issueNo - 1, 'seventh'), draw, {
        sourceVerified: 1,
        subjectKey: `article:${issueNo}:wrong-issue`,
      });

      expect(special).toMatchObject({ outcome: 'hit', checkedNumbers: [49], evidenceTier: 'formal' });
      expect(front).toMatchObject({ outcome: 'miss', checkedNumbers: [3, 18, 27, 31, 36, 42], evidenceTier: 'formal' });
      expect(all).toMatchObject({ outcome: 'hit', checkedNumbers: [...DRAW_NUMBERS], evidenceTier: 'formal' });
      expect(wrongIssue).toMatchObject({ outcome: 'pending', verificationReason: expect.stringContaining('不是同一期') });
    }
  });

  it('is idempotent when the same article is verified twice and keeps summary buckets disjoint', () => {
    const results = ISSUES.flatMap((issueNo) => {
      const draw = drawFor(issueNo);
      const formalHit = verifyPredictionWithSourceState(predictionFor(issueNo), draw, {
        sourceVerified: 1,
        subjectKey: `article:${issueNo}:hit`,
      });
      const formalMiss = verifyPredictionWithSourceState({ ...predictionFor(issueNo, 'front_six') }, draw, {
        sourceVerified: 1,
        subjectKey: `article:${issueNo}:miss`,
      });
      const provisional = verifyPredictionWithSourceState(predictionFor(issueNo), draw, {
        sourceVerified: 0,
        subjectKey: `article:${issueNo}:provisional`,
      });
      return [formalHit, formalMiss, provisional, { ...formalHit }];
    });

    const summary = summarizeVerificationBatch(results);
    expect(summary).toMatchObject({
      totalCount: 20,
      uniqueCount: 15,
      duplicateCount: 5,
      comparedCount: 15,
      formalCount: 10,
      provisionalCount: 5,
      formalHitCount: 5,
      formalMissCount: 5,
      provisionalHitCount: 5,
      provisionalMissCount: 0,
      objectiveHitCount: 10,
      objectiveMissCount: 5,
      sampleCount: 10,
      hitCount: 5,
      missCount: 5,
      hitRate: 0.5,
    });
  });
});
