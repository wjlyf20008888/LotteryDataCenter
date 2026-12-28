-- Public cross-checks are evidence of agreement, not an official source certification.
-- Store the exact draw identity and ordered numbers so changed draws invalidate a check.
CREATE TABLE draw_source_corroborations (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  lottery_id TEXT NOT NULL,
  issue_year INTEGER NOT NULL CHECK(issue_year BETWEEN 2000 AND 2100),
  issue_no INTEGER NOT NULL CHECK(issue_no BETWEEN 1 AND 9999),
  draw_date TEXT NOT NULL,
  numbers_json TEXT NOT NULL CHECK(json_valid(numbers_json) AND json_array_length(numbers_json)=7),
  evidence_url TEXT NOT NULL,
  evidence_kind TEXT NOT NULL CHECK(evidence_kind='public_corroboration'),
  reviewed_at TEXT NOT NULL,
  PRIMARY KEY(issue_id,evidence_url)
);
CREATE INDEX idx_draw_corroborations_identity
  ON draw_source_corroborations(lottery_id,issue_year,issue_no,issue_id);

-- A checkpoint is written only after a successful targeted recheck. A changed
-- draw or changed corroboration invalidates it, and failed runs remain retryable.
CREATE TABLE draw_recheck_checkpoints (
  issue_id INTEGER PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
  draw_updated_at TEXT NOT NULL,
  corroboration_count INTEGER NOT NULL,
  corroboration_updated_at TEXT,
  checked_at TEXT NOT NULL
);

-- Recreate organizer check visibility with support for preserved legacy snapshot keys.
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
      AND julianday(e.captured_at)<julianday(d.draw_date || 'T00:00:00+08:00')
  ))
  AND (c.collection_timing<>'pre_draw' OR EXISTS (
    SELECT 1 FROM article_organizer_evidence_snapshots e
    WHERE e.record_id=r.id AND e.source_id=s.source_id AND e.column_id=s.column_id
      AND (e.issue_key=r.issue_key OR (r.issue_year IS NOT NULL AND r.issue_key=printf('%d-%d',r.issue_year,r.issue_no) AND (e.issue_key=CAST(r.issue_no AS TEXT) OR (r.issue_epoch IS NOT NULL AND e.issue_key=printf('epoch-%d-%d',r.issue_epoch,r.issue_no))))) AND e.issue_no=r.issue_no AND (e.issue_year IS NULL OR e.issue_year=c.issue_year)
      AND e.pick_text=r.pick_text AND e.numbers_json=r.numbers_json AND e.direction=s.direction
      AND substr(e.captured_at,11,1)='T'
      AND (substr(e.captured_at,-1)='Z' OR (substr(e.captured_at,-6,1) IN ('+','-') AND substr(e.captured_at,-3,1)=':'))
      AND julianday(e.captured_at)<julianday(d.draw_date || 'T00:00:00+08:00')
  ) OR (
    a.id IS NOT NULL AND substr(a.collected_at,11,1)='T' AND substr(a.updated_at,11,1)='T'
    AND (substr(a.collected_at,-1)='Z' OR (substr(a.collected_at,-6,1) IN ('+','-') AND substr(a.collected_at,-3,1)=':'))
    AND (substr(a.updated_at,-1)='Z' OR (substr(a.updated_at,-6,1) IN ('+','-') AND substr(a.updated_at,-3,1)=':'))
    AND julianday(a.collected_at)<julianday(d.draw_date || 'T00:00:00+08:00')
    AND julianday(a.updated_at)<julianday(d.draw_date || 'T00:00:00+08:00')
  ));
