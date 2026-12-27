-- Migration 0027: Add per-pipeline concurrency caps, execution timeouts,
-- run failure_reason, and partition leased_at tracking.
-- Reversible via 0027_pipeline_execution_limits.down.sql.
--
-- Note for Postgres storage wiring: under READ COMMITTED, enforcing
-- pipelines.max_concurrent_partitions during partition leasing requires
-- serializing per capped pipeline_id in the lease transaction (e.g.
-- pg_advisory_xact_lock(hashtextextended(pipeline_id::text, 0)) or locking
-- the parent pipelines row FOR UPDATE) before counting active leases so
-- concurrent workers cannot both observe < max_concurrent_partitions.

ALTER TABLE pipelines
    ADD COLUMN max_concurrent_partitions INTEGER
        CHECK (max_concurrent_partitions IS NULL OR max_concurrent_partitions BETWEEN 1 AND 1000),
    ADD COLUMN run_timeout_secs INTEGER
        CHECK (run_timeout_secs IS NULL OR run_timeout_secs BETWEEN 60 AND 604800),
    ADD COLUMN partition_timeout_secs INTEGER
        CHECK (partition_timeout_secs IS NULL OR partition_timeout_secs BETWEEN 30 AND 86400),
    ADD CONSTRAINT chk_pipelines_timeout_bounds CHECK (
        partition_timeout_secs IS NULL
        OR run_timeout_secs IS NULL
        OR partition_timeout_secs <= run_timeout_secs
    );

ALTER TABLE runs
    ADD COLUMN failure_reason TEXT;

ALTER TABLE run_partitions
    ADD COLUMN leased_at TIMESTAMPTZ;
