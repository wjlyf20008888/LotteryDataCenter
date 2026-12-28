-- Index only declared sequence dependencies. Legacy NULL caches and business
-- rows are left untouched. draw_results exposes issues.id as its ID.
ALTER TABLE draw_year_contexts ADD COLUMN sequence_dependencies TEXT
  CHECK(sequence_dependencies IS NULL OR
    CASE WHEN json_valid(sequence_dependencies) THEN json_type(sequence_dependencies)='array' ELSE 0 END);

-- Lookup all years for the same lottery/issue number without scanning issues.
CREATE INDEX idx_issues_lottery_issue_no_id ON issues(lottery_id,issue_no,id);

CREATE TABLE draw_year_context_dependencies (
  record_id INTEGER NOT NULL REFERENCES draw_year_contexts(record_id) ON DELETE CASCADE,
  issue_id INTEGER CHECK(issue_id IS NULL OR issue_id>0),
  issue_no INTEGER NOT NULL CHECK(issue_no BETWEEN 1 AND 9999),
  UNIQUE(record_id,issue_id)
);
CREATE UNIQUE INDEX idx_draw_year_context_dependencies_missing
  ON draw_year_context_dependencies(record_id,issue_no) WHERE issue_id IS NULL;
CREATE INDEX idx_draw_year_context_dependencies_issue_id
  ON draw_year_context_dependencies(issue_id,record_id);
CREATE INDEX idx_draw_year_context_dependencies_issue_no
  ON draw_year_context_dependencies(issue_no,record_id);

-- A missing issue is represented by an explicit null ID and an indexed issue number.
CREATE TRIGGER draw_sequence_validate_insert BEFORE INSERT ON draw_year_contexts
WHEN NEW.sequence_dependencies IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT json_valid(NEW.sequence_dependencies)
    THEN RAISE(ABORT,'invalid_draw_sequence_dependencies') END;
  SELECT CASE WHEN json_type(NEW.sequence_dependencies)<>'array'
    THEN RAISE(ABORT,'invalid_draw_sequence_dependencies') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.sequence_dependencies) j
    WHERE j.type<>'object'
      OR json_type(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId') NOT IN ('integer','null')
      OR json_type(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId') IS NULL
      OR json_type(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueNo') IS NOT 'integer'
      OR (json_type(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId')='integer' AND
        (typeof(json_extract(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId'))<>'integer'
          OR json_extract(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId') NOT BETWEEN 1 AND 9007199254740991))
      OR json_extract(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueNo') NOT BETWEEN 1 AND 9999
  ) OR EXISTS (
    SELECT 1 FROM json_each(NEW.sequence_dependencies) j
    GROUP BY CASE WHEN json_type(j.value,'$.issueId')='null'
      THEN -json_extract(j.value,'$.issueNo') ELSE json_extract(j.value,'$.issueId') END HAVING count(*)>1
  ) THEN RAISE(ABORT,'invalid_draw_sequence_dependencies') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.sequence_dependencies) j
    LEFT JOIN issues i ON i.id=json_extract(j.value,'$.issueId')
    WHERE json_extract(j.value,'$.issueId') IS NOT NULL
      AND (i.id IS NULL OR i.issue_no<>json_extract(j.value,'$.issueNo'))
  ) THEN RAISE(ABORT,'draw_sequence_dependency_not_found') END;
END;
CREATE TRIGGER draw_sequence_validate_update BEFORE UPDATE OF sequence_dependencies ON draw_year_contexts
WHEN NEW.sequence_dependencies IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT json_valid(NEW.sequence_dependencies)
    THEN RAISE(ABORT,'invalid_draw_sequence_dependencies') END;
  SELECT CASE WHEN json_type(NEW.sequence_dependencies)<>'array'
    THEN RAISE(ABORT,'invalid_draw_sequence_dependencies') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.sequence_dependencies) j
    WHERE j.type<>'object'
      OR json_type(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId') NOT IN ('integer','null')
      OR json_type(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId') IS NULL
      OR json_type(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueNo') IS NOT 'integer'
      OR (json_type(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId')='integer' AND
        (typeof(json_extract(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId'))<>'integer'
          OR json_extract(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueId') NOT BETWEEN 1 AND 9007199254740991))
      OR json_extract(CASE WHEN j.type='object' THEN j.value ELSE '{}' END,'$.issueNo') NOT BETWEEN 1 AND 9999
  ) OR EXISTS (
    SELECT 1 FROM json_each(NEW.sequence_dependencies) j
    GROUP BY CASE WHEN json_type(j.value,'$.issueId')='null'
      THEN -json_extract(j.value,'$.issueNo') ELSE json_extract(j.value,'$.issueId') END HAVING count(*)>1
  ) THEN RAISE(ABORT,'invalid_draw_sequence_dependencies') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.sequence_dependencies) j
    LEFT JOIN issues i ON i.id=json_extract(j.value,'$.issueId')
    WHERE json_extract(j.value,'$.issueId') IS NOT NULL
      AND (i.id IS NULL OR i.issue_no<>json_extract(j.value,'$.issueNo'))
  ) THEN RAISE(ABORT,'draw_sequence_dependency_not_found') END;
END;
CREATE TRIGGER draw_sequence_index_insert AFTER INSERT ON draw_year_contexts
WHEN NEW.sequence_dependencies IS NOT NULL
BEGIN
  INSERT INTO draw_year_context_dependencies(record_id,issue_id,issue_no)
  SELECT NEW.record_id,json_extract(j.value,'$.issueId'),json_extract(j.value,'$.issueNo')
  FROM json_each(NEW.sequence_dependencies) j;
END;

CREATE TRIGGER draw_sequence_index_update AFTER UPDATE OF sequence_dependencies,record_id ON draw_year_contexts
BEGIN
  DELETE FROM draw_year_context_dependencies WHERE record_id=OLD.record_id;
  INSERT INTO draw_year_context_dependencies(record_id,issue_id,issue_no)
  SELECT NEW.record_id,json_extract(j.value,'$.issueId'),json_extract(j.value,'$.issueNo')
  FROM json_each(coalesce(NEW.sequence_dependencies,'[]')) j;
END;

CREATE TRIGGER draw_sequence_index_delete AFTER DELETE ON draw_year_contexts
BEGIN
  DELETE FROM draw_year_context_dependencies WHERE record_id=OLD.record_id;
END;

-- Replace the 0035 issue-number invalidations. Declared dependencies use
-- their indexes; legacy NULL contexts retain 0035 issue-number invalidation.
DROP TRIGGER draw_context_issue_insert;
DROP TRIGGER draw_context_issue_update;
DROP TRIGGER draw_context_issue_delete;

CREATE TRIGGER draw_sequence_issue_insert AFTER INSERT ON issues
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_id IN (NEW.id)
    UNION
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_no IN (NEW.issue_no)
  );
  DELETE FROM draw_year_contexts WHERE sequence_dependencies IS NULL AND record_id IN (
    SELECT id FROM article_organizer_records WHERE issue_no IN (NEW.issue_no)
  );
END;
CREATE TRIGGER draw_sequence_issue_update AFTER UPDATE ON issues
WHEN (OLD.id,OLD.lottery_id,OLD.issue_year,OLD.issue_no,OLD.draw_date,OLD.draw_time,OLD.numbers_json,
      OLD.source_id,OLD.source_ref,OLD.source_verified,OLD.status,OLD.created_at,OLD.updated_at) IS NOT
     (NEW.id,NEW.lottery_id,NEW.issue_year,NEW.issue_no,NEW.draw_date,NEW.draw_time,NEW.numbers_json,
      NEW.source_id,NEW.source_ref,NEW.source_verified,NEW.status,NEW.created_at,NEW.updated_at)
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_id IN (OLD.id,NEW.id)
    UNION
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_no IN (OLD.issue_no,NEW.issue_no)
  );
  DELETE FROM draw_year_contexts WHERE sequence_dependencies IS NULL AND record_id IN (
    SELECT id FROM article_organizer_records WHERE issue_no IN (OLD.issue_no,NEW.issue_no)
  );
END;
CREATE TRIGGER draw_sequence_issue_delete AFTER DELETE ON issues
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_id IN (OLD.id)
    UNION
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_no IN (OLD.issue_no)
  );
  DELETE FROM draw_year_contexts WHERE sequence_dependencies IS NULL AND record_id IN (
    SELECT id FROM article_organizer_records WHERE issue_no IN (OLD.issue_no)
  );
END;
CREATE TRIGGER draw_sequence_corroboration_insert AFTER INSERT ON draw_source_corroborations
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_id IN (NEW.issue_id)
    UNION
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_no IN (NEW.issue_no)
  );
END;
CREATE TRIGGER draw_sequence_corroboration_update AFTER UPDATE ON draw_source_corroborations
WHEN (OLD.issue_id,OLD.lottery_id,OLD.issue_year,OLD.issue_no,OLD.draw_date,OLD.numbers_json,
      OLD.evidence_url,OLD.evidence_kind,OLD.reviewed_at) IS NOT
     (NEW.issue_id,NEW.lottery_id,NEW.issue_year,NEW.issue_no,NEW.draw_date,NEW.numbers_json,
      NEW.evidence_url,NEW.evidence_kind,NEW.reviewed_at)
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_id IN (OLD.issue_id,NEW.issue_id)
    UNION
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_no IN (OLD.issue_no,NEW.issue_no)
  );
END;
CREATE TRIGGER draw_sequence_corroboration_delete AFTER DELETE ON draw_source_corroborations
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_id IN (OLD.issue_id)
    UNION
    SELECT record_id FROM draw_year_context_dependencies WHERE issue_no IN (OLD.issue_no)
  );
END;

-- The sequence proof also depends on the article title and collection time.
CREATE TRIGGER draw_sequence_article_context_update AFTER UPDATE ON articles
WHEN (OLD.title,OLD.body_text,OLD.collected_at,OLD.source_id,OLD.lottery_id,OLD.content_hash) IS NOT
     (NEW.title,NEW.body_text,NEW.collected_at,NEW.source_id,NEW.lottery_id,NEW.content_hash)
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (
    SELECT record_id FROM article_organizer_evidence_snapshots WHERE article_id IN (OLD.id,NEW.id)
    UNION SELECT id FROM article_organizer_records WHERE article_id IN (OLD.id,NEW.id)
  );
END;
CREATE TRIGGER draw_sequence_record_identity_update AFTER UPDATE ON article_organizer_records
WHEN (OLD.issue_key,OLD.issue_year,OLD.issue_epoch,OLD.article_id) IS NOT
     (NEW.issue_key,NEW.issue_year,NEW.issue_epoch,NEW.article_id)
 AND NOT (OLD.issue_epoch IS NEW.issue_epoch AND OLD.article_id IS NEW.article_id
   AND NEW.issue_year IS NOT NULL AND NEW.issue_key=printf('%d-%d',NEW.issue_year,NEW.issue_no)
   AND EXISTS (SELECT 1 FROM draw_year_contexts c WHERE c.record_id=NEW.id AND c.token='ready' AND c.issue_year=NEW.issue_year))
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id=NEW.id;
END;
