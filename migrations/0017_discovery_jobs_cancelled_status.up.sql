-- Allow `cancelled` as a terminal discovery_jobs status while keeping
-- `ux_discovery_jobs_active_connection` scoped to `('pending', 'leased')`.
-- Reversible via 0017_discovery_jobs_cancelled_status.down.sql.

ALTER TABLE discovery_jobs
    DROP CONSTRAINT IF EXISTS discovery_jobs_status_check,
    ADD CONSTRAINT discovery_jobs_status_check CHECK (
        status IN ('pending', 'leased', 'completed', 'failed', 'cancelled')
    );
