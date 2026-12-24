-- Revert pre-run schema freshness settings on pipelines and trigger_source on discovery_jobs.

ALTER TABLE discovery_jobs
    DROP COLUMN IF EXISTS trigger_source;

DROP INDEX IF EXISTS idx_pipelines_pending_freshness_job;

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS pending_freshness_snapshot_at,
    DROP COLUMN IF EXISTS pending_freshness_scheduled_for,
    DROP COLUMN IF EXISTS pending_freshness_discovery_job_id,
    DROP COLUMN IF EXISTS pre_run_freshness_limit_secs,
    DROP COLUMN IF EXISTS pre_run_freshness_check_enabled;
