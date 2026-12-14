-- Roll back pipeline deletion run-history preservation.

-- Remove compliance_reports referencing orphaned runs first to satisfy
-- compliance_reports.run_id ON DELETE RESTRICT before deleting orphaned runs.
DELETE FROM compliance_reports
WHERE run_id IN (
    SELECT id FROM runs WHERE pipeline_id IS NULL
);

DELETE FROM runs
WHERE pipeline_id IS NULL;

ALTER TABLE runs
    DROP CONSTRAINT IF EXISTS runs_pipeline_id_fkey;

ALTER TABLE runs
    ADD CONSTRAINT runs_pipeline_id_fkey
        FOREIGN KEY (pipeline_id)
        REFERENCES pipelines (id);

ALTER TABLE runs
    ALTER COLUMN pipeline_id SET NOT NULL;

ALTER TABLE runs
    DROP COLUMN IF EXISTS pipeline_name;
