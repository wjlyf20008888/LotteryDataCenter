-- Reversible, evidence-checked organizer closure merges. Original rows remain intact.
CREATE TABLE article_organizer_closure_operations (
  operation_id TEXT PRIMARY KEY,
  plan_hash TEXT NOT NULL UNIQUE,
  target_id INTEGER NOT NULL,
  duplicate_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('preparing','active','stale','rolling_back','rolled_back')),
  backup_json TEXT NOT NULL CHECK(json_valid(backup_json)),
  post_json TEXT CHECK(post_json IS NULL OR json_valid(post_json)),
  created_at TEXT NOT NULL,
  rolled_back_at TEXT,
  CHECK(target_id<>duplicate_id),
  CHECK(length(CAST(backup_json AS BLOB))+coalesce(length(CAST(post_json AS BLOB)),0)<=1800000)
);
CREATE UNIQUE INDEX idx_organizer_closure_duplicate_open ON article_organizer_closure_operations(duplicate_id)
  WHERE state IN ('preparing','active','stale','rolling_back');
CREATE INDEX idx_organizer_closure_target_state ON article_organizer_closure_operations(target_id,state);
CREATE INDEX idx_organizer_closure_duplicate_state ON article_organizer_closure_operations(duplicate_id,state);
CREATE INDEX idx_organizer_closure_identity ON article_organizer_series(source_id,column_id,normalized_title,direction,id);
CREATE VIEW article_organizer_closure_hidden_series AS
  SELECT o.duplicate_id,o.target_id,o.operation_id,o.state
  FROM article_organizer_closure_operations o
  JOIN article_organizer_series t ON t.id=o.target_id
  JOIN article_organizer_series d ON d.id=o.duplicate_id
    AND d.source_id=t.source_id AND d.column_id=t.column_id
    AND d.normalized_title=t.normalized_title AND d.direction=t.direction
  WHERE o.state IN ('active','stale');

-- Any later edit invalidates automatic rollback. The retirement mapping remains
-- visible until rollback, or until the two series no longer share their scope.
CREATE TRIGGER trg_closure_series_insert AFTER INSERT ON article_organizer_series
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=NEW.id OR duplicate_id=NEW.id);
END;
CREATE TRIGGER trg_closure_series_update AFTER UPDATE ON article_organizer_series
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=OLD.id OR duplicate_id=OLD.id OR target_id=NEW.id OR duplicate_id=NEW.id);
END;
CREATE TRIGGER trg_closure_series_delete AFTER DELETE ON article_organizer_series
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=OLD.id OR duplicate_id=OLD.id);
END;
CREATE TRIGGER trg_closure_records_insert AFTER INSERT ON article_organizer_records
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=NEW.series_id OR duplicate_id=NEW.series_id);
END;
CREATE TRIGGER trg_closure_records_update AFTER UPDATE ON article_organizer_records
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=OLD.series_id OR duplicate_id=OLD.series_id OR target_id=NEW.series_id OR duplicate_id=NEW.series_id);
END;
CREATE TRIGGER trg_closure_records_delete AFTER DELETE ON article_organizer_records
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=OLD.series_id OR duplicate_id=OLD.series_id);
END;
CREATE TRIGGER trg_closure_frequency_insert AFTER INSERT ON article_organizer_frequency
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=NEW.series_id OR duplicate_id=NEW.series_id);
END;
CREATE TRIGGER trg_closure_frequency_update AFTER UPDATE ON article_organizer_frequency
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=OLD.series_id OR duplicate_id=OLD.series_id OR target_id=NEW.series_id OR duplicate_id=NEW.series_id);
END;
CREATE TRIGGER trg_closure_frequency_delete AFTER DELETE ON article_organizer_frequency
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=OLD.series_id OR duplicate_id=OLD.series_id);
END;
CREATE TRIGGER trg_closure_evidence_insert AFTER INSERT ON article_organizer_evidence
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id));
END;
CREATE TRIGGER trg_closure_evidence_update AFTER UPDATE ON article_organizer_evidence
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR target_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id));
END;
CREATE TRIGGER trg_closure_evidence_delete AFTER DELETE ON article_organizer_evidence
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id));
END;
CREATE TRIGGER trg_closure_evidence_snapshots_insert AFTER INSERT ON article_organizer_evidence_snapshots
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id));
END;
CREATE TRIGGER trg_closure_evidence_snapshots_update AFTER UPDATE ON article_organizer_evidence_snapshots
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR target_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id));
END;
CREATE TRIGGER trg_closure_evidence_snapshots_delete AFTER DELETE ON article_organizer_evidence_snapshots
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id));
END;
CREATE TRIGGER trg_closure_draw_checks_insert AFTER INSERT ON article_organizer_draw_checks
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id));
END;
CREATE TRIGGER trg_closure_draw_checks_update AFTER UPDATE ON article_organizer_draw_checks
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR target_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=NEW.record_id));
END;
CREATE TRIGGER trg_closure_draw_checks_delete AFTER DELETE ON article_organizer_draw_checks
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND (target_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id) OR duplicate_id=(SELECT series_id FROM article_organizer_records WHERE id=OLD.record_id));
END;
CREATE TRIGGER trg_closure_tombstone_insert AFTER INSERT ON article_organizer_tombstones
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND EXISTS (
    SELECT 1 FROM article_organizer_series s WHERE (s.id=target_id OR s.id=duplicate_id) AND ((s.source_id=NEW.source_id AND s.column_id=NEW.column_id AND s.series_key=NEW.series_key))
  );
END;
CREATE TRIGGER trg_closure_tombstone_update AFTER UPDATE ON article_organizer_tombstones
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND EXISTS (
    SELECT 1 FROM article_organizer_series s WHERE (s.id=target_id OR s.id=duplicate_id) AND ((s.source_id=OLD.source_id AND s.column_id=OLD.column_id AND s.series_key=OLD.series_key) OR (s.source_id=NEW.source_id AND s.column_id=NEW.column_id AND s.series_key=NEW.series_key))
  );
END;
CREATE TRIGGER trg_closure_tombstone_delete AFTER DELETE ON article_organizer_tombstones
BEGIN
  UPDATE article_organizer_closure_operations SET state='stale' WHERE state='active' AND EXISTS (
    SELECT 1 FROM article_organizer_series s WHERE (s.id=target_id OR s.id=duplicate_id) AND ((s.source_id=OLD.source_id AND s.column_id=OLD.column_id AND s.series_key=OLD.series_key))
  );
END;
