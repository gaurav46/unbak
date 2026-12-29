-- Revert opt-in destination metadata column toggle on pipelines and runs.

ALTER TABLE runs
    DROP COLUMN IF EXISTS include_destination_metadata_columns;

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS include_destination_metadata_columns;
