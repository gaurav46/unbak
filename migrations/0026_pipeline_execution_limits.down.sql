-- Rollback migration 0026: remove per-pipeline concurrency caps, execution timeouts,
-- run failure_reason, and partition leased_at columns.

ALTER TABLE run_partitions
    DROP COLUMN IF EXISTS leased_at;

ALTER TABLE runs
    DROP COLUMN IF EXISTS failure_reason;

ALTER TABLE pipelines
    DROP CONSTRAINT IF EXISTS chk_pipelines_timeout_bounds,
    DROP COLUMN IF EXISTS partition_timeout_secs,
    DROP COLUMN IF EXISTS run_timeout_secs,
    DROP COLUMN IF EXISTS max_concurrent_partitions;
