-- Add B-tree indexes on audit_log to accelerate filtered governance queries and exports
-- while preserving append-only SHA-256 chain ordering by seq.

CREATE INDEX idx_audit_log_occurred_at_seq
    ON audit_log (occurred_at, seq);

CREATE INDEX idx_audit_log_action_seq
    ON audit_log (action text_pattern_ops, seq);

CREATE INDEX idx_audit_log_resource_kind_seq
    ON audit_log (lower(resource_kind), seq);

CREATE INDEX idx_audit_log_actor_role_seq
    ON audit_log (lower(actor_role), seq);

CREATE INDEX idx_audit_log_actor_id_seq
    ON audit_log (actor_id, seq)
    WHERE actor_id IS NOT NULL;
