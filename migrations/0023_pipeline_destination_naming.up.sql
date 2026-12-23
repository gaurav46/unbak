-- Add Airbyte-style destination namespace mode, format, and table prefix
-- configuration to pipelines, plus snapshotted destination targets on runs.
-- Reversible via 0023_pipeline_destination_naming.down.sql.

ALTER TABLE pipelines
    ADD COLUMN IF NOT EXISTS destination_namespace_mode TEXT NOT NULL DEFAULT 'destination_defined'
        CHECK (destination_namespace_mode IN ('destination_defined', 'source_defined', 'custom')),
    ADD COLUMN IF NOT EXISTS destination_namespace_format TEXT,
    ADD COLUMN IF NOT EXISTS destination_table_prefix TEXT;

ALTER TABLE runs
    ADD COLUMN IF NOT EXISTS destination_namespace_mode TEXT
        CHECK (
            destination_namespace_mode IS NULL
            OR destination_namespace_mode IN ('destination_defined', 'source_defined', 'custom')
        ),
    ADD COLUMN IF NOT EXISTS destination_namespace_format TEXT,
    ADD COLUMN IF NOT EXISTS destination_table_prefix TEXT,
    ADD COLUMN IF NOT EXISTS destination_targets JSONB NOT NULL DEFAULT '[]'::jsonb;
