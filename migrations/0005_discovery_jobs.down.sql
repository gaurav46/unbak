-- Revert asynchronous worker-driven snapshot discovery job queue (0005_discovery_jobs.up.sql).

DROP INDEX IF EXISTS ux_discovery_jobs_active_connection;
DROP INDEX IF EXISTS idx_discovery_jobs_leaseable;
DROP INDEX IF EXISTS idx_discovery_jobs_connection_id;
DROP TABLE IF EXISTS discovery_jobs;
