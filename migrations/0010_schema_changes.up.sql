-- Persisted schema drift ledger and configurable pipeline drift gates.
-- Reversible via 0010_schema_changes.down.sql.
-- Records zero raw data samples or PHI: stores schema/table/column metadata only.

ALTER TABLE pipelines
    ADD COLUMN drift_policy TEXT NOT NULL DEFAULT 'warn' CHECK (
        drift_policy IN ('warn', 'block_breaking', 'block_all')
    );

CREATE TABLE schema_changes (
    id                       UUID PRIMARY KEY,
    connection_id            UUID NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    previous_snapshot_id     UUID NOT NULL REFERENCES source_snapshots (id) ON DELETE CASCADE,
    snapshot_id              UUID NOT NULL REFERENCES source_snapshots (id) ON DELETE CASCADE,
    schema_name              TEXT NOT NULL,
    table_name               TEXT NOT NULL,
    column_name              TEXT,
    change_kind              TEXT NOT NULL CHECK (
        change_kind IN (
            'table_added',
            'table_removed',
            'column_added',
            'column_removed',
            'type_changed',
            'nullability_changed',
            'primary_key_changed'
        )
    ),
    severity                 TEXT NOT NULL CHECK (
        severity IN ('breaking', 'non_breaking')
    ),
    status                   TEXT NOT NULL DEFAULT 'unresolved' CHECK (
        status IN ('unresolved', 'acknowledged', 'resolved')
    ),
    previous_native_type     TEXT,
    new_native_type          TEXT,
    previous_logical_type    TEXT,
    new_logical_type         TEXT,
    previous_nullable        BOOLEAN,
    new_nullable             BOOLEAN,
    previous_is_primary_key  BOOLEAN,
    new_is_primary_key       BOOLEAN,
    details                  TEXT NOT NULL DEFAULT '',
    affected_policy_ids      JSONB NOT NULL DEFAULT '[]'::jsonb,
    detected_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_by              UUID REFERENCES users (id) ON DELETE SET NULL,
    resolved_at              TIMESTAMPTZ,
    resolution_note          TEXT
);

-- Prevent duplicate drift records on idempotent discovery completion retries.
CREATE UNIQUE INDEX ux_schema_changes_snapshot_target_kind
    ON schema_changes (
        snapshot_id,
        schema_name,
        table_name,
        COALESCE(column_name, ''),
        change_kind
    );

-- Fast filtered triage listing by connection, snapshot, status, and severity.
CREATE INDEX idx_schema_changes_connection_status
    ON schema_changes (connection_id, status, severity, detected_at DESC);

CREATE INDEX idx_schema_changes_snapshot_id
    ON schema_changes (snapshot_id, severity, schema_name, table_name);
