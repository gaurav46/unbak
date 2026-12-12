-- Deduplicate existing column lineage rows per run and enforce uniqueness across partitions.
-- Reversible via 0003_lineage_edges_unique_index.down.sql.

DELETE FROM lineage_edges
WHERE id IN (
    SELECT id
    FROM (
        SELECT
            id,
            ROW_NUMBER() OVER (
                PARTITION BY run_id, source_table, source_column, rule, dest_table, dest_column
                ORDER BY created_at ASC, id ASC
            ) AS row_num
        FROM lineage_edges
    ) ranked
    WHERE ranked.row_num > 1
);

CREATE UNIQUE INDEX idx_lineage_edges_run_unique
    ON lineage_edges (run_id, source_table, source_column, rule, dest_table, dest_column);
