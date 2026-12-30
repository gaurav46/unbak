-- Revert 0033_pipeline_dead_letter_policy.up.sql.

ALTER TABLE compliance_reports
    DROP COLUMN IF EXISTS dead_letter_artifacts,
    DROP COLUMN IF EXISTS rejection_reasons,
    DROP COLUMN IF EXISTS rows_rejected;

ALTER TABLE run_partitions
    DROP COLUMN IF EXISTS dead_letter_artifacts,
    DROP COLUMN IF EXISTS rejection_reasons,
    DROP COLUMN IF EXISTS rows_rejected;

ALTER TABLE runs
    DROP COLUMN IF EXISTS rejection_reasons,
    DROP COLUMN IF EXISTS rows_rejected,
    DROP COLUMN IF EXISTS dead_letter_policy;

ALTER TABLE pipelines
    DROP COLUMN IF EXISTS dead_letter_policy;
