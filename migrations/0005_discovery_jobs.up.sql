-- Asynchronous worker-leased snapshot discovery job queue.
-- Reversible via 0005_discovery_jobs.down.sql.

CREATE TABLE discovery_jobs (
    id                   UUID PRIMARY KEY,
    connection_id        UUID NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    status               TEXT NOT NULL DEFAULT 'queued' CHECK (
        status IN ('queued', 'running', 'completed', 'failed')
    ),
    triggered_by         UUID REFERENCES users (id),
    lease_owner          TEXT,
    lease_expires_at     TIMESTAMPTZ,
    attempts             INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts         INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
    snapshots_discovered INTEGER NOT NULL DEFAULT 0 CHECK (snapshots_discovered >= 0),
    error_detail         TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at           TIMESTAMPTZ,
    finished_at          TIMESTAMPTZ,
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_discovery_jobs_connection_created
    ON discovery_jobs (connection_id, created_at DESC);

CREATE UNIQUE INDEX idx_discovery_jobs_active_connection
    ON discovery_jobs (connection_id)
    WHERE status IN ('queued', 'running');
