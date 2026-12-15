-- Add soft-archive metadata to policies and scope name uniqueness to active policies.
-- Reversible via 0012_policy_archive.down.sql.

ALTER TABLE policies
    ADD COLUMN archived_at TIMESTAMPTZ,
    ADD COLUMN archived_by UUID REFERENCES users (id) ON DELETE SET NULL;

ALTER TABLE policies
    DROP CONSTRAINT IF EXISTS policies_name_key;

CREATE UNIQUE INDEX uq_policies_active_name
    ON policies (name)
    WHERE archived_at IS NULL;

CREATE INDEX idx_policies_archived_at
    ON policies (archived_at)
    WHERE archived_at IS NOT NULL;
