-- Rollback SCIM 2.0 Users and Groups provisioning schema.

DROP INDEX IF EXISTS idx_scim_group_members_user_id;
DROP TABLE IF EXISTS scim_group_members;

DROP INDEX IF EXISTS idx_scim_groups_external_id;
DROP TABLE IF EXISTS scim_groups;

DROP INDEX IF EXISTS idx_scim_tokens_active;
DROP TABLE IF EXISTS scim_tokens;

DROP INDEX IF EXISTS idx_users_scim_external_id;
ALTER TABLE users
    DROP COLUMN IF EXISTS scim_external_id,
    DROP COLUMN IF EXISTS provisioning_source;
