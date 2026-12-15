-- Add composite B-tree indexes on runs to match LIST_RUNS_SQL ordering
-- (ORDER BY started_at DESC, id DESC) across unfiltered, pipeline_id-filtered,
-- and status-filtered queries without full table sorts.

CREATE INDEX idx_runs_started_at_id
    ON runs (started_at DESC, id DESC);

CREATE INDEX idx_runs_pipeline_started_at_id
    ON runs (pipeline_id, started_at DESC, id DESC);

CREATE INDEX idx_runs_status_started_at_id
    ON runs (status, started_at DESC, id DESC);
