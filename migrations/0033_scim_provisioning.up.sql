-- SCIM 2.0 Users and Groups provisioning schema (RFC 7643 / RFC 7644).
-- Reversible via 0033_scim_provisioning.down.sql.

ALTER TABLE users
    ADD COLUMN provisioning_source TEXT NOT NULL DEFAULT 'local'
        CHECK (provisioning_source IN ('local', 'oidc', 'scim')),
    ADD COLUMN scim_external_id TEXT;

CREATE UNIQUE INDEX idx_users_scim_external_id
    ON users (scim_external_id)
    WHERE scim_external_id IS NOT NULL;

CREATE TABLE scim_tokens (
    id           UUID PRIMARY KEY,
    name         TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash   BYTEA NOT NULL UNIQUE,
    created_by   UUID REFERENCES users (id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at   TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ
);

CREATE INDEX idx_scim_tokens_active
    ON scim_tokens (created_at DESC)
    WHERE revoked_at IS NULL;

CREATE TABLE scim_groups (
    id           UUID PRIMARY KEY,
    display_name TEXT NOT NULL UNIQUE,
    external_id  TEXT,
    mapped_role  TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX idx_scim_groups_external_id
    ON scim_groups (external_id)
    WHERE external_id IS NOT NULL;

CREATE TABLE scim_group_members (
    group_id   UUID NOT NULL REFERENCES scim_groups (id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, user_id)
);

CREATE INDEX idx_scim_group_members_user_id ON scim_group_members (user_id);
