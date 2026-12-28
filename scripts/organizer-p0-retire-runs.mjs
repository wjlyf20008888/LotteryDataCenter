// Reviewed legacy runs from the Preview incident. Never executes a remote request.
export const staleRuns = [
  ['e56b5f03-055a-400a-b258-62cc24e8bc0d', '2026-12-22T08:08:10.220Z'],
  ['b2913250-1dfa-47f3-b186-d2cb47e141dd', '2026-12-22T08:30:01.076Z'],
];

export function retireStaleRunsStatement(at) {
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) throw new Error('Invalid retirement time');
  return {
    sql: `UPDATE article_organizer_runs SET status='failed',finished_at=?,error='legacy_run_retired_after_verified_expiry'
      WHERE status='running' AND mode='manual' AND current_issue=356 AND error IS NULL AND finished_at IS NULL
        AND julianday('now')-julianday(started_at)>1
        AND EXISTS (SELECT 1 FROM json_each(?) j WHERE run_id=json_extract(j.value,'$[0]') AND started_at=json_extract(j.value,'$[1]'))
        AND EXISTS (SELECT 1 FROM article_organizer_runs done WHERE done.status='completed' AND done.finished_at>article_organizer_runs.started_at)
        AND (SELECT COUNT(*) FROM article_organizer_runs old WHERE old.status='running'
          AND EXISTS (SELECT 1 FROM json_each(?) j WHERE old.run_id=json_extract(j.value,'$[0]') AND old.started_at=json_extract(j.value,'$[1]'))) = 2
        AND NOT EXISTS (SELECT 1 FROM article_organizer_runs other WHERE other.status='running'
          AND (other.error IS NOT NULL OR NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE other.run_id=json_extract(j.value,'$[0]') AND other.started_at=json_extract(j.value,'$[1]'))))`,
    params: [at, JSON.stringify(staleRuns), JSON.stringify(staleRuns), JSON.stringify(staleRuns)],
  };
}
