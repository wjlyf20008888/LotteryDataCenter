-- Invalidate durable draw checkpoints when their inputs change.
-- Existing organizer invalidations remain compatible. No historical data is rewritten.

DROP VIEW article_organizer_draw_check_current;
CREATE VIEW article_organizer_draw_check_current AS
SELECT c.* FROM article_organizer_draw_checks c
JOIN article_organizer_records r ON r.id=c.record_id AND r.issue_no=c.issue_no
JOIN article_organizer_series s ON s.id=r.series_id
JOIN sources src ON src.id=s.source_id
LEFT JOIN articles a ON a.id=r.article_id AND a.source_id=s.source_id
JOIN draw_results d ON d.lottery_id=c.lottery_id AND d.issue_year=c.issue_year AND d.issue_no=c.issue_no
WHERE ((d.source_verified=1 AND c.source_unverified=0) OR (d.source_verified=0 AND c.source_unverified=1) OR
  (d.source_verified IS NULL AND c.source_unverified=1 AND (SELECT count(DISTINCT evidence_url)
    FROM draw_source_corroborations p WHERE p.issue_id=d.id AND p.lottery_id=d.lottery_id
      AND p.issue_year=d.issue_year AND p.issue_no=d.issue_no AND p.draw_date=d.draw_date
      AND p.numbers_json=CASE WHEN json_valid(d.numbers_json) THEN json(d.numbers_json) ELSE '' END
      AND p.evidence_kind='public_corroboration')>=2))
  AND r.mark='observed' AND s.recognition_status='recognized'
  AND r.verification_status IN ('unverified','verified_hit','verified_miss')
  AND COALESCE(a.lottery_id,src.lottery_id)=c.lottery_id
  AND r.updated_at=c.record_updated_at AND s.updated_at=c.series_updated_at AND d.updated_at=c.draw_updated_at
  AND r.article_id IS c.article_id AND a.id IS c.article_id AND a.collected_at IS c.article_collected_at
  AND a.updated_at IS c.article_updated_at AND a.content_hash IS c.article_content_hash
  AND COALESCE(r.issue_year,(
    SELECT CASE WHEN count(DISTINCT e.issue_year)=1
      AND count(CASE WHEN e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction THEN 1 END)>0
      THEN min(e.issue_year) END
    FROM article_organizer_evidence_snapshots e
    WHERE e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
      AND (e.issue_key=r.issue_key OR (r.issue_year IS NOT NULL AND r.issue_key=printf('%d-%d',r.issue_year,r.issue_no) AND (e.issue_key=CAST(r.issue_no AS TEXT) OR (r.issue_epoch IS NOT NULL AND e.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no))))) AND e.issue_no=r.issue_no AND e.issue_year BETWEEN 2000 AND 2100
  ))=c.issue_year
  -- A conflicting explicit year or dated draw line invalidates a cached check.
  AND NOT EXISTS (
    SELECT 1 FROM article_organizer_evidence_snapshots e
    WHERE e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id AND e.issue_no=r.issue_no
      AND (e.issue_year IS NOT NULL AND e.issue_year<>c.issue_year OR
        (substr(trim(e.raw_title),1,4) GLOB '[0-9][0-9][0-9][0-9]' AND substr(trim(e.raw_title),5,1)='年'
          AND CAST(substr(trim(e.raw_title),1,4) AS INTEGER)<>c.issue_year) OR
        (substr(trim(e.body_fragment),1,4) GLOB '[0-9][0-9][0-9][0-9]' AND substr(trim(e.body_fragment),5,1)='年'
          AND CAST(substr(trim(e.body_fragment),1,4) AS INTEGER)<>c.issue_year) OR
        (instr(char(10)||replace(e.body_fragment,char(13),'')||char(10),char(10)||r.issue_no||'期开奖时间')>0
          AND instr(char(10)||replace(e.body_fragment,char(13),'')||char(10),char(10)||r.issue_no||'期开奖时间'||
            c.issue_year||'年'||CAST(substr(d.draw_date,6,2) AS INTEGER)||'月'||CAST(substr(d.draw_date,9,2) AS INTEGER))=0))
  )
  -- A newly recovered pre-draw snapshot supersedes the supplemental result.
  AND (c.collection_timing='pre_draw' OR NOT EXISTS (
    SELECT 1 FROM article_organizer_evidence_snapshots e
    WHERE e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
      AND (e.issue_key=r.issue_key OR (r.issue_year IS NOT NULL AND r.issue_key=printf('%d-%d',r.issue_year,r.issue_no) AND (e.issue_key=CAST(r.issue_no AS TEXT) OR (r.issue_epoch IS NOT NULL AND e.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no))))) AND e.issue_no=r.issue_no
      AND (e.issue_year IS NULL OR e.issue_year=c.issue_year)
      AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction
      AND substr(e.captured_at,11,1)='T'
      AND (substr(e.captured_at,-1)='Z' OR (substr(e.captured_at,-6,1) IN ('+','-') AND substr(e.captured_at,-3,1)=':'))
      AND julianday(e.captured_at)<(CASE WHEN d.source_verified=1
    AND (d.source_ref='https://macaumarksix.com/api/macaujc2.com' OR
      d.source_ref='https://history.macaumarksix.com/history/macaujc2/y/' || d.issue_year)
    AND substr(d.draw_time,11,1)='T'
    AND (substr(d.draw_time,-1)='Z' OR (substr(d.draw_time,-6,1) IN ('+','-') AND substr(d.draw_time,-3,1)=':'))
    AND CAST(substr(d.draw_time,12,2) AS INTEGER) BETWEEN 0 AND 23
    AND CAST(substr(d.draw_time,15,2) AS INTEGER) BETWEEN 0 AND 59
    AND CAST(substr(d.draw_time,18,2) AS INTEGER) BETWEEN 0 AND 59
    AND date(d.draw_time,'+8 hours')=d.draw_date AND julianday(d.draw_time) IS NOT NULL
    THEN julianday(d.draw_time) ELSE julianday(d.draw_date || 'T00:00:00+08:00') END)
  ))
  AND (c.collection_timing<>'pre_draw' OR EXISTS (
    SELECT 1 FROM article_organizer_evidence_snapshots e
    WHERE e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
      AND (e.issue_key=r.issue_key OR (r.issue_year IS NOT NULL AND r.issue_key=printf('%d-%d',r.issue_year,r.issue_no) AND (e.issue_key=CAST(r.issue_no AS TEXT) OR (r.issue_epoch IS NOT NULL AND e.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no))))) AND e.issue_no=r.issue_no AND (e.issue_year IS NULL OR e.issue_year=c.issue_year)
      AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction
      AND substr(e.captured_at,11,1)='T'
      AND (substr(e.captured_at,-1)='Z' OR (substr(e.captured_at,-6,1) IN ('+','-') AND substr(e.captured_at,-3,1)=':'))
      AND julianday(e.captured_at)<(CASE WHEN d.source_verified=1
    AND (d.source_ref='https://macaumarksix.com/api/macaujc2.com' OR
      d.source_ref='https://history.macaumarksix.com/history/macaujc2/y/' || d.issue_year)
    AND substr(d.draw_time,11,1)='T'
    AND (substr(d.draw_time,-1)='Z' OR (substr(d.draw_time,-6,1) IN ('+','-') AND substr(d.draw_time,-3,1)=':'))
    AND CAST(substr(d.draw_time,12,2) AS INTEGER) BETWEEN 0 AND 23
    AND CAST(substr(d.draw_time,15,2) AS INTEGER) BETWEEN 0 AND 59
    AND CAST(substr(d.draw_time,18,2) AS INTEGER) BETWEEN 0 AND 59
    AND date(d.draw_time,'+8 hours')=d.draw_date AND julianday(d.draw_time) IS NOT NULL
    THEN julianday(d.draw_time) ELSE julianday(d.draw_date || 'T00:00:00+08:00') END)
  ) OR (
    a.id IS NOT NULL AND substr(a.collected_at,11,1)='T' AND substr(a.updated_at,11,1)='T'
    AND (substr(a.collected_at,-1)='Z' OR (substr(a.collected_at,-6,1) IN ('+','-') AND substr(a.collected_at,-3,1)=':'))
    AND (substr(a.updated_at,-1)='Z' OR (substr(a.updated_at,-6,1) IN ('+','-') AND substr(a.updated_at,-3,1)=':'))
    AND julianday(a.collected_at)<(CASE WHEN d.source_verified=1
    AND (d.source_ref='https://macaumarksix.com/api/macaujc2.com' OR
      d.source_ref='https://history.macaumarksix.com/history/macaujc2/y/' || d.issue_year)
    AND substr(d.draw_time,11,1)='T'
    AND (substr(d.draw_time,-1)='Z' OR (substr(d.draw_time,-6,1) IN ('+','-') AND substr(d.draw_time,-3,1)=':'))
    AND CAST(substr(d.draw_time,12,2) AS INTEGER) BETWEEN 0 AND 23
    AND CAST(substr(d.draw_time,15,2) AS INTEGER) BETWEEN 0 AND 59
    AND CAST(substr(d.draw_time,18,2) AS INTEGER) BETWEEN 0 AND 59
    AND date(d.draw_time,'+8 hours')=d.draw_date AND julianday(d.draw_time) IS NOT NULL
    THEN julianday(d.draw_time) ELSE julianday(d.draw_date || 'T00:00:00+08:00') END)
    AND julianday(a.updated_at)<(CASE WHEN d.source_verified=1
    AND (d.source_ref='https://macaumarksix.com/api/macaujc2.com' OR
      d.source_ref='https://history.macaumarksix.com/history/macaujc2/y/' || d.issue_year)
    AND substr(d.draw_time,11,1)='T'
    AND (substr(d.draw_time,-1)='Z' OR (substr(d.draw_time,-6,1) IN ('+','-') AND substr(d.draw_time,-3,1)=':'))
    AND CAST(substr(d.draw_time,12,2) AS INTEGER) BETWEEN 0 AND 23
    AND CAST(substr(d.draw_time,15,2) AS INTEGER) BETWEEN 0 AND 59
    AND CAST(substr(d.draw_time,18,2) AS INTEGER) BETWEEN 0 AND 59
    AND date(d.draw_time,'+8 hours')=d.draw_date AND julianday(d.draw_time) IS NOT NULL
    THEN julianday(d.draw_time) ELSE julianday(d.draw_date || 'T00:00:00+08:00') END)
  ));


CREATE INDEX IF NOT EXISTS idx_organizer_records_article ON article_organizer_records(article_id);

CREATE TRIGGER IF NOT EXISTS draw_cache_record_insert AFTER INSERT ON article_organizer_records
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (d.issue_no=NEW.issue_no AND (NEW.issue_year IS NULL OR d.issue_year=NEW.issue_year))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_record_delete BEFORE DELETE ON article_organizer_records
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (d.issue_no=OLD.issue_no AND (OLD.issue_year IS NULL OR d.issue_year=OLD.issue_year))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_record_update AFTER UPDATE ON article_organizer_records
WHEN (OLD.series_id,OLD.issue_key,OLD.issue_no,OLD.issue_year,OLD.issue_epoch,OLD.article_id,OLD.mark,OLD.numbers_json,OLD.pick_text,OLD.source_label,OLD.evidence_json,OLD.missing_kind)
  IS NOT (NEW.series_id,NEW.issue_key,NEW.issue_no,NEW.issue_year,NEW.issue_epoch,NEW.article_id,NEW.mark,NEW.numbers_json,NEW.pick_text,NEW.source_label,NEW.evidence_json,NEW.missing_kind)
  OR (OLD.updated_at IS NOT NEW.updated_at AND OLD.verification_status IS NEW.verification_status AND OLD.verified_hit_count IS NEW.verified_hit_count)
  OR (OLD.verification_status IS NOT NEW.verification_status AND NEW.verification_status NOT IN ('verified_hit','verified_miss'))
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND ((d.issue_no=OLD.issue_no AND (OLD.issue_year IS NULL OR d.issue_year=OLD.issue_year)) OR (d.issue_no=NEW.issue_no AND (NEW.issue_year IS NULL OR d.issue_year=NEW.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_series_update AFTER UPDATE ON article_organizer_series
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id IN (SELECT id FROM article_organizer_records WHERE series_id=NEW.id) AND r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_series_delete BEFORE DELETE ON article_organizer_series
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id IN (SELECT id FROM article_organizer_records WHERE series_id=OLD.id) AND r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_snapshot_insert AFTER INSERT ON article_organizer_evidence_snapshots
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id IN (NEW.record_id) AND r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_snapshot_update AFTER UPDATE ON article_organizer_evidence_snapshots
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id IN (OLD.record_id,NEW.record_id) AND r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_snapshot_delete AFTER DELETE ON article_organizer_evidence_snapshots
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id IN (OLD.record_id) AND r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_update AFTER UPDATE ON articles
WHEN OLD.body_text IS NOT NEW.body_text OR OLD.collected_at IS NOT NEW.collected_at OR OLD.updated_at IS NOT NEW.updated_at OR OLD.content_hash IS NOT NEW.content_hash OR OLD.source_id IS NOT NEW.source_id OR OLD.lottery_id IS NOT NEW.lottery_id
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id IN (SELECT id FROM article_organizer_records WHERE article_id IN (OLD.id,NEW.id) UNION SELECT record_id FROM article_organizer_evidence_snapshots WHERE article_id IN (OLD.id,NEW.id)) AND r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_delete AFTER DELETE ON articles
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id IN (SELECT id FROM article_organizer_records WHERE article_id IN (OLD.id) UNION SELECT record_id FROM article_organizer_evidence_snapshots WHERE article_id IN (OLD.id)) AND r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_source_update AFTER UPDATE ON sources
WHEN OLD.lottery_id IS NOT NEW.lottery_id
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (
    SELECT d.id FROM issues d WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_records r WHERE r.id IN (SELECT r.id FROM article_organizer_records r JOIN article_organizer_series s ON s.id=r.series_id WHERE s.source_id=NEW.id) AND r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)))
  );
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rules_insert AFTER INSERT ON article_organizer_rules
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d JOIN article_organizer_records r
    ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year) WHERE d.lottery_id='new_macau_mark_six');
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rules_update AFTER UPDATE ON article_organizer_rules
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d JOIN article_organizer_records r
    ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year) WHERE d.lottery_id='new_macau_mark_six');
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rules_delete AFTER DELETE ON article_organizer_rules
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d JOIN article_organizer_records r
    ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year) WHERE d.lottery_id='new_macau_mark_six');
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rule_catalog_insert AFTER INSERT ON article_organizer_rule_catalog
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d
    JOIN article_organizer_records r ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)
    JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
    WHERE d.lottery_id='new_macau_mark_six' AND ((NEW.category_key='其他' OR NEW.category_key=s.gameplay OR NEW.category_key=s.sub_play)));
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rule_catalog_update AFTER UPDATE ON article_organizer_rule_catalog
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d
    JOIN article_organizer_records r ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)
    JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
    WHERE d.lottery_id='new_macau_mark_six' AND ((OLD.category_key='其他' OR OLD.category_key=s.gameplay OR OLD.category_key=s.sub_play) OR (NEW.category_key='其他' OR NEW.category_key=s.gameplay OR NEW.category_key=s.sub_play)));
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rule_catalog_delete AFTER DELETE ON article_organizer_rule_catalog
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d
    JOIN article_organizer_records r ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)
    JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
    WHERE d.lottery_id='new_macau_mark_six' AND ((OLD.category_key='其他' OR OLD.category_key=s.gameplay OR OLD.category_key=s.sub_play)));
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rule_values_insert AFTER INSERT ON article_organizer_rule_values
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d
    JOIN article_organizer_records r ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)
    JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
    WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_rule_catalog c WHERE c.id=NEW.rule_id
      AND (c.category_key='其他' OR c.category_key=s.gameplay OR c.category_key=s.sub_play)
      AND (NEW.source_key IS NULL OR NEW.source_key=src.source_key)
      AND (NEW.effective_year IS NULL OR NEW.effective_year=d.issue_year)
      AND (NEW.effective_issue_from IS NULL OR d.issue_no>=NEW.effective_issue_from)
      AND (NEW.effective_issue_to IS NULL OR d.issue_no<=NEW.effective_issue_to)
      AND (NEW.effective_date_from IS NULL OR d.draw_date IS NULL OR d.draw_date>=NEW.effective_date_from)
      AND (NEW.effective_date_to IS NULL OR d.draw_date IS NULL OR d.draw_date<=NEW.effective_date_to))));
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rule_values_update AFTER UPDATE ON article_organizer_rule_values
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d
    JOIN article_organizer_records r ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)
    JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
    WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_rule_catalog c WHERE c.id=OLD.rule_id
      AND (c.category_key='其他' OR c.category_key=s.gameplay OR c.category_key=s.sub_play)
      AND (OLD.source_key IS NULL OR OLD.source_key=src.source_key)
      AND (OLD.effective_year IS NULL OR OLD.effective_year=d.issue_year)
      AND (OLD.effective_issue_from IS NULL OR d.issue_no>=OLD.effective_issue_from)
      AND (OLD.effective_issue_to IS NULL OR d.issue_no<=OLD.effective_issue_to)
      AND (OLD.effective_date_from IS NULL OR d.draw_date IS NULL OR d.draw_date>=OLD.effective_date_from)
      AND (OLD.effective_date_to IS NULL OR d.draw_date IS NULL OR d.draw_date<=OLD.effective_date_to)) OR EXISTS (SELECT 1 FROM article_organizer_rule_catalog c WHERE c.id=NEW.rule_id
      AND (c.category_key='其他' OR c.category_key=s.gameplay OR c.category_key=s.sub_play)
      AND (NEW.source_key IS NULL OR NEW.source_key=src.source_key)
      AND (NEW.effective_year IS NULL OR NEW.effective_year=d.issue_year)
      AND (NEW.effective_issue_from IS NULL OR d.issue_no>=NEW.effective_issue_from)
      AND (NEW.effective_issue_to IS NULL OR d.issue_no<=NEW.effective_issue_to)
      AND (NEW.effective_date_from IS NULL OR d.draw_date IS NULL OR d.draw_date>=NEW.effective_date_from)
      AND (NEW.effective_date_to IS NULL OR d.draw_date IS NULL OR d.draw_date<=NEW.effective_date_to))));
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_article_organizer_rule_values_delete AFTER DELETE ON article_organizer_rule_values
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16)))
  WHERE issue_id IN (SELECT d.id FROM issues d
    JOIN article_organizer_records r ON r.issue_no=d.issue_no AND (r.issue_year IS NULL OR r.issue_year=d.issue_year)
    JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
    WHERE d.lottery_id='new_macau_mark_six' AND (EXISTS (SELECT 1 FROM article_organizer_rule_catalog c WHERE c.id=OLD.rule_id
      AND (c.category_key='其他' OR c.category_key=s.gameplay OR c.category_key=s.sub_play)
      AND (OLD.source_key IS NULL OR OLD.source_key=src.source_key)
      AND (OLD.effective_year IS NULL OR OLD.effective_year=d.issue_year)
      AND (OLD.effective_issue_from IS NULL OR d.issue_no>=OLD.effective_issue_from)
      AND (OLD.effective_issue_to IS NULL OR d.issue_no<=OLD.effective_issue_to)
      AND (OLD.effective_date_from IS NULL OR d.draw_date IS NULL OR d.draw_date>=OLD.effective_date_from)
      AND (OLD.effective_date_to IS NULL OR d.draw_date IS NULL OR d.draw_date<=OLD.effective_date_to))));
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_issue_update AFTER UPDATE ON issues
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id=OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_issue_delete AFTER DELETE ON issues
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id=OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_corroboration_insert AFTER INSERT ON draw_source_corroborations
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (NEW.issue_id);
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_corroboration_update AFTER UPDATE ON draw_source_corroborations
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (OLD.issue_id,NEW.issue_id);
END;

CREATE TRIGGER IF NOT EXISTS draw_cache_corroboration_delete AFTER DELETE ON draw_source_corroborations
BEGIN
  UPDATE draw_recheck_checkpoints SET draw_updated_at='inputs_invalidated', checked_at='inputs:' || lower(hex(randomblob(16))) WHERE issue_id IN (OLD.issue_id);
END;

-- Source-context cache. A checking token fences publication against concurrent input changes.
CREATE TABLE draw_year_contexts (
  record_id INTEGER PRIMARY KEY REFERENCES article_organizer_records(id) ON DELETE CASCADE,
  issue_year INTEGER,
  snapshot_ids TEXT NOT NULL CHECK(json_valid(snapshot_ids)),
  token TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS draw_context_snapshot_insert AFTER INSERT ON article_organizer_evidence_snapshots
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (NEW.record_id);
END;

CREATE TRIGGER IF NOT EXISTS draw_context_snapshot_update AFTER UPDATE ON article_organizer_evidence_snapshots
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (OLD.record_id,NEW.record_id);
END;

CREATE TRIGGER IF NOT EXISTS draw_context_snapshot_delete AFTER DELETE ON article_organizer_evidence_snapshots
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (OLD.record_id);
END;

CREATE TRIGGER IF NOT EXISTS draw_context_record_update AFTER UPDATE ON article_organizer_records
WHEN OLD.series_id IS NOT NEW.series_id OR OLD.issue_no IS NOT NEW.issue_no OR OLD.mark IS NOT NEW.mark OR OLD.numbers_json IS NOT NEW.numbers_json OR OLD.pick_text IS NOT NEW.pick_text
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id=NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS draw_context_series_update AFTER UPDATE ON article_organizer_series
WHEN OLD.source_id IS NOT NEW.source_id OR OLD.column_id IS NOT NEW.column_id OR OLD.direction IS NOT NEW.direction
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (SELECT id FROM article_organizer_records WHERE series_id=NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS draw_context_article_update AFTER UPDATE ON articles
WHEN OLD.body_text IS NOT NEW.body_text OR OLD.source_id IS NOT NEW.source_id
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (SELECT record_id FROM article_organizer_evidence_snapshots WHERE article_id IN (OLD.id,NEW.id));
END;

CREATE TRIGGER IF NOT EXISTS draw_context_article_delete AFTER DELETE ON articles
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (SELECT record_id FROM article_organizer_evidence_snapshots WHERE article_id IN (OLD.id));
END;

CREATE TRIGGER IF NOT EXISTS draw_context_issue_insert AFTER INSERT ON issues
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (SELECT id FROM article_organizer_records WHERE issue_no IN (NEW.issue_no));
END;

CREATE TRIGGER IF NOT EXISTS draw_context_issue_update AFTER UPDATE ON issues
WHEN OLD.lottery_id IS NOT NEW.lottery_id OR OLD.issue_no IS NOT NEW.issue_no OR OLD.issue_year IS NOT NEW.issue_year OR OLD.draw_date IS NOT NEW.draw_date
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (SELECT id FROM article_organizer_records WHERE issue_no IN (OLD.issue_no,NEW.issue_no));
END;

CREATE TRIGGER IF NOT EXISTS draw_context_issue_delete AFTER DELETE ON issues
BEGIN
  DELETE FROM draw_year_contexts WHERE record_id IN (SELECT id FROM article_organizer_records WHERE issue_no IN (OLD.issue_no));
END;
