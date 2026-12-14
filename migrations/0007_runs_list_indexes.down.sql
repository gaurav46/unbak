-- Revert runs listing indexes added in 0007_runs_list_indexes.up.sql.

DROP INDEX IF EXISTS idx_runs_status_started_at_id;
DROP INDEX IF EXISTS idx_runs_pipeline_started_at_id;
DROP INDEX IF EXISTS idx_runs_started_at_id;
