-- Reverse migration 0027: drop per-pipeline table watermarks table.

DROP INDEX IF EXISTS idx_pipeline_table_watermarks_pipeline;
DROP TABLE IF EXISTS pipeline_table_watermarks;
