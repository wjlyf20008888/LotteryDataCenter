// Replays the incident plan only against an in-memory copy of the pinned export.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { snapshotStatements, inputStatements } from './organizer-p0-statements.mjs';
import { CURRENT_SHA256 } from './organizer-recovery-inputs.mjs';

const dir = 'backups/preview-d1-p0-before-recovery-20261228-0519';
const sha = (v) => createHash('sha256').update(v).digest('hex').toUpperCase();
const bytes = readFileSync(join(dir,'preview-d1.sql'));
if (sha(bytes) !== CURRENT_SHA256) throw new Error('Current export hash mismatch');
const manifest = JSON.parse(readFileSync(join(dir,'p0-payloads/manifest.json'),'utf8'));
const db = new DatabaseSync(':memory:');
try {
  db.exec('PRAGMA foreign_keys=OFF'); db.exec(bytes.toString('utf8')); db.exec('PRAGMA foreign_keys=ON');
  function readBatch(b) {
    const data = readFileSync(join(dir,'p0-payloads',b.file));
    if (sha(data) !== b.sha256.toUpperCase()) throw new Error('Payload hash mismatch');
    return JSON.parse(data);
  }
  function execute(statements, expected) {
    db.exec('BEGIN');
    try {
      const changed = Number(db.prepare(statements[0].sql).run(...statements[0].params).changes);
      const matched = Number(db.prepare(statements[1].sql).get(...statements[1].params).matched);
      if (matched !== expected) throw new Error(`Guard mismatch ${matched}/${expected}`);
      db.exec('COMMIT'); return changed;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  const first = manifest.batches[0], sample = readBatch(first);
  db.exec('BEGIN');
  db.prepare('UPDATE articles SET updated_at=? WHERE id=?').run('p0-local-change',sample[0].s.article_id);
  const guarded = snapshotStatements(sample);
  db.prepare(guarded[0].sql).run(...guarded[0].params);
  const match = Number(db.prepare(guarded[1].sql).get(...guarded[1].params).matched);
  if (match >= sample.length) throw new Error('Changed article was not rejected');
  db.exec('ROLLBACK');
  const totals = {};
  for (const pass of [1,2]) {
    let snapshots=0, inputs=0;
    for (const b of manifest.batches) {
      const rows=readBatch(b), statements=b.kind==='snapshots' ? snapshotStatements(rows) : inputStatements(rows);
      const changed=execute(statements,rows.length);
      if (b.kind==='snapshots') snapshots+=changed; else inputs+=changed;
    }
    totals['pass'+pass]={snapshots,inputs};
  }
  const fk=db.prepare('PRAGMA foreign_key_check').all().length;
  if (totals.pass1.snapshots!==9309 || totals.pass1.inputs!==1839 || totals.pass2.snapshots || totals.pass2.inputs || fk)
    throw new Error('Unexpected local recovery outcome '+JSON.stringify({totals,fk}));
  console.log(JSON.stringify({totals,foreignKeyErrors:fk,changedArticleGuard:true}));
} finally { db.close(); }
