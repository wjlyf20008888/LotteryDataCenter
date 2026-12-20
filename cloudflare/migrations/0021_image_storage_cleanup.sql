-- Persistent, auditable R2 cleanup previews.  A preview never deletes data;
-- execution re-checks every object against the current D1 references.
CREATE TABLE image_cleanup_tasks (
  cleanup_id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('orphan_objects', 'archive_date')),
  scope_value TEXT,
  status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview', 'running', 'completed', 'partial', 'failed', 'cancelled')),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  object_count INTEGER NOT NULL DEFAULT 0,
  byte_count INTEGER NOT NULL DEFAULT 0,
  deleted_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  last_error TEXT
);

CREATE TABLE image_cleanup_objects (
  cleanup_id TEXT NOT NULL REFERENCES image_cleanup_tasks(cleanup_id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  image_id INTEGER,
  sha256 TEXT,
  byte_size INTEGER NOT NULL,
  candidate_type TEXT NOT NULL CHECK (candidate_type IN ('r2_orphan', 'deleted_image_residue', 'archive_unshared')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'deleted', 'protected', 'failed', 'skipped')),
  error TEXT,
  PRIMARY KEY(cleanup_id, object_key)
);

CREATE INDEX idx_image_cleanup_tasks_status ON image_cleanup_tasks(status, created_at);
CREATE INDEX idx_image_cleanup_objects_status ON image_cleanup_objects(cleanup_id, status);
