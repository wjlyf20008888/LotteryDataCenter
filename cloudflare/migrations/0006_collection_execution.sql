ALTER TABLE collection_tasks ADD COLUMN payload_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE collection_tasks ADD COLUMN progress TEXT NOT NULL DEFAULT 'queued';
ALTER TABLE collection_tasks ADD COLUMN lease_token TEXT;
ALTER TABLE collection_tasks ADD COLUMN lease_expires_at TEXT;
ALTER TABLE collection_tasks ADD COLUMN dispatch_after TEXT;

-- Only the old article rows contain enough information to resume safely.
UPDATE collection_tasks
SET status='failed', progress='legacy_incomplete',
    last_error='Legacy schedule did not record a resumable task payload'
WHERE status IN ('queued', 'running')
  AND (task_type <> 'article' OR source_article_id IS NULL OR source_id IS NULL OR archive_date IS NULL);

UPDATE collection_tasks
SET status='queued', progress='legacy_article_queued', locked_at=NULL
WHERE task_type='article' AND status='running';

CREATE INDEX idx_collection_leases ON collection_tasks(status, lease_expires_at);

CREATE TABLE collection_article_stage (
  task_id INTEGER PRIMARY KEY REFERENCES collection_tasks(id),
  source_id INTEGER NOT NULL REFERENCES sources(id),
  article_json TEXT NOT NULL
);

CREATE TABLE collection_stage_images (
  stage_id INTEGER NOT NULL REFERENCES collection_article_stage(task_id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  image_id INTEGER REFERENCES images(id),
  PRIMARY KEY (stage_id, sort_order)
);
CREATE INDEX idx_stage_image_refs ON collection_stage_images(image_id);

ALTER TABLE sync_changes ADD COLUMN content_version TEXT;
CREATE UNIQUE INDEX idx_article_sync_version ON sync_changes(entity_id, content_version)
WHERE entity_type='article' AND operation='upsert' AND content_version IS NOT NULL;
