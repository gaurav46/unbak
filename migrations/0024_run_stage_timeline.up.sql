-- Migration 0024: Add stage timeline timestamps, topological wave order, and
-- bounded per-attempt execution history to runs and run_partitions.
-- Reversible via 0024_run_stage_timeline.down.sql.

ALTER TABLE runs
    ADD COLUMN IF NOT EXISTS commit_started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS commit_finished_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS post_job_started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS wave_order JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE run_partitions
    ADD COLUMN IF NOT EXISTS wave_index INT CHECK (wave_index IS NULL OR wave_index >= 0),
    ADD COLUMN IF NOT EXISTS attempt_history JSONB NOT NULL DEFAULT '[]'::jsonb;
