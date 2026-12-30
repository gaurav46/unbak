-- Revert optional worker zone routing labels (`worker_zone`).

DO $$
BEGIN
    IF to_regclass('public.probe_jobs') IS NOT NULL THEN
        ALTER TABLE probe_jobs
            DROP COLUMN IF EXISTS worker_zone;
    END IF;
END $$;

ALTER TABLE discovery_jobs
    DROP COLUMN IF EXISTS worker_zone;

ALTER TABLE runs
    DROP COLUMN IF EXISTS worker_zone;

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS worker_zone;

ALTER TABLE sinks
    DROP COLUMN IF EXISTS worker_zone;

ALTER TABLE connections
    DROP COLUMN IF EXISTS worker_zone;
