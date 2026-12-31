-- Revert opt-in automatic watermark reset for new or renamed columns on pipelines.

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS backfill_new_columns;
