-- Add governed post-commit SQL script configuration to pipelines, post_job run status,
-- data_committed provenance flag, and per-script execution history table.
-- Reversible via 0020_pipeline_post_job_scripts.down.sql.

ALTER TABLE pipelines
    ADD COLUMN IF NOT EXISTS post_job_scripts JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE runs
    DROP CONSTRAINT IF EXISTS runs_status_check,
    ADD CONSTRAINT runs_status_check CHECK (
        status IN ('planned', 'running', 'committing', 'post_job', 'committed', 'failed', 'aborted')
    ),
    ADD COLUMN IF NOT EXISTS data_committed BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS run_post_job_executions (
    id UUID PRIMARY KEY,
    run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    script_id UUID NOT NULL,
    script_ordinal INT NOT NULL CHECK (script_ordinal >= 0),
    script_name TEXT NOT NULL,
    destination_kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'warned', 'failed', 'skipped')),
    on_failure TEXT NOT NULL CHECK (on_failure IN ('fail_run', 'warn_continue')),
    duration_ms BIGINT NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    output_summary TEXT,
    error_summary TEXT,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (run_id, script_id)
);

CREATE INDEX IF NOT EXISTS idx_run_post_job_executions_run_ordinal
    ON run_post_job_executions (run_id, script_ordinal);
