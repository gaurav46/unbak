-- Revert pipeline destination naming configuration and run destination target snapshots.

ALTER TABLE runs
    DROP COLUMN IF EXISTS destination_targets,
    DROP COLUMN IF EXISTS destination_table_prefix,
    DROP COLUMN IF EXISTS destination_namespace_format,
    DROP COLUMN IF EXISTS destination_namespace_mode;

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS destination_table_prefix,
    DROP COLUMN IF EXISTS destination_namespace_format,
    DROP COLUMN IF EXISTS destination_namespace_mode;
