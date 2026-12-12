-- Forum listing URLs are rolling issue tables. Older rows used the fixed
-- listing URL as source_article_id, so each new run overwrote the prior issue.
-- Preserve the rows and make the existing forum records match the new
-- collector identity: <listing-url>#issue-<issue-no>.

UPDATE articles
SET source_article_id = source_article_id || '#issue-' || issue_no
WHERE issue_no IS NOT NULL
  AND source_article_id NOT LIKE '%#issue-%'
  AND (
    source_article_id LIKE '%/bbs.aspx?%'
    OR source_article_id LIKE '%/gsb.aspx?%'
    OR source_article_id LIKE '%/gsb1.aspx?%'
  )
  AND EXISTS (
    SELECT 1
    FROM collector_ingest_ledger l
    WHERE l.source_id = articles.source_id
      AND l.source_article_id = articles.source_article_id
      AND l.column_id IN (8, 9)
  );

UPDATE collector_ingest_ledger AS l
SET source_article_id = (
  SELECT a.source_article_id
  FROM articles a
  WHERE a.source_id = l.source_id
    AND a.source_article_id LIKE l.source_article_id || '#issue-%'
    AND a.issue_no IS NOT NULL
  ORDER BY a.id DESC
  LIMIT 1
)
WHERE l.column_id IN (8, 9)
  AND l.source_article_id NOT LIKE '%#issue-%'
  AND EXISTS (
    SELECT 1
    FROM articles a
    WHERE a.source_id = l.source_id
      AND a.source_article_id LIKE l.source_article_id || '#issue-%'
      AND a.issue_no IS NOT NULL
  );
