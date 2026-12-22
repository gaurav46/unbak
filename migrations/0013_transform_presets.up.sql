-- Workspace-scoped custom column transform presets.
-- Reversible via 0013_transform_presets.down.sql.
-- Design references:
--   - docs/adr/0006-deny-by-default-policies.md
--   - docs/adr/0008-envelope-encryption-keys.md

CREATE TABLE transform_presets (
    id               UUID PRIMARY KEY,
    name             TEXT NOT NULL,
    description      TEXT NOT NULL DEFAULT '',
    action           TEXT NOT NULL CHECK (
        action IN (
            'keep',
            'drop',
            'null',
            'redact',
            'tokenize',
            'fake',
            'date_shift',
            'generalize',
            'cast'
        )
    ),
    key_name         TEXT,
    transform_params JSONB,
    created_by       UUID REFERENCES users (id) ON DELETE SET NULL,
    updated_by       UUID REFERENCES users (id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ux_transform_presets_name_lower
    ON transform_presets (lower(name));

CREATE INDEX idx_transform_presets_created_at
    ON transform_presets (created_at ASC, id ASC);
