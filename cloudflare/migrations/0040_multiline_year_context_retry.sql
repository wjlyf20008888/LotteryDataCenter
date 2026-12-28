-- Revisit only negative legacy contexts backed by a multi-line snapshot.
-- Original articles, snapshots, series and results are unchanged.
CREATE INDEX IF NOT EXISTS idx_draw_recheck_pending_reason_ready
ON draw_recheck_pending_records(reason,state,retry_at,record_id,lease_until);

WITH affected AS MATERIALIZED (
  SELECT c.record_id,r.issue_no FROM draw_year_contexts c
  JOIN article_organizer_records r ON r.id=c.record_id
  JOIN article_organizer_series s ON s.id=r.series_id
  JOIN sources src ON src.id=s.source_id
  WHERE c.token='ready' AND c.issue_year IS NULL AND c.sequence_dependencies IS NOT NULL AND r.mark='observed'
    AND s.recognition_status='recognized' AND src.lottery_id='new_macau_mark_six'
    AND EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e WHERE e.record_id=c.record_id
      AND e.source_id=s.source_id AND e.column_id=s.column_id AND e.issue_no=r.issue_no
      AND instr(e.body_fragment,char(10))>0)
    AND EXISTS (SELECT 1 FROM draw_results d WHERE d.lottery_id=src.lottery_id AND d.issue_no=r.issue_no)
)
INSERT INTO draw_recheck_pending_records(record_id,issue_no,queued_at,reason)
SELECT record_id,issue_no,strftime('%Y-%m-%dT%H:%M:%fZ','now'),'multiline_year_context_retry' FROM affected WHERE 1
ON CONFLICT(record_id) DO NOTHING;

-- An existing queue entry may have another reason or an active lease. Do not
-- replace it; identify invalidations from the evidence, independently of it.
WITH affected AS MATERIALIZED (
  SELECT c.record_id FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
  JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
  WHERE c.token='ready' AND c.issue_year IS NULL AND c.sequence_dependencies IS NOT NULL AND r.mark='observed'
    AND s.recognition_status='recognized' AND src.lottery_id='new_macau_mark_six'
    AND EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e WHERE e.record_id=c.record_id
      AND e.source_id=s.source_id AND e.column_id=s.column_id AND e.issue_no=r.issue_no AND instr(e.body_fragment,char(10))>0)
    AND EXISTS (SELECT 1 FROM draw_results d WHERE d.lottery_id=src.lottery_id AND d.issue_no=r.issue_no)
)
UPDATE article_organizer_year_evidence_cache SET valid=0,sequence_checked=0,revision=revision+1
WHERE valid=1 AND resolved_year IS NULL AND record_id IN (SELECT record_id FROM affected);

WITH affected AS MATERIALIZED (
  SELECT c.record_id FROM draw_year_contexts c JOIN article_organizer_records r ON r.id=c.record_id
  JOIN article_organizer_series s ON s.id=r.series_id JOIN sources src ON src.id=s.source_id
  WHERE c.token='ready' AND c.issue_year IS NULL AND c.sequence_dependencies IS NOT NULL AND r.mark='observed'
    AND s.recognition_status='recognized' AND src.lottery_id='new_macau_mark_six'
    AND EXISTS (SELECT 1 FROM article_organizer_evidence_snapshots e WHERE e.record_id=c.record_id
      AND e.source_id=s.source_id AND e.column_id=s.column_id AND e.issue_no=r.issue_no AND instr(e.body_fragment,char(10))>0)
    AND EXISTS (SELECT 1 FROM draw_results d WHERE d.lottery_id=src.lottery_id AND d.issue_no=r.issue_no)
)
UPDATE draw_year_contexts SET sequence_dependencies=NULL WHERE record_id IN (SELECT record_id FROM affected);
