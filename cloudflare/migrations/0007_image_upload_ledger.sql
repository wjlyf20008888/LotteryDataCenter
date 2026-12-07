CREATE TABLE image_uploads (
  sha256 TEXT PRIMARY KEY,
  temp_key TEXT,
  object_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'committed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_error TEXT
);

CREATE INDEX idx_image_uploads_status_updated ON image_uploads(status, updated_at);
CREATE INDEX idx_image_uploads_temp_key ON image_uploads(temp_key);
