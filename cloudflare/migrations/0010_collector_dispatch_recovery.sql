-- Separate GitHub API acceptance from runner lifecycle state.
ALTER TABLE collector_dispatches ADD COLUMN runner_status TEXT NOT NULL DEFAULT 'not_started'
  CHECK (runner_status IN ('not_started', 'started', 'partial', 'completed', 'failed', 'cancelled', 'timed_out'));
ALTER TABLE collector_dispatches ADD COLUMN runner_id TEXT;
ALTER TABLE collector_dispatches ADD COLUMN runner_started_at TEXT;
ALTER TABLE collector_dispatches ADD COLUMN last_heartbeat_at TEXT;
ALTER TABLE collector_dispatches ADD COLUMN accepted_at TEXT;

CREATE INDEX idx_collector_dispatches_runner_recovery
  ON collector_dispatches(status, runner_status, next_attempt_at, last_heartbeat_at);
