-- 0033_oauth_applications.up.sql
-- Add workspace-owned OAuth2 applications (client_credentials machine principals)
-- and link application-issued bearer tokens on `api_tokens`.

CREATE TABLE oauth_applications (
    id                         UUID PRIMARY KEY,
    name                       TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
    description                TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 256),
    client_id                  TEXT NOT NULL UNIQUE,
    client_secret_hash         TEXT NOT NULL,
    client_secret_tag          BYTEA NOT NULL CHECK (octet_length(client_secret_tag) = 32),
    previous_secret_hash       TEXT,
    previous_secret_tag        BYTEA CHECK (previous_secret_tag IS NULL OR octet_length(previous_secret_tag) = 32),
    previous_secret_expires_at TIMESTAMPTZ,
    scopes                     TEXT[] NOT NULL CHECK (cardinality(scopes) > 0),
    token_ttl_minutes          INTEGER NOT NULL DEFAULT 15 CHECK (token_ttl_minutes BETWEEN 5 AND 60),
    created_by                 UUID REFERENCES users (id) ON DELETE SET NULL,
    created_by_username        TEXT NOT NULL,
    created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at               TIMESTAMPTZ,
    revoked_at                 TIMESTAMPTZ,
    revoked_by                 UUID REFERENCES users (id) ON DELETE SET NULL,
    CONSTRAINT chk_oauth_applications_previous_secret_pair CHECK (
        (previous_secret_hash IS NULL AND previous_secret_tag IS NULL AND previous_secret_expires_at IS NULL)
        OR (previous_secret_hash IS NOT NULL AND previous_secret_tag IS NOT NULL AND previous_secret_expires_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX idx_oauth_applications_active_name_lower
    ON oauth_applications (lower(name))
    WHERE revoked_at IS NULL;

CREATE INDEX idx_oauth_applications_revoked_at
    ON oauth_applications (revoked_at);

ALTER TABLE api_tokens
    ALTER COLUMN user_id DROP NOT NULL,
    ADD COLUMN oauth_application_id UUID REFERENCES oauth_applications (id) ON DELETE CASCADE;

ALTER TABLE api_tokens
    ADD CONSTRAINT chk_api_tokens_principal CHECK (
        (user_id IS NOT NULL AND oauth_application_id IS NULL)
        OR (user_id IS NULL AND oauth_application_id IS NOT NULL)
    );

CREATE INDEX idx_api_tokens_oauth_application_id
    ON api_tokens (oauth_application_id)
    WHERE oauth_application_id IS NOT NULL;
