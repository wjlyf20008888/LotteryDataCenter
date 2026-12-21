-- Comment retention is independent from article collection and comment polling.
CREATE TABLE comment_retention_settings (
  setting_key TEXT PRIMARY KEY CHECK (setting_key IN ('enabled','retention_days')),
  setting_value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);

INSERT OR IGNORE INTO comment_retention_settings(setting_key,setting_value,updated_at)
VALUES ('enabled','0',CURRENT_TIMESTAMP),('retention_days','4',CURRENT_TIMESTAMP);

CREATE TABLE comment_cleanup_runs (
  cleanup_id TEXT PRIMARY KEY,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('preview','running','completed','partial','failed')),
  comment_count INTEGER NOT NULL DEFAULT 0,
  image_count INTEGER NOT NULL DEFAULT 0,
  deleted_count INTEGER NOT NULL DEFAULT 0,
  image_deleted_count INTEGER NOT NULL DEFAULT 0,
  image_failed_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  last_error TEXT
);

CREATE INDEX idx_comment_cleanup_runs_created ON comment_cleanup_runs(created_at DESC);

-- Persist the exact preview scope so confirmation/retry never expands to comments
-- that arrived after the preview, and failed R2 deletes remain retryable.
CREATE TABLE comment_cleanup_comments (
  cleanup_id TEXT NOT NULL,
  comment_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','deleted')),
  PRIMARY KEY (cleanup_id, comment_id),
  FOREIGN KEY (cleanup_id) REFERENCES comment_cleanup_runs(cleanup_id) ON DELETE CASCADE
);

CREATE INDEX idx_comment_cleanup_comments_status ON comment_cleanup_comments(cleanup_id,status);

CREATE TABLE comment_cleanup_images (
  cleanup_id TEXT NOT NULL,
  image_id INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','deleted','protected','failed')),
  last_error TEXT,
  PRIMARY KEY (cleanup_id, image_id),
  FOREIGN KEY (cleanup_id) REFERENCES comment_cleanup_runs(cleanup_id) ON DELETE CASCADE
);

CREATE INDEX idx_comment_cleanup_images_status ON comment_cleanup_images(cleanup_id,status);
