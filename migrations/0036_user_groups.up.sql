-- 0036_user_groups.up.sql
-- Add native user groups with RBAC role inheritance and optional OIDC IdP claim bindings.
-- Reversible via 0036_user_groups.down.sql.

CREATE TABLE user_groups (
    id             UUID PRIMARY KEY,
    slug           TEXT NOT NULL UNIQUE,
    display_name   TEXT NOT NULL,
    description    TEXT NOT NULL DEFAULT '',
    external_claim TEXT UNIQUE,
    created_by     UUID REFERENCES users (id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_user_groups_slug_non_empty CHECK (length(btrim(slug)) > 0),
    CONSTRAINT chk_user_groups_display_name_non_empty CHECK (length(btrim(display_name)) > 0),
    CONSTRAINT chk_user_groups_external_claim_non_empty CHECK (
        external_claim IS NULL OR length(btrim(external_claim)) > 0
    )
);

CREATE TABLE user_group_roles (
    group_id   UUID NOT NULL REFERENCES user_groups (id) ON DELETE CASCADE,
    role_name  TEXT NOT NULL REFERENCES roles (name) ON DELETE RESTRICT,
    PRIMARY KEY (group_id, role_name)
);

CREATE INDEX idx_user_group_roles_role_name ON user_group_roles (role_name);

CREATE TABLE user_group_members (
    group_id   UUID NOT NULL REFERENCES user_groups (id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    source     TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'oidc')),
    added_by   UUID REFERENCES users (id) ON DELETE SET NULL,
    added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, user_id)
);

CREATE INDEX idx_user_group_members_user_id ON user_group_members (user_id);
