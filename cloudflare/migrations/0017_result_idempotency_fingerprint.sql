-- Batch2-F3.1: distinguish a legal Result replay from a conflicting payload
-- that reuses the same task/run idempotency key. Historical migrations remain
-- immutable; this is a new nullable column for legacy Run compatibility.
ALTER TABLE collector_runs ADD COLUMN result_fingerprint TEXT;

CREATE INDEX idx_collector_runs_result_fingerprint
  ON collector_runs(run_id, result_fingerprint);
