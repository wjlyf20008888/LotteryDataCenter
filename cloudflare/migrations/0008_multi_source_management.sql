-- Dynamic multi-source configuration and GitHub collector control-plane state.
ALTER TABLE sources ADD COLUMN homepage_url TEXT;
ALTER TABLE sources ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1));
ALTER TABLE sources ADD COLUMN request_timeout_ms INTEGER NOT NULL DEFAULT 15000;
ALTER TABLE sources ADD COLUMN concurrency_limit INTEGER NOT NULL DEFAULT 2;
ALTER TABLE sources ADD COLUMN retry_limit INTEGER NOT NULL DEFAULT 2;
ALTER TABLE sources ADD COLUMN rules_version INTEGER NOT NULL DEFAULT 1;
UPDATE sources SET homepage_url = base_url WHERE homepage_url IS NULL;

CREATE TABLE source_columns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_key TEXT NOT NULL,
  name TEXT NOT NULL,
  list_url TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  schedule_json TEXT NOT NULL DEFAULT '{}',
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  rules_version INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source_id, column_key)
);
CREATE INDEX idx_source_columns_enabled ON source_columns(source_id, is_enabled, next_run_at);

ALTER TABLE collection_tasks ADD COLUMN column_id INTEGER REFERENCES source_columns(id);
ALTER TABLE collection_tasks ADD COLUMN rules_version INTEGER;
ALTER TABLE collection_tasks ADD COLUMN resume_state_json TEXT;
ALTER TABLE collection_tasks ADD COLUMN retry_after TEXT;
ALTER TABLE collection_tasks ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1));
ALTER TABLE collection_tasks ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_collection_tasks_dynamic ON collection_tasks(column_id, status, next_run_at, cancel_requested);

CREATE TABLE collector_runs (
  run_id TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES collection_tasks(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'partial', 'failed', 'rejected')),
  statistics_json TEXT NOT NULL DEFAULT '{}',
  resume_state_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_collector_runs_task ON collector_runs(task_id, created_at);

CREATE TABLE collector_ingest_ledger (
  ingest_idempotency_key TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES collection_tasks(id),
  source_id INTEGER NOT NULL REFERENCES sources(id),
  column_id INTEGER REFERENCES source_columns(id),
  source_article_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('received', 'committed', 'rejected')),
  response_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_collector_ingest_article ON collector_ingest_ledger(source_id, source_article_id, content_hash);

CREATE TABLE image_upload_grants (
  grant_id TEXT PRIMARY KEY,
  grant_token_hash TEXT NOT NULL UNIQUE,
  task_id INTEGER NOT NULL REFERENCES collection_tasks(id) ON DELETE CASCADE,
  lease_token TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  object_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'uploaded', 'expired', 'rejected')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_error TEXT,
  UNIQUE(task_id, sha256)
);
CREATE INDEX idx_image_upload_grants_expiry ON image_upload_grants(status, expires_at);
