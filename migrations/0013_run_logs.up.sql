-- 0013_run_logs.up.sql
-- Bounded per-run structured execution logs and ring-buffer truncation metadata.
-- Security invariant: messages are strictly value-free and credential-scrubbed before insert.

CREATE TABLE IF NOT EXISTS run_log_meta (
    run_id          UUID PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    next_seq        BIGINT NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
    truncated       BOOLEAN NOT NULL DEFAULT FALSE,
    dropped_count   BIGINT NOT NULL DEFAULT 0 CHECK (dropped_count >= 0),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS run_logs (
    run_id          UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    seq             BIGINT NOT NULL CHECK (seq >= 1),
    timestamp       TIMESTAMPTZ NOT NULL,
    partition_id    TEXT NOT NULL,
    attempt         INTEGER NOT NULL CHECK (attempt >= 1),
    worker_id       TEXT NOT NULL,
    level           TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
    stage           TEXT NOT NULL,
    message         TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_run_logs_run_partition_attempt
    ON run_logs (run_id, partition_id, attempt, seq);

CREATE INDEX IF NOT EXISTS idx_run_logs_run_level
    ON run_logs (run_id, level, seq);
