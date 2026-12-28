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
