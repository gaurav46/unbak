-- Reverse 0018_pipeline_post_job_scripts.up.sql.

DROP INDEX IF EXISTS idx_run_post_job_executions_run_ordinal;
DROP TABLE IF EXISTS run_post_job_executions;

UPDATE runs SET status = 'committing' WHERE status = 'post_job';

ALTER TABLE runs
    DROP COLUMN IF EXISTS data_committed,
    DROP CONSTRAINT IF EXISTS runs_status_check,
    ADD CONSTRAINT runs_status_check CHECK (
        status IN ('planned', 'running', 'committing', 'committed', 'failed', 'aborted')
    );

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS post_job_scripts;
