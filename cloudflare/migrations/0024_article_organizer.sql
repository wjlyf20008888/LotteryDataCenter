-- Article organizer results are independent from the raw article tables.
-- This migration is intentionally additive. It must not alter or rewrite raw
-- articles, images, comments, collection tasks, or historical migrations.

CREATE TABLE IF NOT EXISTS article_organizer_runs (
  run_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('manual', 'reprocess', 'automatic')),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  current_issue INTEGER,
  article_count INTEGER NOT NULL DEFAULT 0,
  series_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS article_organizer_series (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES source_columns(id) ON DELETE CASCADE,
  series_key TEXT NOT NULL,
  raw_title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  gameplay TEXT NOT NULL,
  sub_play TEXT NOT NULL,
  direction TEXT NOT NULL,
  recognition_status TEXT NOT NULL DEFAULT 'recognized'
    CHECK (recognition_status IN ('recognized', 'pending_review', 'conflict')),
  reason TEXT,
  current_article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
  first_issue INTEGER,
  last_issue INTEGER,
  window_span INTEGER NOT NULL DEFAULT 0,
  real_count INTEGER NOT NULL DEFAULT 0,
  gap_count INTEGER NOT NULL DEFAULT 0,
  is_ready INTEGER NOT NULL DEFAULT 0 CHECK (is_ready IN (0, 1)),
  frequency_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  UNIQUE(source_id, column_id, series_key, gameplay, sub_play, direction)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_series_source_column
  ON article_organizer_series(source_id, column_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_article_organizer_series_status
  ON article_organizer_series(recognition_status, is_ready, updated_at);

CREATE TABLE IF NOT EXISTS article_organizer_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  series_id INTEGER NOT NULL REFERENCES article_organizer_series(id) ON DELETE CASCADE,
  issue_no INTEGER NOT NULL,
  article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
  mark TEXT NOT NULL CHECK (mark IN ('prediction', 'observed', 'missing', 'unverified', 'conflict')),
  missing_kind TEXT,
  numbers_json TEXT NOT NULL DEFAULT '[]',
  pick_text TEXT NOT NULL DEFAULT '',
  source_label TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('not_applicable', 'verified_hit', 'verified_miss', 'unverified', 'conflict')),
  verified_hit_count INTEGER,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE(series_id, issue_no)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_records_issue
  ON article_organizer_records(issue_no, mark, updated_at);

CREATE TABLE IF NOT EXISTS article_organizer_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id INTEGER NOT NULL REFERENCES article_organizer_records(id) ON DELETE CASCADE,
  article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  raw_title TEXT NOT NULL,
  pick_text TEXT NOT NULL DEFAULT '',
  numbers_json TEXT NOT NULL DEFAULT '[]',
  direction TEXT NOT NULL,
  evidence_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(record_id, article_id)
);

CREATE TABLE IF NOT EXISTS article_organizer_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('gameplay_alias', 'title_alias')),
  pattern TEXT NOT NULL,
  replacement TEXT NOT NULL,
  gameplay TEXT,
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(rule_type, pattern, replacement)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_rules_active
  ON article_organizer_rules(rule_type, is_enabled, sort_order, id);

CREATE TABLE IF NOT EXISTS article_organizer_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  auto_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  last_result TEXT NOT NULL DEFAULT 'never',
  last_error TEXT
);

INSERT OR IGNORE INTO article_organizer_settings(id,auto_enabled,updated_at,updated_by)
VALUES(1,0,datetime('now'),'migration');
