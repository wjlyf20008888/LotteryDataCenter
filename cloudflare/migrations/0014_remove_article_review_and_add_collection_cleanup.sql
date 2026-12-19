-- Article review is no longer a publication gate. Keep the legacy column for
-- compatibility with existing clients, but normalize existing rows and make
-- the published views depend only on source/archive availability.
UPDATE articles SET review_status='approved' WHERE review_status<>'approved';

UPDATE archives SET
  pending_review_count=0,
  cloud_status=CASE
    WHEN article_count=0 THEN 'not_collected'
    WHEN failed_task_count>0 THEN 'partial'
    ELSE 'complete'
  END
WHERE cloud_status='pending_review' OR pending_review_count<>0;

DROP VIEW IF EXISTS published_images;
DROP VIEW IF EXISTS published_articles;

CREATE VIEW published_articles AS
SELECT a.*
FROM articles a
JOIN sources s ON s.id = a.source_id
JOIN archives ar ON ar.archive_date = a.archive_date
WHERE a.lottery_id = 'new_macau_mark_six'
  AND ar.lottery_id = a.lottery_id
  AND a.is_deleted = 0
  AND s.license_status = 'approved'
  AND ar.cloud_status NOT IN ('expired', 'withdrawn');

CREATE VIEW published_images AS
SELECT i.*
FROM images i
WHERE i.is_deleted = 0
  AND i.content_type IN ('image/jpeg', 'image/png', 'image/gif', 'image/webp')
  AND EXISTS (
    SELECT 1
    FROM article_images ai
    JOIN published_articles a ON a.id = ai.article_id
    WHERE ai.image_id = i.id
  );

CREATE INDEX IF NOT EXISTS idx_articles_collected_at ON articles(collected_at, is_deleted);
