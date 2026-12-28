import test from 'node:test';
import assert from 'node:assert/strict';
import { auditAnnualKey, auditSeriesPair, classifyAddedSeries, compareLiveAudit, normalizeAuditTitle, runAudit } from './organizer-362-audit.mjs';
import { summarizeKeyAudit } from './organizer-362-key-audit.mjs';

const canonicalGameplayName = (value) => ({ 杀肖: '生肖', 号码直列: '号码' })[value] ?? value;
const series = (id, title, gameplay, direction = '排除') => ({
  id, source_id: 4, column_id: 30, source_name: '来源', column_name: '栏目',
  normalized_title: title, gameplay, direction, recognition_status: 'recognized',
  series_key: [4, 30, title, gameplay, direction].join('|'), reason: null,
});
const evidence = (series_id, article_id, issue_key, pick_text) => ({ series_id, article_id, issue_key, pick_text });
const classify = (beforeSeries, added, beforeEvidence, afterEvidence, afterOld = beforeSeries) =>
  classifyAddedSeries({ beforeSeries, afterSeries: [...afterOld, ...added], beforeEvidence, afterEvidence, canonicalGameplayName });

test('normalization and canonical aliases identify a guarded review pair', () => {
  assert.equal(normalizeAuditTitle(' 第１期／殺肖 '), '第1期杀肖');
  const old = series(1, '同一标题', '杀肖');
  const next = series(2, '同一标题', '生肖');
  const report = classify([old], [next], [evidence(1, 7, '2026-362', '龙、马')],
    [evidence(1, 7, '2026-362', '龙、马'), evidence(2, 7, '2026-362', '龙、马')]);
  assert.equal(report.rows[0].category, 'existing_business_identity');
  assert.equal(report.rows[0].action, 'priority_merge_review');
  assert.equal(report.rows[0].proposedTargetId, 1);
  assert.deepEqual(report.statuses, { recognized: 1 });
});

test('same title alone, differing picks, and ambiguous targets do not authorize a merge', () => {
  const a = series(1, '同一标题', '杀肖');
  const b = series(3, '同一标题', '生肖');
  const next = series(2, '同一标题', '生肖');
  const separate = series(4, '同一标题', '号码');
  const fresh = series(5, '新标题', '生肖');
  const oldEv = [evidence(1, 7, '1', '龙'), evidence(3, 7, '1', '马')];
  const newEv = [...oldEv, evidence(2, 7, '1', '龙')];
  const report = classify([a, b], [next, separate, fresh], oldEv, newEv);
  assert.deepEqual(report.rows.map((r) => r.action),
    ['manual_identity_review', 'review_distinct_play', 'keep_and_review_title']);
  assert.equal(report.rows[0].proposedTargetId, null);
  assert.equal(report.rows[0].candidates.length, 2);
});

test('conflicts, duplicate new identities, and changed targets are held for review', () => {
  const old = series(1, '标题', '杀肖');
  const next = series(2, '标题', '生肖');
  const oldEv = [evidence(1, 7, '1', '龙'), evidence(1, 8, '2', '马')];
  const conflicting = [...oldEv, evidence(2, 7, '1', '龙'), evidence(2, 8, '2', '牛')];
  assert.equal(classify([old], [next], oldEv, conflicting).rows[0].action, 'manual_identity_review');
  const matching = [...oldEv, evidence(2, 7, '1', '龙')];
  assert.equal(classify([old], [next, series(3, '标题', '生肖')], oldEv, matching).rows[0].action, 'manual_identity_review');
  assert.equal(classify([old], [next], oldEv, matching, [series(1, '标题', '号码')]).rows[0].action, 'manual_identity_review');
});

test('live comparison rejects mismatched provenance and demotes mismatched targets', () => {
  const old = series(1, '标题', '杀肖');
  const next = series(2, '标题', '生肖');
  const ev = [evidence(1, 7, '1', '龙')];
  const replay = classify([old], [next], ev, [...ev, evidence(2, 7, '1', '龙')]);
  const header = { kind: 'summary', runId: 'a8a2ff1e-2b65-4df2-af76-548fa7546f4c', observedAt: 'test' };
  const live = { kind: 'series', ...replay.rows[0] };
  assert.equal(compareLiveAudit(replay, [header, live]).rows[0].action, 'priority_merge_review');
  assert.equal(compareLiveAudit(replay, [header, { ...live, proposedTargetId: 9 }]).rows[0].action, 'manual_identity_review');
  assert.equal(compareLiveAudit(replay, [header, { ...live, gameplay: '号码' }]).metadataMatched, 0);
  assert.throws(() => compareLiveAudit(replay, [{ ...header, runId: 'other' }, live]), /Unexpected live run/);
  assert.throws(() => compareLiveAudit(replay, [header, live, live]), /count or IDs/);
});

test('missing backup fails closed', async () => {
  await assert.rejects(() => runAudit(new URL('./missing-362-backup/', import.meta.url).pathname));
});

const record = (issue_key, issue_year, numbers, extra = {}) => ({ id: 1, issue_no: 362, issue_key, issue_year,
  article_id: 7, mark: 'prediction', pick_text: '01 02', numbers_json: JSON.stringify(numbers), evidence_json: '{}', ...extra });
const titled = (id, raw_title) => ({ ...series(id, '同一标题', '生肖'), raw_title });

test('annual identity requires a consistent stored year or annual key', () => {
  assert.equal(auditAnnualKey(record('362', null, [1])), null);
  assert.equal(auditAnnualKey(record('2026-362', null, [1])), '2026-362');
  assert.equal(auditAnnualKey(record('362', 2026, [1])), '2026-362');
  assert.equal(auditAnnualKey(record('2026-362', 2027, [1])), null);
  assert.equal(auditAnnualKey(record('2026-361', 2026, [1])), null);
});

test('compares prediction numbers separately from text and recorded rule provenance', () => {
  const a = record('2026-362', 2026, [1, 2], { evidence_json: '{"ruleKey":"r","ruleVersion":"v1"}' });
  const b = record('362', 2026, [2, 1], { pick_text: '01、02', evidence_json: '{"ruleKey":"r","ruleVersion":"v2"}' });
  const result = auditSeriesPair(titled(1, '标题 A'), titled(2, '标题A'), [a], [b],
    [{ raw_title: '原始标题' }], [{ raw_title: '原始标题' }], [{ rule_key: 'r', category_key: '生肖', version: 'v3' }]);
  assert.equal(result.classification, 'matching_annual_predictions');
  assert.equal(result.overlaps[0].pickText, 'different');
  assert.equal(result.ruleVersion, 'different_recorded_reference');
  assert.equal(result.title.rawEqual, true);
  assert.deepEqual(result.title.sharedEvidenceTitles, ['原始标题']);
  assert.equal(result.currentCatalogContextOnly[0].version, 'v3');
});

test('legacy numeric matches and conflicts remain year-unverified; catalog is not provenance', () => {
  const a = record('362', null, [1, 2]);
  const same = auditSeriesPair(titled(1, 'A'), titled(2, 'B'), [a], [record('362', null, [2, 1])]);
  assert.equal(same.classification, 'matching_numeric_unproven_year');
  assert.equal(same.ruleVersion, 'not_recorded');
  assert.equal(same.annual.overlapping, 0);
  const conflict = auditSeriesPair(titled(1, 'A'), titled(2, 'B'), [a], [record('362', null, [3])]);
  assert.equal(conflict.classification, 'possible_value_conflict_unproven_year');
  const differentYear = auditSeriesPair(titled(1, 'A'), titled(2, 'B'),
    [record('2026-362', 2026, [1])], [record('2027-362', 2027, [1])]);
  assert.equal(differentYear.classification, 'no_proven_annual_overlap');
});

test('invalid numbers and conflicts cannot become matching evidence', () => {
  const a = record('2026-362', 2026, [1, 2]);
  for (const b of [record('2026-362', 2026, [1, 1]), record('2026-362', 2026, [50]),
    record('2026-362', 2026, [1, 2], { mark: 'conflict' })]) {
    assert.equal(auditSeriesPair(titled(1, 'A'), titled(2, 'A'), [a], [b]).classification, 'prediction_unverified');
  }
});

test('key audit exposes all group evidence without promoting unverified years', () => {
  const old = titled(1, '同一标题'), added = titled(2, '同一标题');
  const ev = [evidence(1, 7, '362', '龙')];
  const report = classifyAddedSeries({ beforeSeries: [old], afterSeries: [old, added], beforeEvidence: ev,
    afterEvidence: [...ev, evidence(2, 7, '362', '龙')], canonicalGameplayName,
    beforeRecords: [record('362', null, [1, 2], { series_id: 1 })],
    afterRecords: [record('362', null, [1, 2], { series_id: 2 })] });
  const result = summarizeKeyAudit({ beforeSeries: [old], afterSeries: [old, added], beforeEvidence: ev,
    afterEvidence: [...ev, evidence(2, 7, '362', '龙')], tombstones: [], canonicalGameplayName, report });
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].candidates[0].identityEvidence.classification, 'matching_numeric_unproven_year');
  assert.deepEqual(result.evidenceDimensions.annual, { numeric_only_year_unverified: 1 });
});
