-- Reverts 0003_pipeline_policy_bindings.up.sql in reverse dependency order.

ALTER TABLE pipelines
    DROP CONSTRAINT IF EXISTS fk_pipelines_policy_bindings;

ALTER TABLE policies
    DROP CONSTRAINT IF EXISTS uq_policies_bindings;
