-- Rule changes are recorded in the organizer's transactional outbox and
-- reconciled in bounded batches. The old per-row triggers repeatedly joined
-- the entire record history, including once per number in an annual mapping.
-- Only remove rule triggers. Draw, article, source and other triggers remain.
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rules_insert;
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rules_update;
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rules_delete;
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rule_catalog_insert;
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rule_catalog_update;
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rule_catalog_delete;
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rule_values_insert;
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rule_values_update;
DROP TRIGGER IF EXISTS draw_cache_article_organizer_rule_values_delete;
