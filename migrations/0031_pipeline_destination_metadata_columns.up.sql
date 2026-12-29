-- Add opt-in destination metadata column toggle (`_unbak_run_id`, `_unbak_extracted_at`)
-- to pipelines and snapshot it onto runs at run start.
-- Reversible via 0031_pipeline_destination_metadata_columns.down.sql.

ALTER TABLE pipelines
    ADD COLUMN IF NOT EXISTS include_destination_metadata_columns BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE runs
    ADD COLUMN IF NOT EXISTS include_destination_metadata_columns BOOLEAN NOT NULL DEFAULT FALSE;
