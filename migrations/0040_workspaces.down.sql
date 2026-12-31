-- 0040_workspaces.down.sql
-- Reverses 0040_workspaces.up.sql.

DROP INDEX IF EXISTS idx_api_tokens_workspace_id;
ALTER TABLE api_tokens DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_audit_log_workspace_seq;
ALTER TABLE audit_log DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_doc_entries_workspace_id;
ALTER TABLE doc_entries DROP CONSTRAINT IF EXISTS ux_doc_entries_workspace_object_ref;
ALTER TABLE doc_entries ADD CONSTRAINT doc_entries_object_ref_key UNIQUE (object_ref);
ALTER TABLE doc_entries DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_pipeline_tags_workspace_id;
DROP INDEX IF EXISTS idx_pipeline_tags_workspace_name_lower;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_tags_name_lower
    ON pipeline_tags (LOWER(name));
ALTER TABLE pipeline_tags DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_custom_rule_packs_workspace_id;
DROP INDEX IF EXISTS ux_custom_rule_packs_workspace_name_lower;
CREATE UNIQUE INDEX IF NOT EXISTS ux_custom_rule_packs_name_lower
    ON custom_rule_packs (lower(name));
ALTER TABLE custom_rule_packs DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_transform_presets_workspace_id;
DROP INDEX IF EXISTS ux_transform_presets_workspace_name_lower;
CREATE UNIQUE INDEX IF NOT EXISTS ux_transform_presets_name_lower
    ON transform_presets (lower(name));
ALTER TABLE transform_presets DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_runs_workspace_id;
ALTER TABLE runs DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_pipelines_workspace_id;
ALTER TABLE pipelines DROP CONSTRAINT IF EXISTS ux_pipelines_workspace_name;
ALTER TABLE pipelines ADD CONSTRAINT pipelines_name_key UNIQUE (name);
ALTER TABLE pipelines DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_policies_workspace_id;
DROP INDEX IF EXISTS uq_policies_workspace_active_name;
CREATE UNIQUE INDEX IF NOT EXISTS uq_policies_active_name
    ON policies (name)
    WHERE archived_at IS NULL;
ALTER TABLE policies DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_sinks_workspace_id;
ALTER TABLE sinks DROP CONSTRAINT IF EXISTS ux_sinks_workspace_name;
ALTER TABLE sinks ADD CONSTRAINT sinks_name_key UNIQUE (name);
ALTER TABLE sinks DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_connections_workspace_id;
ALTER TABLE connections DROP CONSTRAINT IF EXISTS ux_connections_workspace_name;
ALTER TABLE connections ADD CONSTRAINT connections_name_key UNIQUE (name);
ALTER TABLE connections DROP COLUMN IF EXISTS workspace_id;

DROP INDEX IF EXISTS idx_secrets_workspace_id;
ALTER TABLE secrets DROP CONSTRAINT IF EXISTS ux_secrets_workspace_name;
ALTER TABLE secrets ADD CONSTRAINT secrets_name_key UNIQUE (name);
ALTER TABLE secrets DROP COLUMN IF EXISTS workspace_id;

DROP TABLE IF EXISTS workspace_permission_overrides;
DROP TABLE IF EXISTS workspace_group_roles;
DROP TABLE IF EXISTS workspace_members;
DROP TABLE IF EXISTS workspaces;
