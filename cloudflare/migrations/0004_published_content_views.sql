CREATE VIEW published_articles AS
SELECT a.*
FROM articles a
JOIN sources s ON s.id = a.source_id
JOIN archives ar ON ar.archive_date = a.archive_date
WHERE a.lottery_id = 'new_macau_mark_six'
  AND ar.lottery_id = a.lottery_id
  AND a.review_status = 'approved'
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
