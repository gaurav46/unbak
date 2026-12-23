-- Add per-pipeline partition retry policy settings and scheduled backoff timestamps on
-- run_partitions (defaults: 5 attempts, 10s initial delay, 2x multiplier, 300s cap).
-- Reversible via 0018_partition_retry_backoff.down.sql.

ALTER TABLE pipelines
    ADD COLUMN retry_max_attempts       INTEGER NOT NULL DEFAULT 5
        CHECK (retry_max_attempts BETWEEN 1 AND 20),
    ADD COLUMN retry_initial_delay_secs INTEGER NOT NULL DEFAULT 10
        CHECK (retry_initial_delay_secs BETWEEN 1 AND 3600),
    ADD COLUMN retry_max_delay_secs     INTEGER NOT NULL DEFAULT 300
        CHECK (retry_max_delay_secs BETWEEN 1 AND 86400),
    ADD COLUMN retry_backoff_multiplier DOUBLE PRECISION NOT NULL DEFAULT 2.0
        CHECK (retry_backoff_multiplier >= 1.0 AND retry_backoff_multiplier <= 10.0),
    ADD CONSTRAINT chk_pipelines_retry_delay_bounds CHECK (
        retry_max_delay_secs >= retry_initial_delay_secs
    );

ALTER TABLE run_partitions
    ADD COLUMN next_attempt_at TIMESTAMPTZ;

-- Recreate leaseable index so pending rows waiting for backoff (next_attempt_at > now())
-- can be filtered efficiently during FOR UPDATE SKIP LOCKED worker lease acquisition.
DROP INDEX IF EXISTS idx_run_partitions_leaseable;

CREATE INDEX idx_run_partitions_leaseable
    ON run_partitions (run_id, status, next_attempt_at, lease_expires_at, created_at)
    WHERE status IN ('pending', 'leased');
