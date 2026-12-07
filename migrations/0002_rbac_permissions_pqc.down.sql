-- Reverts 0002_rbac_permissions_pqc.up.sql in reverse dependency order.

ALTER TABLE secrets
    DROP COLUMN IF EXISTS pqc_key_id,
    DROP COLUMN IF EXISTS kem_ciphertext;

ALTER TABLE api_tokens
    DROP COLUMN IF EXISTS pqc_signature_b64,
    DROP COLUMN IF EXISTS pqc_key_id;

ALTER TABLE audit_log
    DROP COLUMN IF EXISTS pqc_signature_b64,
    DROP COLUMN IF EXISTS pqc_algorithm,
    DROP COLUMN IF EXISTS pqc_key_id;

DROP TABLE IF EXISTS pqc_keys;

DROP TABLE IF EXISTS user_permission_overrides;

ALTER TABLE role_bindings
    DROP CONSTRAINT IF EXISTS fk_role_bindings_role;

ALTER TABLE role_bindings
    ADD CONSTRAINT role_bindings_role_check
    CHECK (role IN ('viewer', 'data_steward', 'approver', 'operator', 'admin'));

DROP TABLE IF EXISTS role_permissions;
DROP TABLE IF EXISTS roles;
