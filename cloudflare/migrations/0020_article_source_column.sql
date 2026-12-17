-- Preserve the source-column relationship on the article row itself.
-- The legacy category_id remains a global categories reference; custom source
-- columns are tracked separately and are never coerced into that enum.
ALTER TABLE articles ADD COLUMN source_column_id INTEGER REFERENCES source_columns(id);

UPDATE articles
SET source_column_id = (
  SELECT l.column_id
  FROM collector_ingest_ledger l
  WHERE l.source_id = articles.source_id
    AND l.source_article_id = articles.source_article_id
    AND l.status = 'committed'
    AND l.column_id IS NOT NULL
  ORDER BY l.updated_at DESC, l.ingest_idempotency_key DESC
  LIMIT 1
)
WHERE source_column_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_source_column
  ON articles(source_id, source_column_id, issue_no, is_deleted, updated_at);
