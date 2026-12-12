-- Explicit automatic collection modes for administrator-managed columns.
-- Existing columns remain fixed unless an administrator enables Auto mode.
ALTER TABLE source_columns ADD COLUMN article_limit_mode TEXT NOT NULL DEFAULT 'fixed'
  CHECK (article_limit_mode IN ('fixed', 'auto'));
ALTER TABLE source_columns ADD COLUMN image_limit_mode TEXT NOT NULL DEFAULT 'fixed'
  CHECK (image_limit_mode IN ('fixed', 'auto'));

-- Preserve the original image URL on new grants so incremental runs can
-- compare image candidates before downloading them again.
ALTER TABLE image_upload_grants ADD COLUMN source_url TEXT;
