-- Add optional worker zone routing labels (`worker_zone`) to connections, sinks, pipelines,
-- and snapshot them onto runs, discovery_jobs, and probe_jobs for strict zone-isolated leasing.
-- Reversible via 0033_worker_zones.down.sql.

ALTER TABLE connections
    ADD COLUMN IF NOT EXISTS worker_zone TEXT
    CHECK (worker_zone IS NULL OR (char_length(worker_zone) BETWEEN 1 AND 63 AND worker_zone ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'));

ALTER TABLE sinks
    ADD COLUMN IF NOT EXISTS worker_zone TEXT
    CHECK (worker_zone IS NULL OR (char_length(worker_zone) BETWEEN 1 AND 63 AND worker_zone ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'));

ALTER TABLE pipelines
    ADD COLUMN IF NOT EXISTS worker_zone TEXT
    CHECK (worker_zone IS NULL OR (char_length(worker_zone) BETWEEN 1 AND 63 AND worker_zone ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'));

ALTER TABLE runs
    ADD COLUMN IF NOT EXISTS worker_zone TEXT
    CHECK (worker_zone IS NULL OR (char_length(worker_zone) BETWEEN 1 AND 63 AND worker_zone ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'));

ALTER TABLE discovery_jobs
    ADD COLUMN IF NOT EXISTS worker_zone TEXT
    CHECK (worker_zone IS NULL OR (char_length(worker_zone) BETWEEN 1 AND 63 AND worker_zone ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'));

DO $$
BEGIN
    IF to_regclass('public.probe_jobs') IS NOT NULL THEN
        ALTER TABLE probe_jobs
            ADD COLUMN IF NOT EXISTS worker_zone TEXT
            CHECK (worker_zone IS NULL OR (char_length(worker_zone) BETWEEN 1 AND 63 AND worker_zone ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'));
    END IF;
END $$;
