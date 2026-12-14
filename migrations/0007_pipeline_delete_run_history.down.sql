-- Roll back pipeline deletion run-history preservation.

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
