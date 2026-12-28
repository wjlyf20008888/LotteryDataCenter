-- Durable, bounded rechecks. A checkpoint means the entire captured range was
-- attempted. Progress is fenced independently from the organizer checkpoint.
CREATE INDEX idx_organizer_records_recheck_cursor ON article_organizer_records(issue_no,id);
CREATE INDEX idx_issues_recheck_number ON issues(lottery_id,issue_no,issue_year);

CREATE TABLE draw_recheck_progress (
  issue_id INTEGER PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
  issue_no INTEGER NOT NULL,
  generation TEXT NOT NULL,
  cursor_id INTEGER NOT NULL DEFAULT 0,
  upper_id INTEGER NOT NULL,
  draw_updated_at TEXT NOT NULL,
  corroboration_count INTEGER NOT NULL,
  corroboration_updated_at TEXT,
  checkpoint_at TEXT,
  lease_owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','failed'))
);
CREATE INDEX idx_draw_recheck_progress_ready ON draw_recheck_progress(state,retry_at,lease_until,issue_id);

-- Organizer upserts the four leading fields in its own transaction. A new
-- enqueue rotates the token even when the timestamp is unchanged.
CREATE TABLE draw_recheck_pending_records (
  record_id INTEGER PRIMARY KEY REFERENCES article_organizer_records(id) ON DELETE CASCADE,
  issue_no INTEGER NOT NULL CHECK(issue_no BETWEEN 1 AND 9999),
  queued_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  queue_token TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_draw_recheck_pending_ready ON draw_recheck_pending_records(state,retry_at,record_id,lease_until);
CREATE INDEX idx_draw_recheck_pending_issue ON draw_recheck_pending_records(issue_no,state);
CREATE TRIGGER draw_recheck_pending_refresh AFTER UPDATE OF issue_no,queued_at,reason ON draw_recheck_pending_records
BEGIN
  UPDATE draw_recheck_pending_records SET queue_token=lower(hex(randomblob(16))),state='pending',attempts=0,
    retry_at=0,lease_owner=NULL,lease_until=0 WHERE record_id=NEW.record_id;
END;

-- Maintain issue totals without scanning an arbitrarily large record queue
-- on every request. The state-change trigger also covers enqueue refreshes.
CREATE TABLE draw_recheck_queue_counts (
  issue_no INTEGER PRIMARY KEY,
  pending_count INTEGER NOT NULL,
  failed_count INTEGER NOT NULL
);
CREATE TRIGGER draw_recheck_count_insert AFTER INSERT ON draw_recheck_pending_records
BEGIN
  INSERT INTO draw_recheck_queue_counts VALUES(NEW.issue_no,NEW.state='pending',NEW.state='failed')
  ON CONFLICT(issue_no) DO UPDATE SET pending_count=pending_count+excluded.pending_count,
    failed_count=failed_count+excluded.failed_count;
END;
CREATE TRIGGER draw_recheck_count_delete AFTER DELETE ON draw_recheck_pending_records
BEGIN
  UPDATE draw_recheck_queue_counts SET pending_count=pending_count-(OLD.state='pending'),
    failed_count=failed_count-(OLD.state='failed') WHERE issue_no=OLD.issue_no;
  DELETE FROM draw_recheck_queue_counts WHERE issue_no=OLD.issue_no AND pending_count=0 AND failed_count=0;
END;
CREATE TRIGGER draw_recheck_count_update AFTER UPDATE OF issue_no,state ON draw_recheck_pending_records
WHEN OLD.issue_no<>NEW.issue_no OR OLD.state<>NEW.state
BEGIN
  UPDATE draw_recheck_queue_counts SET pending_count=pending_count-(OLD.state='pending'),
    failed_count=failed_count-(OLD.state='failed') WHERE issue_no=OLD.issue_no;
  DELETE FROM draw_recheck_queue_counts WHERE issue_no=OLD.issue_no AND pending_count=0 AND failed_count=0;
  INSERT INTO draw_recheck_queue_counts VALUES(NEW.issue_no,NEW.state='pending',NEW.state='failed')
  ON CONFLICT(issue_no) DO UPDATE SET pending_count=pending_count+excluded.pending_count,
    failed_count=failed_count+excluded.failed_count;
END;

-- Fence cached year resolutions across context and adjacent-draw changes.
-- A revision survives revalidation, preventing an older sequence calculation
-- from publishing after the cache has been invalidated and rebuilt.
CREATE TRIGGER organizer_year_context_insert AFTER INSERT ON draw_year_contexts
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND record_id IN (NEW.record_id);
END;

CREATE TRIGGER organizer_year_context_update AFTER UPDATE ON draw_year_contexts
WHEN (OLD.record_id,OLD.issue_year,OLD.snapshot_ids,OLD.token) IS NOT (NEW.record_id,NEW.issue_year,NEW.snapshot_ids,NEW.token)
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND record_id IN (OLD.record_id,NEW.record_id);
END;

CREATE TRIGGER organizer_year_context_delete AFTER DELETE ON draw_year_contexts
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND record_id IN (OLD.record_id);
END;

-- Context resolution reads draw dates for this lottery only.
DROP TRIGGER IF EXISTS draw_context_issue_insert;
DROP TRIGGER IF EXISTS draw_context_issue_update;
DROP TRIGGER IF EXISTS draw_context_issue_delete;
CREATE TRIGGER draw_context_issue_insert AFTER INSERT ON issues
WHEN NEW.lottery_id='new_macau_mark_six'
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN
    (SELECT id FROM article_organizer_records WHERE issue_no=NEW.issue_no);
END;
CREATE TRIGGER draw_context_issue_update AFTER UPDATE ON issues
WHEN (OLD.lottery_id,OLD.issue_no,OLD.issue_year,OLD.draw_date)
  IS NOT (NEW.lottery_id,NEW.issue_no,NEW.issue_year,NEW.draw_date)
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT id FROM article_organizer_records
    WHERE (OLD.lottery_id='new_macau_mark_six' AND issue_no=OLD.issue_no)
       OR (NEW.lottery_id='new_macau_mark_six' AND issue_no=NEW.issue_no)
  );
END;
CREATE TRIGGER draw_context_issue_delete AFTER DELETE ON issues
WHEN OLD.lottery_id='new_macau_mark_six'
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN
    (SELECT id FROM article_organizer_records WHERE issue_no=OLD.issue_no);
END;

-- Replace the earlier exact-issue invalidators here, leaving the applied
-- 0035 and 0036 migration files unchanged. Sequence evidence depends on the
-- actual issue and its immediate neighbors within the same lottery.
DROP TRIGGER organizer_year_draw_insert;
DROP TRIGGER organizer_year_draw_update;
DROP TRIGGER organizer_year_draw_delete;
-- The scoped draw triggers below supersede the preliminary neighbor triggers.
DROP TRIGGER organizer_year_neighbor_insert;
DROP TRIGGER organizer_year_neighbor_update;
DROP TRIGGER organizer_year_neighbor_delete;
DROP TRIGGER organizer_year_corroboration_insert;
DROP TRIGGER organizer_year_corroboration_update;
DROP TRIGGER organizer_year_corroboration_delete;
DROP TRIGGER IF EXISTS draw_cache_issue_update;
DROP TRIGGER IF EXISTS draw_cache_issue_delete;
DROP TRIGGER IF EXISTS draw_cache_corroboration_insert;
DROP TRIGGER IF EXISTS draw_cache_corroboration_update;
DROP TRIGGER IF EXISTS draw_cache_corroboration_delete;

CREATE TRIGGER organizer_year_draw_insert AFTER INSERT ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND ((NEW.lottery_id='new_macau_mark_six' AND issue_no BETWEEN NEW.issue_no-1 AND NEW.issue_no+1));
  INSERT INTO draw_recheck_checkpoints
    (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE ((d.id=NEW.id OR (d.lottery_id='new_macau_mark_six' AND NEW.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN NEW.issue_no-1 AND NEW.issue_no+1))) AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
    OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

CREATE TRIGGER organizer_year_draw_update AFTER UPDATE ON issues
WHEN (OLD.id,OLD.lottery_id,OLD.issue_year,OLD.issue_no,OLD.draw_date,OLD.draw_time,OLD.numbers_json,OLD.source_id,OLD.source_ref,OLD.source_verified,OLD.status,OLD.updated_at) IS NOT (NEW.id,NEW.lottery_id,NEW.issue_year,NEW.issue_no,NEW.draw_date,NEW.draw_time,NEW.numbers_json,NEW.source_id,NEW.source_ref,NEW.source_verified,NEW.status,NEW.updated_at)
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND ((OLD.lottery_id='new_macau_mark_six' AND issue_no BETWEEN OLD.issue_no-1 AND OLD.issue_no+1)
    OR (NEW.lottery_id='new_macau_mark_six' AND issue_no BETWEEN NEW.issue_no-1 AND NEW.issue_no+1));
  INSERT INTO draw_recheck_checkpoints
    (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE ((d.id=OLD.id OR (d.lottery_id='new_macau_mark_six' AND OLD.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN OLD.issue_no-1 AND OLD.issue_no+1))
    OR (d.id=NEW.id OR (d.lottery_id='new_macau_mark_six' AND NEW.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN NEW.issue_no-1 AND NEW.issue_no+1))) AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
    OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

CREATE TRIGGER organizer_year_draw_delete AFTER DELETE ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND ((OLD.lottery_id='new_macau_mark_six' AND issue_no BETWEEN OLD.issue_no-1 AND OLD.issue_no+1));
  INSERT INTO draw_recheck_checkpoints
    (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE ((d.id=OLD.id OR (d.lottery_id='new_macau_mark_six' AND OLD.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN OLD.issue_no-1 AND OLD.issue_no+1))) AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
    OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

CREATE TRIGGER organizer_year_corroboration_insert AFTER INSERT ON draw_source_corroborations
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND (issue_no BETWEEN (SELECT issue_no-1 FROM issues WHERE id=NEW.issue_id AND lottery_id='new_macau_mark_six')
      AND (SELECT issue_no+1 FROM issues WHERE id=NEW.issue_id AND lottery_id='new_macau_mark_six'));
  INSERT INTO draw_recheck_checkpoints
    (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE ((d.id=NEW.issue_id OR (d.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN
      (SELECT issue_no-1 FROM issues WHERE id=NEW.issue_id AND lottery_id='new_macau_mark_six') AND
      (SELECT issue_no+1 FROM issues WHERE id=NEW.issue_id AND lottery_id='new_macau_mark_six')))) AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
    OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

CREATE TRIGGER organizer_year_corroboration_update AFTER UPDATE ON draw_source_corroborations
WHEN (OLD.issue_id,OLD.lottery_id,OLD.issue_year,OLD.issue_no,OLD.draw_date,OLD.numbers_json,OLD.evidence_url,OLD.evidence_kind,OLD.reviewed_at) IS NOT (NEW.issue_id,NEW.lottery_id,NEW.issue_year,NEW.issue_no,NEW.draw_date,NEW.numbers_json,NEW.evidence_url,NEW.evidence_kind,NEW.reviewed_at)
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND (issue_no BETWEEN (SELECT issue_no-1 FROM issues WHERE id=OLD.issue_id AND lottery_id='new_macau_mark_six')
      AND (SELECT issue_no+1 FROM issues WHERE id=OLD.issue_id AND lottery_id='new_macau_mark_six')
    OR issue_no BETWEEN (SELECT issue_no-1 FROM issues WHERE id=NEW.issue_id AND lottery_id='new_macau_mark_six')
      AND (SELECT issue_no+1 FROM issues WHERE id=NEW.issue_id AND lottery_id='new_macau_mark_six'));
  INSERT INTO draw_recheck_checkpoints
    (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE ((d.id=OLD.issue_id OR (d.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN
      (SELECT issue_no-1 FROM issues WHERE id=OLD.issue_id AND lottery_id='new_macau_mark_six') AND
      (SELECT issue_no+1 FROM issues WHERE id=OLD.issue_id AND lottery_id='new_macau_mark_six')))
    OR (d.id=NEW.issue_id OR (d.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN
      (SELECT issue_no-1 FROM issues WHERE id=NEW.issue_id AND lottery_id='new_macau_mark_six') AND
      (SELECT issue_no+1 FROM issues WHERE id=NEW.issue_id AND lottery_id='new_macau_mark_six')))) AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
    OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

CREATE TRIGGER organizer_year_corroboration_delete AFTER DELETE ON draw_source_corroborations
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1 WHERE valid=1 AND (issue_no BETWEEN (SELECT issue_no-1 FROM issues WHERE id=OLD.issue_id AND lottery_id='new_macau_mark_six')
      AND (SELECT issue_no+1 FROM issues WHERE id=OLD.issue_id AND lottery_id='new_macau_mark_six'));
  INSERT INTO draw_recheck_checkpoints
    (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE ((d.id=OLD.issue_id OR (d.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN
      (SELECT issue_no-1 FROM issues WHERE id=OLD.issue_id AND lottery_id='new_macau_mark_six') AND
      (SELECT issue_no+1 FROM issues WHERE id=OLD.issue_id AND lottery_id='new_macau_mark_six')))) AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
    OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

-- Avoid withdrawing evidence when an issue update leaves its inputs unchanged.
DROP TRIGGER organizer_draw_pre_input_update;
CREATE TRIGGER organizer_draw_pre_input_update AFTER UPDATE OF
  draw_time,source_verified,numbers_json,source_id,source_ref,updated_at ON issues
WHEN (OLD.draw_time,OLD.source_verified,OLD.numbers_json,OLD.source_id,OLD.source_ref,OLD.updated_at)
  IS NOT (NEW.draw_time,NEW.source_verified,NEW.numbers_json,NEW.source_id,NEW.source_ref,NEW.updated_at)
BEGIN
  UPDATE article_organizer_records SET verification_status='unverified',verified_hit_count=NULL,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE id IN (SELECT p.record_id FROM article_organizer_draw_pre_evidence p WHERE p.draw_id=NEW.id AND p.valid=1)
    AND EXISTS (SELECT 1 FROM article_organizer_draw_pre_evidence p WHERE p.record_id=article_organizer_records.id
      AND p.record_updated_at=article_organizer_records.updated_at
      AND p.verification_status=article_organizer_records.verification_status AND p.hit_count=article_organizer_records.verified_hit_count);
  UPDATE article_organizer_draw_pre_evidence SET valid=0 WHERE draw_id=NEW.id AND valid=1;
  UPDATE article_organizer_draw_checks SET evidence_valid=0
    WHERE lottery_id=NEW.lottery_id AND issue_year=NEW.issue_year AND issue_no=NEW.issue_no AND evidence_valid=1;
END;

-- Sequence proofs also depend on the confirmed collection state. Only the
-- old and new ten-issue windows can have been resolved by this state.
CREATE TRIGGER organizer_sequence_state_insert AFTER INSERT ON collection_issue_state
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
  WHERE valid=1 AND record_id IN (SELECT r.id FROM article_organizer_records r JOIN article_organizer_series a ON a.id=r.series_id JOIN sources src ON src.id=a.source_id LEFT JOIN articles art ON art.id=r.article_id AND art.source_id=a.source_id WHERE COALESCE(art.lottery_id,src.lottery_id)='new_macau_mark_six')
    AND ((NEW.lottery_id='new_macau_mark_six' AND article_organizer_year_evidence_cache.issue_no BETWEEN max(1,NEW.latest_draw_issue-9) AND NEW.latest_draw_issue));
  INSERT INTO draw_recheck_checkpoints (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE d.lottery_id='new_macau_mark_six' AND ((NEW.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN max(1,NEW.latest_draw_issue-9) AND NEW.latest_draw_issue))
    AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
      OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

CREATE TRIGGER organizer_sequence_state_update AFTER UPDATE ON collection_issue_state
WHEN (OLD.lottery_id,OLD.issue_no,OLD.latest_draw_issue,OLD.open_time,OLD.status,OLD.source)
  IS NOT (NEW.lottery_id,NEW.issue_no,NEW.latest_draw_issue,NEW.open_time,NEW.status,NEW.source)
  OR (OLD.observed_at IS NOT NEW.observed_at AND (
    julianday(OLD.observed_at) IS NULL OR julianday(NEW.observed_at) IS NULL
    OR substr(OLD.observed_at,11,1)<>'T' OR substr(NEW.observed_at,11,1)<>'T'
    OR NOT (substr(OLD.observed_at,-1)='Z' OR (substr(OLD.observed_at,-6,1) IN ('+','-') AND substr(OLD.observed_at,-3,1)=':'))
    OR NOT (substr(NEW.observed_at,-1)='Z' OR (substr(NEW.observed_at,-6,1) IN ('+','-') AND substr(NEW.observed_at,-3,1)=':'))
    OR julianday(NEW.observed_at)<julianday(OLD.observed_at)))
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
  WHERE valid=1 AND record_id IN (SELECT r.id FROM article_organizer_records r JOIN article_organizer_series a ON a.id=r.series_id JOIN sources src ON src.id=a.source_id LEFT JOIN articles art ON art.id=r.article_id AND art.source_id=a.source_id WHERE COALESCE(art.lottery_id,src.lottery_id)='new_macau_mark_six')
    AND ((OLD.lottery_id='new_macau_mark_six' AND article_organizer_year_evidence_cache.issue_no BETWEEN max(1,OLD.latest_draw_issue-9) AND OLD.latest_draw_issue) OR (NEW.lottery_id='new_macau_mark_six' AND article_organizer_year_evidence_cache.issue_no BETWEEN max(1,NEW.latest_draw_issue-9) AND NEW.latest_draw_issue));
  INSERT INTO draw_recheck_checkpoints (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE d.lottery_id='new_macau_mark_six' AND ((OLD.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN max(1,OLD.latest_draw_issue-9) AND OLD.latest_draw_issue) OR (NEW.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN max(1,NEW.latest_draw_issue-9) AND NEW.latest_draw_issue))
    AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
      OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

-- A later observation preserves an established proof. It can make a
-- previously unresolved sequence eligible, so fence only those records and
-- their checkpoints before invalidating the cache entries.
CREATE TRIGGER organizer_sequence_state_observed_advance AFTER UPDATE OF observed_at ON collection_issue_state
WHEN (OLD.lottery_id,OLD.issue_no,OLD.latest_draw_issue,OLD.open_time,OLD.status,OLD.source)
  IS (NEW.lottery_id,NEW.issue_no,NEW.latest_draw_issue,NEW.open_time,NEW.status,NEW.source)
  AND OLD.lottery_id='new_macau_mark_six' AND OLD.observed_at IS NOT NEW.observed_at
  AND substr(OLD.observed_at,11,1)='T' AND substr(NEW.observed_at,11,1)='T'
  AND (substr(OLD.observed_at,-1)='Z' OR (substr(OLD.observed_at,-6,1) IN ('+','-') AND substr(OLD.observed_at,-3,1)=':'))
  AND (substr(NEW.observed_at,-1)='Z' OR (substr(NEW.observed_at,-6,1) IN ('+','-') AND substr(NEW.observed_at,-3,1)=':'))
  AND julianday(NEW.observed_at)>=julianday(OLD.observed_at)
BEGIN
  INSERT INTO draw_recheck_checkpoints (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE d.lottery_id=NEW.lottery_id AND d.issue_no BETWEEN max(1,NEW.latest_draw_issue-9) AND NEW.latest_draw_issue
    AND EXISTS (SELECT 1 FROM article_organizer_year_evidence_cache y JOIN article_organizer_records r ON r.id=y.record_id
      JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
      JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id AND a.source_column_id=s.column_id
      WHERE y.issue_no=d.issue_no AND y.valid=1 AND y.resolved_year IS NULL AND COALESCE(a.lottery_id,src.lottery_id)=NEW.lottery_id
        AND julianday(OLD.observed_at)<max(julianday(a.collected_at),julianday(a.updated_at))
        AND julianday(NEW.observed_at)>=max(julianday(a.collected_at),julianday(a.updated_at)))
    AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
      OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
  WHERE valid=1 AND resolved_year IS NULL AND issue_no BETWEEN max(1,NEW.latest_draw_issue-9) AND NEW.latest_draw_issue
    AND record_id IN (SELECT r.id FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id
      JOIN sources src ON src.id=s.source_id JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id AND a.source_column_id=s.column_id
      WHERE COALESCE(a.lottery_id,src.lottery_id)=NEW.lottery_id
        AND julianday(OLD.observed_at)<max(julianday(a.collected_at),julianday(a.updated_at))
        AND julianday(NEW.observed_at)>=max(julianday(a.collected_at),julianday(a.updated_at)));
END;

CREATE TRIGGER organizer_sequence_state_delete AFTER DELETE ON collection_issue_state
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
  WHERE valid=1 AND record_id IN (SELECT r.id FROM article_organizer_records r JOIN article_organizer_series a ON a.id=r.series_id JOIN sources src ON src.id=a.source_id LEFT JOIN articles art ON art.id=r.article_id AND art.source_id=a.source_id WHERE COALESCE(art.lottery_id,src.lottery_id)='new_macau_mark_six')
    AND ((OLD.lottery_id='new_macau_mark_six' AND article_organizer_year_evidence_cache.issue_no BETWEEN max(1,OLD.latest_draw_issue-9) AND OLD.latest_draw_issue));
  INSERT INTO draw_recheck_checkpoints (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE d.lottery_id='new_macau_mark_six' AND ((OLD.lottery_id='new_macau_mark_six' AND d.issue_no BETWEEN max(1,OLD.latest_draw_issue-9) AND OLD.latest_draw_issue))
    AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
      OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

-- A draw can also occur earlier in an anchored sequence. The immediate
-- neighbors are handled above. Fence the remaining dependencies only when
-- the confirmed state can reference that draw.
CREATE TRIGGER organizer_sequence_draw_insert AFTER INSERT ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
  WHERE valid=1 AND ((NEW.lottery_id='new_macau_mark_six' AND EXISTS (
      SELECT 1 FROM collection_issue_state st WHERE st.lottery_id='new_macau_mark_six'
        AND st.status='confirmed' AND st.source='https://macaumarksix.com/api/macaujc2.com'
        AND NEW.issue_no BETWEEN st.latest_draw_issue-10 AND st.latest_draw_issue
        AND article_organizer_year_evidence_cache.issue_no BETWEEN max(1,st.latest_draw_issue-9) AND st.latest_draw_issue
        AND NEW.issue_no>=article_organizer_year_evidence_cache.issue_no-1
        AND article_organizer_year_evidence_cache.issue_no NOT BETWEEN NEW.issue_no-1 AND NEW.issue_no+1)));
  INSERT INTO draw_recheck_checkpoints (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE d.lottery_id='new_macau_mark_six' AND ((NEW.lottery_id='new_macau_mark_six' AND EXISTS (
      SELECT 1 FROM collection_issue_state st WHERE st.lottery_id='new_macau_mark_six'
        AND st.status='confirmed' AND st.source='https://macaumarksix.com/api/macaujc2.com'
        AND NEW.issue_no BETWEEN st.latest_draw_issue-10 AND st.latest_draw_issue
        AND d.issue_no BETWEEN max(1,st.latest_draw_issue-9) AND st.latest_draw_issue
        AND NEW.issue_no>=d.issue_no-1
        AND d.issue_no NOT BETWEEN NEW.issue_no-1 AND NEW.issue_no+1)))
    AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
      OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

CREATE TRIGGER organizer_sequence_draw_update AFTER UPDATE ON issues
WHEN (OLD.id,OLD.lottery_id,OLD.issue_year,OLD.issue_no,OLD.draw_date,OLD.draw_time,OLD.numbers_json,OLD.source_id,OLD.source_ref,OLD.source_verified,OLD.status,OLD.updated_at)
  IS NOT (NEW.id,NEW.lottery_id,NEW.issue_year,NEW.issue_no,NEW.draw_date,NEW.draw_time,NEW.numbers_json,NEW.source_id,NEW.source_ref,NEW.source_verified,NEW.status,NEW.updated_at)
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
  WHERE valid=1 AND ((OLD.lottery_id='new_macau_mark_six' AND EXISTS (
      SELECT 1 FROM collection_issue_state st WHERE st.lottery_id='new_macau_mark_six'
        AND st.status='confirmed' AND st.source='https://macaumarksix.com/api/macaujc2.com'
        AND OLD.issue_no BETWEEN st.latest_draw_issue-10 AND st.latest_draw_issue
        AND article_organizer_year_evidence_cache.issue_no BETWEEN max(1,st.latest_draw_issue-9) AND st.latest_draw_issue
        AND OLD.issue_no>=article_organizer_year_evidence_cache.issue_no-1
        AND article_organizer_year_evidence_cache.issue_no NOT BETWEEN OLD.issue_no-1 AND OLD.issue_no+1))
    OR (NEW.lottery_id='new_macau_mark_six' AND EXISTS (
      SELECT 1 FROM collection_issue_state st WHERE st.lottery_id='new_macau_mark_six'
        AND st.status='confirmed' AND st.source='https://macaumarksix.com/api/macaujc2.com'
        AND NEW.issue_no BETWEEN st.latest_draw_issue-10 AND st.latest_draw_issue
        AND article_organizer_year_evidence_cache.issue_no BETWEEN max(1,st.latest_draw_issue-9) AND st.latest_draw_issue
        AND NEW.issue_no>=article_organizer_year_evidence_cache.issue_no-1
        AND article_organizer_year_evidence_cache.issue_no NOT BETWEEN NEW.issue_no-1 AND NEW.issue_no+1)));
  INSERT INTO draw_recheck_checkpoints (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE d.lottery_id='new_macau_mark_six' AND ((OLD.lottery_id='new_macau_mark_six' AND EXISTS (
      SELECT 1 FROM collection_issue_state st WHERE st.lottery_id='new_macau_mark_six'
        AND st.status='confirmed' AND st.source='https://macaumarksix.com/api/macaujc2.com'
        AND OLD.issue_no BETWEEN st.latest_draw_issue-10 AND st.latest_draw_issue
        AND d.issue_no BETWEEN max(1,st.latest_draw_issue-9) AND st.latest_draw_issue
        AND OLD.issue_no>=d.issue_no-1
        AND d.issue_no NOT BETWEEN OLD.issue_no-1 AND OLD.issue_no+1))
    OR (NEW.lottery_id='new_macau_mark_six' AND EXISTS (
      SELECT 1 FROM collection_issue_state st WHERE st.lottery_id='new_macau_mark_six'
        AND st.status='confirmed' AND st.source='https://macaumarksix.com/api/macaujc2.com'
        AND NEW.issue_no BETWEEN st.latest_draw_issue-10 AND st.latest_draw_issue
        AND d.issue_no BETWEEN max(1,st.latest_draw_issue-9) AND st.latest_draw_issue
        AND NEW.issue_no>=d.issue_no-1
        AND d.issue_no NOT BETWEEN NEW.issue_no-1 AND NEW.issue_no+1)))
    AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
      OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;

CREATE TRIGGER organizer_sequence_draw_delete AFTER DELETE ON issues
BEGIN
  UPDATE article_organizer_year_evidence_cache SET valid=0,revision=revision+1
  WHERE valid=1 AND ((OLD.lottery_id='new_macau_mark_six' AND EXISTS (
      SELECT 1 FROM collection_issue_state st WHERE st.lottery_id='new_macau_mark_six'
        AND st.status='confirmed' AND st.source='https://macaumarksix.com/api/macaujc2.com'
        AND OLD.issue_no BETWEEN st.latest_draw_issue-10 AND st.latest_draw_issue
        AND article_organizer_year_evidence_cache.issue_no BETWEEN max(1,st.latest_draw_issue-9) AND st.latest_draw_issue
        AND OLD.issue_no>=article_organizer_year_evidence_cache.issue_no-1
        AND article_organizer_year_evidence_cache.issue_no NOT BETWEEN OLD.issue_no-1 AND OLD.issue_no+1)));
  INSERT INTO draw_recheck_checkpoints (issue_id,draw_updated_at,corroboration_count,corroboration_updated_at,checked_at)
  SELECT d.id,'inputs_invalidated',0,NULL,'inputs:' || lower(hex(randomblob(16))) FROM issues d
  WHERE d.lottery_id='new_macau_mark_six' AND ((OLD.lottery_id='new_macau_mark_six' AND EXISTS (
      SELECT 1 FROM collection_issue_state st WHERE st.lottery_id='new_macau_mark_six'
        AND st.status='confirmed' AND st.source='https://macaumarksix.com/api/macaujc2.com'
        AND OLD.issue_no BETWEEN st.latest_draw_issue-10 AND st.latest_draw_issue
        AND d.issue_no BETWEEN max(1,st.latest_draw_issue-9) AND st.latest_draw_issue
        AND OLD.issue_no>=d.issue_no-1
        AND d.issue_no NOT BETWEEN OLD.issue_no-1 AND OLD.issue_no+1)))
    AND (EXISTS (SELECT 1 FROM draw_recheck_checkpoints p WHERE p.issue_id=d.id)
      OR EXISTS (SELECT 1 FROM draw_recheck_progress g WHERE g.issue_id=d.id))
  ON CONFLICT(issue_id) DO UPDATE SET draw_updated_at=excluded.draw_updated_at,corroboration_count=0,
    corroboration_updated_at=NULL,checked_at=excluded.checked_at;
END;
