PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  lottery_id TEXT,
  license_status TEXT NOT NULL DEFAULT 'pending_review',
  access_status TEXT NOT NULL DEFAULT 'unknown',
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'article',
  is_enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS archives (
  archive_date TEXT PRIMARY KEY,
  lottery_id TEXT NOT NULL,
  cloud_status TEXT NOT NULL DEFAULT 'not_collected',
  cloud_completeness REAL NOT NULL DEFAULT 0,
  local_hint TEXT NOT NULL DEFAULT 'unknown',
  issue_count INTEGER NOT NULL DEFAULT 0,
  article_count INTEGER NOT NULL DEFAULT 0,
  image_count INTEGER NOT NULL DEFAULT 0,
  failed_task_count INTEGER NOT NULL DEFAULT 0,
  pending_review_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lottery_id TEXT NOT NULL,
  issue_no INTEGER NOT NULL,
  draw_date TEXT,
  draw_time TEXT,
  numbers_json TEXT,
  source_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(lottery_id, issue_no),
  FOREIGN KEY(source_id) REFERENCES sources(id)
);

CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lottery_id TEXT,
  source_id INTEGER NOT NULL,
  category_id INTEGER,
  archive_date TEXT,
  issue_no INTEGER,
  source_article_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body_html TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL,
  published_at TEXT,
  collected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'pending_review',
  is_prediction INTEGER NOT NULL DEFAULT 1,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  UNIQUE(source_id, source_article_id),
  FOREIGN KEY(source_id) REFERENCES sources(id),
  FOREIGN KEY(category_id) REFERENCES categories(id),
  FOREIGN KEY(archive_date) REFERENCES archives(archive_date)
);

CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256 TEXT NOT NULL UNIQUE,
  object_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  source_url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS article_images (
  article_id INTEGER NOT NULL,
  image_id INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(article_id, image_id),
  FOREIGN KEY(article_id) REFERENCES articles(id) ON DELETE CASCADE,
  FOREIGN KEY(image_id) REFERENCES images(id)
);

CREATE TABLE IF NOT EXISTS collection_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_key TEXT NOT NULL UNIQUE,
  task_type TEXT NOT NULL,
  source_id INTEGER,
  archive_date TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  locked_at TEXT,
  last_error TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_changes (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  archive_date TEXT,
  operation TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS retention_exceptions (
  archive_date TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_articles_archive ON articles(archive_date, is_deleted, updated_at);
CREATE INDEX IF NOT EXISTS idx_articles_search ON articles(lottery_id, review_status, issue_no);
CREATE INDEX IF NOT EXISTS idx_images_refs ON article_images(image_id);
CREATE INDEX IF NOT EXISTS idx_changes_cursor ON sync_changes(cursor);
CREATE INDEX IF NOT EXISTS idx_tasks_due ON collection_tasks(status, next_run_at);

INSERT OR IGNORE INTO categories(slug, name, kind) VALUES
  ('挂牌图文', '挂牌图文', 'article'),
  ('玄机图库', '玄机图库', 'image'),
  ('免费图库', '免费图库', 'image'),
  ('全年资料', '全年资料', 'annual'),
  ('图文文章', '图文文章', 'article'),
  ('最新开奖', '最新开奖', 'result');

