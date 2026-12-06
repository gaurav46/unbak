-- Reverts 0001_initial_schema.up.sql in reverse dependency order.

DROP TABLE IF EXISTS iceberg.iceberg_namespace_properties;
DROP TABLE IF EXISTS iceberg.iceberg_tables;
DROP SCHEMA IF EXISTS iceberg;

DROP TABLE IF EXISTS sample_access;

DROP TRIGGER IF EXISTS trg_audit_log_append_only ON audit_log;
DROP FUNCTION IF EXISTS reject_audit_log_mutation();
DROP TABLE IF EXISTS audit_log;

DROP TABLE IF EXISTS compliance_reports;
DROP TABLE IF EXISTS lineage_edges;
DROP TABLE IF EXISTS run_partitions;
DROP TABLE IF EXISTS runs;
DROP TABLE IF EXISTS pipelines;

DROP TABLE IF EXISTS approvals;
DROP TABLE IF EXISTS policy_versions;
DROP TABLE IF EXISTS policies;

DROP TABLE IF EXISTS entity_bindings;
DROP TABLE IF EXISTS entity_types;

DROP TABLE IF EXISTS classifications;
DROP TABLE IF EXISTS classification_suggestions;

DROP TABLE IF EXISTS doc_entries;
DROP TABLE IF EXISTS catalog_fks;
DROP TABLE IF EXISTS catalog_columns;
DROP TABLE IF EXISTS catalog_tables;

DROP TABLE IF EXISTS source_snapshots;
DROP TABLE IF EXISTS sinks;
DROP TABLE IF EXISTS connections;
DROP TABLE IF EXISTS secrets;

DROP TABLE IF EXISTS api_tokens;
DROP TABLE IF EXISTS role_bindings;
DROP TABLE IF EXISTS users;
