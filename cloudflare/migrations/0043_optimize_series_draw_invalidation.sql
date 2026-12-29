-- Drive invalidation from the changed series' indexed records, rather than
-- scanning every draw for each updated series. The matching scope is unchanged.
DROP TRIGGER IF EXISTS draw_cache_series_update;
CREATE TRIGGER draw_cache_series_update AFTER UPDATE ON article_organizer_series
BEGIN
  UPDATE draw_recheck_checkpoints
  SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (
    SELECT d.id FROM article_organizer_records r
    CROSS JOIN issues d ON d.lottery_id='new_macau_mark_six'
      AND d.issue_no=r.issue_no AND (r.issue_year IS NULL OR d.issue_year=r.issue_year)
    WHERE r.series_id=NEW.id
  );
END;
