-- Revert persisted schema drift ledger and pipeline drift gates (0007_schema_changes.up.sql).

DROP INDEX IF EXISTS idx_schema_changes_snapshot_id;
DROP INDEX IF EXISTS idx_schema_changes_connection_status;
DROP INDEX IF EXISTS ux_schema_changes_snapshot_target_kind;
DROP TABLE IF EXISTS schema_changes;

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS drift_policy;
