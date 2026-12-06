//! Canonical PostgreSQL query definitions and embedded reversible SQL migrations matching
//! `migrations/0001_initial_schema.up.sql` and `migrations/0001_initial_schema.down.sql`.
//!
//! These queries are the single source of truth for the PostgreSQL metadata store adapter,
//! including `FOR UPDATE SKIP LOCKED` partition leasing (ADR 0010) and append-only hash-chained
//! audit insertion.

/// Embedded SQL for `migrations/0001_initial_schema.up.sql`.
pub const MIGRATION_0001_UP: &str = include_str!("../../../migrations/0001_initial_schema.up.sql");

/// Embedded SQL for `migrations/0001_initial_schema.down.sql`.
pub const MIGRATION_0001_DOWN: &str =
    include_str!("../../../migrations/0001_initial_schema.down.sql");

/// Atomically lease the next pending or expired-lease partition using `FOR UPDATE SKIP LOCKED`.
///
/// Parameters:
/// - `$1`: `worker_id` (`TEXT`)
/// - `$2`: `lease_ttl_secs` (`BIGINT`)
/// - `$3`: optional `run_id` (`UUID`, nullable)
pub const LEASE_NEXT_PARTITION_SQL: &str = r#"
WITH candidate AS (
    SELECT id
    FROM run_partitions
    WHERE ($3::uuid IS NULL OR run_id = $3)
      AND (
          status = 'pending'
          OR (status = 'leased' AND lease_expires_at <= now())
      )
      AND attempts < max_attempts
    ORDER BY created_at ASC, id ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1
)
UPDATE run_partitions rp
SET status = 'leased',
    lease_owner = $1,
    lease_expires_at = now() + make_interval(secs => $2),
    attempts = rp.attempts + 1,
    updated_at = now()
FROM candidate
WHERE rp.id = candidate.id
RETURNING rp.*;
"#;

/// Renew the lease and optionally persist a value-free checkpoint for an active worker partition.
///
/// Parameters:
/// - `$1`: `partition_row_id` (`UUID`)
/// - `$2`: `worker_id` (`TEXT`)
/// - `$3`: `lease_ttl_secs` (`BIGINT`)
/// - `$4`: optional `checkpoint` (`JSONB`)
pub const HEARTBEAT_PARTITION_SQL: &str = r#"
UPDATE run_partitions
SET lease_expires_at = now() + make_interval(secs => $3),
    checkpoint = COALESCE($4, checkpoint),
    updated_at = now()
WHERE id = $1
  AND status = 'leased'
  AND lease_owner = $2
RETURNING *;
"#;

/// Idempotently complete a leased partition and persist its write manifest before releasing the
/// lease (ADR 0010).
///
/// Parameters:
/// - `$1`: `partition_row_id` (`UUID`)
/// - `$2`: `worker_id` (`TEXT`)
/// - `$3`: `write_manifest` (`JSONB`)
pub const COMPLETE_PARTITION_SQL: &str = r#"
UPDATE run_partitions
SET status = 'completed',
    write_manifest = $3,
    lease_owner = NULL,
    lease_expires_at = NULL,
    updated_at = now()
WHERE id = $1
  AND (
      (status = 'leased' AND lease_owner = $2)
      OR (status = 'completed' AND write_manifest = $3)
  )
RETURNING *;
"#;

/// Record a partition failure, returning it to `pending` when `retryable` and retries remain, or
/// marking it permanently `failed`.
///
/// Parameters:
/// - `$1`: `partition_row_id` (`UUID`)
/// - `$2`: `worker_id` (`TEXT`)
/// - `$3`: `retryable` (`BOOLEAN`)
/// - `$4`: `error_kind` (`TEXT`)
/// - `$5`: `error_detail` (`TEXT`)
pub const FAIL_PARTITION_SQL: &str = r#"
UPDATE run_partitions
SET status = CASE
        WHEN $3 AND attempts < max_attempts THEN 'pending'
        ELSE 'failed'
    END,
    lease_owner = NULL,
    lease_expires_at = NULL,
    error_kind = $4,
    error_detail = $5,
    updated_at = now()
WHERE id = $1
  AND status = 'leased'
  AND lease_owner = $2
RETURNING *;
"#;

/// Append an entry to the hash-chained `audit_log` table.
pub const APPEND_AUDIT_LOG_SQL: &str = r#"
INSERT INTO audit_log (
    id, occurred_at, actor_id, actor_role, action,
    resource_kind, resource_id, metadata, prev_hash, entry_hash
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
RETURNING seq, id, occurred_at, actor_id, actor_role, action,
          resource_kind, resource_id, metadata, prev_hash, entry_hash;
"#;

/// Insert an envelope-encrypted secret row (never plaintext, ADR 0008).
pub const INSERT_SECRET_SQL: &str = r#"
INSERT INTO secrets (
    id, name, purpose, ciphertext, nonce, wrapped_dek, dek_nonce,
    kek_id, algorithm, version, created_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
RETURNING id, name, purpose, kek_id, algorithm, version, created_by, created_at, rotated_at;
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_contains_all_architecture_tables_and_reverts_cleanly() {
        let required_tables = [
            "users",
            "role_bindings",
            "api_tokens",
            "secrets",
            "connections",
            "sinks",
            "source_snapshots",
            "catalog_tables",
            "catalog_columns",
            "catalog_fks",
            "doc_entries",
            "classification_suggestions",
            "classifications",
            "entity_types",
            "entity_bindings",
            "policies",
            "policy_versions",
            "approvals",
            "pipelines",
            "runs",
            "run_partitions",
            "lineage_edges",
            "compliance_reports",
            "audit_log",
            "sample_access",
        ];

        for table in required_tables {
            assert!(
                MIGRATION_0001_UP.contains(&format!("CREATE TABLE {table} ")),
                "up migration missing table `{table}`"
            );
            assert!(
                MIGRATION_0001_DOWN.contains(&format!("DROP TABLE IF EXISTS {table};")),
                "down migration missing drop for `{table}`"
            );
        }

        // Built-in entity types seeded.
        assert!(MIGRATION_0001_UP.contains("'patient'"));
        assert!(MIGRATION_0001_UP.contains("'member'"));
        // Iceberg SQL catalog schema included and reverted.
        assert!(MIGRATION_0001_UP.contains("CREATE SCHEMA IF NOT EXISTS iceberg;"));
        assert!(MIGRATION_0001_DOWN.contains("DROP SCHEMA IF EXISTS iceberg;"));
        // Audit log append-only trigger enforced and reverted.
        assert!(MIGRATION_0001_UP.contains("trg_audit_log_append_only"));
        assert!(MIGRATION_0001_DOWN.contains("DROP TRIGGER IF EXISTS trg_audit_log_append_only"));
        // Lease SQL uses FOR UPDATE SKIP LOCKED.
        assert!(LEASE_NEXT_PARTITION_SQL.contains("FOR UPDATE SKIP LOCKED"));
    }
}
