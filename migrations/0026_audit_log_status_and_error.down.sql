-- Reverse migration 0026: drop audit_log status index, status column, and error_message column.

DROP INDEX IF EXISTS idx_audit_log_status_seq;

ALTER TABLE audit_log
    DROP COLUMN IF EXISTS error_message,
    DROP COLUMN IF EXISTS status;
