-- Add optional IANA timezone column for pipeline cron schedules (NULL = UTC).
-- Reversible via 0014_pipeline_schedule_timezone.down.sql.

ALTER TABLE pipelines
    ADD COLUMN schedule_timezone TEXT;
