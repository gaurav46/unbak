-- Roll back 0013_pipeline_schedule_timezone.up.sql.

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS schedule_timezone;
