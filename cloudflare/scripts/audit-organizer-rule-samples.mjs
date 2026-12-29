// Read-only audit of a local D1 SQL export. Never executes unrelated dump
// statements or writes to a remote database. Output may contain article titles.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const [dumpPath, reportPath] = process.argv.slice(2);
if (!dumpPath || !reportPath) throw new Error('Usage: node scripts/audit-organizer-rule-samples.mjs <local-dump.sql> <local-report.json>');
const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
const tables = new Set(['articles', 'article_organizer_series', 'article_organizer_records',
  'article_organizer_evidence', 'article_organizer_evidence_snapshots']);
const lines = readFileSync(dumpPath, 'utf8').split(/\r?\n/);
const statements = [];
for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  const create = /^CREATE TABLE(?: IF NOT EXISTS)? ["`\[]?(\w+)/i.exec(line);
  if (create && tables.has(create[1])) {
    let sql = line;
    while (!/;\s*$/u.test(sql) && i + 1 < lines.length) sql += '\n' + lines[++i];
    statements.push(sql);
  }
}
db.exec(statements.join('\n'));
db.exec('BEGIN');
try {
  for (const line of lines) {
    const insert = /^INSERT INTO ["`\[]?(\w+)/i.exec(line);
    if (insert && tables.has(insert[1])) db.exec(line);
  }
  db.exec('COMMIT');
} catch (error) { db.exec('ROLLBACK'); throw error; }

const bundle = await build({
  stdin: { contents: [
    "export * from './src/article-organizer-rule-recognition.ts';",
    "export * from './src/lottery-verification-rules.ts';",
    "export { resolveReverificationPlay } from './src/draw-reverification.ts';",
    "export * from './src/article-organizer-rule-library.ts';",
    "export * from './src/organizer-play-policy.ts';",
  ].join('\n'), resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const engine = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const verified = new Set(['生肖','波色','单双','大小','家禽野兽','头数','尾数','合数','合数单双','半波','半半波','波色大小','大小单双','号码']);
const pending = db.prepare(`SELECT s.id AS seriesId,s.gameplay,s.sub_play AS subPlay,s.direction,s.reason,
  s.recognition_status AS status,COALESCE(r.article_id,s.current_article_id) AS articleId,s.raw_title AS title,
  r.source_label AS label,r.pick_text AS pick
  FROM article_organizer_series s LEFT JOIN article_organizer_records r
  ON r.id=(SELECT rr.id FROM article_organizer_records rr WHERE rr.series_id=s.id AND rr.mark<>'missing'
    ORDER BY CASE WHEN rr.article_id=s.current_article_id THEN 0 ELSE 1 END,rr.issue_no DESC LIMIT 1)
  WHERE s.recognition_status='pending_review' AND (s.reason LIKE '%规则%' OR s.gameplay='待识别')
  ORDER BY s.id`).all();
const seen = new Set();
const results = [];
const readArticle = db.prepare('SELECT id,title,body_text AS bodyText FROM articles WHERE id=?');
for (const row of pending) {
  if (seen.has(row.seriesId)) continue;
  seen.add(row.seriesId);
  const shape = engine.recognizeOrganizerRuleShape(row.label || '', row.pick || '', row.title || '', verified);
  const resolution = engine.resolveOrganizerRuleShape(shape, engine.lotteryManagerBaselineAttributes(2026));
  const article = row.articleId == null ? undefined : readArticle.get(row.articleId);
  const body = String(article?.bodyText ?? '');
  const evidence = article ? { articleId: article.id, title: article.title,
    bodyExcerpt: body.slice(0, 800), bodySha256: createHash('sha256').update(body).digest('hex') } : null;
  results.push({ ...row, evidence, proposed: { gameplay: shape.gameplay, subPlay: shape.subPlay,
    direction: shape.direction, status: shape.status, reason: shape.reason,
    resolution: resolution.status, resolutionReason: resolution.reason, numberCount: resolution.numbers.length } });
}
const records = db.prepare(`SELECT r.id,r.series_id AS seriesId,r.issue_no AS issueNo,
  r.source_label AS label,r.pick_text AS pick,s.gameplay,s.sub_play AS subPlay,s.direction
  FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
  WHERE r.mark='observed' AND r.verification_status='unverified'
  ORDER BY r.id`).all();
const scope = records.map(row => ({ ...row, rule: engine.resolveReverificationPlay({
  gameplay: row.gameplay, subPlay: row.subPlay, direction: row.direction, sourceLabel: row.label, pickText: row.pick,
}) ?? null, explicitRule: engine.resolveVerificationPlay({
  gameplay: row.gameplay, subPlay: row.subPlay, direction: row.direction, sourceLabel: row.label,
}) ?? null }));
// Deterministic stratification exercises real rows across gameplay families.
// The historical 149-ID list was not present in the dump.
const buckets = new Map();
for (const row of scope.filter(row => !row.rule)) {
  const bucket = buckets.get(row.gameplay) ?? []; bucket.push(row); buckets.set(row.gameplay, bucket);
}
const scopeSample = [];
while (scopeSample.length < 149 && [...buckets.values()].some(bucket => bucket.length)) {
  for (const bucket of buckets.values()) {
    if (bucket.length && scopeSample.length < 149) scopeSample.push(bucket.shift());
  }
}
const group = (items, key) => Object.fromEntries([...items.reduce((map, row) => {
  const k = String(key(row) ?? '未提供'); map.set(k, (map.get(k) ?? 0) + 1); return map;
}, new Map())].sort((a,b) => b[1]-a[1]));
const report = { input: dumpPath, note: '本地备份的只读识别建议，未写线上资料；核对范围样本按备份中 observed/unverified 筛选，需核实是否与指定149条相同。',
  pendingSeries: results.length, priorStatus: group(results, r => r.gameplay === '待识别' ? '待识别' : '已识别待核验'),
  proposedStatus: group(results, r => r.proposed.status),
  resolutionStatus: group(results, r => r.proposed.resolution), results,
  playDefinitions: engine.ORGANIZER_PLAY_DEFINITIONS,
  reference2026: engine.LOTTERY_MANAGER_2026_REFERENCE,
  referenceAttributes2026: engine.lotteryManagerBaselineAttributes(2026),
  referenceNote: '2026参考投影；实际启用、来源范围与版本以数据库规则库为准。未确认属性不推断。',
  scopeRecords: scope.length, scopeResolved: scope.filter(r => r.rule).length,
  scopeByGameplay: group(scope, r => r.gameplay), scopeSample,
  scopeSampleNote: '149条为当前备份按玩法分层选取，未能证明与此前149条为同一批记录。' };
writeFileSync(reportPath, JSON.stringify(report, null, 2));
const csvCell = value => `"${String(value ?? '待核验').replaceAll('"', '""')}"`;
const columns = ['生肖','波色','单双','大小','家禽野兽','头数','尾数','合数','合数单双','半波','半半波','波色大小','大小单双','前后肖','号码段','五行'];
const csv = [['号码', ...columns], ...report.referenceAttributes2026.map(row => [String(row.number).padStart(2,'0'),
  ...columns.map(key => row.statuses[key] === 'verified' ? row.values[key] : '待核验')])]
  .map(row => row.map(csvCell).join(',')).join('\r\n');
writeFileSync(reportPath.replace(/\.json$/i, '.csv'), '\uFEFF' + csv);
process.stdout.write(JSON.stringify({ pendingSeries: report.pendingSeries, priorStatus: report.priorStatus,
  proposedStatus: report.proposedStatus, resolutionStatus: report.resolutionStatus, scopeRecords: report.scopeRecords, scopeResolved: report.scopeResolved,
  scopeByGameplay: report.scopeByGameplay, reportPath }, null, 2) + '\n');
db.close();
