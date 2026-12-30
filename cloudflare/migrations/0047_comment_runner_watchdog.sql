-- Durable, independent dispatch ledger for the GitHub comment Runner.
-- This is deliberately separate from article dispatches and comment sync runs:
-- a dispatch request can be accepted by GitHub before a Runner claims it.
CREATE TABLE IF NOT EXISTS comment_runner_watchdog (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES source_columns(id) ON DELETE CASCADE,
  slot_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','dispatching','running','partial','succeeded','failed','retry_wait','paused')),
  lease_expires_at TEXT,
  dispatch_requested_at TEXT,
  github_accepted_at TEXT,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source_id, column_id, slot_key),
  UNIQUE(request_id)
);

CREATE INDEX IF NOT EXISTS idx_comment_runner_watchdog_due
  ON comment_runner_watchdog(status, next_attempt_at, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_comment_runner_watchdog_target
  ON comment_runner_watchdog(source_id, column_id, created_at DESC);
