-- Rollback migration 0019: Remove partition execution timing columns from run_partitions.

ALTER TABLE run_partitions
    DROP COLUMN IF EXISTS finished_at,
    DROP COLUMN IF EXISTS started_at;
