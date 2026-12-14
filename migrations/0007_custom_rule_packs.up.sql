-- Custom sensitivity classification rule packs and `classifications:rules_manage` RBAC permission.
-- Reversible via 0007_custom_rule_packs.down.sql.
-- Design references:
--   - docs/adr/0006-deny-by-default-policies.md
--   - docs/adr/0012-rbac-permissions-and-pqc.md

-- ---------------------------------------------------------------------------
-- 1. Extend RBAC permission CHECK constraints and seed built-in roles
-- ---------------------------------------------------------------------------

ALTER TABLE role_permissions
    DROP CONSTRAINT IF EXISTS role_permissions_permission_check;

ALTER TABLE role_permissions
    ADD CONSTRAINT role_permissions_permission_check CHECK (
        permission IN (
            'catalog:read',
            'connections:manage',
            'docs:write',
            'classifications:review',
            'classifications:rules_manage',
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
    );

ALTER TABLE user_permission_overrides
    DROP CONSTRAINT IF EXISTS user_permission_overrides_permission_check;

ALTER TABLE user_permission_overrides
    ADD CONSTRAINT user_permission_overrides_permission_check CHECK (
        permission IN (
            'catalog:read',
            'connections:manage',
            'docs:write',
            'classifications:review',
            'classifications:rules_manage',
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
    );

-- Grant `classifications:rules_manage` by default to Data Steward and Admin roles.
INSERT INTO role_permissions (role_id, permission) VALUES
    ('00000000-0000-0000-0000-000000000102', 'classifications:rules_manage'),
    ('00000000-0000-0000-0000-000000000105', 'classifications:rules_manage')
ON CONFLICT (role_id, permission) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Custom Sensitivity Rule Packs
-- ---------------------------------------------------------------------------

CREATE TABLE custom_rule_packs (
    id          UUID PRIMARY KEY,
    name        TEXT NOT NULL,
    version     TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    rules       JSONB NOT NULL,
    enabled     BOOLEAN NOT NULL DEFAULT TRUE,
    created_by  UUID REFERENCES users (id) ON DELETE SET NULL,
    updated_by  UUID REFERENCES users (id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ux_custom_rule_packs_name_lower
    ON custom_rule_packs (lower(name));

CREATE INDEX idx_custom_rule_packs_enabled
    ON custom_rule_packs (enabled, created_at ASC, id ASC);
