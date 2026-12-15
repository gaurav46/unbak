-- Rollback pipeline schedule execution state columns and partial index.

DROP INDEX IF EXISTS idx_pipelines_schedule_due;

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS last_scheduled_at,
    DROP COLUMN IF EXISTS next_run_at,
    DROP COLUMN IF EXISTS schedule_enabled;
