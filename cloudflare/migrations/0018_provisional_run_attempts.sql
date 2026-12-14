-- Batch2-G1: keep request-level ownership for provisional collector Runs.
-- Historical migrations remain immutable.  A Run may be shared by concurrent
-- identical Result requests, so a single owner column is not sufficient.

CREATE TABLE collector_run_attempts (
  run_id TEXT NOT NULL REFERENCES collector_runs(run_id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL UNIQUE,
  task_id INTEGER NOT NULL REFERENCES collection_tasks(id) ON DELETE CASCADE,
  result_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, attempt_id)
);

CREATE INDEX idx_collector_run_attempts_run
  ON collector_run_attempts(run_id);

CREATE INDEX idx_collector_run_attempts_task
  ON collector_run_attempts(task_id, run_id);

CREATE TRIGGER collector_run_attempts_terminal_cleanup
AFTER UPDATE OF status ON collector_runs
WHEN OLD.status='running'
  AND NEW.status IN ('completed','partial','failed','rejected')
BEGIN
  DELETE FROM collector_run_attempts WHERE run_id=NEW.run_id;
END;
