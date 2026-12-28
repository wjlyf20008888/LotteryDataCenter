import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const naturalKey = (r, kind) => JSON.stringify(kind === 'evidence'
  ? [r.record_id, r.article_id, r.evidence_hash] : [r.record_id, r.evidence_hash]);
const digest = (rows, columns) => createHash('sha256').update(JSON.stringify([...rows]
  .sort((a, b) => a.id - b.id).map((r) => columns.map((c) => r[c])))).digest('hex');

function replay(before, after, kind, prefilter) {
  if (!['evidence', 'snapshot'].includes(kind)) throw new Error('Unknown history kind');
  const columns = Object.keys(after[0] ?? before[0] ?? {});
  if (!columns.length) return { attempts: 0, inserted: 0, elapsedMs: 0, equal: true };
  if (columns.some((c) => !/^[a-z_]+$/.test(c))) throw new Error('Invalid column');
  const db = new DatabaseSync(':memory:');
  try {
    const definitions = columns.map((c) => c === 'id' ? 'id INTEGER PRIMARY KEY' : c);
    const unique = kind === 'evidence' ? 'record_id,article_id,evidence_hash' : 'record_id,evidence_hash';
    db.exec(`CREATE TABLE history(${definitions.join(',')},UNIQUE(${unique}))`);
    const insert = db.prepare(`INSERT INTO history(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')}) ON CONFLICT DO NOTHING`);
    const run = (r) => insert.run(...columns.map((c) => r[c]));
    db.exec('BEGIN');
    for (const r of before) if (Number(run(r).changes) !== 1) throw new Error('Duplicate initial history key');
    db.exec('COMMIT');
    const existing = new Map(before.map((r) => [naturalKey(r, kind), r]));
    let attempts = 0, inserted = 0;
    const start = performance.now();
    db.exec('BEGIN');
    for (const r of after) {
      const prior = existing.get(naturalKey(r, kind));
      if (prefilter && prior) {
        if (digest([prior], columns) !== digest([r], columns)) throw new Error('Conflicting immutable history');
        continue;
      }
      attempts++; inserted += Number(run(r).changes);
    }
    db.exec('COMMIT');
    const elapsedMs = Math.round(performance.now() - start);
    const equal = digest(db.prepare('SELECT * FROM history ORDER BY id').all(), columns) === digest(after, columns);
    return { attempts, inserted, elapsedMs, equal };
  } finally { db.close(); }
}

// Compare redundant conflict attempts with key-prefiltered inserts on identical
// immutable history. The replay never writes to the source database.
export function compareHistoryReplay(before, after, kind) {
  const conflictInsert = replay(before, after, kind, false);
  const prefiltered = replay(before, after, kind, true);
  if (!conflictInsert.equal || !prefiltered.equal) throw new Error('History replay values differ');
  return { beforeRows: before.length, afterRows: after.length, conflictInsert, prefiltered, equalExactValues: true };
}
