-- Reverts 0004_lineage_edges_unique_index.up.sql.

DROP INDEX IF EXISTS idx_lineage_edges_run_unique;
