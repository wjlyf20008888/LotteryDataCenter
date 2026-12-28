import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const fields = ['series_id', 'gameplay', 'sub_play', 'direction', 'number', 'count', 'updated_at'];
const key = (r) => `${r.series_id}:${r.number}`;
const values = (r) => fields.map((f) => r[f]);
const business = (r) => JSON.stringify(fields.slice(0, -1).map((f) => r[f]));
const sorted = (rows) => [...rows].sort((a, b) => a.series_id - b.series_id || a.number - b.number);

function index(rows) {
  const result = new Map();
  for (const row of rows) {
    if (result.has(key(row))) throw new Error('Duplicate frequency key ' + key(row));
    result.set(key(row), row);
  }
  return result;
}

function replay(before, after, strategy) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE frequency(series_id INTEGER NOT NULL,gameplay TEXT NOT NULL,sub_play TEXT NOT NULL,
      direction TEXT NOT NULL,number INTEGER NOT NULL,count INTEGER NOT NULL,updated_at TEXT NOT NULL,
      PRIMARY KEY(series_id,number));
      CREATE INDEX frequency_order ON frequency(gameplay,sub_play,direction,count DESC,number);`);
    const insert = db.prepare('INSERT INTO frequency VALUES(?,?,?,?,?,?,?)');
    db.exec('BEGIN');
    for (const row of before) insert.run(...values(row));
    db.exec('COMMIT');
    const old = index(before), next = index(after);
    const changedSeries = new Set();
    for (const [k, row] of old) if (!next.has(k) || business(row) !== business(next.get(k))) changedSeries.add(row.series_id);
    for (const [k, row] of next) if (!old.has(k)) changedSeries.add(row.series_id);
    const delSeries = db.prepare('DELETE FROM frequency WHERE series_id=?');
    const delKey = db.prepare('DELETE FROM frequency WHERE series_id=? AND number=?');
    const upsert = db.prepare(`INSERT INTO frequency VALUES(?,?,?,?,?,?,?) ON CONFLICT(series_id,number) DO UPDATE SET
      gameplay=excluded.gameplay,sub_play=excluded.sub_play,direction=excluded.direction,count=excluded.count,updated_at=excluded.updated_at
      WHERE frequency.gameplay IS NOT excluded.gameplay OR frequency.sub_play IS NOT excluded.sub_play
      OR frequency.direction IS NOT excluded.direction OR frequency.count IS NOT excluded.count`);
    const counters = { changedSeries: changedSeries.size, statements: 0, inserted: 0, updated: 0, deleted: 0, unchangedReinserted: 0 };
    const start = performance.now();
    db.exec('BEGIN');
    if (strategy === 'replace') {
      for (const id of changedSeries) { counters.deleted += Number(delSeries.run(id).changes); counters.statements++; }
      for (const row of after) if (changedSeries.has(row.series_id)) {
        counters.inserted += Number(insert.run(...values(row)).changes); counters.statements++;
        if (old.has(key(row)) && business(old.get(key(row))) === business(row)) counters.unchangedReinserted++;
      }
    } else if (strategy === 'delta') {
      for (const [k, row] of old) if (!next.has(k)) {
        counters.deleted += Number(delKey.run(row.series_id, row.number).changes); counters.statements++;
      }
      for (const [k, row] of next) if (!old.has(k) || business(old.get(k)) !== business(row)) {
        const n = Number(upsert.run(...values(row)).changes); counters.statements++;
        if (old.has(k)) counters.updated += n; else counters.inserted += n;
      }
    } else throw new Error('Unknown strategy');
    db.exec('COMMIT');
    counters.elapsedMs = Math.round(performance.now() - start);
    counters.rowChanges = counters.inserted + counters.updated + counters.deleted;
    // Timestamps of unchanged rows intentionally remain as in the input for delta.
    const result = db.prepare('SELECT * FROM frequency ORDER BY series_id,number').all();
    const digest = (rows) => createHash('sha256').update(JSON.stringify(sorted(rows).map(business))).digest('hex');
    return { counters, digest: digest(result), expectedDigest: digest(after) };
  } finally { db.close(); }
}

// Both strategies consume the same real before/after rows. Counts are SQLite row
// changes and prepared executions, not D1 billing or remote query counts.
export function compareFrequencyReplay(before, after) {
  index(before); index(after);
  const replace = replay(before, after, 'replace');
  const delta = replay(before, after, 'delta');
  if (replace.digest !== replace.expectedDigest || delta.digest !== delta.expectedDigest || replace.digest !== delta.digest) {
    throw new Error('Frequency replay business values differ');
  }
  return { beforeRows: before.length, afterRows: after.length, replace: replace.counters, delta: delta.counters, equalBusinessValues: true };
}
