-- Independent compressed copies. Original images, object keys and hashes are unchanged.
-- SHA identity survives a physical source-row deletion until derivative R2
-- cleanup succeeds. A later original reinsert with the same SHA may safely reuse it.
CREATE TABLE IF NOT EXISTS image_variants (
  original_sha256 TEXT NOT NULL CHECK (length(original_sha256)=64),
  original_object_key TEXT NOT NULL,
  variant TEXT NOT NULL CHECK (variant='webp90'),
  sha256 TEXT NOT NULL CHECK (length(sha256)=64),
  object_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL CHECK (content_type='image/webp'),
  byte_size INTEGER NOT NULL CHECK (byte_size BETWEEN 1 AND 10485760),
  width INTEGER NOT NULL CHECK (width BETWEEN 1 AND 65535),
  height INTEGER NOT NULL CHECK (height BETWEEN 1 AND 65535),
  frame_count INTEGER NOT NULL CHECK (frame_count BETWEEN 1 AND 100),
  encoder TEXT NOT NULL CHECK (encoder='pillow-12.3.0-webp90-m4'),
  created_at TEXT NOT NULL,
  PRIMARY KEY (original_sha256,variant)
);
CREATE TABLE IF NOT EXISTS image_variant_attempts (
  image_id INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  variant TEXT NOT NULL CHECK (variant='webp90'),
  original_sha256 TEXT NOT NULL CHECK (length(original_sha256)=64),
  attempt_count INTEGER NOT NULL CHECK (attempt_count>0),
  last_attempt_at TEXT NOT NULL,
  next_attempt_at TEXT NOT NULL,
  error_code TEXT NOT NULL,
  PRIMARY KEY (image_id,variant)
);
CREATE INDEX IF NOT EXISTS idx_image_variant_attempts_retry ON image_variant_attempts(next_attempt_at,image_id);

-- Uploads and approved original-deletion followups share an expiring lock.
-- No lease references a deleted original row; interrupted writes remain recoverable.
CREATE TABLE IF NOT EXISTS image_variant_operations (
  original_sha256 TEXT PRIMARY KEY CHECK (length(original_sha256)=64),
  original_object_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upload','cleanup')),
  token TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS image_variant_cleanup (
  original_sha256 TEXT PRIMARY KEY CHECK (length(original_sha256)=64),
  original_object_key TEXT NOT NULL,
  variant_object_key TEXT NOT NULL,
  queued_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_image_variant_cleanup_pending ON image_variant_cleanup(updated_at,original_sha256);
