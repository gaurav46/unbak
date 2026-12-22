-- Rollback migration 0013: remove pipeline failure streak and threshold columns.

ALTER TABLE pipelines
    DROP CONSTRAINT IF EXISTS chk_pipelines_failure_thresholds,
    DROP COLUMN IF EXISTS failure_auto_disable_window_hours,
    DROP COLUMN IF EXISTS failure_auto_disable_count,
    DROP COLUMN IF EXISTS failure_warning_window_hours,
    DROP COLUMN IF EXISTS failure_warning_count,
    DROP COLUMN IF EXISTS auto_disable_reason,
    DROP COLUMN IF EXISTS auto_disabled_at,
    DROP COLUMN IF EXISTS failure_warning_sent_at,
    DROP COLUMN IF EXISTS first_failure_at,
    DROP COLUMN IF EXISTS consecutive_failures;
