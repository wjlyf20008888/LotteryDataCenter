-- Independent persistence for article-level number frequency v2.
-- It does not alter the rolling organizer frequency tables or article archives.
CREATE TABLE IF NOT EXISTS article_organizer_number_frequency_runs (
  run_key TEXT PRIMARY KEY,
  archive_date TEXT NOT NULL,
  issue_no INTEGER NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('front_six','seventh','all_7')),
  archive_article_count INTEGER NOT NULL,
  participating_article_count INTEGER NOT NULL,
  positive_article_count INTEGER NOT NULL,
  exclusion_article_count INTEGER NOT NULL,
  skipped_article_count INTEGER NOT NULL,
  skipped_by_reason_json TEXT NOT NULL,
  skipped_articles_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (archive_date, issue_no, scope)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_number_frequency_period
  ON article_organizer_number_frequency_runs(archive_date DESC, issue_no DESC, scope);

CREATE TABLE IF NOT EXISTS article_organizer_number_frequency_rows (
  run_key TEXT NOT NULL REFERENCES article_organizer_number_frequency_runs(run_key) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 49),
  rank INTEGER NOT NULL,
  direct_positive_count INTEGER NOT NULL,
  exclusion_conversion_count INTEGER NOT NULL,
  total_count INTEGER NOT NULL,
  direct_positive_evidence_json TEXT NOT NULL,
  exclusion_conversion_evidence_json TEXT NOT NULL,
  PRIMARY KEY (run_key, number)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_number_frequency_rows_rank
  ON article_organizer_number_frequency_rows(run_key, rank, number);
