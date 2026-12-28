-- Rebuild issues with a year scoped identity. No table references issues in
-- the preceding migrations. Preserve the original IDs and every legacy row.
CREATE TABLE issues_by_year (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lottery_id TEXT NOT NULL,
  issue_no INTEGER NOT NULL,
  issue_year INTEGER CHECK(issue_year BETWEEN 2000 AND 2100),
  draw_date TEXT,
  draw_time TEXT,
  numbers_json TEXT,
  source_id INTEGER,
  source_ref TEXT,
  source_verified INTEGER CHECK(source_verified IN (0,1)),
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(lottery_id,issue_year,issue_no),
  FOREIGN KEY(source_id) REFERENCES sources(id)
);

-- An exact, valid calendar date is the only available legacy year evidence.
-- Keep undated or invalid dates as NULL without changing their original data.
INSERT INTO issues_by_year(id,lottery_id,issue_no,issue_year,draw_date,draw_time,numbers_json,
  source_id,source_ref,source_verified,status,created_at,updated_at)
SELECT id,lottery_id,issue_no,
  CASE WHEN length(draw_date)=10
    AND draw_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND CAST(substr(draw_date,1,4) AS INTEGER) BETWEEN 2000 AND 2100
    AND date(draw_date,'+0 days')=draw_date
    THEN CAST(substr(draw_date,1,4) AS INTEGER) ELSE NULL END,
  draw_date,draw_time,numbers_json,source_id,
  CASE WHEN source_id IS NULL THEN 'legacy:manual' ELSE 'legacy:source:' || source_id END,
  NULL,status,created_at,updated_at
FROM issues;

DROP TABLE issues;
ALTER TABLE issues_by_year RENAME TO issues;
-- SQLite permits multiple NULLs in a unique key. Keep at most one unknown
-- year row for each legacy identity without restricting known years.
CREATE UNIQUE INDEX idx_issues_unknown_year ON issues(lottery_id,issue_no) WHERE issue_year IS NULL;
CREATE INDEX idx_issues_lottery_date ON issues(lottery_id,draw_date DESC);

-- Read interface for the verifier. Invalid legacy data remains in issues but
-- cannot be used as a confirmed draw.
CREATE VIEW draw_results AS
SELECT id,lottery_id,issue_year,issue_no,draw_date,draw_time,numbers_json,
  COALESCE(source_ref,CASE WHEN source_id IS NULL THEN 'legacy:manual' ELSE 'legacy:source:' || source_id END) AS source_ref,
  source_verified,created_at,updated_at
FROM issues
WHERE issue_year IS NOT NULL AND issue_no BETWEEN 1 AND 9999 AND status IN ('confirmed','source_reported')
  AND length(draw_date)=10
  AND draw_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  AND CAST(substr(draw_date,1,4) AS INTEGER)=issue_year
  AND date(draw_date,'+0 days')=draw_date
  AND json_type(CASE WHEN json_valid(numbers_json) THEN numbers_json ELSE 'null' END)='array'
  AND json_array_length(CASE WHEN json_valid(numbers_json) THEN numbers_json ELSE 'null' END)=7
  AND NOT EXISTS (
    SELECT 1 FROM json_each(CASE WHEN json_valid(numbers_json) THEN numbers_json ELSE 'null' END)
    WHERE type<>'integer' OR value NOT BETWEEN 1 AND 49
  )
  AND (SELECT count(DISTINCT value) FROM json_each(
    CASE WHEN json_valid(numbers_json) THEN numbers_json ELSE 'null' END
  ))=7;

-- Candidates are first narrowed by issue number, including legacy rows
-- whose year may need to be resolved from evidence.
CREATE INDEX IF NOT EXISTS idx_article_organizer_records_no_year
  ON article_organizer_records(issue_no,issue_year,issue_key);

-- Derived results for records without proven pre-draw evidence. These rows
-- never participate in the organizer's existing hit-rate calculation.
CREATE TABLE article_organizer_draw_checks (
  record_id INTEGER PRIMARY KEY REFERENCES article_organizer_records(id) ON DELETE CASCADE,
  lottery_id TEXT NOT NULL,
  issue_year INTEGER NOT NULL CHECK(issue_year BETWEEN 2000 AND 2100),
  issue_no INTEGER NOT NULL CHECK(issue_no BETWEEN 1 AND 9999),
  draw_scope TEXT NOT NULL CHECK(draw_scope IN ('front_six','seventh','all_7')),
  check_status TEXT NOT NULL CHECK(check_status IN ('verified_hit','verified_miss','provisional_hit','provisional_miss')),
  hit_count INTEGER NOT NULL CHECK(hit_count BETWEEN 0 AND 7),
  expected_hit_count INTEGER NOT NULL CHECK(expected_hit_count BETWEEN 1 AND 7),
  collection_timing TEXT NOT NULL CHECK(collection_timing IN ('pre_draw','post_draw','unknown')),
  source_unverified INTEGER NOT NULL CHECK(source_unverified IN (0,1)),
  record_updated_at TEXT NOT NULL,
  series_updated_at TEXT NOT NULL,
  draw_updated_at TEXT NOT NULL,
  article_id INTEGER,
  article_collected_at TEXT,
  article_updated_at TEXT,
  article_content_hash TEXT,
  checked_at TEXT NOT NULL,
  CHECK((source_unverified=1 AND check_status IN ('provisional_hit','provisional_miss')) OR
        (source_unverified=0 AND check_status IN ('verified_hit','verified_miss') AND collection_timing<>'pre_draw'))
);

-- Consumers can join by record_id. Changes to any input invalidate the
-- derived result until it is checked again, including changes to raw evidence.
CREATE VIEW article_organizer_draw_check_current AS
SELECT c.* FROM article_organizer_draw_checks c
JOIN article_organizer_records r ON r.id=c.record_id AND r.issue_no=c.issue_no
JOIN article_organizer_series s ON s.id=r.series_id
JOIN sources src ON src.id=s.source_id
LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
JOIN draw_results d ON d.lottery_id=c.lottery_id AND d.issue_year=c.issue_year AND d.issue_no=c.issue_no
WHERE ((d.source_verified=1 AND c.source_unverified=0) OR (d.source_verified=0 AND c.source_unverified=1))
  AND r.mark='observed' AND s.recognition_status='recognized'
  AND r.verification_status IN ('unverified','verified_hit','verified_miss')
  AND COALESCE(a.lottery_id,src.lottery_id)=c.lottery_id
  AND r.updated_at=c.record_updated_at AND s.updated_at=c.series_updated_at AND d.updated_at=c.draw_updated_at
  AND r.article_id IS c.article_id AND a.id IS c.article_id AND a.collected_at IS c.article_collected_at
  AND a.updated_at IS c.article_updated_at AND a.content_hash IS c.article_content_hash
  AND COALESCE(r.issue_year,(
    SELECT CASE WHEN count(DISTINCT e.issue_year)=1
      AND count(CASE WHEN e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction THEN 1 END)>0
      THEN min(e.issue_year) END
    FROM article_organizer_evidence_snapshots e
    WHERE e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
      AND e.issue_key=r.issue_key AND e.issue_no=r.issue_no AND e.issue_year BETWEEN 2000 AND 2100
  ))=c.issue_year
  -- A newly recovered pre-draw snapshot supersedes the supplemental result.
  AND (c.collection_timing='pre_draw' OR NOT EXISTS (
    SELECT 1 FROM article_organizer_evidence_snapshots e
    WHERE e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
      AND e.issue_key=r.issue_key AND e.issue_no=r.issue_no
      AND (e.issue_year IS NULL OR e.issue_year=c.issue_year)
      AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction
      AND substr(e.captured_at,11,1)='T'
      AND (substr(e.captured_at,-1)='Z' OR (substr(e.captured_at,-6,1) IN ('+','-') AND substr(e.captured_at,-3,1)=':'))
      AND julianday(e.captured_at)<julianday(d.draw_date || 'T00:00:00+08:00')
  ))
  AND (c.collection_timing<>'pre_draw' OR EXISTS (
    SELECT 1 FROM article_organizer_evidence_snapshots e
    WHERE e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
      AND e.issue_key=r.issue_key AND e.issue_no=r.issue_no AND (e.issue_year IS NULL OR e.issue_year=c.issue_year)
      AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction
      AND substr(e.captured_at,11,1)='T'
      AND (substr(e.captured_at,-1)='Z' OR (substr(e.captured_at,-6,1) IN ('+','-') AND substr(e.captured_at,-3,1)=':'))
      AND julianday(e.captured_at)<julianday(d.draw_date || 'T00:00:00+08:00')
  ) OR (
    a.id IS NOT NULL AND substr(a.collected_at,11,1)='T' AND substr(a.updated_at,11,1)='T'
    AND (substr(a.collected_at,-1)='Z' OR (substr(a.collected_at,-6,1) IN ('+','-') AND substr(a.collected_at,-3,1)=':'))
    AND (substr(a.updated_at,-1)='Z' OR (substr(a.updated_at,-6,1) IN ('+','-') AND substr(a.updated_at,-3,1)=':'))
    AND julianday(a.collected_at)<julianday(d.draw_date || 'T00:00:00+08:00')
    AND julianday(a.updated_at)<julianday(d.draw_date || 'T00:00:00+08:00')
  ));
