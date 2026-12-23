-- Rollback migration 0021: remove partition retry backoff timestamp and pipeline retry policy columns.

DROP INDEX IF EXISTS idx_run_partitions_leaseable;

CREATE INDEX idx_run_partitions_leaseable
    ON run_partitions (run_id, status, lease_expires_at, created_at)
    WHERE status IN ('pending', 'leased');

ALTER TABLE run_partitions
    DROP COLUMN IF EXISTS next_attempt_at;

ALTER TABLE pipelines
    DROP CONSTRAINT IF EXISTS chk_pipelines_retry_delay_bounds,
    DROP COLUMN IF EXISTS retry_backoff_multiplier,
    DROP COLUMN IF EXISTS retry_max_delay_secs,
    DROP COLUMN IF EXISTS retry_initial_delay_secs,
    DROP COLUMN IF EXISTS retry_max_attempts;
