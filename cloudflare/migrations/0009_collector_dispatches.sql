CREATE TABLE collector_dispatches (
  dispatch_key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('requested', 'accepted', 'failed')),
  task_ids_json TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  external_run_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_collector_dispatches_retry ON collector_dispatches(status, next_attempt_at);
