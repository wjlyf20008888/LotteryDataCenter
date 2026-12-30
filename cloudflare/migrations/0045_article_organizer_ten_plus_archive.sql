-- Independent article-level archive for articles containing ten or more
-- distinct, valid issue records. This is intentionally separate from the
-- rolling ten-issue organizer projection created by 0044.
CREATE TABLE IF NOT EXISTS article_organizer_ten_plus_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_key TEXT NOT NULL UNIQUE,
  article_id INTEGER,
  source_id INTEGER NOT NULL,
  column_id INTEGER NOT NULL,
  source_article_id TEXT NOT NULL,
  archive_date TEXT,
  current_issue_no INTEGER,
  current_issue_key TEXT,
  source_name TEXT NOT NULL DEFAULT '',
  column_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  gameplay TEXT NOT NULL DEFAULT '',
  sub_play TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL DEFAULT '',
  record_count INTEGER NOT NULL,
  issue_numbers_json TEXT NOT NULL,
  records_json TEXT NOT NULL,
  current_prediction_text TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(article_id) REFERENCES articles(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_organizer_ten_plus_archive_date
  ON article_organizer_ten_plus_archive(archive_date DESC, current_issue_no DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_organizer_ten_plus_archive_issue
  ON article_organizer_ten_plus_archive(current_issue_no, archive_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_organizer_ten_plus_archive_column_gameplay
  ON article_organizer_ten_plus_archive(column_id, gameplay, archive_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_organizer_ten_plus_archive_article
  ON article_organizer_ten_plus_archive(source_id, source_article_id, archive_date, current_issue_no);
