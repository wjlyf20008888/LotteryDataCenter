-- Additive storage for low-read article organizer checkpoints, normalized
-- dispatch membership, and inexpensive dashboard/resource snapshots.
-- This migration is intentionally not executed by this change set.

CREATE TABLE IF NOT EXISTS article_organizer_inputs (
  article_id INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  column_id INTEGER REFERENCES source_columns(id) ON DELETE SET NULL,
  issue_no INTEGER,
  content_hash TEXT NOT NULL,
  series_key TEXT,
  is_comment INTEGER NOT NULL DEFAULT 0 CHECK (is_comment IN (0, 1)),
  is_pure_image INTEGER NOT NULL DEFAULT 0 CHECK (is_pure_image IN (0, 1)),
  is_eligible INTEGER NOT NULL DEFAULT 0 CHECK (is_eligible IN (0, 1)),
  updated_checkpoint_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_inputs_checkpoint
  ON article_organizer_inputs(updated_checkpoint_at, article_id);
CREATE INDEX IF NOT EXISTS idx_article_organizer_inputs_scope
  ON article_organizer_inputs(source_id, column_id, issue_no, is_eligible);
CREATE INDEX IF NOT EXISTS idx_article_organizer_inputs_series
  ON article_organizer_inputs(series_key, article_id);

CREATE TABLE IF NOT EXISTS article_organizer_frequency (
  series_id INTEGER NOT NULL REFERENCES article_organizer_series(id) ON DELETE CASCADE,
  gameplay TEXT NOT NULL,
  sub_play TEXT NOT NULL,
  direction TEXT NOT NULL,
  number INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(series_id, number)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_frequency_order
  ON article_organizer_frequency(gameplay, sub_play, direction, count DESC, number);

CREATE TABLE IF NOT EXISTS article_organizer_scope (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  raw_materials INTEGER NOT NULL DEFAULT 0,
  valid_text_materials INTEGER NOT NULL DEFAULT 0,
  excluded_image_materials INTEGER NOT NULL DEFAULT 0,
  excluded_comment_materials INTEGER NOT NULL DEFAULT 0,
  recognized_gameplay_count INTEGER NOT NULL DEFAULT 0,
  series_count INTEGER NOT NULL DEFAULT 0,
  ready_series_count INTEGER NOT NULL DEFAULT 0,
  insufficient_series_count INTEGER NOT NULL DEFAULT 0,
  pending_recognition_series_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dispatch_task_links (
  dispatch_key TEXT NOT NULL REFERENCES collector_dispatches(dispatch_key) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES collection_tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(dispatch_key, task_id)
);

CREATE INDEX IF NOT EXISTS idx_dispatch_task_links_task
  ON dispatch_task_links(task_id, dispatch_key);
CREATE INDEX IF NOT EXISTS idx_dispatch_task_links_dispatch
  ON dispatch_task_links(dispatch_key, task_id);

-- Keep the JSON column for compatibility and audit history, but make existing
-- membership searchable without json_each scans.
INSERT OR IGNORE INTO dispatch_task_links(dispatch_key, task_id, created_at)
SELECT d.dispatch_key, CAST(j.value AS INTEGER), datetime('now')
FROM collector_dispatches d, json_each(d.task_ids_json) j
WHERE json_valid(d.task_ids_json)=1
  AND CAST(j.value AS INTEGER) > 0
  AND EXISTS (SELECT 1 FROM collection_tasks t WHERE t.id=CAST(j.value AS INTEGER));

CREATE TABLE IF NOT EXISTS dashboard_metric_cache (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cache_key TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  query_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed',
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_resource_usage_events_time
  ON resource_usage_events(started_at DESC, operation);

-- Optional import surface for verified Cloudflare/GitHub account-level
-- telemetry. It is deliberately separate from resource_usage_events: Worker
-- meta.rows_read/written is business instrumentation and must never be shown
-- as the account quota or Workers/R2/GitHub official usage.
CREATE TABLE IF NOT EXISTS resource_official_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK (provider IN ('cloudflare','github')),
  scope TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  d1_rows_read INTEGER,
  d1_rows_written INTEGER,
  d1_read_limit INTEGER,
  d1_write_limit INTEGER,
  workers_requests INTEGER,
  workers_cpu_ms INTEGER,
  workers_errors INTEGER,
  r2_objects INTEGER,
  r2_bytes INTEGER,
  r2_get_requests INTEGER,
  r2_put_requests INTEGER,
  github_runs INTEGER,
  github_failed_runs INTEGER,
  github_duration_ms INTEGER,
  source_label TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  verified_at TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(provider,scope,period_start,period_end)
);

CREATE INDEX IF NOT EXISTS idx_resource_official_snapshots_period
  ON resource_official_snapshots(provider,period_end DESC,scope);

CREATE INDEX IF NOT EXISTS idx_articles_updated_id
  ON articles(updated_at, id, is_deleted);
CREATE INDEX IF NOT EXISTS idx_articles_source_column_state
  ON articles(source_column_id, is_deleted, collected_at, id);
CREATE INDEX IF NOT EXISTS idx_collector_ingest_lookup_status
  ON collector_ingest_ledger(source_id, source_article_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_comments_posted_id
  ON collection_comments(posted_at DESC, id DESC);

-- Reclassifying comments is only needed once per effective lottery issue.
-- New/updated comments are classified at ingest; this checkpoint prevents
-- every comments-page view and every continuation batch from rescanning all
-- historical comment bodies.
CREATE TABLE IF NOT EXISTS comment_category_checkpoint (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  current_issue INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
