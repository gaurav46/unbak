-- Reverse migration 0025: drop stage timeline columns from runs and run_partitions.

ALTER TABLE run_partitions
    DROP COLUMN IF EXISTS attempt_history,
    DROP COLUMN IF EXISTS wave_index;

ALTER TABLE runs
    DROP COLUMN IF EXISTS wave_order,
    DROP COLUMN IF EXISTS post_job_started_at,
    DROP COLUMN IF EXISTS commit_finished_at,
    DROP COLUMN IF EXISTS commit_started_at;
