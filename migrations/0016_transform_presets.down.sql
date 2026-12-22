-- Rollback workspace-scoped custom column transform presets.

DROP INDEX IF EXISTS idx_transform_presets_created_at;
DROP INDEX IF EXISTS ux_transform_presets_name_lower;
DROP TABLE IF EXISTS transform_presets;
