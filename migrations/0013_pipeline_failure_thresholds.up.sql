-- Add per-pipeline consecutive failure streak tracking, auto-disable metadata, and
-- configurable warning / auto-pause thresholds (Airbyte defaults: warn 20/96h, auto-pause 30/168h).
-- Reversible via 0013_pipeline_failure_thresholds.down.sql.

ALTER TABLE pipelines
    ADD COLUMN consecutive_failures              INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    ADD COLUMN first_failure_at                  TIMESTAMPTZ,
    ADD COLUMN failure_warning_sent_at           TIMESTAMPTZ,
    ADD COLUMN auto_disabled_at                  TIMESTAMPTZ,
    ADD COLUMN auto_disable_reason               TEXT,
    ADD COLUMN failure_warning_count             INTEGER DEFAULT 20 CHECK (failure_warning_count IS NULL OR failure_warning_count >= 1),
    ADD COLUMN failure_warning_window_hours      INTEGER NOT NULL DEFAULT 96 CHECK (failure_warning_window_hours >= 1),
    ADD COLUMN failure_auto_disable_count        INTEGER DEFAULT 30 CHECK (failure_auto_disable_count IS NULL OR failure_auto_disable_count >= 1),
    ADD COLUMN failure_auto_disable_window_hours INTEGER NOT NULL DEFAULT 168 CHECK (failure_auto_disable_window_hours >= 1),
    ADD CONSTRAINT chk_pipelines_failure_thresholds CHECK (
        failure_warning_count IS NULL
        OR failure_auto_disable_count IS NULL
        OR failure_warning_count < failure_auto_disable_count
    );
