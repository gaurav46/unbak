-- Roll back soft-archive metadata on policies.

DROP INDEX IF EXISTS idx_policies_archived_at;
DROP INDEX IF EXISTS uq_policies_active_name;

ALTER TABLE policies
    ADD CONSTRAINT policies_name_key UNIQUE (name);

ALTER TABLE policies
    DROP COLUMN IF EXISTS archived_by,
    DROP COLUMN IF EXISTS archived_at;
