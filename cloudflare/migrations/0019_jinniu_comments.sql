-- Batch3: Jinniu rendered-comment storage and incremental control plane.
-- Existing migrations 0016-0018 are immutable; this migration is additive.

CREATE TABLE collection_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES source_columns(id) ON DELETE CASCADE,
  source_comment_id TEXT,
  identity_kind TEXT NOT NULL CHECK (identity_kind IN ('native-id','fingerprint')),
  comment_key TEXT NOT NULL,
  author TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  body_text TEXT NOT NULL,
  body_html TEXT,
  issue_no INTEGER,
  category TEXT NOT NULL CHECK (category IN ('current-lottery','historical','conversation','advertisement','unknown')),
  filter_state TEXT NOT NULL DEFAULT 'accepted' CHECK (filter_state IN ('accepted','blocked','pending')),
  filter_reason TEXT,
  like_count INTEGER,
  reply_to_id INTEGER REFERENCES collection_comments(id) ON DELETE SET NULL,
  source_url TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source_id, column_id, comment_key)
);

CREATE UNIQUE INDEX idx_comments_native_identity
  ON collection_comments(source_id, column_id, source_comment_id)
  WHERE source_comment_id IS NOT NULL;
CREATE INDEX idx_comments_source_time
  ON collection_comments(source_id, column_id, posted_at DESC, id DESC);
CREATE INDEX idx_comments_author ON collection_comments(source_id, column_id, author);
CREATE INDEX idx_comments_issue ON collection_comments(source_id, column_id, issue_no);

CREATE TABLE comment_images (
  comment_id INTEGER NOT NULL REFERENCES collection_comments(id) ON DELETE CASCADE,
  image_id INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(comment_id, image_id)
);

CREATE TABLE comment_sync_state (
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES source_columns(id) ON DELETE CASCADE,
  cursor_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','running','paused','backoff','error')),
  last_success_at TEXT,
  next_run_at TEXT,
  backoff_seconds INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(source_id, column_id)
);

CREATE TABLE comment_filter_rules (
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES source_columns(id) ON DELETE CASCADE,
  rules_json TEXT NOT NULL DEFAULT '{}',
  rules_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(source_id, column_id)
);

CREATE TABLE comment_watchlist (
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES source_columns(id) ON DELETE CASCADE,
  nickname TEXT NOT NULL,
  list_kind TEXT NOT NULL CHECK (list_kind IN ('watch','block')),
  created_at TEXT NOT NULL,
  PRIMARY KEY(source_id, column_id, nickname, list_kind)
);

CREATE TABLE comment_sync_runs (
  run_id TEXT PRIMARY KEY,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES source_columns(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running','completed','partial','failed')),
  pages_scanned INTEGER NOT NULL DEFAULT 0,
  discovered_count INTEGER NOT NULL DEFAULT 0,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  image_discovered_count INTEGER NOT NULL DEFAULT 0,
  image_uploaded_count INTEGER NOT NULL DEFAULT 0,
  image_failed_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_comment_sync_runs_column ON comment_sync_runs(source_id, column_id, started_at DESC);
