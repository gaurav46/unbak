-- Migration 0019: Add nullable execution start and finish timestamps to run_partitions.
--
-- Records when a partition is leased (`started_at`) and when it completes or
-- permanently fails (`finished_at`) so operators can inspect per-table wall-clock
-- duration, per-partition execution duration, and throughput.

ALTER TABLE run_partitions
    ADD COLUMN started_at TIMESTAMPTZ,
    ADD COLUMN finished_at TIMESTAMPTZ;
