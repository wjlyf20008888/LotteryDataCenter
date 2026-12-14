-- Batch2-F2: bind collector writes to the D1 issue epoch and make Run the
-- authoritative source for terminal task state. Historical migrations are
-- intentionally not changed.

CREATE TABLE collection_issue_state (
  lottery_id TEXT PRIMARY KEY,
  issue_no INTEGER NOT NULL,
  issue_epoch INTEGER NOT NULL,
  latest_draw_issue INTEGER,
  open_time TEXT,
  effective_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  source_payload_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('confirmed','stale','unknown','error')),
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_collection_issue_state_epoch
  ON collection_issue_state(lottery_id, issue_epoch);

ALTER TABLE collection_tasks ADD COLUMN issue_epoch INTEGER;
ALTER TABLE collection_tasks ADD COLUMN active_run_id TEXT;

ALTER TABLE collector_runs ADD COLUMN target_task_status TEXT;
ALTER TABLE collector_runs ADD COLUMN target_task_progress TEXT;
ALTER TABLE collector_runs ADD COLUMN target_next_run_at TEXT;
ALTER TABLE collector_runs ADD COLUMN target_retry_after TEXT;
ALTER TABLE collector_runs ADD COLUMN target_finished_at TEXT;
ALTER TABLE collector_runs ADD COLUMN target_last_error TEXT;
ALTER TABLE collector_runs ADD COLUMN target_retry_count_delta INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_collection_tasks_active_run
  ON collection_tasks(active_run_id);

-- This table is used only inside a D1 batch. The CHECK turns a zero-row
-- guarded write into a SQL error, so D1 rolls back the whole batch instead
-- of allowing a ledger row to remain committed without its article.
CREATE TABLE collection_write_assertions (
  assertion_id INTEGER PRIMARY KEY CHECK (assertion_id = 1),
  ok INTEGER NOT NULL CHECK (ok = 1)
);

CREATE TRIGGER collector_run_finalization_guard
BEFORE UPDATE OF status ON collector_runs
WHEN OLD.status='running'
  AND NEW.status IN ('completed','partial','failed','rejected')
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM collection_tasks t
    WHERE t.id=NEW.task_id
      AND t.active_run_id=NEW.run_id
      AND t.status='running'
      AND t.cancel_requested=0
      AND t.lease_token IS NOT NULL
      AND t.lease_expires_at > datetime('now')
  ) THEN RAISE(ABORT, 'task_run_finalization_guard') END;
END;

CREATE TRIGGER collector_run_finalization_projection
AFTER UPDATE OF status ON collector_runs
WHEN OLD.status='running'
  AND NEW.status IN ('completed','partial','failed','rejected')
BEGIN
  UPDATE collection_tasks
  SET status=COALESCE(NEW.target_task_status,
      CASE NEW.status
        WHEN 'completed' THEN 'succeeded'
        WHEN 'partial' THEN 'queued'
        ELSE 'failed'
      END),
      progress=COALESCE(NEW.target_task_progress,
        CASE NEW.status
          WHEN 'completed' THEN 'result_committed'
          WHEN 'partial' THEN 'partial'
          ELSE 'failed'
        END),
      retry_count=retry_count+COALESCE(NEW.target_retry_count_delta,0),
      resume_state_json=CASE WHEN COALESCE(NEW.target_task_status,'')='cancelled' THEN NULL ELSE NEW.resume_state_json END,
      cancel_requested=CASE WHEN COALESCE(NEW.target_task_status,'')='cancelled' THEN 1 ELSE cancel_requested END,
      next_run_at=CASE WHEN COALESCE(NEW.target_task_status,'')='queued' OR NEW.status='partial' THEN COALESCE(NEW.target_next_run_at, datetime('now','+60 seconds')) ELSE NULL END,
      retry_after=CASE WHEN COALESCE(NEW.target_task_status,'')='queued' OR NEW.status='partial' THEN COALESCE(NEW.target_retry_after, datetime('now','+60 seconds')) ELSE NULL END,
      last_error=COALESCE(NEW.target_last_error, NEW.error),
      finished_at=CASE WHEN COALESCE(NEW.target_task_status,'') IN ('succeeded','failed','cancelled') OR NEW.status IN ('completed','failed','rejected') THEN COALESCE(NEW.target_finished_at, datetime('now')) ELSE NULL END,
      lease_token=NULL,
      lease_expires_at=NULL,
      dispatch_after=NULL,
      locked_at=NULL,
      active_run_id=NULL,
      updated_at=datetime('now')
  WHERE id=NEW.task_id AND active_run_id=NEW.run_id;
END;
