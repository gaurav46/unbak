-- Migration 0027: Add first-class operation status and optional sanitized
-- error_message columns to audit_log with a composite B-tree filter index.
-- Uses a PostgreSQL 11+ metadata-only column default so no row-level UPDATE
-- statements fire trg_audit_log_append_only.
-- Reversible via 0027_audit_log_status_and_error.down.sql.

ALTER TABLE audit_log
    ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'succeeded'
        CHECK (status IN ('succeeded', 'failed')),
    ADD COLUMN IF NOT EXISTS error_message TEXT;

CREATE INDEX IF NOT EXISTS idx_audit_log_status_seq
    ON audit_log (status, seq);
