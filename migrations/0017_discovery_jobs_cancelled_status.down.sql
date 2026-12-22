-- Rollback 0017_discovery_jobs_cancelled_status.up.sql.
-- Map any cancelled rows to failed before narrowing the status check constraint.

UPDATE discovery_jobs
SET status = 'failed',
    error_detail = COALESCE(error_detail, 'discovery scan cancelled')
WHERE status = 'cancelled';

ALTER TABLE discovery_jobs
    DROP CONSTRAINT IF EXISTS discovery_jobs_status_check,
    ADD CONSTRAINT discovery_jobs_status_check CHECK (
        status IN ('pending', 'leased', 'completed', 'failed')
    );
