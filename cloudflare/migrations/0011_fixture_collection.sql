-- Strictly separate local/preview fixture work from normal collection tasks.
ALTER TABLE collection_tasks ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'normal'
  CHECK (execution_mode IN ('normal', 'fixture'));
ALTER TABLE collection_tasks ADD COLUMN fixture_id TEXT
  CHECK ((execution_mode = 'normal' AND fixture_id IS NULL)
    OR (execution_mode = 'fixture' AND fixture_id IS NOT NULL AND length(fixture_id) > 0));

CREATE INDEX idx_collection_tasks_execution_mode
  ON collection_tasks(execution_mode, status, next_run_at, cancel_requested);
CREATE INDEX idx_collection_tasks_fixture
  ON collection_tasks(execution_mode, fixture_id, status, next_run_at);

ALTER TABLE collector_dispatches ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'normal'
  CHECK (execution_mode IN ('normal', 'fixture'));
CREATE INDEX idx_collector_dispatches_execution_mode
  ON collector_dispatches(execution_mode, status, next_attempt_at);
