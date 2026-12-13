-- Enforce that every pipeline's (connection_id, sink_id, target_mode) matches its parent policy.
-- Reversible via 0003_pipeline_policy_bindings.down.sql.

ALTER TABLE policies
    ADD CONSTRAINT uq_policies_bindings
    UNIQUE (id, connection_id, sink_id, target_mode);

ALTER TABLE pipelines
    ADD CONSTRAINT fk_pipelines_policy_bindings
    FOREIGN KEY (policy_id, connection_id, sink_id, target_mode)
    REFERENCES policies (id, connection_id, sink_id, target_mode);
