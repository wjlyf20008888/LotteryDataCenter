// Parameterized D1 statements for the reviewed P0 recovery. No credentials or network access.
export const SNAPSHOT_COLUMNS = [
  'id','record_id','source_id','column_id','issue_key','issue_no','issue_epoch','issue_year',
  'article_id','source_article_id','source_url','author','raw_title','body_fragment','pick_text',
  'numbers_json','direction','evidence_hash','raw_article_deleted','captured_at',
];

const j = (path) => `json_extract(v.value,'$.${path}')`;
const idle = `NOT EXISTS (SELECT 1 FROM article_organizer_runs ar WHERE ar.status='running'
  AND (julianday(ar.started_at) IS NULL OR julianday(ar.started_at)>julianday('now','-24 hours')))`;
const same = (alias, field, path) => `${alias}.${field} IS ${j(path)}`;
const snapshotGuard = `EXISTS (
  SELECT 1 FROM article_organizer_records r
  JOIN article_organizer_series s ON s.id=r.series_id
  JOIN article_organizer_evidence e ON e.record_id=r.id AND e.evidence_hash=${j('s.evidence_hash')}
  JOIN articles a ON a.id=e.article_id
  JOIN sources so ON so.id=s.source_id
  JOIN source_columns sc ON sc.id=s.column_id AND sc.source_id=s.source_id
  WHERE r.id=${j('s.record_id')} AND r.series_id=${j('g.series_id')}
    AND r.issue_key IS ${j('s.issue_key')} AND r.issue_no IS ${j('s.issue_no')}
    AND r.issue_epoch IS ${j('s.issue_epoch')} AND r.issue_year IS ${j('s.issue_year')}
    AND r.updated_at IS ${j('g.record_updated_at')}
    AND s.source_id=${j('s.source_id')} AND s.column_id=${j('s.column_id')}
    AND s.series_key IS ${j('g.series_key')} AND s.updated_at IS ${j('g.series_updated_at')}
    AND e.id=${j('g.evidence_id')} AND e.article_id IS ${j('s.article_id')}
    AND a.source_id=s.source_id AND a.source_column_id=s.column_id AND a.is_deleted=0
    AND a.source_article_id IS ${j('g.source_article_id')} AND a.source_url IS ${j('g.source_url')}
    AND a.content_hash IS ${j('g.content_hash')} AND a.updated_at IS ${j('g.article_updated_at')}
    AND so.source_key IS ${j('g.source_key')} AND sc.column_key IS ${j('g.column_key')}
    AND NOT EXISTS (SELECT 1 FROM article_organizer_tombstones t WHERE t.series_key=s.series_key)
)`;

export function snapshotStatements(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new Error('Invalid snapshot batch size');
  const payload = JSON.stringify(rows);
  if (Buffer.byteLength(payload) > 750000) throw new Error('Snapshot payload too large');
  const fields = SNAPSHOT_COLUMNS.join(',');
  const values = SNAPSHOT_COLUMNS.map((c) => j('s.' + c)).join(',');
  const exact = SNAPSHOT_COLUMNS.map((c) => same('s', c, 's.' + c)).join(' AND ');
  const prefix = 'WITH incoming AS (SELECT value FROM json_each(?)) ';
  return [
    {sql: `${prefix}INSERT INTO article_organizer_evidence_snapshots (${fields})
      SELECT ${values} FROM incoming v WHERE ${idle} AND ${snapshotGuard}
      ON CONFLICT DO NOTHING`, params: [payload]},
    {sql: `${prefix}SELECT COUNT(*) AS matched FROM incoming v
      JOIN article_organizer_evidence_snapshots s ON s.id=${j('s.id')}
      WHERE ${exact} AND ${idle} AND ${snapshotGuard}`, params: [payload]},
  ];
}

export function inputStatements(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new Error('Invalid input batch size');
  const payload = JSON.stringify(rows);
  const identity = `i.article_id=${j('id')} AND i.source_id IS ${j('source_id')}
    AND i.column_id IS ${j('column_id')} AND i.issue_no IS ${j('issue_no')}
    AND i.content_hash IS ${j('content_hash')} AND i.series_key IS ${j('series_key')}
    AND i.is_comment IS ${j('is_comment')} AND i.is_pure_image IS ${j('is_pure_image')}
    AND i.is_eligible IS ${j('is_eligible')} AND i.updated_checkpoint_at IS ${j('updated_checkpoint_at')}
    AND i.issue_epoch IS ${j('issue_epoch')} AND i.issue_year IS ${j('issue_year')}
    AND EXISTS (SELECT 1 FROM articles a WHERE a.id=i.article_id AND a.is_deleted=0
      AND a.source_id=i.source_id AND a.source_column_id=i.column_id AND a.issue_no=i.issue_no
      AND a.content_hash IS i.content_hash AND a.source_article_id IS ${j('source_article_id')}
      AND a.source_url IS ${j('source_url')} AND a.updated_at IS ${j('article_updated_at')})`;
  const prefix = 'WITH incoming AS (SELECT value FROM json_each(?)) ';
  return [
    {sql: `${prefix}UPDATE article_organizer_inputs AS i SET issue_key=${j('issue_key')}
      FROM incoming v WHERE i.issue_key IS NULL AND ${identity} AND ${idle}`, params: [payload]},
    {sql: `${prefix}SELECT COUNT(*) AS matched FROM incoming v JOIN article_organizer_inputs i ON i.article_id=${j('id')}
      WHERE i.issue_key IS ${j('issue_key')} AND ${identity} AND ${idle}`, params: [payload]},
  ];
}
