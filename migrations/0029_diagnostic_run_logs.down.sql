-- 0029_diagnostic_run_logs.down.sql
-- Revert dual-tier diagnostic run log schema additions.

DROP INDEX IF EXISTS idx_run_diagnostic_logs_run_partition_attempt;
DROP INDEX IF EXISTS idx_run_diagnostic_logs_expires_at;
DROP TABLE IF EXISTS run_diagnostic_logs;

ALTER TABLE runs
    DROP COLUMN IF EXISTS diagnostic_reason,
    DROP COLUMN IF EXISTS diagnostic_expires_at,
    DROP COLUMN IF EXISTS diagnostic_logging;
