-- Granular RBAC permissions, custom roles, per-user permission overrides, and
-- NIST Post-Quantum Cryptography (FIPS 203 ML-KEM-768 & FIPS 204 ML-DSA-65) metadata.
-- Reversible via 0002_rbac_permissions_pqc.down.sql.
-- Design references:
--   - docs/adr/0006-deny-by-default-policies.md
--   - docs/adr/0008-keys-in-metadata-db.md
--   - docs/adr/0012-rbac-permissions-and-pqc.md

-- ---------------------------------------------------------------------------
-- 1. Roles & Granular Permissions
-- ---------------------------------------------------------------------------

CREATE TABLE roles (
    id           UUID PRIMARY KEY,
    name         TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    built_in     BOOLEAN NOT NULL DEFAULT FALSE,
    created_by   UUID REFERENCES users (id),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO roles (id, name, display_name, description, built_in) VALUES
    ('00000000-0000-0000-0000-000000000101', 'viewer', 'Viewer', 'Browse catalog, docs, policies, runs, and lineage. Cannot view sample values.', TRUE),
    ('00000000-0000-0000-0000-000000000102', 'data_steward', 'Data Steward', 'Classify columns, author docs, draft policies, inspect masked samples, and run dry-runs.', TRUE),
    ('00000000-0000-0000-0000-000000000103', 'approver', 'Approver', 'Approve or reject policy versions (four-eyes), review classifications, view unmasked samples (audited), and inspect keys and audit logs.', TRUE),
    ('00000000-0000-0000-0000-000000000104', 'operator', 'Operator', 'Configure connections and sinks, manage and dry-run pipelines, and execute runs and workers.', TRUE),
    ('00000000-0000-0000-0000-000000000105', 'admin', 'Administrator', 'Manage users, custom roles, granular permissions, encryption and PQC keys, and governance operations (separation-of-duties excludes samples:unmask and policies:approve by default).', TRUE)
ON CONFLICT (name) DO NOTHING;

CREATE TABLE role_permissions (
    role_id    UUID NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
    permission TEXT NOT NULL CHECK (
        permission IN (
            'catalog:read',
            'connections:manage',
            'docs:write',
            'classifications:review',
            'samples:view_masked',
            'samples:unmask',
            'policies:author',
            'policies:approve',
            'pipelines:manage',
            'pipelines:dry_run',
            'runs:execute',
            'keys:read',
            'keys:manage',
            'audit:read',
            'users:manage',
            'roles:manage'
        )
    ),
    PRIMARY KEY (role_id, permission)
);

-- Seed built-in role permission matrix matching ADR 0006 & ADR 0012.
INSERT INTO role_permissions (role_id, permission) VALUES
    -- viewer
    ('00000000-0000-0000-0000-000000000101', 'catalog:read'),
    -- data_steward
    ('00000000-0000-0000-0000-000000000102', 'catalog:read'),
    ('00000000-0000-0000-0000-000000000102', 'docs:write'),
    ('00000000-0000-0000-0000-000000000102', 'classifications:review'),
    ('00000000-0000-0000-0000-000000000102', 'samples:view_masked'),
    ('00000000-0000-0000-0000-000000000102', 'policies:author'),
    ('00000000-0000-0000-0000-000000000102', 'pipelines:dry_run'),
    -- approver
    ('00000000-0000-0000-0000-000000000103', 'catalog:read'),
    ('00000000-0000-0000-0000-000000000103', 'classifications:review'),
    ('00000000-0000-0000-0000-000000000103', 'samples:view_masked'),
    ('00000000-0000-0000-0000-000000000103', 'samples:unmask'),
    ('00000000-0000-0000-0000-000000000103', 'policies:approve'),
    ('00000000-0000-0000-0000-000000000103', 'keys:read'),
    ('00000000-0000-0000-0000-000000000103', 'audit:read'),
    -- operator
    ('00000000-0000-0000-0000-000000000104', 'catalog:read'),
    ('00000000-0000-0000-0000-000000000104', 'connections:manage'),
    ('00000000-0000-0000-0000-000000000104', 'pipelines:manage'),
    ('00000000-0000-0000-0000-000000000104', 'pipelines:dry_run'),
    ('00000000-0000-0000-0000-000000000104', 'runs:execute'),
    -- admin
    ('00000000-0000-0000-0000-000000000105', 'catalog:read'),
    ('00000000-0000-0000-0000-000000000105', 'connections:manage'),
    ('00000000-0000-0000-0000-000000000105', 'docs:write'),
    ('00000000-0000-0000-0000-000000000105', 'classifications:review'),
    ('00000000-0000-0000-0000-000000000105', 'samples:view_masked'),
    ('00000000-0000-0000-0000-000000000105', 'policies:author'),
    ('00000000-0000-0000-0000-000000000105', 'pipelines:manage'),
    ('00000000-0000-0000-0000-000000000105', 'pipelines:dry_run'),
    ('00000000-0000-0000-0000-000000000105', 'runs:execute'),
    ('00000000-0000-0000-0000-000000000105', 'keys:read'),
    ('00000000-0000-0000-0000-000000000105', 'keys:manage'),
    ('00000000-0000-0000-0000-000000000105', 'audit:read'),
    ('00000000-0000-0000-0000-000000000105', 'users:manage'),
    ('00000000-0000-0000-0000-000000000105', 'roles:manage')
ON CONFLICT (role_id, permission) DO NOTHING;

-- Relax role_bindings.role from closed 5-value CHECK to foreign key referencing roles(name)
-- so custom roles bind with full referential integrity.
ALTER TABLE role_bindings
    DROP CONSTRAINT IF EXISTS role_bindings_role_check;

ALTER TABLE role_bindings
    ADD CONSTRAINT fk_role_bindings_role
    FOREIGN KEY (role) REFERENCES roles (name) ON DELETE RESTRICT;

-- Per-user explicit permission grants or denies (deny always overrides grant).
CREATE TABLE user_permission_overrides (
    user_id    UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    permission TEXT NOT NULL CHECK (
        permission IN (
            'catalog:read',
            'connections:manage',
            'docs:write',
            'classifications:review',
            'samples:view_masked',
            'samples:unmask',
            'policies:author',
            'policies:approve',
            'pipelines:manage',
            'pipelines:dry_run',
            'runs:execute',
            'keys:read',
            'keys:manage',
            'audit:read',
            'users:manage',
            'roles:manage'
        )
    ),
    effect     TEXT NOT NULL CHECK (effect IN ('grant', 'deny')),
    reason     TEXT NOT NULL DEFAULT '',
    granted_by UUID REFERENCES users (id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, permission)
);

CREATE INDEX idx_user_permission_overrides_user_id ON user_permission_overrides (user_id);

-- ---------------------------------------------------------------------------
-- 2. Post-Quantum Cryptography (FIPS 203 ML-KEM-768 & FIPS 204 ML-DSA-65)
-- ---------------------------------------------------------------------------

CREATE TABLE pqc_keys (
    key_id             TEXT PRIMARY KEY,
    purpose            TEXT NOT NULL CHECK (
        purpose IN ('credential_kem', 'audit_signing', 'token_signing', 'hybrid_kek')
    ),
    algorithm          TEXT NOT NULL,
    public_key_b64     TEXT NOT NULL,
    fingerprint_sha256 TEXT NOT NULL,
    active             BOOLEAN NOT NULL DEFAULT TRUE,
    created_by         UUID REFERENCES users (id),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    rotated_at         TIMESTAMPTZ
);

CREATE INDEX idx_pqc_keys_purpose_active ON pqc_keys (purpose, active);

-- Add optional FIPS 204 ML-DSA-65 detached signature columns to append-only audit_log.
ALTER TABLE audit_log
    ADD COLUMN pqc_key_id        TEXT REFERENCES pqc_keys (key_id),
    ADD COLUMN pqc_algorithm     TEXT,
    ADD COLUMN pqc_signature_b64 TEXT;

-- Add optional FIPS 204 ML-DSA-65 signature metadata to api_tokens.
ALTER TABLE api_tokens
    ADD COLUMN pqc_key_id        TEXT REFERENCES pqc_keys (key_id),
    ADD COLUMN pqc_signature_b64 TEXT;

-- Add optional FIPS 203 ML-KEM-768 hybrid wrapping metadata to secrets (envelope v2).
ALTER TABLE secrets
    ADD COLUMN kem_ciphertext BYTEA,
    ADD COLUMN pqc_key_id     TEXT REFERENCES pqc_keys (key_id);
