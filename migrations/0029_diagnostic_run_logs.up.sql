-- 0029_diagnostic_run_logs.up.sql
-- Dual-tier redacted and opt-in envelope-encrypted diagnostic run logs (24-hour TTL).
-- Security invariant: credentials and tokens are scrubbed from both streams; diagnostic entries
-- are AES-256-GCM envelope-encrypted at rest under the workspace KEK and auto-expire after 24h.

ALTER TABLE runs
    ADD COLUMN IF NOT EXISTS diagnostic_logging BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS diagnostic_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS diagnostic_reason TEXT;

CREATE TABLE IF NOT EXISTS run_diagnostic_logs (
    run_id          UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    seq             BIGINT NOT NULL CHECK (seq >= 1),
    timestamp       TIMESTAMPTZ NOT NULL,
    partition_id    TEXT NOT NULL,
    attempt         INTEGER NOT NULL CHECK (attempt >= 1),
    worker_id       TEXT NOT NULL,
    level           TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
    stage           TEXT NOT NULL,
    kek_id          TEXT NOT NULL,
    envelope_json   JSONB NOT NULL,
    expires_at      TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_run_diagnostic_logs_expires_at
    ON run_diagnostic_logs (expires_at);

CREATE INDEX IF NOT EXISTS idx_run_diagnostic_logs_run_partition_attempt
    ON run_diagnostic_logs (run_id, partition_id, attempt, seq);
