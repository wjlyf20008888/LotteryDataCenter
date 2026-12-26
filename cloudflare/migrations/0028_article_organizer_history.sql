-- Article organizer phase 1: keep organizer history independent from raw
-- articles and make the ten-issue identity safe across calendar years.
-- This migration is additive at the business level, but rebuilds the three
-- organizer tables so their historical primary keys and data are preserved
-- while the old issue_no-only uniqueness constraint is removed.

PRAGMA foreign_keys = OFF;

CREATE TABLE article_organizer_series_v2 (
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
  raw_article_deleted INTEGER NOT NULL DEFAULT 0 CHECK (raw_article_deleted IN (0, 1)),
  updated_at TEXT NOT NULL
);

INSERT INTO article_organizer_series_v2(
  id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,
  sub_play,direction,recognition_status,reason,current_article_id,first_issue,
  last_issue,window_span,real_count,gap_count,is_ready,frequency_json,
  updated_at
)
SELECT id,source_id,column_id,series_key,raw_title,normalized_title,gameplay,
  sub_play,direction,recognition_status,reason,current_article_id,first_issue,
  last_issue,window_span,real_count,gap_count,is_ready,frequency_json,
  updated_at
FROM article_organizer_series;

CREATE TABLE article_organizer_records_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  series_id INTEGER NOT NULL REFERENCES article_organizer_series_v2(id) ON DELETE CASCADE,
  issue_no INTEGER NOT NULL,
  issue_key TEXT NOT NULL,
  issue_epoch INTEGER,
  issue_year INTEGER,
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
  UNIQUE(series_id, issue_key)
);

INSERT INTO article_organizer_records_v2(
  id,series_id,issue_no,issue_key,article_id,mark,missing_kind,numbers_json,
  pick_text,source_label,verification_status,verified_hit_count,evidence_json,
  updated_at
)
SELECT id,series_id,issue_no,CAST(issue_no AS TEXT),article_id,mark,missing_kind,
  numbers_json,pick_text,source_label,verification_status,verified_hit_count,
  evidence_json,updated_at
FROM article_organizer_records;

CREATE TABLE article_organizer_evidence_v2 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id INTEGER NOT NULL REFERENCES article_organizer_records_v2(id) ON DELETE CASCADE,
  article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
  raw_title TEXT NOT NULL,
  pick_text TEXT NOT NULL DEFAULT '',
  numbers_json TEXT NOT NULL DEFAULT '[]',
  direction TEXT NOT NULL,
  evidence_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(record_id, article_id, evidence_hash)
);

INSERT INTO article_organizer_evidence_v2(
  id,record_id,article_id,raw_title,pick_text,numbers_json,direction,
  evidence_hash,created_at
)
SELECT id,record_id,article_id,raw_title,pick_text,numbers_json,direction,
  evidence_hash,created_at
FROM article_organizer_evidence;

CREATE TABLE article_organizer_frequency_v2 (
  series_id INTEGER NOT NULL REFERENCES article_organizer_series_v2(id) ON DELETE CASCADE,
  gameplay TEXT NOT NULL,
  sub_play TEXT NOT NULL,
  direction TEXT NOT NULL,
  number INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(series_id, number)
);

INSERT INTO article_organizer_frequency_v2(series_id,gameplay,sub_play,direction,number,count,updated_at)
SELECT series_id,gameplay,sub_play,direction,number,count,updated_at
FROM article_organizer_frequency;

DROP TABLE article_organizer_evidence;
DROP TABLE article_organizer_records;
DROP TABLE article_organizer_frequency;
DROP TABLE article_organizer_series;

ALTER TABLE article_organizer_series_v2 RENAME TO article_organizer_series;
ALTER TABLE article_organizer_records_v2 RENAME TO article_organizer_records;
ALTER TABLE article_organizer_evidence_v2 RENAME TO article_organizer_evidence;
ALTER TABLE article_organizer_frequency_v2 RENAME TO article_organizer_frequency;

CREATE INDEX IF NOT EXISTS idx_article_organizer_series_source_column
  ON article_organizer_series(source_id, column_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_article_organizer_series_status
  ON article_organizer_series(recognition_status, is_ready, updated_at);
-- Historical databases may still contain duplicate rows from the pre-v5
-- organizer. Keep the migration lossless; the application upsert path selects
-- the lowest existing ID and the separate repair flow can merge duplicates
-- after an evidence review. A unique index is deliberately not created here.
CREATE INDEX IF NOT EXISTS idx_article_organizer_series_stable_key
  ON article_organizer_series(source_id, column_id, series_key);
CREATE INDEX IF NOT EXISTS idx_article_organizer_records_issue
  ON article_organizer_records(issue_key, mark, updated_at);
CREATE INDEX IF NOT EXISTS idx_article_organizer_records_series_issue
  ON article_organizer_records(series_id, issue_key);
CREATE INDEX IF NOT EXISTS idx_article_organizer_frequency_order
  ON article_organizer_frequency(gameplay, sub_play, direction, count DESC, number);

-- Snapshots are the durable evidence layer. They intentionally do not have a
-- cascading foreign key to articles, so raw article cleanup cannot remove the
-- evidence needed to explain an already organized historical record.
CREATE TABLE IF NOT EXISTS article_organizer_evidence_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id INTEGER NOT NULL REFERENCES article_organizer_records(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL,
  column_id INTEGER NOT NULL,
  issue_key TEXT NOT NULL,
  issue_no INTEGER NOT NULL,
  issue_epoch INTEGER,
  issue_year INTEGER,
  article_id INTEGER,
  source_article_id TEXT,
  source_url TEXT,
  author TEXT,
  raw_title TEXT NOT NULL,
  body_fragment TEXT NOT NULL DEFAULT '',
  pick_text TEXT NOT NULL DEFAULT '',
  numbers_json TEXT NOT NULL DEFAULT '[]',
  direction TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  raw_article_deleted INTEGER NOT NULL DEFAULT 0 CHECK (raw_article_deleted IN (0, 1)),
  captured_at TEXT NOT NULL,
  UNIQUE(record_id, evidence_hash)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_snapshots_record
  ON article_organizer_evidence_snapshots(record_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_article_organizer_snapshots_issue
  ON article_organizer_evidence_snapshots(issue_key, source_id, column_id);
CREATE INDEX IF NOT EXISTS idx_article_organizer_snapshots_article
  ON article_organizer_evidence_snapshots(article_id, raw_article_deleted);

-- A tombstone prevents an explicit organizer clear/delete from being undone
-- by a later full reprocess of still-present raw articles.
CREATE TABLE IF NOT EXISTS article_organizer_tombstones (
  series_key TEXT PRIMARY KEY,
  source_id INTEGER NOT NULL,
  column_id INTEGER NOT NULL,
  deleted_at TEXT NOT NULL,
  deleted_by TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'manual_delete'
);

CREATE TABLE IF NOT EXISTS article_organizer_run_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES article_organizer_runs(run_id) ON DELETE CASCADE,
  series_id INTEGER REFERENCES article_organizer_series(id) ON DELETE SET NULL,
  change_type TEXT NOT NULL,
  before_record_count INTEGER NOT NULL DEFAULT 0,
  after_record_count INTEGER NOT NULL DEFAULT 0,
  added_issue_count INTEGER NOT NULL DEFAULT 0,
  updated_issue_count INTEGER NOT NULL DEFAULT 0,
  evicted_issue_count INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_run_changes_run
  ON article_organizer_run_changes(run_id, created_at, id);

ALTER TABLE article_organizer_runs ADD COLUMN change_summary_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE article_organizer_runs ADD COLUMN rows_read INTEGER NOT NULL DEFAULT 0;
ALTER TABLE article_organizer_runs ADD COLUMN rows_written INTEGER NOT NULL DEFAULT 0;
ALTER TABLE article_organizer_runs ADD COLUMN query_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE article_organizer_runs ADD COLUMN duration_ms INTEGER;

ALTER TABLE article_organizer_inputs ADD COLUMN issue_key TEXT;
ALTER TABLE article_organizer_inputs ADD COLUMN issue_epoch INTEGER;
ALTER TABLE article_organizer_inputs ADD COLUMN issue_year INTEGER;

PRAGMA foreign_keys = ON;
