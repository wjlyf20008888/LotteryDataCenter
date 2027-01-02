-- Immutable, compact, pre-draw number statistics; no references to expiring articles/caches.
CREATE TABLE IF NOT EXISTS article_organizer_number_frequency_snapshots (
  issue_year INTEGER NOT NULL CHECK (issue_year BETWEEN 2000 AND 2100),
  issue_no INTEGER NOT NULL CHECK (issue_no BETWEEN 1 AND 9999),
  archive_date TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  source_generated_at TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('cache','archive_calculated')),
  archive_article_count INTEGER NOT NULL CHECK (archive_article_count > 0),
  participating_article_count INTEGER NOT NULL CHECK (participating_article_count >= 0),
  front_six_count INTEGER NOT NULL CHECK (front_six_count >= 0),
  seventh_count INTEGER NOT NULL CHECK (seventh_count >= 0),
  all_7_count INTEGER NOT NULL CHECK (all_7_count >= 0),
  intersection_count INTEGER CHECK (intersection_count BETWEEN 0 AND 49),
  payload_json TEXT NOT NULL,
  PRIMARY KEY (issue_year, issue_no),
  UNIQUE (archive_date, issue_no)
);
CREATE INDEX IF NOT EXISTS idx_number_frequency_snapshots_date
  ON article_organizer_number_frequency_snapshots(archive_date DESC, issue_no DESC);
