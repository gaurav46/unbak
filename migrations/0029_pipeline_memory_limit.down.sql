-- Rollback migration 0029: remove per-pipeline memory budget override column.

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS memory_limit_bytes;
