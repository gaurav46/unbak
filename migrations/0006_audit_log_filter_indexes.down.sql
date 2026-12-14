-- Revert audit_log filter indexes added in 0006_audit_log_filter_indexes.up.sql.

DROP INDEX IF EXISTS idx_audit_log_actor_id_seq;
DROP INDEX IF EXISTS idx_audit_log_actor_role_seq;
DROP INDEX IF EXISTS idx_audit_log_resource_kind_seq;
DROP INDEX IF EXISTS idx_audit_log_action_seq;
DROP INDEX IF EXISTS idx_audit_log_occurred_at_seq;
