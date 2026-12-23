-- Add pre-run schema freshness discovery gate settings and deferral state on pipelines,
-- plus trigger attribution (`manual` vs `scheduler`) on discovery_jobs.
-- Reversible via 0022_pipeline_pre_run_freshness.down.sql.

ALTER TABLE pipelines
    ADD COLUMN pre_run_freshness_check_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN pre_run_freshness_limit_secs    INTEGER NOT NULL DEFAULT 900
        CHECK (pre_run_freshness_limit_secs BETWEEN 60 AND 86400),
    ADD COLUMN pending_freshness_discovery_job_id UUID REFERENCES discovery_jobs (id) ON DELETE SET NULL,
    ADD COLUMN pending_freshness_scheduled_for TIMESTAMPTZ,
    ADD COLUMN pending_freshness_snapshot_at   TIMESTAMPTZ;

CREATE INDEX idx_pipelines_pending_freshness_job
    ON pipelines (pending_freshness_discovery_job_id)
    WHERE pending_freshness_discovery_job_id IS NOT NULL;

ALTER TABLE discovery_jobs
    ADD COLUMN trigger_source TEXT NOT NULL DEFAULT 'manual'
        CHECK (trigger_source IN ('manual', 'scheduler'));
