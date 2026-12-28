import { describe, expect, it } from 'vitest';
import {
  aggregateCurrentNumbers, buildCurrentNumberFrequency,
  type CurrentFrequencyRecord, type CurrentFrequencyEvidence,
} from '../src/current-number-frequency';
import { classifyOrganizerPrediction } from '../src/article-organizer';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import type { Env } from '../src/domain';

function fixture(seriesId = 1, overrides: Partial<CurrentFrequencyRecord> = {}): CurrentFrequencyRecord {
  const recordId = 10000 + seriesId;
  const sourceId = 1 + Math.floor((seriesId - 1) / 100);
  const columnId = 1 + (seriesId % 7);
  const articleId = 20000 + seriesId;
  const evidence: CurrentFrequencyEvidence = {
    id: 30000 + seriesId, recordId, sourceId, columnId, articleId,
    issueNo: 362, issueKey: '2026-362', direction: '正选',
    pickText: '01,02', numbersJson: '[1,2]',
  };
  return {
    seriesId, sourceId, columnId, seriesKey: `系列-${seriesId}`, seriesTitle: '同名系列',
    gameplay: '号码直列', subPlay: '二码', direction: '正选',
    isReady: 1, windowSpan: 10, realCount: 10, recognitionStatus: 'recognized',
    recordId, articleId, issueNo: 362, issueKey: '2026-362', mark: 'prediction',
    pickText: '01,02', numbersJson: '[1,2]', evidence: [evidence], ...overrides,
  };
}

describe('current number frequency', () => {
  it('keeps 441 distinct series for issue 362 even when titles and numbers match', () => {
    const rows = Array.from({ length: 441 }, (_, index) => fixture(index + 1));
    const result = buildCurrentNumberFrequency([...rows, ...rows], 362, '2026-362');
    expect(result.status).toBe('ok');
    expect(result.rejected).toEqual([]);
    expect(result.series).toHaveLength(441);
    expect(result.entries).toHaveLength(882);
    expect(result.totals.slice(0, 3)).toEqual([
      { number: 1, count: 441 }, { number: 2, count: 441 }, { number: 3, count: 0 },
    ]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].numbers[0].seriesIds).toHaveLength(441);
    expect(new Set(result.entries.map(entry => entry.recordId)).size).toBe(441);
  });

  it('excludes historical, incomplete, unrecognized and non-prediction records', () => {
    const rows = [
      fixture(1), fixture(2, { issueNo: 361 }), fixture(3, { mark: 'observed' }),
      fixture(4, { isReady: 0 }), fixture(5, { realCount: 9 }),
      fixture(6, { windowSpan: 9 }), fixture(7, { recognitionStatus: 'pending_review' }),
      fixture(8, { mark: 'missing' }),
    ];
    expect(buildCurrentNumberFrequency(rows, 362).series.map(row => row.seriesId)).toEqual([1]);
    expect(aggregateCurrentNumbers(rows, 0)).toEqual([]);
    expect(buildCurrentNumberFrequency(rows, NaN).status).toBe('invalid_issue');
    const unavailable = buildCurrentNumberFrequency(rows.slice(1), 362);
    expect(unavailable.status).toBe('no_data');
    expect(unavailable.totals).toEqual([]);
  });

  it('deduplicates numbers and evidence while keeping evidence links consistent', () => {
    const row = fixture();
    const duplicate = { ...row, numbersJson: '["02",1,1]', evidence: [
      { ...row.evidence[0], numbersJson: '[2,1,2]' },
      { ...row.evidence[0], id: 40001, articleId: 40002 },
    ] };
    const result = buildCurrentNumberFrequency([row, duplicate, row], 362);
    expect(result.series[0]).toMatchObject({
      numbers: [1, 2], evidenceIds: [30001, 40001], articleIds: [20001, 40002],
    });
    expect(result.entries.map(entry => [entry.number, entry.count, entry.recordId])).toEqual([[1, 1, 10001], [2, 1, 10001]]);
    expect(result.totals[0].count).toBe(1);
  });

  it('separates gameplay, sub-play and direction without inflating the overall total', () => {
    const rows = [fixture(1), fixture(2), fixture(3), fixture(4)];
    rows[1] = { ...rows[1], direction: '排除', evidence: [{ ...rows[1].evidence[0], direction: '排除' }] };
    rows[2] = { ...rows[2], subPlay: '三码' };
    rows[3] = { ...rows[3], gameplay: '尾数' };
    const result = buildCurrentNumberFrequency(rows, 362);
    expect(result.groups).toHaveLength(4);
    expect(result.groups.every(group => group.numbers[0].count === 1)).toBe(true);
    expect(result.totals[0].count).toBe(4);
  });

  it('collapses legacy duplicate stable keys without merging different sources or columns', () => {
    const a = fixture(1);
    const b = fixture(2);
    const duplicate = { ...b, sourceId: a.sourceId, columnId: a.columnId, seriesKey: a.seriesKey,
      evidence: [{ ...b.evidence[0], sourceId: a.sourceId, columnId: a.columnId }] };
    const result = buildCurrentNumberFrequency([duplicate, a, fixture(3)], 362);
    expect(result.series.map(row => row.seriesId)).toEqual([1, 3]);
    expect(result.totals[0].count).toBe(2);
    expect(result.rejected).toEqual([{ seriesId: 2, reasons: ['duplicate_series'] }]);
    const conflict = { ...duplicate, pickText: '03', numbersJson: '[3]',
      evidence: [{ ...duplicate.evidence[0], pickText: '03', numbersJson: '[3]' }] };
    expect(buildCurrentNumberFrequency([a, conflict], 362).entries).toEqual([]);
    expect(buildCurrentNumberFrequency([a, { ...duplicate, evidence: [] }], 362).entries).toEqual([]);
  });

  it('rejects mismatched or missing evidence instead of counting or linking it', () => {
    const base = fixture();
    const mutations: Array<Partial<CurrentFrequencyEvidence>> = [
      { recordId: 999 }, { sourceId: 999 }, { columnId: 999 }, { issueNo: 361 },
      { issueKey: '2025-362' }, { direction: '排除' }, { pickText: '03' },
      { numbersJson: '[1,3]' }, { articleId: 999 },
    ];
    for (const mutation of mutations) {
      const row = { ...base, evidence: [{ ...base.evidence[0], ...mutation }] };
      const result = buildCurrentNumberFrequency([row], 362);
      expect(result.entries).toEqual([]);
      expect(result.rejected).toEqual([{ seriesId: 1, reasons: ['evidence_mismatch'] }]);
    }
    expect(buildCurrentNumberFrequency([{ ...base, evidence: [] }], 362).rejected)
      .toEqual([{ seriesId: 1, reasons: ['missing_evidence'] }]);
  });

  it('quarantines conflicting records independent of input order', () => {
    const row = fixture();
    const conflicting = { ...row, pickText: '03', numbersJson: '[3]', evidence: [
      { ...row.evidence[0], id: 40001, pickText: '03', numbersJson: '[3]' },
    ] };
    for (const rows of [[row, conflicting], [conflicting, row]]) {
      const result = buildCurrentNumberFrequency(rows, 362);
      expect(result.entries).toEqual([]);
      expect(result.rejected).toEqual([{ seriesId: 1, reasons: ['conflicting_records'] }]);
    }
    expect(buildCurrentNumberFrequency([row, { ...row, mark: 'conflict' }], 362).entries).toEqual([]);
  });

  it('rejects reused record and evidence identities across series', () => {
    const a = fixture(1);
    const b = fixture(2);
    const sameRecord = { ...b, recordId: a.recordId, evidence: [{ ...b.evidence[0], recordId: a.recordId }] };
    const result = buildCurrentNumberFrequency([a, sameRecord], 362);
    expect(result.entries).toEqual([]);
    expect(result.rejected.map(row => row.seriesId)).toEqual([1, 2]);
    const sameEvidence = { ...b, evidence: [{ ...b.evidence[0], id: a.evidence[0].id }] };
    expect(buildCurrentNumberFrequency([a, sameEvidence], 362).entries).toEqual([]);
    for (const rows of [[a, { ...sameRecord, evidence: [] }], [{ ...sameRecord, evidence: [] }, a]]) {
      expect(buildCurrentNumberFrequency(rows, 362).entries).toEqual([]);
    }
  });

  it('never merges identical issue numbers from different years', () => {
    const a = fixture(1);
    const b = { ...fixture(2), issueKey: '2025-362', evidence: [
      { ...fixture(2).evidence[0], issueKey: '2025-362' },
    ] };
    expect(buildCurrentNumberFrequency([a, b], 362).status).toBe('ambiguous_issue');
    expect(buildCurrentNumberFrequency([a, b], 362).entries).toEqual([]);
    expect(buildCurrentNumberFrequency([a, b], 362, '2026-362').series.map(row => row.seriesId)).toEqual([1]);
    expect(buildCurrentNumberFrequency([a], 362, ' ').status).toBe('invalid_issue');
  });

  it('rejects malformed numbers instead of coercing values into predictions', () => {
    for (const numbersJson of ['invalid', '{}', '[]', '[0]', '[50]', '[true]', '[null]', '[[]]', '["1e1"]', '[1,2.5]']) {
      const row = fixture(1, { numbersJson });
      expect(buildCurrentNumberFrequency([row], 362).rejected[0].reasons).toContain('invalid_record');
    }
  });

  it('preserves the classified three-category prediction in the read model', () => {
    const prediction = classifyOrganizerPrediction('大单,小单,小双', '三个半单双', '362期', [], lotteryManagerBaselineAttributes(2026));
    expect(prediction.numbers).toHaveLength(37);
    expect(prediction.numbers).not.toContain(26);
    const row = fixture(1);
    const numbersJson = JSON.stringify(prediction.numbers);
    const pickText = '大单,小单,小双';
    const classified = { ...row, numbersJson, pickText, gameplay: prediction.gameplay,
      subPlay: prediction.subPlay, direction: prediction.direction,
      evidence: [{ ...row.evidence[0], numbersJson, pickText, direction: prediction.direction }],
    };
    const result = buildCurrentNumberFrequency([classified, classified], 362);
    expect(result.entries).toHaveLength(37);
    expect(result.series[0].pickText).toBe(pickText);
    expect(result.totals[25]).toEqual({ number: 26, count: 0 });
  });
});

it('projects local D1 record and snapshot evidence consistently for 362/441', async () => {
  const platform = await getPlatformProxy<Env>({
    configPath: fileURLToPath(new URL('../wrangler.admin-local.toml', import.meta.url)),
    persist: false, remoteBindings: false,
  });
  try {
    const db = platform.env.DB;
    await db.batch([
      db.prepare(`CREATE TABLE article_organizer_series (id INTEGER PRIMARY KEY,source_id INTEGER,column_id INTEGER,
        series_key TEXT,normalized_title TEXT,gameplay TEXT,sub_play TEXT,direction TEXT,is_ready INTEGER,
        window_span INTEGER,real_count INTEGER,recognition_status TEXT)`),
      db.prepare(`CREATE TABLE article_organizer_records (id INTEGER PRIMARY KEY,series_id INTEGER,article_id INTEGER,
        issue_no INTEGER,issue_key TEXT,mark TEXT,pick_text TEXT,numbers_json TEXT)`),
      db.prepare(`CREATE TABLE article_organizer_evidence_snapshots (id INTEGER PRIMARY KEY,record_id INTEGER,
        source_id INTEGER,column_id INTEGER,issue_no INTEGER,issue_key TEXT,article_id INTEGER,
        direction TEXT,pick_text TEXT,numbers_json TEXT)`),
      db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<441)
        INSERT INTO article_organizer_series SELECT i,1,1,'key-'||i,'同名系列','号码直列','二码','正选',1,10,10,'recognized' FROM n`),
      db.prepare(`INSERT INTO article_organizer_records SELECT id+10000,id,id+20000,362,'2026-362','prediction','01,02','[1,2]'
        FROM article_organizer_series`),
      db.prepare(`INSERT INTO article_organizer_evidence_snapshots SELECT id+20000,id,1,1,362,'2026-362',article_id,'正选','01,02','[1,2]'
        FROM article_organizer_records`),
      db.prepare(`UPDATE article_organizer_evidence_snapshots SET numbers_json='[1,3]' WHERE record_id=10441`),
      db.prepare(`INSERT INTO article_organizer_records VALUES (99999,1,99999,361,'2026-361','observed','49','[49]')`),
    ]);
    const projection = await db.prepare(`SELECT s.id AS seriesId,s.source_id AS sourceId,s.column_id AS columnId,
      s.series_key AS seriesKey,s.normalized_title AS seriesTitle,s.gameplay,s.sub_play AS subPlay,s.direction,
      s.is_ready AS isReady,s.window_span AS windowSpan,s.real_count AS realCount,s.recognition_status AS recognitionStatus,
      r.id AS recordId,r.article_id AS articleId,r.issue_no AS issueNo,r.issue_key AS issueKey,r.mark,
      r.pick_text AS pickText,r.numbers_json AS numbersJson,
      e.id AS evidenceId,e.record_id AS evidenceRecordId,e.source_id AS evidenceSourceId,e.column_id AS evidenceColumnId,
      e.issue_no AS evidenceIssueNo,e.issue_key AS evidenceIssueKey,e.article_id AS evidenceArticleId,
      e.direction AS evidenceDirection,e.pick_text AS evidencePickText,e.numbers_json AS evidenceNumbersJson
      FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
      LEFT JOIN article_organizer_evidence_snapshots e ON e.record_id=r.id WHERE r.issue_no=?`).bind(362)
      .all<CurrentFrequencyRecord & { evidenceId: number; evidenceRecordId: number; evidenceSourceId: number;
        evidenceColumnId: number; evidenceIssueNo: number; evidenceIssueKey: string; evidenceArticleId: number;
        evidenceDirection: string; evidencePickText: string; evidenceNumbersJson: string }>();
    const rows = (projection.results ?? []).map(row => ({ ...row, evidence: [{
      id: row.evidenceId, recordId: row.evidenceRecordId, sourceId: row.evidenceSourceId, columnId: row.evidenceColumnId,
      issueNo: row.evidenceIssueNo, issueKey: row.evidenceIssueKey, articleId: row.evidenceArticleId,
      direction: row.evidenceDirection, pickText: row.evidencePickText, numbersJson: row.evidenceNumbersJson,
    }] }));
    const result = buildCurrentNumberFrequency(rows, 362, '2026-362');
    expect(result.series).toHaveLength(440);
    expect(result.totals[0].count).toBe(440);
    expect(result.rejected).toEqual([{ seriesId: 441, reasons: ['evidence_mismatch'] }]);
  } finally {
    await platform.dispose();
  }
}, 30_000);
