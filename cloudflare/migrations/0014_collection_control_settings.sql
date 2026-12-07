-- Durable operator controls for the Preview collection control center.
-- Environment variables remain the deployment-level safety ceiling; these rows
-- record the administrator's intent and audit trail without storing secrets.
CREATE TABLE collection_control_settings (
  setting_key TEXT PRIMARY KEY CHECK (setting_key IN (
    'auto_scheduler',
    'github_dispatch',
    'preview_collector',
    'auto_retry',
    'fixture'
  )),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  last_result TEXT NOT NULL DEFAULT 'default',
  last_error TEXT
);

INSERT OR IGNORE INTO collection_control_settings(setting_key, enabled, updated_at, updated_by, last_result)
VALUES
  ('auto_scheduler', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system', 'default'),
  ('github_dispatch', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system', 'default'),
  ('preview_collector', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system', 'default'),
  ('auto_retry', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system', 'default'),
  ('fixture', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'system', 'default');
