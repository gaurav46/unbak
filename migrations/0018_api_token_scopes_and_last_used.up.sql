-- Add permission-subset scopes and throttled last-used tracking to personal API tokens.
-- Legacy tokens keep `scopes IS NULL` (full live-permission inheritance until revoked or expired).
-- Reversible via 0018_api_token_scopes_and_last_used.down.sql.

ALTER TABLE api_tokens
    ADD COLUMN scopes TEXT[],
    ADD COLUMN last_used_at TIMESTAMPTZ,
    ADD CONSTRAINT api_tokens_scopes_non_empty CHECK (
        scopes IS NULL OR cardinality(scopes) > 0
    );
