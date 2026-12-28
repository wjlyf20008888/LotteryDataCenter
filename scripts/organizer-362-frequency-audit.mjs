import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Load a user-supplied export into memory. No remote database access.
const [file, issueText] = process.argv.slice(2);
const issue = Number(issueText);
if (!file || !Number.isSafeInteger(issue) || issue < 1) throw new Error('Usage: node scripts/organizer-362-frequency-audit.mjs <D1 SQL export> <issue>');
const bytes = readFileSync(file);
const db = new DatabaseSync(':memory:');
try {
  db.exec('PRAGMA foreign_keys=OFF');
  db.exec(bytes.toString('utf8'));
  const rows = db.prepare(`SELECT s.id AS series_id,s.gameplay,s.sub_play,s.direction,r.numbers_json
    FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
    WHERE r.mark='prediction' AND r.issue_no=? AND s.window_span=10 AND s.real_count=10 AND s.is_ready=1 AND s.gap_count=0`).all(issue);
  const groups = new Map(), all = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.gameplay, row.sub_play, row.direction]);
    const group = groups.get(key) ?? new Map();
    let values;
    try { values = JSON.parse(String(row.numbers_json)); } catch { continue; }
    if (!Array.isArray(values)) continue;
    for (const number of new Set(values.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 49))) {
      if (!group.has(number)) group.set(number, new Set());
      group.get(number).add(row.series_id);
      if (!all.has(number)) all.set(number, new Set());
      all.get(number).add(row.series_id);
    }
    groups.set(key, group);
  }
  const counts = (map) => Array.from({ length: 49 }, (_, i) => ({
    number: i + 1, count: map.get(i + 1)?.size ?? 0,
    seriesIds: [...(map.get(i + 1) ?? [])].sort((a, b) => a - b),
  }));
  console.log(JSON.stringify({
    issue, exportSha256: createHash('sha256').update(bytes).digest('hex'),
    eligibleSeries: new Set(rows.map((r) => r.series_id)).size,
    all: counts(all),
    groups: [...groups].map(([key, value]) => ({ dimensions: JSON.parse(key), counts: counts(value) })),
  }));
} finally { db.close(); }
