// Prepare local, hash-pinned recovery payloads. This script never connects to Cloudflare.
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDump } from './organizer-recovery-snapshots.mjs';
import { loadVerifiedDump, buildRecoveryPlan, BACKUP_SHA256, CURRENT_SHA256 } from './organizer-recovery-inputs.mjs';

const root = resolve(new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const backupPath = join(root, 'backups/preview-d1-before-0030-20261227/preview-d1.sql');
const currentPath = join(root, 'backups/preview-d1-p0-before-recovery-20261228-0519/preview-d1.sql');
const digest = (v) => createHash('sha256').update(v).digest('hex');
function readPinned(path, expected) {
  const bytes = readFileSync(path);
  if (digest(bytes).toUpperCase() !== expected) throw new Error('Backup SHA-256 mismatch');
  return bytes;
}
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const same = (a, b, fields) => !!a && !!b && fields.every((f) => a[f] === b[f]);

export function prepareSnapshots(oldDb, liveDb) {
  const oldEvidenceIndex = indexEvidence(oldDb);
  const names = ['article_organizer_series','article_organizer_records','article_organizer_evidence',
    'article_organizer_evidence_snapshots','articles','sources','source_columns'];
  const maps = (db) => Object.fromEntries(names.map((name) => [name,
    new Map(db.prepare(`SELECT * FROM ${name}`).all().map((row) => [row.id, row]))]));
  const old = maps(oldDb), live = maps(liveDb);
  const tombstones = new Set(liveDb.prepare('SELECT series_key FROM article_organizer_tombstones').all().map((r) => r.series_key));
  const snapshots = [];
  for (const s of old.article_organizer_evidence_snapshots.values()) {
    const r = old.article_organizer_records.get(s.record_id);
    const series = old.article_organizer_series.get(r?.series_id);
    const evidence = [...(oldEvidenceIndex.get(`${s.record_id}|${s.evidence_hash}`) ?? [])];
    assert(r && series && evidence.length === 1, 'Ambiguous backup snapshot parent');
    const e = evidence[0], a = old.articles.get(s.article_id);
    const source = old.sources.get(s.source_id), column = old.source_columns.get(s.column_id);
    assert(s.raw_article_deleted === 0 && a && a.is_deleted === 0 && source && column && !tombstones.has(series.series_key), 'Deleted or missing source evidence');
    assert(s.source_id === series.source_id && s.column_id === series.column_id && column.source_id === source.id &&
      same(s, r, ['issue_key','issue_no','issue_epoch','issue_year']) && e.article_id === a.id &&
      a.source_id === source.id && a.source_column_id === column.id && a.source_article_id === s.source_article_id,
      'Backup identity mismatch');
    for (const [table, row] of [['article_organizer_series',series],['article_organizer_records',r],['article_organizer_evidence',e]]) {
      const current = live[table].get(row.id);
      assert(current && JSON.stringify(current) === JSON.stringify(row), 'Changed parent: ' + table);
    }
    assert(same(a, live.articles.get(a.id), ['id','source_id','source_column_id','source_article_id','source_url','is_deleted']), 'Changed article identity');
    assert(same(source, live.sources.get(source.id), ['id','source_key']) &&
      same(column, live.source_columns.get(column.id), ['id','source_id','column_key']), 'Changed source identity');
    const existing = live.article_organizer_evidence_snapshots.get(s.id);
    assert(!existing || JSON.stringify(existing) === JSON.stringify(s), 'Snapshot ID collision');
    if (existing) continue;
    const currentArticle = live.articles.get(a.id);
    snapshots.push({s, g:{series_id:series.id,series_key:series.series_key,series_updated_at:series.updated_at,
      record_updated_at:r.updated_at,evidence_id:e.id,source_article_id:currentArticle.source_article_id,
      source_url:currentArticle.source_url,content_hash:currentArticle.content_hash,article_updated_at:currentArticle.updated_at,
      source_key:source.source_key,column_key:column.column_key}});
  }
  return snapshots;
}

// Kept separate from the per-snapshot loop to avoid quadratic evidence lookup.
function indexEvidence(db) {
  const result = new Map();
  for (const e of db.prepare('SELECT * FROM article_organizer_evidence').all()) {
    const k = `${e.record_id}|${e.evidence_hash}`;
    result.set(k, [...(result.get(k) ?? []), e]);
  }
  return result;
}

function main() {
  const out = join(resolve(root, 'backups/preview-d1-p0-before-recovery-20261228-0519'), 'p0-payloads');
  let old, live, oldInput, liveInput;
  try {
    old = loadDump(readPinned(backupPath, BACKUP_SHA256));
    live = loadDump(readPinned(currentPath, CURRENT_SHA256));
    const snapshots = prepareSnapshots(old, live);
    oldInput = loadVerifiedDump(backupPath, BACKUP_SHA256);
    liveInput = loadVerifiedDump(currentPath, CURRENT_SHA256);
    const plan = buildRecoveryPlan(oldInput, liveInput);
    const inputs = plan.repairs.map(({articleId, issueKey, input, article}) => ({id:articleId,issue_key:issueKey,
      source_id:input.source_id,column_id:input.column_id,issue_no:input.issue_no,content_hash:input.content_hash,
      series_key:input.series_key,is_comment:input.is_comment,is_pure_image:input.is_pure_image,
      is_eligible:input.is_eligible,updated_checkpoint_at:input.updated_checkpoint_at,issue_epoch:input.issue_epoch,
      issue_year:input.issue_year,source_article_id:article.source_article_id,source_url:article.source_url,
      article_updated_at:article.updated_at}));
    assert(snapshots.length === 9309 && inputs.length === 1839, 'Unexpected incident scope');
    mkdirSync(out); // Never overwrite an existing recovery plan.
    const manifest = {version:1,backupSha256:BACKUP_SHA256,currentSha256:CURRENT_SHA256,batches:[]};
    for (const [kind, rows] of [['snapshots',snapshots],['inputs',inputs]]) {
      for (let offset=0; offset<rows.length; offset+=50) {
        const batch = rows.slice(offset, offset+50), data=JSON.stringify(batch);
        const file=`${kind}-${String(offset/50+1).padStart(4,'0')}.json`;
        writeFileSync(join(out,file),data,{flag:'wx'});
        manifest.batches.push({kind,file,count:batch.length,sha256:digest(data)});
      }
    }
    writeFileSync(join(out,'manifest.json'),JSON.stringify(manifest,null,2),{flag:'wx'});
    console.log(JSON.stringify({snapshots:snapshots.length,inputs:inputs.length,batches:manifest.batches.length}));
  } finally { old?.close(); live?.close(); oldInput?.close(); liveInput?.close(); }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
