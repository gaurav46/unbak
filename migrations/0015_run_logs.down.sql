-- 0015_run_logs.down.sql
-- Rollback bounded per-run structured execution logs schema.

DROP INDEX IF EXISTS idx_run_logs_run_level;
DROP INDEX IF EXISTS idx_run_logs_run_partition_attempt;
DROP TABLE IF EXISTS run_logs;
DROP TABLE IF EXISTS run_log_meta;
