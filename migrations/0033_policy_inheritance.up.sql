-- 0033_policy_inheritance.up.sql
-- Add parent-child policy inheritance columns, child override patch storage,
-- and linked pipeline lineage support.
-- Reversible via 0033_policy_inheritance.down.sql.

ALTER TABLE policies
    ADD COLUMN parent_policy_id UUID REFERENCES policies (id) ON DELETE RESTRICT,
    ADD COLUMN inherited_parent_version INTEGER
        CHECK (inherited_parent_version IS NULL OR inherited_parent_version >= 1);

ALTER TABLE policies
    ADD CONSTRAINT chk_policies_no_self_parent
        CHECK (parent_policy_id IS NULL OR parent_policy_id <> id);

CREATE INDEX idx_policies_parent_policy_id
    ON policies (parent_policy_id)
    WHERE parent_policy_id IS NOT NULL;

ALTER TABLE policy_versions
    ADD COLUMN inherited_parent_version INTEGER
        CHECK (inherited_parent_version IS NULL OR inherited_parent_version >= 1),
    ADD COLUMN override_patch JSONB;

ALTER TABLE pipelines
    ADD COLUMN parent_pipeline_id UUID REFERENCES pipelines (id) ON DELETE SET NULL;

ALTER TABLE pipelines
    ADD CONSTRAINT chk_pipelines_no_self_parent
        CHECK (parent_pipeline_id IS NULL OR parent_pipeline_id <> id);

CREATE INDEX idx_pipelines_parent_pipeline_id
    ON pipelines (parent_pipeline_id)
    WHERE parent_pipeline_id IS NOT NULL;
