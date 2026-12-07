-- Per-column collection bounds, automatic scheduling control, and durable
-- scheduler-window evidence. Existing columns remain enabled with the safe
-- one-article/one-image defaults until an administrator changes them.
ALTER TABLE source_columns ADD COLUMN article_limit INTEGER NOT NULL DEFAULT 1
  CHECK (article_limit BETWEEN 1 AND 100);
ALTER TABLE source_columns ADD COLUMN image_limit INTEGER NOT NULL DEFAULT 1
  CHECK (image_limit BETWEEN 0 AND 100);
ALTER TABLE source_columns ADD COLUMN auto_schedule_enabled INTEGER NOT NULL DEFAULT 1
  CHECK (auto_schedule_enabled IN (0, 1));

CREATE TABLE collection_schedule_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  window_key TEXT NOT NULL,
  column_id INTEGER NOT NULL REFERENCES source_columns(id) ON DELETE CASCADE,
  checked_at TEXT NOT NULL,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  new_article_count INTEGER NOT NULL DEFAULT 0,
  existing_article_count INTEGER NOT NULL DEFAULT 0,
  updated_article_count INTEGER NOT NULL DEFAULT 0,
  new_image_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  task_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('queued', 'checked', 'no_update', 'failed')),
  error TEXT,
  UNIQUE(column_id, window_key)
);
CREATE INDEX idx_collection_schedule_runs_column
  ON collection_schedule_runs(column_id, checked_at);
