-- Independent operator control for scheduled comment synchronization.
-- Keep this separate from collection_control_settings so the already-applied
-- 0014 CHECK constraint and its historical migration remain immutable.
CREATE TABLE IF NOT EXISTS comment_scheduler_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  last_result TEXT NOT NULL DEFAULT 'default',
  last_error TEXT
);

INSERT OR IGNORE INTO comment_scheduler_control(id, enabled, updated_at, updated_by, last_result)
VALUES (1, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system', 'default');
