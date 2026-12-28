-- Migration 0029: Add optional per-pipeline memory budget override (`memory_limit_bytes`).
-- Reversible via 0029_pipeline_memory_limit.down.sql.

ALTER TABLE pipelines
    ADD COLUMN memory_limit_bytes BIGINT
        CHECK (memory_limit_bytes IS NULL OR memory_limit_bytes BETWEEN 1048576 AND 4294967295);
