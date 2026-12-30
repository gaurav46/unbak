-- Add opt-in dead-letter capture policy to pipelines and runs, plus value-free
-- rejected-row counters, reason breakdowns, and dead-letter artifact references
-- on runs, run_partitions, and compliance_reports.
-- Reversible via 0035_pipeline_dead_letter_policy.down.sql.

ALTER TABLE pipelines
    ADD COLUMN IF NOT EXISTS dead_letter_policy JSONB;

ALTER TABLE runs
    ADD COLUMN IF NOT EXISTS dead_letter_policy JSONB,
    ADD COLUMN IF NOT EXISTS rows_rejected BIGINT NOT NULL DEFAULT 0 CHECK (rows_rejected >= 0),
    ADD COLUMN IF NOT EXISTS rejection_reasons JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE run_partitions
    ADD COLUMN IF NOT EXISTS rows_rejected BIGINT NOT NULL DEFAULT 0 CHECK (rows_rejected >= 0),
    ADD COLUMN IF NOT EXISTS rejection_reasons JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS dead_letter_artifacts JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE compliance_reports
    ADD COLUMN IF NOT EXISTS rows_rejected BIGINT NOT NULL DEFAULT 0 CHECK (rows_rejected >= 0),
    ADD COLUMN IF NOT EXISTS rejection_reasons JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS dead_letter_artifacts JSONB NOT NULL DEFAULT '[]'::jsonb;
