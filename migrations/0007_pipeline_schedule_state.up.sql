-- Add pipeline schedule execution state columns and partial index for due-schedule queries.

ALTER TABLE pipelines
    ADD COLUMN schedule_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN next_run_at       TIMESTAMPTZ,
    ADD COLUMN last_scheduled_at TIMESTAMPTZ;

CREATE INDEX idx_pipelines_schedule_due
    ON pipelines (next_run_at)
    WHERE schedule_enabled = TRUE AND next_run_at IS NOT NULL;
