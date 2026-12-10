-- Initial metadata, governance, key-envelope, run-queue, and Iceberg SQL catalog schema.
-- Reversible via 0001_initial_schema.down.sql.
-- Design references:
--   - docs/plan/02-architecture.md (§2.6)
--   - docs/adr/0003-control-plane-axum-postgres.md
--   - docs/adr/0008-keys-in-metadata-db.md
--   - docs/adr/0010-distributed-runs.md

-- ---------------------------------------------------------------------------
-- 1. Authentication & RBAC
-- ---------------------------------------------------------------------------

CREATE TABLE users (
    id            UUID PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    display_name  TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    active        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE role_bindings (
    id         UUID PRIMARY KEY,
    user_id    UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role       TEXT NOT NULL CHECK (role IN ('viewer', 'data_steward', 'approver', 'operator', 'admin')),
    granted_by UUID REFERENCES users (id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, role)
);

CREATE INDEX idx_role_bindings_user_id ON role_bindings (user_id);

CREATE TABLE api_tokens (
    id         UUID PRIMARY KEY,
    user_id    UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    token_hash BYTEA NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_api_tokens_user_id ON api_tokens (user_id);

-- ---------------------------------------------------------------------------
-- 2. Envelope-encrypted secrets (ADR 0008 — NEVER plaintext!)
-- ---------------------------------------------------------------------------

CREATE TABLE secrets (
    id          UUID PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    purpose     TEXT NOT NULL,
    ciphertext  BYTEA NOT NULL,
    nonce       BYTEA NOT NULL,
    wrapped_dek BYTEA NOT NULL,
    dek_nonce   BYTEA NOT NULL,
    kek_id      TEXT NOT NULL,
    algorithm   TEXT NOT NULL DEFAULT 'AES-256-GCM',
    version     INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_by  UUID REFERENCES users (id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at  TIMESTAMPTZ
);

CREATE INDEX idx_secrets_kek_id ON secrets (kek_id);

-- ---------------------------------------------------------------------------
-- 3. Connections, sinks, and snapshots
-- ---------------------------------------------------------------------------

CREATE TABLE connections (
    id         UUID PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE,
    kind       TEXT NOT NULL,
    config     JSONB NOT NULL DEFAULT '{}'::jsonb,
    secret_id  UUID REFERENCES secrets (id),
    created_by UUID REFERENCES users (id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sinks (
    id               UUID PRIMARY KEY,
    name             TEXT NOT NULL UNIQUE,
    kind             TEXT NOT NULL,
    object_store_url TEXT,
    config           JSONB NOT NULL DEFAULT '{}'::jsonb,
    secret_id        UUID REFERENCES secrets (id),
    created_by       UUID REFERENCES users (id),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE source_snapshots (
    id            UUID PRIMARY KEY,
    connection_id UUID NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    snapshot_key  TEXT NOT NULL,
    database_name TEXT,
    backup_lsn    TEXT,
    content_hash  TEXT,
    discovered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (connection_id, snapshot_key)
);

CREATE INDEX idx_source_snapshots_connection_id ON source_snapshots (connection_id);

-- ---------------------------------------------------------------------------
-- 4. Catalog & documentation
-- ---------------------------------------------------------------------------

CREATE TABLE catalog_tables (
    id              UUID PRIMARY KEY,
    snapshot_id     UUID NOT NULL REFERENCES source_snapshots (id) ON DELETE CASCADE,
    schema_name     TEXT NOT NULL,
    table_name      TEXT NOT NULL,
    primary_key     JSONB NOT NULL DEFAULT '[]'::jsonb,
    estimated_rows  BIGINT,
    estimated_bytes BIGINT,
    UNIQUE (snapshot_id, schema_name, table_name)
);

CREATE INDEX idx_catalog_tables_snapshot_id ON catalog_tables (snapshot_id);

CREATE TABLE catalog_columns (
    id                 UUID PRIMARY KEY,
    table_id           UUID NOT NULL REFERENCES catalog_tables (id) ON DELETE CASCADE,
    ordinal            INTEGER NOT NULL CHECK (ordinal >= 0),
    column_name        TEXT NOT NULL,
    native_type        TEXT NOT NULL,
    logical_type       TEXT NOT NULL,
    nullable           BOOLEAN NOT NULL,
    is_primary_key     BOOLEAN NOT NULL DEFAULT FALSE,
    unsupported_reason TEXT,
    UNIQUE (table_id, column_name)
);

CREATE INDEX idx_catalog_columns_table_id ON catalog_columns (table_id);

CREATE TABLE catalog_fks (
    id                 UUID PRIMARY KEY,
    table_id           UUID NOT NULL REFERENCES catalog_tables (id) ON DELETE CASCADE,
    constraint_name    TEXT NOT NULL,
    columns            JSONB NOT NULL,
    referenced_schema  TEXT NOT NULL,
    referenced_table   TEXT NOT NULL,
    referenced_columns JSONB NOT NULL,
    UNIQUE (table_id, constraint_name)
);

CREATE INDEX idx_catalog_fks_table_id ON catalog_fks (table_id);

CREATE TABLE doc_entries (
    id          UUID PRIMARY KEY,
    object_kind TEXT NOT NULL CHECK (object_kind IN ('table', 'column', 'glossary')),
    object_ref  TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    owner       TEXT,
    tags        JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_by  UUID REFERENCES users (id),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 5. Classification & sensitive-data review
-- ---------------------------------------------------------------------------

CREATE TABLE classification_suggestions (
    id               UUID PRIMARY KEY,
    snapshot_id      UUID NOT NULL REFERENCES source_snapshots (id) ON DELETE CASCADE,
    column_id        UUID NOT NULL REFERENCES catalog_columns (id) ON DELETE CASCADE,
    suggested_label  TEXT NOT NULL CHECK (
        suggested_label IN (
            'phi.direct',
            'phi.quasi',
            'pii',
            'secret',
            'confidential',
            'public',
            'free_text_possible_phi'
        )
    ),
    detector         TEXT NOT NULL,
    score            DOUBLE PRECISION NOT NULL CHECK (score >= 0.0 AND score <= 1.0),
    match_rate       DOUBLE PRECISION CHECK (match_rate >= 0.0 AND match_rate <= 1.0),
    evidence_hash    TEXT NOT NULL,
    masked_samples   JSONB NOT NULL DEFAULT '[]'::jsonb,
    sample_secret_id UUID REFERENCES secrets (id),
    status           TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'accepted', 'rejected', 'overridden')
    ),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_classification_suggestions_snapshot_id ON classification_suggestions (snapshot_id);
CREATE INDEX idx_classification_suggestions_column_id ON classification_suggestions (column_id);

CREATE TABLE classifications (
    id            UUID PRIMARY KEY,
    column_id     UUID NOT NULL REFERENCES catalog_columns (id) ON DELETE CASCADE,
    suggestion_id UUID REFERENCES classification_suggestions (id),
    label         TEXT NOT NULL CHECK (
        label IN (
            'phi.direct',
            'phi.quasi',
            'pii',
            'secret',
            'confidential',
            'public',
            'free_text_possible_phi'
        )
    ),
    version       INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    reviewed_by   UUID NOT NULL REFERENCES users (id),
    rationale     TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (column_id, version)
);

CREATE INDEX idx_classifications_column_id ON classifications (column_id);

-- ---------------------------------------------------------------------------
-- 6. Entity types & bindings
-- ---------------------------------------------------------------------------

CREATE TABLE entity_types (
    id          UUID PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    built_in    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO entity_types (id, name, description, built_in) VALUES
    ('00000000-0000-0000-0000-000000000001', 'patient', 'Built-in clinical patient entity', TRUE),
    ('00000000-0000-0000-0000-000000000002', 'member', 'Built-in plan member entity', TRUE)
ON CONFLICT (name) DO NOTHING;

CREATE TABLE entity_bindings (
    id             UUID PRIMARY KEY,
    table_id       UUID NOT NULL REFERENCES catalog_tables (id) ON DELETE CASCADE,
    entity_type_id UUID NOT NULL REFERENCES entity_types (id),
    key_column     TEXT NOT NULL,
    fk_path        JSONB,
    is_primary     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (table_id, entity_type_id, key_column)
);

CREATE INDEX idx_entity_bindings_table_id ON entity_bindings (table_id);

-- ---------------------------------------------------------------------------
-- 7. Policies, immutable policy versions, and four-eyes approvals
-- ---------------------------------------------------------------------------

CREATE TABLE policies (
    id            UUID PRIMARY KEY,
    name          TEXT NOT NULL UNIQUE,
    description   TEXT NOT NULL DEFAULT '',
    connection_id UUID NOT NULL REFERENCES connections (id),
    sink_id       UUID NOT NULL REFERENCES sinks (id),
    environment   TEXT NOT NULL CHECK (environment IN ('prod-analytics', 'lower-env')),
    target_mode   TEXT NOT NULL CHECK (target_mode IN ('raw', 'lake')),
    created_by    UUID NOT NULL REFERENCES users (id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (id, connection_id, sink_id, target_mode)
);

CREATE TABLE policy_versions (
    id              UUID PRIMARY KEY,
    policy_id       UUID NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
    version         INTEGER NOT NULL CHECK (version >= 1),
    state           TEXT NOT NULL CHECK (state IN ('draft', 'in_review', 'approved', 'retired', 'rejected')),
    author_id       UUID NOT NULL REFERENCES users (id),
    definition      JSONB NOT NULL,
    definition_hash TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    submitted_at    TIMESTAMPTZ,
    finalized_at    TIMESTAMPTZ,
    UNIQUE (policy_id, version)
);

CREATE INDEX idx_policy_versions_policy_id ON policy_versions (policy_id);

CREATE TABLE approvals (
    id                UUID PRIMARY KEY,
    policy_version_id UUID NOT NULL REFERENCES policy_versions (id) ON DELETE RESTRICT,
    approver_id       UUID NOT NULL REFERENCES users (id),
    decision          TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
    comment           TEXT NOT NULL DEFAULT '',
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_approvals_policy_version_id ON approvals (policy_version_id);

-- ---------------------------------------------------------------------------
-- 8. Pipelines, runs, and SKIP LOCKED partition lease queue (ADR 0010)
-- ---------------------------------------------------------------------------

CREATE TABLE pipelines (
    id             UUID PRIMARY KEY,
    name           TEXT NOT NULL UNIQUE,
    connection_id  UUID NOT NULL REFERENCES connections (id),
    sink_id        UUID NOT NULL REFERENCES sinks (id),
    policy_id      UUID NOT NULL REFERENCES policies (id),
    policy_version INTEGER NOT NULL CHECK (policy_version >= 1),
    target_mode    TEXT NOT NULL CHECK (target_mode IN ('raw', 'lake')),
    schedule_cron  TEXT,
    created_by     UUID NOT NULL REFERENCES users (id),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (policy_id, connection_id, sink_id, target_mode)
        REFERENCES policies (id, connection_id, sink_id, target_mode)
);

CREATE TABLE runs (
    id                UUID PRIMARY KEY,
    pipeline_id       UUID NOT NULL REFERENCES pipelines (id),
    snapshot_id       UUID REFERENCES source_snapshots (id),
    policy_version_id UUID NOT NULL REFERENCES policy_versions (id),
    status            TEXT NOT NULL CHECK (
        status IN ('planned', 'running', 'committing', 'committed', 'failed', 'aborted')
    ),
    read_mode         TEXT NOT NULL CHECK (read_mode IN ('streaming', 'selective', 'columnstore')),
    stage_id          TEXT,
    commit_id         TEXT,
    key_versions      JSONB NOT NULL DEFAULT '{}'::jsonb,
    rows_in           BIGINT NOT NULL DEFAULT 0,
    rows_out          BIGINT NOT NULL DEFAULT 0,
    bytes_written     BIGINT NOT NULL DEFAULT 0,
    triggered_by      UUID NOT NULL REFERENCES users (id),
    started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at       TIMESTAMPTZ
);

CREATE INDEX idx_runs_pipeline_id ON runs (pipeline_id);

CREATE TABLE run_partitions (
    id               UUID PRIMARY KEY,
    run_id           UUID NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    partition_id     TEXT NOT NULL,
    table_schema     TEXT NOT NULL,
    table_name       TEXT NOT NULL,
    spec             JSONB NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'leased', 'completed', 'failed')
    ),
    lease_owner      TEXT,
    lease_expires_at TIMESTAMPTZ,
    attempts         INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts     INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
    checkpoint       JSONB,
    write_manifest   JSONB,
    error_kind       TEXT,
    error_detail     TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (run_id, partition_id)
);

-- Optimized for FOR UPDATE SKIP LOCKED worker lease acquisition and expired-lease reclaim.
CREATE INDEX idx_run_partitions_leaseable
    ON run_partitions (run_id, status, lease_expires_at, created_at)
    WHERE status IN ('pending', 'leased');

-- ---------------------------------------------------------------------------
-- 9. Lineage & immutable compliance reports
-- ---------------------------------------------------------------------------

CREATE TABLE lineage_edges (
    id                UUID PRIMARY KEY,
    run_id            UUID NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    policy_version_id UUID NOT NULL REFERENCES policy_versions (id),
    source_table      TEXT NOT NULL,
    source_column     TEXT NOT NULL,
    rule              TEXT NOT NULL,
    dest_table        TEXT NOT NULL,
    dest_column       TEXT NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_lineage_edges_run_id ON lineage_edges (run_id);

CREATE TABLE compliance_reports (
    id                   UUID PRIMARY KEY,
    run_id               UUID NOT NULL UNIQUE REFERENCES runs (id) ON DELETE RESTRICT,
    snapshot_hash        TEXT NOT NULL,
    policy_version_id    UUID NOT NULL REFERENCES policy_versions (id),
    approver_ids         JSONB NOT NULL,
    key_versions         JSONB NOT NULL,
    column_summary       JSONB NOT NULL,
    row_rule_hits        JSONB NOT NULL DEFAULT '{}'::jsonb,
    leak_scan_passed     BOOLEAN NOT NULL,
    fuzzy_pages_measured BIGINT NOT NULL DEFAULT 0,
    rows_in              BIGINT NOT NULL DEFAULT 0,
    rows_out             BIGINT NOT NULL DEFAULT 0,
    report_hash          TEXT NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 10. Append-only hash-chained audit log & sample unmask access log
-- ---------------------------------------------------------------------------

CREATE TABLE audit_log (
    seq           BIGSERIAL PRIMARY KEY,
    id            UUID NOT NULL UNIQUE,
    occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor_id      UUID REFERENCES users (id),
    actor_role    TEXT NOT NULL,
    action        TEXT NOT NULL,
    resource_kind TEXT NOT NULL,
    resource_id   TEXT NOT NULL,
    metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
    prev_hash     TEXT NOT NULL,
    entry_hash    TEXT NOT NULL UNIQUE
);

CREATE OR REPLACE FUNCTION reject_audit_log_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only; UPDATE and DELETE are forbidden';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_log_append_only
    BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION reject_audit_log_mutation();

CREATE TABLE sample_access (
    id             UUID PRIMARY KEY,
    suggestion_id  UUID NOT NULL REFERENCES classification_suggestions (id) ON DELETE CASCADE,
    accessor_id    UUID NOT NULL REFERENCES users (id),
    reason         TEXT NOT NULL,
    audit_entry_id UUID NOT NULL REFERENCES audit_log (id),
    accessed_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_sample_access_suggestion_id ON sample_access (suggestion_id);

-- ---------------------------------------------------------------------------
-- 11. Iceberg SQL catalog schema (ADR 0003 & ADR 0004)
-- ---------------------------------------------------------------------------

CREATE SCHEMA IF NOT EXISTS iceberg;

CREATE TABLE iceberg.iceberg_tables (
    catalog_name               TEXT NOT NULL,
    table_namespace            TEXT NOT NULL,
    table_name                 TEXT NOT NULL,
    metadata_location          TEXT,
    previous_metadata_location TEXT,
    PRIMARY KEY (catalog_name, table_namespace, table_name)
);

CREATE TABLE iceberg.iceberg_namespace_properties (
    catalog_name   TEXT NOT NULL,
    namespace      TEXT NOT NULL,
    property_key   TEXT NOT NULL,
    property_value TEXT,
    PRIMARY KEY (catalog_name, namespace, property_key)
);
