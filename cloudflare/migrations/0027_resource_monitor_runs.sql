-- Worker-owned official resource monitor state.
-- This table contains only monitor control/status data; it must not be used
-- to change collection, article, comment, image or task state.
CREATE TABLE IF NOT EXISTS resource_monitor_runs (
  run_key TEXT PRIMARY KEY,
  scheduled_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  next_run_at TEXT,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_resource_monitor_runs_schedule
  ON resource_monitor_runs(scheduled_at DESC, status);

