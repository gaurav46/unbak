-- Rollback custom sensitivity classification rule packs and `classifications:rules_manage` permission.

DROP INDEX IF EXISTS idx_custom_rule_packs_enabled;
DROP INDEX IF EXISTS ux_custom_rule_packs_name_lower;
DROP TABLE IF EXISTS custom_rule_packs;

DELETE FROM role_permissions WHERE permission = 'classifications:rules_manage';
DELETE FROM user_permission_overrides WHERE permission = 'classifications:rules_manage';

ALTER TABLE role_permissions
    DROP CONSTRAINT IF EXISTS role_permissions_permission_check;

ALTER TABLE role_permissions
    ADD CONSTRAINT role_permissions_permission_check CHECK (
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
