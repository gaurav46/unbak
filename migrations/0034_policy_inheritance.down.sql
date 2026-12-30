-- 0033_policy_inheritance.down.sql
-- Roll back parent-child policy inheritance columns and linked pipeline lineage.

DROP INDEX IF EXISTS idx_pipelines_parent_pipeline_id;

ALTER TABLE pipelines
    DROP CONSTRAINT IF EXISTS chk_pipelines_no_self_parent,
    DROP COLUMN IF EXISTS parent_pipeline_id;

ALTER TABLE policy_versions
    DROP COLUMN IF EXISTS override_patch,
    DROP COLUMN IF EXISTS inherited_parent_version;

DROP INDEX IF EXISTS idx_policies_parent_policy_id;

ALTER TABLE policies
    DROP CONSTRAINT IF EXISTS chk_policies_no_self_parent,
    DROP COLUMN IF EXISTS inherited_parent_version,
    DROP COLUMN IF EXISTS parent_policy_id;
