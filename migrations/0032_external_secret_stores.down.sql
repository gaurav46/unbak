-- 0032_external_secret_stores.down.sql
-- Revert external secret store columns and constraints on `secrets`.

DROP INDEX IF EXISTS idx_secrets_storage_backend;

ALTER TABLE secrets
    DROP CONSTRAINT IF EXISTS chk_secrets_storage_backend_fields;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM secrets WHERE storage_backend <> 'internal_envelope') THEN
        RAISE EXCEPTION 'cannot roll back 0032_external_secret_stores while external-backend secrets still exist';
    END IF;
END $$;

ALTER TABLE secrets
    ALTER COLUMN kek_id SET NOT NULL,
    ALTER COLUMN dek_nonce SET NOT NULL,
    ALTER COLUMN wrapped_dek SET NOT NULL,
    ALTER COLUMN nonce SET NOT NULL,
    ALTER COLUMN ciphertext SET NOT NULL;

ALTER TABLE secrets
    DROP COLUMN IF EXISTS external_ref,
    DROP COLUMN IF EXISTS storage_backend;
