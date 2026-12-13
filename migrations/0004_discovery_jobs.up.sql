-- Asynchronous worker-driven snapshot discovery job queue.
-- Reversible via 0004_discovery_jobs.down.sql.
-- Keeps source connector I/O strictly inside `unbak-worker` while coordinating leases via
-- `FOR UPDATE SKIP LOCKED` in PostgreSQL.

CREATE TABLE discovery_jobs (
    id                      UUID PRIMARY KEY,
    connection_id           UUID NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    status                  TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'leased', 'completed', 'failed')
    ),
    requested_by            UUID REFERENCES users (id),
    lease_owner             TEXT,
    lease_expires_at        TIMESTAMPTZ,
    snapshot_id             UUID REFERENCES source_snapshots (id) ON DELETE SET NULL,
    tables_discovered       INTEGER NOT NULL DEFAULT 0 CHECK (tables_discovered >= 0),
    suggestions_registered  INTEGER NOT NULL DEFAULT 0 CHECK (suggestions_registered >= 0),
    error_detail            TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at              TIMESTAMPTZ,
    finished_at             TIMESTAMPTZ
);

-- Fast newest-first listing per connection.
CREATE INDEX idx_discovery_jobs_connection_id
    ON discovery_jobs (connection_id, created_at DESC, id DESC);

-- Optimized for FOR UPDATE SKIP LOCKED worker lease acquisition and expired-lease reclaim.
CREATE INDEX idx_discovery_jobs_leaseable
    ON discovery_jobs (status, lease_expires_at, created_at, id)
    WHERE status IN ('pending', 'leased');

-- Enforce at most one active (pending or leased) discovery scan per connection.
CREATE UNIQUE INDEX ux_discovery_jobs_active_connection
    ON discovery_jobs (connection_id)
    WHERE status IN ('pending', 'leased');
