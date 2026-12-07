-- Durable dispatch state machine and timestamped execution evidence.
ALTER TABLE collector_dispatches ADD COLUMN dispatch_state TEXT NOT NULL DEFAULT 'pending'
  CHECK (dispatch_state IN ('pending','dispatching','accepted','queued','starting','running','succeeded','partial','failed','timeout','disabled','cancelled'));
ALTER TABLE collector_dispatches ADD COLUMN dispatch_requested_at TEXT;
ALTER TABLE collector_dispatches ADD COLUMN dispatching_at TEXT;
ALTER TABLE collector_dispatches ADD COLUMN github_accepted_at TEXT;
ALTER TABLE collector_dispatches ADD COLUMN actions_queued_at TEXT;
ALTER TABLE collector_dispatches ADD COLUMN collector_claimed_at TEXT;
ALTER TABLE collector_dispatches ADD COLUMN collector_completed_at TEXT;
ALTER TABLE collector_dispatches ADD COLUMN github_run_url TEXT;
ALTER TABLE collector_dispatches ADD COLUMN github_status TEXT;
ALTER TABLE collector_dispatches ADD COLUMN github_conclusion TEXT;
ALTER TABLE collector_dispatches ADD COLUMN last_http_status INTEGER;
ALTER TABLE collector_dispatches ADD COLUMN last_error_code TEXT;

UPDATE collector_dispatches
SET dispatch_requested_at=COALESCE(dispatch_requested_at, created_at),
    github_accepted_at=CASE WHEN status='accepted' THEN COALESCE(github_accepted_at, accepted_at) ELSE github_accepted_at END,
    dispatch_state=CASE
      WHEN runner_status='timed_out' THEN 'timeout'
      WHEN runner_status='cancelled' THEN 'cancelled'
      WHEN runner_status='failed' OR status='failed' THEN 'failed'
      WHEN runner_status='completed' THEN 'succeeded'
      WHEN runner_status='partial' THEN 'partial'
      WHEN runner_status='started' THEN 'running'
      WHEN status='accepted' THEN 'accepted'
      WHEN status='requested' THEN 'dispatching'
      ELSE 'pending'
    END
WHERE dispatch_state='pending';
