import test from 'node:test';
import assert from 'node:assert/strict';
import { compareFrequencyReplay } from '../scripts/organizer-362-frequency-replay.mjs';
import { compareHistoryReplay } from '../scripts/organizer-362-history-replay.mjs';

test('frequency replay changes only removed, added or changed business keys', () => {
  const row = (number, count, updated_at = 'old') => ({ series_id: 1, gameplay: 'g', sub_play: 's', direction: 'd', number, count, updated_at });
  const result = compareFrequencyReplay([row(1, 2), row(2, 1), row(3, 1)], [row(1, 3, 'new'), row(2, 1), row(4, 1, 'new')]);
  assert.equal(result.equalBusinessValues, true);
  assert.equal(result.replace.rowChanges, 6);
  assert.equal(result.replace.unchangedReinserted, 1);
  assert.equal(result.delta.rowChanges, 3);
  assert.equal(result.delta.updated, 1);
  assert.throws(() => compareFrequencyReplay([row(1, 1), row(1, 2)], []), /Duplicate frequency key/);
});

test('history replay preserves exact values and rejects conflicting immutable keys', () => {
  const first = { id: 1, record_id: 7, article_id: 3, evidence_hash: 'hash', pick_text: '01  02' };
  const second = { id: 2, record_id: 8, article_id: 4, evidence_hash: 'other', pick_text: '03' };
  for (const kind of ['evidence', 'snapshot']) {
    const result = compareHistoryReplay([first], [first, second], kind);
    assert.equal(result.conflictInsert.attempts, 2);
    assert.equal(result.prefiltered.attempts, 1);
    assert.equal(result.prefiltered.inserted, 1);
    assert.equal(result.equalExactValues, true);
    assert.throws(() => compareHistoryReplay([first], [{ ...first, pick_text: '01 02' }], kind), /Conflicting immutable history/);
  }
});
