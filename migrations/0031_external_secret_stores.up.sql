-- 0031_external_secret_stores.up.sql
-- Add external secret store backend and reference pointer support to `secrets`
-- (AWS Secrets Manager, Google Cloud Secret Manager, Azure Key Vault, HashiCorp Vault).

ALTER TABLE secrets
    ADD COLUMN storage_backend TEXT NOT NULL DEFAULT 'internal_envelope'
        CHECK (storage_backend IN (
            'internal_envelope',
            'aws_secrets_manager',
            'gcp_secret_manager',
            'azure_key_vault',
            'hashicorp_vault'
        )),
    ADD COLUMN external_ref TEXT;

ALTER TABLE secrets
    ALTER COLUMN ciphertext DROP NOT NULL,
    ALTER COLUMN nonce DROP NOT NULL,
    ALTER COLUMN wrapped_dek DROP NOT NULL,
    ALTER COLUMN dek_nonce DROP NOT NULL,
    ALTER COLUMN kek_id DROP NOT NULL;

ALTER TABLE secrets
    ADD CONSTRAINT chk_secrets_storage_backend_fields CHECK (
        (
            storage_backend = 'internal_envelope'
            AND external_ref IS NULL
            AND ciphertext IS NOT NULL
            AND nonce IS NOT NULL
            AND wrapped_dek IS NOT NULL
            AND dek_nonce IS NOT NULL
            AND kek_id IS NOT NULL
        )
        OR (
            storage_backend <> 'internal_envelope'
            AND external_ref IS NOT NULL
            AND length(btrim(external_ref)) > 0
            AND ciphertext IS NULL
            AND nonce IS NULL
            AND wrapped_dek IS NULL
            AND dek_nonce IS NULL
            AND kek_id IS NULL
        )
    );

CREATE INDEX idx_secrets_storage_backend ON secrets (storage_backend);
