-- 0031_external_secret_stores.down.sql
-- Revert external secret store columns and constraints on `secrets`.

DROP INDEX IF EXISTS idx_secrets_storage_backend;

ALTER TABLE secrets
    DROP CONSTRAINT IF EXISTS chk_secrets_storage_backend_fields;

-- Detach nullable foreign-key references before deleting external secret rows so
-- downgrade succeeds even when connections, sinks, or suggestions reference them.
UPDATE connections
   SET secret_id = NULL
 WHERE secret_id IN (SELECT id FROM secrets WHERE storage_backend <> 'internal_envelope');

UPDATE sinks
   SET secret_id = NULL
 WHERE secret_id IN (SELECT id FROM secrets WHERE storage_backend <> 'internal_envelope');

UPDATE classification_suggestions
   SET sample_secret_id = NULL
 WHERE sample_secret_id IN (SELECT id FROM secrets WHERE storage_backend <> 'internal_envelope');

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
