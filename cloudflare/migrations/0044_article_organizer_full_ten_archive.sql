-- Independent per-issue index for organizer series that satisfy the existing
-- full ten-issue contract. This stores display metadata and stable references,
-- not article bodies, images, or duplicated organizer records.
CREATE TABLE IF NOT EXISTS article_organizer_full_ten_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_date TEXT,
  issue_key TEXT NOT NULL,
  issue_no INTEGER NOT NULL,
  issue_year INTEGER,
  issue_epoch INTEGER,
  series_id INTEGER NOT NULL REFERENCES article_organizer_series(id) ON DELETE CASCADE,
  record_id INTEGER NOT NULL REFERENCES article_organizer_records(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES article_organizer_runs(run_id) ON DELETE SET NULL,
  source_id INTEGER NOT NULL,
  column_id INTEGER NOT NULL,
  source_name TEXT NOT NULL DEFAULT '',
  column_name TEXT NOT NULL DEFAULT '',
  series_title TEXT NOT NULL DEFAULT '',
  gameplay TEXT NOT NULL DEFAULT '',
  sub_play TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL DEFAULT '',
  pick_text TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  updated_at TEXT NOT NULL,
  UNIQUE(issue_key, series_id)
);

CREATE INDEX IF NOT EXISTS idx_organizer_full_ten_archive_date
  ON article_organizer_full_ten_archive(archive_date DESC, issue_no DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_organizer_full_ten_archive_issue
  ON article_organizer_full_ten_archive(issue_key, issue_no, series_id);
CREATE INDEX IF NOT EXISTS idx_organizer_full_ten_archive_filter
  ON article_organizer_full_ten_archive(column_id, gameplay, archive_date DESC);
