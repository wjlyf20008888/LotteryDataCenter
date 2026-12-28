-- A nullable result caches an attempted source-evidence resolution, including
-- ambiguous records. Invalid rows are recomputed on demand. No historical
-- verification or checkpoint is rewritten by this migration.
CREATE TABLE article_organizer_year_evidence_cache (
  record_id INTEGER PRIMARY KEY REFERENCES article_organizer_records(id) ON DELETE CASCADE,
  issue_no INTEGER NOT NULL,
  resolved_year INTEGER CHECK(resolved_year BETWEEN 2000 AND 2100),
  valid INTEGER NOT NULL CHECK(valid IN (0,1)),
  sequence_checked INTEGER NOT NULL DEFAULT 0 CHECK(sequence_checked IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_organizer_year_evidence_issue ON article_organizer_year_evidence_cache(issue_no);
CREATE INDEX idx_organizer_records_article_evidence ON article_organizer_records(article_id);

-- Snapshot changes may establish or contradict an earlier resolution. Keep
-- invalid entries so a cached NULL is distinguishable from an uncomputed row.
CREATE TRIGGER organizer_year_snapshot_insert AFTER INSERT ON article_organizer_evidence_snapshots
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE record_id=NEW.record_id;
END;
CREATE TRIGGER organizer_year_snapshot_update AFTER UPDATE ON article_organizer_evidence_snapshots
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE record_id IN (OLD.record_id,NEW.record_id);
END;
CREATE TRIGGER organizer_year_snapshot_delete AFTER DELETE ON article_organizer_evidence_snapshots
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE record_id=OLD.record_id;
END;
CREATE TRIGGER organizer_year_record_update AFTER UPDATE OF
  series_id,issue_no,issue_key,issue_year,issue_epoch,article_id,pick_text,numbers_json ON article_organizer_records
WHEN OLD.series_id IS NOT NEW.series_id OR OLD.issue_no IS NOT NEW.issue_no
  OR OLD.article_id IS NOT NEW.article_id OR OLD.pick_text IS NOT NEW.pick_text OR OLD.numbers_json IS NOT NEW.numbers_json
  OR NOT (NEW.issue_year IS NOT NULL AND NEW.issue_key=printf('%d-%d',NEW.issue_year,NEW.issue_no)
    AND NEW.issue_year IS (SELECT resolved_year FROM article_organizer_year_evidence_cache WHERE record_id=NEW.id AND valid=1))
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1,issue_no=NEW.issue_no WHERE record_id=NEW.id;
END;
CREATE TRIGGER organizer_year_series_update AFTER UPDATE OF
  source_id,column_id,direction,gameplay,sub_play,normalized_title,recognition_status,updated_at ON article_organizer_series
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE record_id IN
    (SELECT id FROM article_organizer_records WHERE series_id=NEW.id);
END;
CREATE TRIGGER organizer_year_article_update AFTER UPDATE OF source_id,source_column_id,source_article_id,source_url,issue_no,title,
  lottery_id,body_text,content_hash,collected_at,updated_at ON articles
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE record_id IN
    (SELECT id FROM article_organizer_records WHERE article_id=NEW.id);
END;
CREATE TRIGGER organizer_year_article_delete AFTER DELETE ON articles
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE record_id IN
    (SELECT id FROM article_organizer_records WHERE article_id=OLD.id);
END;
-- Dated source lines are matched to the stored draw date. Invalidate by issue
-- number across years when that date or its identity can change.
CREATE TRIGGER organizer_year_draw_insert AFTER INSERT ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE issue_no=NEW.issue_no;
END;
CREATE TRIGGER organizer_year_draw_update AFTER UPDATE OF lottery_id,issue_year,issue_no,draw_date,numbers_json,status ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE issue_no IN (OLD.issue_no,NEW.issue_no);
END;
CREATE TRIGGER organizer_year_draw_delete AFTER DELETE ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE issue_no=OLD.issue_no;
END;
CREATE TRIGGER organizer_year_corroboration_insert AFTER INSERT ON draw_source_corroborations
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE issue_no=NEW.issue_no;
END;
CREATE TRIGGER organizer_year_corroboration_update AFTER UPDATE ON draw_source_corroborations
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE issue_no IN (OLD.issue_no,NEW.issue_no);
END;
CREATE TRIGGER organizer_year_corroboration_delete AFTER DELETE ON draw_source_corroborations
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE issue_no=OLD.issue_no;
END;

-- Evidence for a result admitted to the original hit rate is stored separately
-- from the derived draw comparison. Legacy result fields are left untouched.
CREATE TABLE article_organizer_draw_pre_evidence (
  record_id INTEGER PRIMARY KEY REFERENCES article_organizer_records(id) ON DELETE CASCADE,
  issue_year INTEGER NOT NULL CHECK(issue_year BETWEEN 2000 AND 2100),
  issue_no INTEGER NOT NULL CHECK(issue_no BETWEEN 1 AND 9999),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('snapshot','article')),
  source_id INTEGER NOT NULL,
  captured_at TEXT NOT NULL,
  content_updated_at TEXT,
  draw_id INTEGER NOT NULL,
  draw_time TEXT,
  draw_date TEXT NOT NULL,
  draw_updated_at TEXT NOT NULL,
  record_updated_at TEXT NOT NULL,
  series_updated_at TEXT NOT NULL,
  verification_status TEXT NOT NULL CHECK(verification_status IN ('verified_hit','verified_miss')),
  hit_count INTEGER NOT NULL,
  valid INTEGER NOT NULL CHECK(valid IN (0,1))
);
CREATE INDEX idx_organizer_draw_pre_evidence_draw ON article_organizer_draw_pre_evidence(draw_id,valid);

-- Existing comparisons remain in place. New comparisons are shown only
-- after their identity and timing have been checked by the current verifier.
ALTER TABLE article_organizer_draw_checks ADD COLUMN evidence_valid INTEGER NOT NULL DEFAULT 0 CHECK(evidence_valid IN (0,1));
ALTER TABLE article_organizer_draw_checks ADD COLUMN timing_snapshot_id INTEGER;
ALTER TABLE article_organizer_draw_checks ADD COLUMN timing_captured_at TEXT;

CREATE TRIGGER organizer_year_cache_invalidate AFTER UPDATE OF valid ON article_organizer_year_evidence_cache
WHEN NEW.valid=0 AND OLD.valid=1
BEGIN
  -- Withdraw only the exact result previously written with our proof.
  UPDATE article_organizer_records SET verification_status='unverified',verified_hit_count=NULL,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id=NEW.record_id AND EXISTS (
    SELECT 1 FROM article_organizer_draw_pre_evidence p WHERE p.record_id=article_organizer_records.id AND p.valid=1
      AND p.record_updated_at=article_organizer_records.updated_at
      AND p.verification_status=article_organizer_records.verification_status
      AND p.hit_count=article_organizer_records.verified_hit_count
  );
  UPDATE article_organizer_draw_pre_evidence SET valid=0 WHERE record_id=NEW.record_id;
  UPDATE article_organizer_draw_checks SET evidence_valid=0 WHERE record_id=NEW.record_id;
END;
CREATE TRIGGER organizer_draw_pre_input_update AFTER UPDATE OF
  draw_time,source_verified,numbers_json,source_ref,updated_at ON issues
BEGIN
  UPDATE article_organizer_records SET verification_status='unverified',verified_hit_count=NULL,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id IN (SELECT p.record_id FROM article_organizer_draw_pre_evidence p WHERE p.draw_id=NEW.id AND p.valid=1)
    AND EXISTS (SELECT 1 FROM article_organizer_draw_pre_evidence p WHERE p.record_id=article_organizer_records.id
      AND p.record_updated_at=article_organizer_records.updated_at
      AND p.verification_status=article_organizer_records.verification_status
      AND p.hit_count=article_organizer_records.verified_hit_count);
  UPDATE article_organizer_draw_pre_evidence SET valid=0 WHERE draw_id=NEW.id;
  UPDATE article_organizer_draw_checks SET evidence_valid=0
    WHERE lottery_id=NEW.lottery_id AND issue_year=NEW.issue_year AND issue_no=NEW.issue_no;
END;

DROP VIEW article_organizer_draw_check_current;
CREATE VIEW article_organizer_draw_check_current AS
SELECT c.* FROM article_organizer_draw_checks c
JOIN article_organizer_records r ON r.id=c.record_id AND r.issue_no=c.issue_no
JOIN article_organizer_series s ON s.id=r.series_id
JOIN sources src ON src.id=s.source_id
LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
JOIN draw_results d ON d.lottery_id=c.lottery_id AND d.issue_year=c.issue_year AND d.issue_no=c.issue_no
JOIN article_organizer_year_evidence_cache y ON y.record_id=r.id AND y.valid=1 AND y.resolved_year=c.issue_year
WHERE c.evidence_valid=1
  AND ((d.source_verified=1 AND c.source_unverified=0) OR (d.source_verified=0 AND c.source_unverified=1) OR
    (d.source_verified IS NULL AND c.source_unverified=1 AND (SELECT count(DISTINCT evidence_url)
      FROM draw_source_corroborations p WHERE p.issue_id=d.id AND p.lottery_id=d.lottery_id
        AND p.issue_year=d.issue_year AND p.issue_no=d.issue_no AND p.draw_date=d.draw_date
        AND p.numbers_json=CASE WHEN json_valid(d.numbers_json) THEN json(d.numbers_json) ELSE '' END
        AND p.evidence_kind='public_corroboration')>=2))
  AND r.mark='observed' AND s.recognition_status='recognized'
  AND r.verification_status IN ('unverified','verified_hit','verified_miss')
  AND COALESCE(a.lottery_id,src.lottery_id)=c.lottery_id
  AND r.updated_at=c.record_updated_at AND s.updated_at=c.series_updated_at AND d.updated_at=c.draw_updated_at
  AND r.article_id IS c.article_id AND a.id IS c.article_id AND a.collected_at IS c.article_collected_at
  AND a.updated_at IS c.article_updated_at AND a.content_hash IS c.article_content_hash
  AND (c.timing_snapshot_id IS NULL OR EXISTS (
    SELECT 1 FROM article_organizer_evidence_snapshots e WHERE e.id=c.timing_snapshot_id AND e.record_id=r.id
      AND e.source_id=s.source_id AND e.column_id=s.column_id AND e.issue_no=r.issue_no
      AND e.captured_at=c.timing_captured_at AND e.pick_text=r.pick_text
      AND e.numbers_json=r.numbers_json AND e.direction=s.direction
  ));

-- Adjacent sequence proofs depend on the confirmed collection state and on
-- each intervening dated draw, not just on the target draw. A revision change
-- also fences an in-flight sequence resolution.
CREATE TRIGGER organizer_year_state_insert AFTER INSERT ON collection_issue_state
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
    WHERE valid=1 AND (resolved_year IS NULL OR sequence_checked=1);
END;
CREATE TRIGGER organizer_year_state_update AFTER UPDATE OF lottery_id,issue_no,latest_draw_issue,open_time,observed_at,status,source ON collection_issue_state
WHEN OLD.lottery_id IS NOT NEW.lottery_id OR OLD.issue_no IS NOT NEW.issue_no
  OR OLD.latest_draw_issue IS NOT NEW.latest_draw_issue OR OLD.open_time IS NOT NEW.open_time
  OR OLD.status IS NOT NEW.status OR OLD.source IS NOT NEW.source
  OR (OLD.observed_at IS NOT NEW.observed_at AND (
    julianday(OLD.observed_at) IS NULL OR julianday(NEW.observed_at) IS NULL
    OR substr(OLD.observed_at,11,1)<>'T' OR substr(NEW.observed_at,11,1)<>'T'
    OR NOT (substr(OLD.observed_at,-1)='Z' OR (substr(OLD.observed_at,-6,1) IN ('+','-') AND substr(OLD.observed_at,-3,1)=':'))
    OR NOT (substr(NEW.observed_at,-1)='Z' OR (substr(NEW.observed_at,-6,1) IN ('+','-') AND substr(NEW.observed_at,-3,1)=':'))
    OR julianday(NEW.observed_at)<julianday(OLD.observed_at)))
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
    WHERE valid=1 AND (resolved_year IS NULL OR sequence_checked=1);
END;
CREATE TRIGGER organizer_year_state_delete AFTER DELETE ON collection_issue_state
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
    WHERE valid=1 AND (resolved_year IS NULL OR sequence_checked=1);
END;
CREATE TRIGGER organizer_year_neighbor_insert AFTER INSERT ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
    WHERE valid=1 AND (resolved_year IS NULL OR sequence_checked=1)
      AND issue_no BETWEEN NEW.issue_no AND NEW.issue_no+9;
END;
CREATE TRIGGER organizer_year_neighbor_update AFTER UPDATE OF
  lottery_id,issue_year,issue_no,draw_date,draw_time,numbers_json,source_ref,status ON issues
WHEN OLD.lottery_id IS NOT NEW.lottery_id OR OLD.issue_year IS NOT NEW.issue_year
  OR OLD.issue_no IS NOT NEW.issue_no OR OLD.draw_date IS NOT NEW.draw_date
  OR OLD.draw_time IS NOT NEW.draw_time OR OLD.numbers_json IS NOT NEW.numbers_json
  OR OLD.source_ref IS NOT NEW.source_ref OR OLD.status IS NOT NEW.status
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
    WHERE valid=1 AND (resolved_year IS NULL OR sequence_checked=1)
      AND (issue_no BETWEEN OLD.issue_no AND OLD.issue_no+9
        OR issue_no BETWEEN NEW.issue_no AND NEW.issue_no+9);
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT id FROM article_organizer_records WHERE issue_no IN (OLD.issue_no,NEW.issue_no));
END;
CREATE TRIGGER organizer_year_neighbor_delete AFTER DELETE ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
    WHERE valid=1 AND (resolved_year IS NULL OR sequence_checked=1)
      AND issue_no BETWEEN OLD.issue_no AND OLD.issue_no+9;
END;
