-- 0040_workspaces.up.sql
-- Add first-class workspaces, workspace-scoped RBAC bindings (direct members,
-- group-inherited roles, and permission overrides), workspace_id ownership on
-- workspace-scoped resources, per-workspace name uniqueness constraints, and
-- automatic backfill into the default workspace.
-- Reversible via 0040_workspaces.down.sql.

-- ---------------------------------------------------------------------------
-- 1. Workspaces table & default workspace seed
-- ---------------------------------------------------------------------------

CREATE TABLE workspaces (
    id           UUID PRIMARY KEY,
    slug         TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_by   UUID REFERENCES users (id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    archived_at  TIMESTAMPTZ,
    archived_by  UUID REFERENCES users (id) ON DELETE SET NULL,
    CONSTRAINT chk_workspaces_slug_non_empty CHECK (length(btrim(slug)) > 0),
    CONSTRAINT chk_workspaces_display_name_non_empty CHECK (length(btrim(display_name)) > 0)
);

CREATE INDEX idx_workspaces_status ON workspaces (status, created_at ASC, id ASC);

INSERT INTO workspaces (id, slug, display_name, description, status)
VALUES (
    '00000000-0000-0000-0000-000000000001',
    'default',
    'Default Workspace',
    'Default workspace created automatically during migration.',
    'active'
)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Workspace-scoped RBAC bindings (users, groups, overrides)
-- ---------------------------------------------------------------------------

CREATE TABLE workspace_members (
    workspace_id UUID NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id      UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role_name    TEXT NOT NULL REFERENCES roles (name) ON DELETE RESTRICT,
    granted_by   UUID REFERENCES users (id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id, role_name)
);

CREATE INDEX idx_workspace_members_user_id ON workspace_members (user_id);
CREATE INDEX idx_workspace_members_role_name ON workspace_members (role_name);

CREATE TABLE workspace_group_roles (
    workspace_id UUID NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    group_id     UUID NOT NULL REFERENCES user_groups (id) ON DELETE CASCADE,
    role_name    TEXT NOT NULL REFERENCES roles (name) ON DELETE RESTRICT,
    granted_by   UUID REFERENCES users (id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, group_id, role_name)
);

CREATE INDEX idx_workspace_group_roles_group_id ON workspace_group_roles (group_id);
CREATE INDEX idx_workspace_group_roles_role_name ON workspace_group_roles (role_name);

CREATE TABLE workspace_permission_overrides (
    workspace_id UUID NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id      UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    permission   TEXT NOT NULL,
    effect       TEXT NOT NULL CHECK (effect IN ('grant', 'deny')),
    reason       TEXT NOT NULL DEFAULT '',
    updated_by   UUID REFERENCES users (id) ON DELETE SET NULL,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id, permission)
);

CREATE INDEX idx_workspace_permission_overrides_user_id
    ON workspace_permission_overrides (user_id);

-- Backfill existing user role bindings into the default workspace.
INSERT INTO workspace_members (workspace_id, user_id, role_name, granted_by, created_at)
SELECT
    '00000000-0000-0000-0000-000000000001',
    rb.user_id,
    rb.role,
    rb.granted_by,
    rb.created_at
FROM role_bindings rb
JOIN roles r ON r.name = rb.role
ON CONFLICT (workspace_id, user_id, role_name) DO NOTHING;

-- Backfill existing group role bindings into the default workspace.
INSERT INTO workspace_group_roles (workspace_id, group_id, role_name)
SELECT
    '00000000-0000-0000-0000-000000000001',
    ugr.group_id,
    ugr.role_name
FROM user_group_roles ugr
ON CONFLICT (workspace_id, group_id, role_name) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. Assign workspace-owned resources to a workspace and scope uniqueness
-- ---------------------------------------------------------------------------

-- Secrets
ALTER TABLE secrets
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
ALTER TABLE secrets DROP CONSTRAINT IF EXISTS secrets_name_key;
ALTER TABLE secrets ADD CONSTRAINT ux_secrets_workspace_name UNIQUE (workspace_id, name);
CREATE INDEX IF NOT EXISTS idx_secrets_workspace_id ON secrets (workspace_id);

-- Connections
ALTER TABLE connections
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_name_key;
ALTER TABLE connections ADD CONSTRAINT ux_connections_workspace_name UNIQUE (workspace_id, name);
CREATE INDEX IF NOT EXISTS idx_connections_workspace_id ON connections (workspace_id);

-- Sinks
ALTER TABLE sinks
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
ALTER TABLE sinks DROP CONSTRAINT IF EXISTS sinks_name_key;
ALTER TABLE sinks ADD CONSTRAINT ux_sinks_workspace_name UNIQUE (workspace_id, name);
CREATE INDEX IF NOT EXISTS idx_sinks_workspace_id ON sinks (workspace_id);

-- Policies (preserve 0012_policy_archive soft-archive uniqueness per workspace)
ALTER TABLE policies
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
DROP INDEX IF EXISTS uq_policies_active_name;
CREATE UNIQUE INDEX uq_policies_workspace_active_name
    ON policies (workspace_id, name)
    WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_policies_workspace_id ON policies (workspace_id);

-- Pipelines
ALTER TABLE pipelines
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
ALTER TABLE pipelines DROP CONSTRAINT IF EXISTS pipelines_name_key;
ALTER TABLE pipelines ADD CONSTRAINT ux_pipelines_workspace_name UNIQUE (workspace_id, name);
CREATE INDEX IF NOT EXISTS idx_pipelines_workspace_id ON pipelines (workspace_id);

-- Runs
ALTER TABLE runs
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_runs_workspace_id ON runs (workspace_id, started_at DESC, id DESC);

-- Transform presets
ALTER TABLE transform_presets
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
DROP INDEX IF EXISTS ux_transform_presets_name_lower;
CREATE UNIQUE INDEX ux_transform_presets_workspace_name_lower
    ON transform_presets (workspace_id, lower(name));
CREATE INDEX IF NOT EXISTS idx_transform_presets_workspace_id ON transform_presets (workspace_id);

-- Custom classification rule packs
ALTER TABLE custom_rule_packs
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
DROP INDEX IF EXISTS ux_custom_rule_packs_name_lower;
CREATE UNIQUE INDEX ux_custom_rule_packs_workspace_name_lower
    ON custom_rule_packs (workspace_id, lower(name));
CREATE INDEX IF NOT EXISTS idx_custom_rule_packs_workspace_id ON custom_rule_packs (workspace_id);

-- Pipeline tags
ALTER TABLE pipeline_tags
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
DROP INDEX IF EXISTS idx_pipeline_tags_name_lower;
CREATE UNIQUE INDEX idx_pipeline_tags_workspace_name_lower
    ON pipeline_tags (workspace_id, LOWER(name));
CREATE INDEX IF NOT EXISTS idx_pipeline_tags_workspace_id ON pipeline_tags (workspace_id);

-- Catalog documentation entries
ALTER TABLE doc_entries
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
ALTER TABLE doc_entries DROP CONSTRAINT IF EXISTS doc_entries_object_ref_key;
ALTER TABLE doc_entries ADD CONSTRAINT ux_doc_entries_workspace_object_ref UNIQUE (workspace_id, object_ref);
CREATE INDEX IF NOT EXISTS idx_doc_entries_workspace_id ON doc_entries (workspace_id);

-- Audit log (metadata-only column default avoids firing trg_audit_log_append_only)
ALTER TABLE audit_log
    ADD COLUMN IF NOT EXISTS workspace_id UUID NOT NULL
        DEFAULT '00000000-0000-0000-0000-000000000001'
        REFERENCES workspaces (id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS idx_audit_log_workspace_seq ON audit_log (workspace_id, seq);

-- Optional workspace pinning on API tokens (NULL defaults to the default workspace for legacy tokens).
-- Cascade on workspace deletion so a pinned token can never widen to another workspace.
ALTER TABLE api_tokens
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces (id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_api_tokens_workspace_id ON api_tokens (workspace_id);
