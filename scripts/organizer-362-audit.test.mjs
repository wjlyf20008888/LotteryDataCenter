import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAddedSeries, compareLiveAudit, normalizeAuditTitle, runAudit } from './organizer-362-audit.mjs';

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