-- Keep one inclusive range per cached context instead of one indexed row per
-- dependency. Gaps may cause extra invalidations, but can never hide a change.
-- The 0036 JSON contract and its validation triggers remain in force for old workers.
ALTER TABLE draw_year_contexts ADD COLUMN sequence_min_issue_no INTEGER;
ALTER TABLE draw_year_contexts ADD COLUMN sequence_max_issue_no INTEGER;

-- Stop maintaining the old auxiliary rows before backfilling the new columns.
DROP TRIGGER draw_sequence_index_insert;
DROP TRIGGER draw_sequence_index_update;
DROP TRIGGER draw_sequence_index_delete;

UPDATE draw_year_contexts SET (sequence_min_issue_no,sequence_max_issue_no)=(
  SELECT min(json_extract(j.value,'$.issueNo')),max(json_extract(j.value,'$.issueNo'))
  FROM json_each(draw_year_contexts.sequence_dependencies) j
) WHERE sequence_dependencies IS NOT NULL;

CREATE INDEX idx_draw_year_context_sequence_bounds
  ON draw_year_contexts(sequence_min_issue_no,sequence_max_issue_no)
  WHERE sequence_min_issue_no IS NOT NULL;

CREATE TRIGGER draw_sequence_bounds_insert AFTER INSERT ON draw_year_contexts
WHEN NEW.sequence_dependencies IS NOT NULL
BEGIN
  UPDATE draw_year_contexts SET (sequence_min_issue_no,sequence_max_issue_no)=(
    SELECT min(json_extract(j.value,'$.issueNo')),max(json_extract(j.value,'$.issueNo'))
    FROM json_each(NEW.sequence_dependencies) j
  ) WHERE record_id=NEW.record_id;
END;

CREATE TRIGGER draw_sequence_bounds_update AFTER UPDATE OF sequence_dependencies ON draw_year_contexts
WHEN OLD.sequence_dependencies IS NOT NEW.sequence_dependencies
BEGIN
  UPDATE draw_year_contexts SET (sequence_min_issue_no,sequence_max_issue_no)=(
    SELECT min(json_extract(j.value,'$.issueNo')),max(json_extract(j.value,'$.issueNo'))
    FROM json_each(coalesce(NEW.sequence_dependencies,'[]')) j
  ) WHERE record_id=NEW.record_id;
END;

-- Replace every trigger that reads the old dependency table before dropping it.
-- NULL denotes a legacy context with no declared dependencies. Preserve the
-- original record-number fallback for it, including corroboration changes.
DROP TRIGGER draw_sequence_issue_insert;
DROP TRIGGER draw_sequence_issue_update;
DROP TRIGGER draw_sequence_issue_delete;
DROP TRIGGER draw_sequence_corroboration_insert;
DROP TRIGGER draw_sequence_corroboration_update;
DROP TRIGGER draw_sequence_corroboration_delete;

CREATE TRIGGER draw_sequence_issue_insert AFTER INSERT ON issues
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=NEW.issue_no AND sequence_max_issue_no>=NEW.issue_no
    UNION ALL
    SELECT c.record_id FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
      WHERE c.sequence_dependencies IS NULL AND r.issue_no=NEW.issue_no
  );
END;

CREATE TRIGGER draw_sequence_issue_update AFTER UPDATE ON issues
WHEN (OLD.id,OLD.lottery_id,OLD.issue_year,OLD.issue_no,OLD.draw_date,OLD.draw_time,OLD.numbers_json,
      OLD.source_id,OLD.source_ref,OLD.source_verified,OLD.status,OLD.created_at,OLD.updated_at) IS NOT
     (NEW.id,NEW.lottery_id,NEW.issue_year,NEW.issue_no,NEW.draw_date,NEW.draw_time,NEW.numbers_json,
      NEW.source_id,NEW.source_ref,NEW.source_verified,NEW.status,NEW.created_at,NEW.updated_at)
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=OLD.issue_no AND sequence_max_issue_no>=OLD.issue_no
    UNION ALL
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=NEW.issue_no AND sequence_max_issue_no>=NEW.issue_no
    UNION ALL
    SELECT c.record_id FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
      WHERE c.sequence_dependencies IS NULL AND r.issue_no IN (OLD.issue_no,NEW.issue_no)
  );
END;

CREATE TRIGGER draw_sequence_issue_delete AFTER DELETE ON issues
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=OLD.issue_no AND sequence_max_issue_no>=OLD.issue_no
    UNION ALL
    SELECT c.record_id FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
      WHERE c.sequence_dependencies IS NULL AND r.issue_no=OLD.issue_no
  );
END;

-- The corroboration's declared number and its referenced issue's number may
-- differ. Invalidate for both, preserving the 0036 issue-ID dependency behavior.
CREATE TRIGGER draw_sequence_corroboration_insert AFTER INSERT ON draw_source_corroborations
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=NEW.issue_no AND sequence_max_issue_no>=NEW.issue_no
    UNION ALL
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=(SELECT issue_no FROM issues WHERE id=NEW.issue_id)
        AND sequence_max_issue_no>=(SELECT issue_no FROM issues WHERE id=NEW.issue_id)
    UNION ALL
    SELECT c.record_id FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
      WHERE c.sequence_dependencies IS NULL AND r.issue_no IN
        (NEW.issue_no,(SELECT issue_no FROM issues WHERE id=NEW.issue_id))
  );
END;

CREATE TRIGGER draw_sequence_corroboration_update AFTER UPDATE ON draw_source_corroborations
WHEN (OLD.issue_id,OLD.lottery_id,OLD.issue_year,OLD.issue_no,OLD.draw_date,OLD.numbers_json,
      OLD.evidence_url,OLD.evidence_kind,OLD.reviewed_at) IS NOT
     (NEW.issue_id,NEW.lottery_id,NEW.issue_year,NEW.issue_no,NEW.draw_date,NEW.numbers_json,
      NEW.evidence_url,NEW.evidence_kind,NEW.reviewed_at)
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=OLD.issue_no AND sequence_max_issue_no>=OLD.issue_no
    UNION ALL
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=NEW.issue_no AND sequence_max_issue_no>=NEW.issue_no
    UNION ALL
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=(SELECT issue_no FROM issues WHERE id=OLD.issue_id)
        AND sequence_max_issue_no>=(SELECT issue_no FROM issues WHERE id=OLD.issue_id)
    UNION ALL
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=(SELECT issue_no FROM issues WHERE id=NEW.issue_id)
        AND sequence_max_issue_no>=(SELECT issue_no FROM issues WHERE id=NEW.issue_id)
    UNION ALL
    SELECT c.record_id FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
      WHERE c.sequence_dependencies IS NULL AND r.issue_no IN (OLD.issue_no,NEW.issue_no,
        (SELECT issue_no FROM issues WHERE id=OLD.issue_id),(SELECT issue_no FROM issues WHERE id=NEW.issue_id))
  );
END;

CREATE TRIGGER draw_sequence_corroboration_delete AFTER DELETE ON draw_source_corroborations
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=OLD.issue_no AND sequence_max_issue_no>=OLD.issue_no
    UNION ALL
    SELECT record_id FROM draw_year_contexts
      WHERE sequence_min_issue_no<=(SELECT issue_no FROM issues WHERE id=OLD.issue_id)
        AND sequence_max_issue_no>=(SELECT issue_no FROM issues WHERE id=OLD.issue_id)
    UNION ALL
    SELECT c.record_id FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
      WHERE c.sequence_dependencies IS NULL AND r.issue_no IN
        (OLD.issue_no,(SELECT issue_no FROM issues WHERE id=OLD.issue_id))
  );
END;

DROP TABLE draw_year_context_dependencies;
