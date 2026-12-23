-- Roll back permission-subset scopes and last-used tracking on api_tokens.

ALTER TABLE api_tokens
    DROP CONSTRAINT IF EXISTS api_tokens_scopes_non_empty,
    DROP COLUMN IF EXISTS last_used_at,
    DROP COLUMN IF EXISTS scopes;
