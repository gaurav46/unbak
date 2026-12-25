-- Migration 0024 rollback: Remove pipeline-tag associations and workspace pipeline tags.

DROP INDEX IF EXISTS idx_pipeline_tag_assignments_tag_id;
DROP TABLE IF EXISTS pipeline_tag_assignments;
DROP INDEX IF EXISTS idx_pipeline_tags_name_lower;
DROP TABLE IF EXISTS pipeline_tags;
