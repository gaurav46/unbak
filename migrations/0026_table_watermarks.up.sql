-- Migration 0026: Persist committed per-pipeline, per-table watermarks for
-- incremental table sync mode.
-- Watermark state lives per pipeline binding so resetting a watermark triggers
-- a fresh full load without mutating or re-approving the immutable policy version.
-- Reversible via 0026_table_watermarks.down.sql.

CREATE TABLE IF NOT EXISTS pipeline_table_watermarks (
    pipeline_id UUID NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
    schema_name TEXT NOT NULL,
    table_name TEXT NOT NULL,
    watermark_column TEXT NOT NULL,
    watermark_value TEXT NOT NULL,
    watermark_type TEXT NOT NULL,
    last_run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
    last_delta_rows BIGINT NOT NULL DEFAULT 0 CHECK (last_delta_rows >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reset_at TIMESTAMPTZ,
    reset_by TEXT,
    PRIMARY KEY (pipeline_id, schema_name, table_name)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_table_watermarks_pipeline
    ON pipeline_table_watermarks (pipeline_id, updated_at DESC);
