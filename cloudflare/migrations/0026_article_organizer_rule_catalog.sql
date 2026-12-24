-- Additive rule-management metadata for the article organizer.
-- Existing rule rows remain valid and default to an unverified custom scope.
-- This migration does not change raw articles, images, comments or collection data.

ALTER TABLE article_organizer_rules ADD COLUMN rule_scope TEXT NOT NULL DEFAULT 'custom';
ALTER TABLE article_organizer_rules ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'pending_review';

CREATE INDEX IF NOT EXISTS idx_article_organizer_rules_scope_status
  ON article_organizer_rules(rule_scope, verification_status, is_enabled, updated_at);

CREATE INDEX IF NOT EXISTS idx_article_organizer_series_stable_group
  ON article_organizer_series(source_id, column_id, normalized_title, gameplay, direction);

CREATE INDEX IF NOT EXISTS idx_article_organizer_records_series_status
  ON article_organizer_records(series_id, verification_status, mark, issue_no);
