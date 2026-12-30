-- 0036_oauth_applications.down.sql
-- Revert workspace-owned OAuth2 applications and api_tokens.oauth_application_id.

DROP INDEX IF EXISTS idx_api_tokens_oauth_application_id;

ALTER TABLE api_tokens
    DROP CONSTRAINT IF EXISTS chk_api_tokens_principal;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM api_tokens WHERE oauth_application_id IS NOT NULL) THEN
        RAISE EXCEPTION 'cannot roll back 0036_oauth_applications while OAuth2 application tokens still exist';
    END IF;
END $$;

ALTER TABLE api_tokens
    DROP COLUMN IF EXISTS oauth_application_id,
    ALTER COLUMN user_id SET NOT NULL;

DROP INDEX IF EXISTS idx_oauth_applications_revoked_at;
DROP INDEX IF EXISTS idx_oauth_applications_active_name_lower;

DROP TABLE IF EXISTS oauth_applications;
