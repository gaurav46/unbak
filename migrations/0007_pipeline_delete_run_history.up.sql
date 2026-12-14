-- Preserve historical runs, compliance reports, and column lineage when a pipeline is deleted.
--
-- Snapshots the pipeline name onto each run row, allows `runs.pipeline_id` to become NULL, and
-- replaces the `runs_pipeline_id_fkey` foreign key with `ON DELETE SET NULL`.

ALTER TABLE runs
    ADD COLUMN pipeline_name TEXT;

UPDATE runs AS r
SET pipeline_name = p.name
FROM pipelines AS p
WHERE r.pipeline_id = p.id
  AND r.pipeline_name IS NULL;

ALTER TABLE runs
    ALTER COLUMN pipeline_id DROP NOT NULL;

ALTER TABLE runs
    DROP CONSTRAINT runs_pipeline_id_fkey;

ALTER TABLE runs
    ADD CONSTRAINT runs_pipeline_id_fkey
        FOREIGN KEY (pipeline_id)
        REFERENCES pipelines (id)
        ON DELETE SET NULL;
