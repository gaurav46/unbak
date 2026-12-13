-- Revert asynchronous snapshot discovery job queue schema.

DROP INDEX IF EXISTS idx_discovery_jobs_active_connection;
DROP INDEX IF EXISTS idx_discovery_jobs_connection_created;
DROP TABLE IF EXISTS discovery_jobs;
