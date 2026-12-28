-- Existing values remain unscoped until an administrator assigns a source.
ALTER TABLE article_organizer_rule_values ADD COLUMN source_key TEXT;

CREATE INDEX IF NOT EXISTS idx_article_organizer_rule_values_source
  ON article_organizer_rule_values(rule_id,source_key,effective_year,number);
