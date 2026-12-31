-- Add opt-in automatic watermark reset for new or renamed columns on incremental tables.
-- Defaults to FALSE so existing pipelines never trigger unexpected full-table reloads on upgrade.
-- Reversible via 0039_pipeline_backfill_new_columns.down.sql.

ALTER TABLE pipelines
    ADD COLUMN IF NOT EXISTS backfill_new_columns BOOLEAN NOT NULL DEFAULT FALSE;
