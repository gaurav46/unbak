-- 0031_external_secret_stores.down.sql
-- Revert external secret store columns and constraints on `secrets`.

DROP INDEX IF EXISTS idx_secrets_storage_backend;

ALTER TABLE secrets
    DROP CONSTRAINT IF EXISTS chk_secrets_storage_backend_fields;

DELETE FROM secrets WHERE storage_backend <> 'internal_envelope';

ALTER TABLE secrets
    ALTER COLUMN kek_id SET NOT NULL,
    ALTER COLUMN dek_nonce SET NOT NULL,
    ALTER COLUMN wrapped_dek SET NOT NULL,
    ALTER COLUMN nonce SET NOT NULL,
    ALTER COLUMN ciphertext SET NOT NULL;

ALTER TABLE secrets
    DROP COLUMN IF EXISTS external_ref,
    DROP COLUMN IF EXISTS storage_backend;
