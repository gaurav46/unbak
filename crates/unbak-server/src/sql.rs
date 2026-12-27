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

/// Embedded SQL for `migrations/0002_rbac_permissions_pqc.up.sql`.
pub const MIGRATION_0002_UP: &str =
    include_str!("../../../migrations/0002_rbac_permissions_pqc.up.sql");

/// Embedded SQL for `migrations/0002_rbac_permissions_pqc.down.sql`.
pub const MIGRATION_0002_DOWN: &str =
    include_str!("../../../migrations/0002_rbac_permissions_pqc.down.sql");

/// Embedded SQL for `migrations/0003_pipeline_policy_bindings.up.sql`.
pub const MIGRATION_0003_UP: &str =
    include_str!("../../../migrations/0003_pipeline_policy_bindings.up.sql");

/// Embedded SQL for `migrations/0003_pipeline_policy_bindings.down.sql`.
pub const MIGRATION_0003_DOWN: &str =
    include_str!("../../../migrations/0003_pipeline_policy_bindings.down.sql");

/// Embedded SQL for `migrations/0004_lineage_edges_unique_index.up.sql`.
pub const MIGRATION_0004_UP: &str =
    include_str!("../../../migrations/0004_lineage_edges_unique_index.up.sql");

/// Embedded SQL for `migrations/0004_lineage_edges_unique_index.down.sql`.
pub const MIGRATION_0004_DOWN: &str =
    include_str!("../../../migrations/0004_lineage_edges_unique_index.down.sql");

/// Embedded SQL for `migrations/0005_discovery_jobs.up.sql`.
pub const MIGRATION_0005_UP: &str = include_str!("../../../migrations/0005_discovery_jobs.up.sql");

/// Embedded SQL for `migrations/0005_discovery_jobs.down.sql`.
pub const MIGRATION_0005_DOWN: &str =
    include_str!("../../../migrations/0005_discovery_jobs.down.sql");

/// Embedded SQL for `migrations/0006_audit_log_filter_indexes.up.sql`.
pub const MIGRATION_0006_UP: &str =
    include_str!("../../../migrations/0006_audit_log_filter_indexes.up.sql");

/// Embedded SQL for `migrations/0006_audit_log_filter_indexes.down.sql`.
pub const MIGRATION_0006_DOWN: &str =
    include_str!("../../../migrations/0006_audit_log_filter_indexes.down.sql");

/// Embedded SQL for `migrations/0007_runs_list_indexes.up.sql`.
pub const MIGRATION_0007_UP: &str =
    include_str!("../../../migrations/0007_runs_list_indexes.up.sql");

/// Embedded SQL for `migrations/0007_runs_list_indexes.down.sql`.
pub const MIGRATION_0007_DOWN: &str =
    include_str!("../../../migrations/0007_runs_list_indexes.down.sql");

/// Embedded SQL for `migrations/0008_pipeline_delete_run_history.up.sql`.
pub const MIGRATION_0008_UP: &str =
    include_str!("../../../migrations/0008_pipeline_delete_run_history.up.sql");

/// Embedded SQL for `migrations/0008_pipeline_delete_run_history.down.sql`.
pub const MIGRATION_0008_DOWN: &str =
    include_str!("../../../migrations/0008_pipeline_delete_run_history.down.sql");

/// Embedded SQL for `migrations/0009_pipeline_schedule_state.up.sql`.
pub const MIGRATION_0009_UP: &str =
    include_str!("../../../migrations/0009_pipeline_schedule_state.up.sql");

/// Embedded SQL for `migrations/0009_pipeline_schedule_state.down.sql`.
pub const MIGRATION_0009_DOWN: &str =
    include_str!("../../../migrations/0009_pipeline_schedule_state.down.sql");

/// Embedded SQL for `migrations/0010_schema_changes.up.sql`.
pub const MIGRATION_0010_UP: &str = include_str!("../../../migrations/0010_schema_changes.up.sql");

/// Embedded SQL for `migrations/0010_schema_changes.down.sql`.
pub const MIGRATION_0010_DOWN: &str =
    include_str!("../../../migrations/0010_schema_changes.down.sql");

/// Embedded SQL for `migrations/0011_custom_rule_packs.up.sql`.
pub const MIGRATION_0011_UP: &str =
    include_str!("../../../migrations/0011_custom_rule_packs.up.sql");

/// Embedded SQL for `migrations/0011_custom_rule_packs.down.sql`.
pub const MIGRATION_0011_DOWN: &str =
    include_str!("../../../migrations/0011_custom_rule_packs.down.sql");

/// Embedded SQL for `migrations/0012_policy_archive.up.sql`.
pub const MIGRATION_0012_UP: &str = include_str!("../../../migrations/0012_policy_archive.up.sql");

/// Embedded SQL for `migrations/0012_policy_archive.down.sql`.
pub const MIGRATION_0012_DOWN: &str =
    include_str!("../../../migrations/0012_policy_archive.down.sql");

/// Embedded SQL for `migrations/0013_pipeline_failure_thresholds.up.sql`.
pub const MIGRATION_0013_UP: &str =
    include_str!("../../../migrations/0013_pipeline_failure_thresholds.up.sql");

/// Embedded SQL for `migrations/0013_pipeline_failure_thresholds.down.sql`.
pub const MIGRATION_0013_DOWN: &str =
    include_str!("../../../migrations/0013_pipeline_failure_thresholds.down.sql");

/// Embedded SQL for `migrations/0014_pipeline_schedule_timezone.up.sql`.
pub const MIGRATION_0014_UP: &str =
    include_str!("../../../migrations/0014_pipeline_schedule_timezone.up.sql");

/// Embedded SQL for `migrations/0014_pipeline_schedule_timezone.down.sql`.
pub const MIGRATION_0014_DOWN: &str =
    include_str!("../../../migrations/0014_pipeline_schedule_timezone.down.sql");

/// Embedded SQL for `migrations/0015_run_logs.up.sql`.
pub const MIGRATION_0015_UP: &str = include_str!("../../../migrations/0015_run_logs.up.sql");

/// Embedded SQL for `migrations/0015_run_logs.down.sql`.
pub const MIGRATION_0015_DOWN: &str = include_str!("../../../migrations/0015_run_logs.down.sql");

/// Ensure a `run_log_meta` row exists and lock it for monotonic `seq` allocation.
pub const UPSERT_AND_LOCK_RUN_LOG_META_SQL: &str = r#"
INSERT INTO run_log_meta (run_id, next_seq, truncated, dropped_count, updated_at)
VALUES ($1, 1, FALSE, 0, now())
ON CONFLICT (run_id) DO UPDATE SET updated_at = now()
RETURNING next_seq, truncated, dropped_count;
"#;

/// Insert a sanitized structured log entry into `run_logs`.
pub const INSERT_RUN_LOG_SQL: &str = r#"
INSERT INTO run_logs (
    run_id, seq, timestamp, partition_id, attempt, worker_id, level, stage, message
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);
"#;

/// Evict oldest `run_logs` entries exceeding the per-run retention cap (`$2` max entries).
pub const PRUNE_RUN_LOGS_BY_COUNT_SQL: &str = r#"
WITH evicted AS (
    DELETE FROM run_logs
    WHERE run_id = $1
      AND seq IN (
          SELECT seq
          FROM run_logs
          WHERE run_id = $1
          ORDER BY seq DESC
          OFFSET $2
      )
    RETURNING seq
)
UPDATE run_log_meta
SET next_seq = $3,
    truncated = truncated OR (SELECT count(*) > 0 FROM evicted),
    dropped_count = dropped_count + (SELECT count(*) FROM evicted),
    updated_at = now()
WHERE run_id = $1
RETURNING truncated, dropped_count;
"#;

/// Query filtered, cursor-paginated structured log entries for a run in ascending `seq` order.
pub const LIST_RUN_LOGS_SQL: &str = r#"
SELECT seq, timestamp, run_id, partition_id, attempt, worker_id, level, stage, message
FROM run_logs
WHERE run_id = $1
  AND ($2::TEXT IS NULL OR partition_id = $2)
  AND ($3::INTEGER IS NULL OR attempt = $3)
  AND ($4::TEXT IS NULL OR level = $4)
  AND ($5::TEXT IS NULL OR position(lower($5) in lower(message)) > 0
       OR position(lower($5) in lower(stage)) > 0
       OR position(lower($5) in lower(partition_id)) > 0
       OR position(lower($5) in lower(worker_id)) > 0)
  AND ($6::BIGINT IS NULL OR seq > $6)
ORDER BY seq ASC
LIMIT $7;
"#;

/// Stream all retained structured log entries across all partition attempts for download.
pub const LIST_RUN_LOGS_FOR_DOWNLOAD_SQL: &str = r#"
SELECT seq, timestamp, run_id, partition_id, attempt, worker_id, level, stage, message
FROM run_logs
WHERE run_id = $1
ORDER BY seq ASC;
"#;

/// Embedded SQL for `migrations/0016_transform_presets.up.sql`.
pub const MIGRATION_0016_UP: &str =
    include_str!("../../../migrations/0016_transform_presets.up.sql");

/// Embedded SQL for `migrations/0016_transform_presets.down.sql`.
pub const MIGRATION_0016_DOWN: &str =
    include_str!("../../../migrations/0016_transform_presets.down.sql");

/// Embedded SQL for `migrations/0017_discovery_jobs_cancelled_status.up.sql`.
pub const MIGRATION_0017_UP: &str =
    include_str!("../../../migrations/0017_discovery_jobs_cancelled_status.up.sql");

/// Embedded SQL for `migrations/0017_discovery_jobs_cancelled_status.down.sql`.
pub const MIGRATION_0017_DOWN: &str =
    include_str!("../../../migrations/0017_discovery_jobs_cancelled_status.down.sql");

/// Embedded SQL for `migrations/0018_api_token_scopes_and_last_used.up.sql`.
pub const MIGRATION_0018_UP: &str =
    include_str!("../../../migrations/0018_api_token_scopes_and_last_used.up.sql");

/// Embedded SQL for `migrations/0018_api_token_scopes_and_last_used.down.sql`.
pub const MIGRATION_0018_DOWN: &str =
    include_str!("../../../migrations/0018_api_token_scopes_and_last_used.down.sql");

/// Embedded SQL for `migrations/0019_run_partition_timing.up.sql`.
pub const MIGRATION_0019_UP: &str =
    include_str!("../../../migrations/0019_run_partition_timing.up.sql");

/// Embedded SQL for `migrations/0019_run_partition_timing.down.sql`.
pub const MIGRATION_0019_DOWN: &str =
    include_str!("../../../migrations/0019_run_partition_timing.down.sql");

/// Embedded SQL for `migrations/0020_pipeline_post_job_scripts.up.sql`.
pub const MIGRATION_0020_UP: &str =
    include_str!("../../../migrations/0020_pipeline_post_job_scripts.up.sql");

/// Embedded SQL for `migrations/0020_pipeline_post_job_scripts.down.sql`.
pub const MIGRATION_0020_DOWN: &str =
    include_str!("../../../migrations/0020_pipeline_post_job_scripts.down.sql");

/// Embedded SQL for `migrations/0021_partition_retry_backoff.up.sql`.
pub const MIGRATION_0021_UP: &str =
    include_str!("../../../migrations/0021_partition_retry_backoff.up.sql");

/// Embedded SQL for `migrations/0021_partition_retry_backoff.down.sql`.
pub const MIGRATION_0021_DOWN: &str =
    include_str!("../../../migrations/0021_partition_retry_backoff.down.sql");

/// Embedded SQL for `migrations/0022_pipeline_pre_run_freshness.up.sql`.
pub const MIGRATION_0022_UP: &str =
    include_str!("../../../migrations/0022_pipeline_pre_run_freshness.up.sql");

/// Embedded SQL for `migrations/0022_pipeline_pre_run_freshness.down.sql`.
pub const MIGRATION_0022_DOWN: &str =
    include_str!("../../../migrations/0022_pipeline_pre_run_freshness.down.sql");

/// Embedded SQL for `migrations/0023_pipeline_destination_naming.up.sql`.
pub const MIGRATION_0023_UP: &str =
    include_str!("../../../migrations/0023_pipeline_destination_naming.up.sql");

/// Embedded SQL for `migrations/0023_pipeline_destination_naming.down.sql`.
pub const MIGRATION_0023_DOWN: &str =
    include_str!("../../../migrations/0023_pipeline_destination_naming.down.sql");

/// Embedded SQL for `migrations/0024_pipeline_tags.up.sql`.
pub const MIGRATION_0024_UP: &str = include_str!("../../../migrations/0024_pipeline_tags.up.sql");

/// Embedded SQL for `migrations/0024_pipeline_tags.down.sql`.
pub const MIGRATION_0024_DOWN: &str =
    include_str!("../../../migrations/0024_pipeline_tags.down.sql");

/// Embedded SQL for `migrations/0025_run_stage_timeline.up.sql`.
pub const MIGRATION_0025_UP: &str =
    include_str!("../../../migrations/0025_run_stage_timeline.up.sql");

/// Embedded SQL for `migrations/0025_run_stage_timeline.down.sql`.
pub const MIGRATION_0025_DOWN: &str =
    include_str!("../../../migrations/0025_run_stage_timeline.down.sql");

/// Embedded SQL for `migrations/0027_pipeline_execution_limits.up.sql`.
pub const MIGRATION_0027_UP: &str =
    include_str!("../../../migrations/0027_pipeline_execution_limits.up.sql");

/// Embedded SQL for `migrations/0027_pipeline_execution_limits.down.sql`.
pub const MIGRATION_0027_DOWN: &str =
    include_str!("../../../migrations/0027_pipeline_execution_limits.down.sql");

/// List all workspace-managed pipeline tags in deterministic case-insensitive name order.
pub const LIST_PIPELINE_TAGS_SQL: &str = r#"
SELECT id, name, color, created_by, created_at
FROM pipeline_tags
ORDER BY LOWER(name) ASC, id ASC;
"#;

/// Insert a workspace-managed pipeline tag.
pub const INSERT_PIPELINE_TAG_SQL: &str = r#"
INSERT INTO pipeline_tags (id, name, color, created_by, created_at)
VALUES ($1, $2, $3, $4, $5)
RETURNING id, name, color, created_by, created_at;
"#;

/// Update a workspace-managed pipeline tag's name and color.
pub const UPDATE_PIPELINE_TAG_SQL: &str = r#"
UPDATE pipeline_tags
SET name = $2, color = $3
WHERE id = $1
RETURNING id, name, color, created_by, created_at;
"#;

/// Delete a workspace-managed pipeline tag (cascades to `pipeline_tag_assignments`).
pub const DELETE_PIPELINE_TAG_SQL: &str = r#"
DELETE FROM pipeline_tags
WHERE id = $1;
"#;

/// Assign a workspace tag to a pipeline (idempotent).
pub const ASSIGN_PIPELINE_TAG_SQL: &str = r#"
INSERT INTO pipeline_tag_assignments (pipeline_id, tag_id)
VALUES ($1, $2)
ON CONFLICT (pipeline_id, tag_id) DO NOTHING;
"#;

/// Clear all workspace tag assignments for a pipeline prior to replacing them in a transaction.
pub const CLEAR_PIPELINE_TAGS_SQL: &str = r#"
DELETE FROM pipeline_tag_assignments
WHERE pipeline_id = $1;
"#;

/// List all persisted custom workspace transform presets in deterministic creation order.
pub const LIST_TRANSFORM_PRESETS_SQL: &str = r#"
SELECT id, name, description, action, key_name, transform_params,
       created_by, updated_by, created_at, updated_at
FROM transform_presets
ORDER BY created_at ASC, id ASC;
"#;

/// Insert a validated custom workspace transform preset.
pub const INSERT_TRANSFORM_PRESET_SQL: &str = r#"
INSERT INTO transform_presets (
    id, name, description, action, key_name, transform_params,
    created_by, updated_by, created_at, updated_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
RETURNING id, name, description, action, key_name, transform_params,
          created_by, updated_by, created_at, updated_at;
"#;

/// Update an existing custom workspace transform preset.
pub const UPDATE_TRANSFORM_PRESET_SQL: &str = r#"
UPDATE transform_presets
SET name = $2,
    description = $3,
    action = $4,
    key_name = $5,
    transform_params = $6,
    updated_by = $7,
    updated_at = $8
WHERE id = $1
RETURNING id, name, description, action, key_name, transform_params,
          created_by, updated_by, created_at, updated_at;
"#;

/// Delete a custom workspace transform preset by ID.
pub const DELETE_TRANSFORM_PRESET_SQL: &str = r#"
DELETE FROM transform_presets
WHERE id = $1
RETURNING id;
"#;

/// List all persisted custom sensitivity rule packs in deterministic creation order.
pub const LIST_CUSTOM_RULE_PACKS_SQL: &str = r#"
SELECT id, name, version, description, rules, enabled,
       created_by, updated_by, created_at, updated_at
FROM custom_rule_packs
ORDER BY created_at ASC, id ASC;
"#;

/// List enabled custom sensitivity rule packs for dispatch on discovery job lease.
pub const LIST_ENABLED_CUSTOM_RULE_PACKS_SQL: &str = r#"
SELECT id, name, version, description, rules, enabled,
       created_by, updated_by, created_at, updated_at
FROM custom_rule_packs
WHERE enabled = TRUE
ORDER BY created_at ASC, id ASC;
"#;

/// Insert a validated custom sensitivity rule pack.
pub const INSERT_CUSTOM_RULE_PACK_SQL: &str = r#"
INSERT INTO custom_rule_packs (
    id, name, version, description, rules, enabled,
    created_by, updated_by, created_at, updated_at
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
RETURNING id, name, version, description, rules, enabled,
          created_by, updated_by, created_at, updated_at;
"#;

/// Update an existing custom sensitivity rule pack.
pub const UPDATE_CUSTOM_RULE_PACK_SQL: &str = r#"
UPDATE custom_rule_packs
SET name = $2,
    version = $3,
    description = $4,
    rules = $5,
    enabled = $6,
    updated_by = $7,
    updated_at = $8
WHERE id = $1
RETURNING id, name, version, description, rules, enabled,
          created_by, updated_by, created_at, updated_at;
"#;

/// Delete a custom sensitivity rule pack by ID.
pub const DELETE_CUSTOM_RULE_PACK_SQL: &str = r#"
DELETE FROM custom_rule_packs
WHERE id = $1
RETURNING id;
"#;

/// List pipeline runs sorted by `started_at DESC, id DESC` with optional `pipeline_id` and
/// `status` filters and `LIMIT`/`OFFSET` pagination against the existing `runs` table.
///
/// Parameters:
/// - `$1`: optional `pipeline_id` (`UUID`, nullable)
/// - `$2`: optional `status` (`TEXT`, nullable)
/// - `$3`: `limit` (`BIGINT`)
/// - `$4`: `offset` (`BIGINT`)
pub const LIST_RUNS_SQL: &str = r#"
SELECT id, pipeline_id, pipeline_name, snapshot_id, policy_version_id, status, read_mode,
       stage_id, commit_id, key_versions, rows_in, rows_out, bytes_written,
       triggered_by, started_at, finished_at
FROM runs
WHERE ($1::uuid IS NULL OR pipeline_id = $1)
  AND ($2::text IS NULL OR status = $2)
ORDER BY started_at DESC, id DESC
LIMIT $3
OFFSET $4;
"#;

/// Acquire a transaction-scoped advisory lock for a capped pipeline before executing
/// [`LEASE_NEXT_PARTITION_SQL`].
///
/// Under PostgreSQL `READ COMMITTED`, `FOR UPDATE OF rp SKIP LOCKED` locks only the candidate
/// `run_partitions` row and not the parent `pipelines` row, so two concurrent workers could both
/// observe `< p.max_concurrent_partitions` active leases and exceed the cap. Callers wiring
/// PostgreSQL storage must serialize capped pipeline leasing in the same transaction via this
/// advisory lock (or `SELECT 1 FROM pipelines WHERE id = $1 FOR UPDATE`) before running
/// [`LEASE_NEXT_PARTITION_SQL`].
///
/// Parameters:
/// - `$1`: `pipeline_id` (`UUID`)
pub const LOCK_PIPELINE_CONCURRENCY_SQL: &str = r#"
SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0));
"#;

/// Atomically lease the next pending or expired-lease partition using `FOR UPDATE SKIP LOCKED`,
/// enforcing optional per-pipeline `max_concurrent_partitions` caps.
///
/// Callers enforcing `pipelines.max_concurrent_partitions` under PostgreSQL `READ COMMITTED` must
/// first acquire [`LOCK_PIPELINE_CONCURRENCY_SQL`] (or lock the parent `pipelines` row `FOR UPDATE`)
/// in the same transaction to prevent concurrent workers from racing past the cap.
///
/// Parameters:
/// - `$1`: `worker_id` (`TEXT`)
/// - `$2`: `lease_ttl_secs` (`BIGINT`)
/// - `$3`: optional `run_id` (`UUID`, nullable)
pub const LEASE_NEXT_PARTITION_SQL: &str = r#"
WITH candidate AS (
    SELECT rp.id
    FROM run_partitions rp
    JOIN runs r ON r.id = rp.run_id
    LEFT JOIN pipelines p ON p.id = r.pipeline_id
    WHERE ($3::uuid IS NULL OR rp.run_id = $3)
      AND r.status IN ('planned', 'running')
      AND (
          (rp.status = 'pending' AND (rp.next_attempt_at IS NULL OR rp.next_attempt_at <= now()))
          OR (rp.status = 'leased' AND rp.lease_expires_at <= now())
      )
      AND rp.attempts < rp.max_attempts
      AND (
          p.max_concurrent_partitions IS NULL
          OR (
              SELECT COUNT(*)
              FROM run_partitions active_rp
              JOIN runs active_r ON active_r.id = active_rp.run_id
              WHERE active_r.pipeline_id = r.pipeline_id
                AND active_r.status IN ('planned', 'running')
                AND active_rp.status = 'leased'
                AND active_rp.lease_expires_at > now()
          ) < p.max_concurrent_partitions
      )
    ORDER BY rp.created_at ASC, rp.id ASC
    FOR UPDATE OF rp SKIP LOCKED
    LIMIT 1
)
UPDATE run_partitions rp
SET status = 'leased',
    lease_owner = $1,
    lease_expires_at = now() + make_interval(secs => $2),
    leased_at = now(),
    next_attempt_at = NULL,
    attempts = rp.attempts + 1,
    started_at = COALESCE(rp.started_at, now()),
    finished_at = NULL,
    updated_at = now()
FROM candidate
WHERE rp.id = candidate.id
RETURNING rp.*;
"#;

/// Renew the lease and optionally persist a value-free checkpoint for an active worker partition.
///
/// Rejects renewals if the parent run is no longer active or if the pipeline's `run_timeout_secs`
/// or `partition_timeout_secs` has been exceeded so workers cancel local execution on lease loss.
///
/// Parameters:
/// - `$1`: `partition_row_id` (`UUID`)
/// - `$2`: `worker_id` (`TEXT`)
/// - `$3`: `lease_ttl_secs` (`BIGINT`)
/// - `$4`: optional `checkpoint` (`JSONB`)
pub const HEARTBEAT_PARTITION_SQL: &str = r#"
UPDATE run_partitions rp
SET lease_expires_at = now() + make_interval(secs => $3),
    checkpoint = COALESCE($4, rp.checkpoint),
    updated_at = now()
FROM runs r
LEFT JOIN pipelines p ON p.id = r.pipeline_id
WHERE rp.id = $1
  AND r.id = rp.run_id
  AND r.status IN ('planned', 'running')
  AND rp.status = 'leased'
  AND rp.lease_owner = $2
  AND (
      p.run_timeout_secs IS NULL
      OR now() < r.started_at + make_interval(secs => p.run_timeout_secs)
  )
  AND (
      p.partition_timeout_secs IS NULL
      OR COALESCE(rp.leased_at, rp.started_at) IS NULL
      OR now() < COALESCE(rp.leased_at, rp.started_at) + make_interval(secs => p.partition_timeout_secs)
  )
RETURNING rp.*;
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
    finished_at = COALESCE(finished_at, now()),
    next_attempt_at = NULL,
    updated_at = now()
WHERE id = $1
  AND (
      (status = 'leased' AND lease_owner = $2)
      OR (status = 'completed' AND write_manifest = $3)
  )
RETURNING *;
"#;

/// Record a partition failure, returning it to `pending` with capped exponential backoff and
/// bounded jitter (`next_attempt_at`) when `retryable` and retries remain, or marking it
/// permanently `failed`.
///
/// Parameters:
/// - `$1`: `partition_row_id` (`UUID`)
/// - `$2`: `worker_id` (`TEXT`)
/// - `$3`: `retryable` (`BOOLEAN`)
/// - `$4`: `error_kind` (`TEXT`)
/// - `$5`: `error_detail` (`TEXT`)
pub const FAIL_PARTITION_SQL: &str = r#"
WITH policy AS (
    SELECT
        COALESCE(p.retry_initial_delay_secs, 10)::double precision AS initial_delay_secs,
        COALESCE(p.retry_max_delay_secs, 300)::double precision AS max_delay_secs,
        COALESCE(p.retry_backoff_multiplier, 2.0)::double precision AS multiplier
    FROM run_partitions rp
    JOIN runs r ON r.id = rp.run_id
    LEFT JOIN pipelines p ON p.id = r.pipeline_id
    WHERE rp.id = $1
)
UPDATE run_partitions rp
SET status = CASE
        WHEN $3 AND rp.attempts < rp.max_attempts THEN 'pending'
        ELSE 'failed'
    END,
    lease_owner = NULL,
    lease_expires_at = NULL,
    next_attempt_at = CASE
        WHEN $3 AND rp.attempts < rp.max_attempts THEN
            now() + make_interval(
                secs => LEAST(
                    policy.max_delay_secs,
                    GREATEST(
                        1.0,
                        LEAST(
                            policy.max_delay_secs,
                            policy.initial_delay_secs * POWER(policy.multiplier, GREATEST(rp.attempts - 1, 0))
                        ) * (0.85 + random() * 0.30)
                    )
                )
            )
        ELSE NULL
    END,
    error_kind = $4,
    error_detail = $5,
    finished_at = CASE
        WHEN $3 AND attempts < max_attempts THEN finished_at
        ELSE COALESCE(finished_at, now())
    END,
    updated_at = now()
FROM policy
WHERE rp.id = $1
  AND rp.status = 'leased'
  AND rp.lease_owner = $2
RETURNING rp.*;
"#;

/// Append an entry with optional NIST FIPS 204 `ML-DSA-65` detached signature to `audit_log`.
pub const APPEND_AUDIT_LOG_SQL: &str = r#"
INSERT INTO audit_log (
    id, occurred_at, actor_id, actor_role, action,
    resource_kind, resource_id, metadata, prev_hash, entry_hash,
    pqc_key_id, pqc_algorithm, pqc_signature_b64
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
RETURNING seq, id, occurred_at, actor_id, actor_role, action,
          resource_kind, resource_id, metadata, prev_hash, entry_hash,
          pqc_key_id, pqc_algorithm, pqc_signature_b64;
"#;

/// List filtered audit log entries in canonical `seq ASC` order with `LIMIT`/`OFFSET` pagination.
///
/// Parameters:
/// - `$1`: optional `actor_id` (`UUID`, nullable)
/// - `$2`: optional `actor_role` (`TEXT`, nullable, case-insensitive exact match)
/// - `$3`: optional `action` prefix (`TEXT`, nullable, matched via `starts_with(action, $3)`)
/// - `$4`: optional `resource_kind` (`TEXT`, nullable, case-insensitive exact match)
/// - `$5`: optional `resource_id` (`TEXT`, nullable, case-insensitive exact match)
/// - `$6`: optional `from` inclusive UTC timestamp (`TIMESTAMPTZ`, nullable)
/// - `$7`: optional `to` inclusive UTC timestamp (`TIMESTAMPTZ`, nullable)
/// - `$8`: `limit` (`BIGINT`)
/// - `$9`: `offset` (`BIGINT`)
pub const LIST_AUDIT_LOG_SQL: &str = r#"
SELECT seq, id, occurred_at, actor_id, actor_role, action,
       resource_kind, resource_id, metadata, prev_hash, entry_hash,
       pqc_key_id, pqc_algorithm, pqc_signature_b64
FROM audit_log
WHERE ($1::uuid IS NULL OR actor_id = $1)
  AND ($2::text IS NULL OR lower(actor_role) = lower($2))
  AND ($3::text IS NULL OR starts_with(action, $3))
  AND ($4::text IS NULL OR lower(resource_kind) = lower($4))
  AND ($5::text IS NULL OR lower(resource_id) = lower($5))
  AND ($6::timestamptz IS NULL OR occurred_at >= $6)
  AND ($7::timestamptz IS NULL OR occurred_at <= $7)
ORDER BY seq ASC
LIMIT $8
OFFSET $9;
"#;

/// Count audit log entries matching the same optional filter predicates as [`LIST_AUDIT_LOG_SQL`].
pub const COUNT_AUDIT_LOG_SQL: &str = r#"
SELECT COUNT(*) AS total
FROM audit_log
WHERE ($1::uuid IS NULL OR actor_id = $1)
  AND ($2::text IS NULL OR lower(actor_role) = lower($2))
  AND ($3::text IS NULL OR starts_with(action, $3))
  AND ($4::text IS NULL OR lower(resource_kind) = lower($4))
  AND ($5::text IS NULL OR lower(resource_id) = lower($5))
  AND ($6::timestamptz IS NULL OR occurred_at >= $6)
  AND ($7::timestamptz IS NULL OR occurred_at <= $7);
"#;

/// Resolve effective permissions for a user in PostgreSQL (`(role_permissions U grants) \ denies`).
pub const RESOLVE_USER_PERMISSIONS_SQL: &str = r#"
WITH role_perms AS (
    SELECT DISTINCT rp.permission
    FROM role_bindings rb
    JOIN roles r ON r.name = rb.role
    JOIN role_permissions rp ON rp.role_id = r.id
    WHERE rb.user_id = $1
),
grants AS (
    SELECT permission FROM user_permission_overrides
    WHERE user_id = $1 AND effect = 'grant'
),
denies AS (
    SELECT permission FROM user_permission_overrides
    WHERE user_id = $1 AND effect = 'deny'
)
SELECT permission FROM (
    SELECT permission FROM role_perms
    UNION
    SELECT permission FROM grants
) allowed
WHERE permission NOT IN (SELECT permission FROM denies)
ORDER BY permission ASC;
"#;

/// Revoke all active bearer tokens for a given user immediately.
pub const REVOKE_USER_TOKENS_SQL: &str = r#"
UPDATE api_tokens
SET revoked_at = now()
WHERE user_id = $1
  AND revoked_at IS NULL
RETURNING id;
"#;

/// Persist a newly minted bearer or personal API token with its SHA-256 digest, `ML-DSA-65`
/// signing metadata, and optional permission-subset scopes.
///
/// Parameters:
/// - `$1`: `id` (`UUID`)
/// - `$2`: `user_id` (`UUID`)
/// - `$3`: `name` (`TEXT`)
/// - `$4`: `token_hash` (`BYTEA`, 32-byte SHA-256 digest)
/// - `$5`: `expires_at` (`TIMESTAMPTZ`)
/// - `$6`: `created_at` (`TIMESTAMPTZ`)
/// - `$7`: `pqc_key_id` (`TEXT`, nullable)
/// - `$8`: `pqc_signature_b64` (`TEXT`, nullable)
/// - `$9`: `scopes` (`TEXT[]`, nullable; `NULL` = inherit all live permissions)
pub const INSERT_API_TOKEN_SQL: &str = r#"
INSERT INTO api_tokens (
    id, user_id, name, token_hash, expires_at, created_at, pqc_key_id, pqc_signature_b64, scopes
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
RETURNING id, user_id, name, pqc_key_id, scopes, created_at, last_used_at, expires_at, revoked_at;
"#;

/// List a user's API token metadata ordered newest first (never returns secrets or hashes).
///
/// Parameters:
/// - `$1`: `user_id` (`UUID`)
pub const LIST_USER_API_TOKENS_SQL: &str = r#"
SELECT id, name, pqc_key_id, scopes, created_at, last_used_at, expires_at, revoked_at
FROM api_tokens
WHERE user_id = $1
ORDER BY created_at DESC, id DESC;
"#;

/// Throttled update of `last_used_at` for an active personal API token.
///
/// Skips redundant writes when `last_used_at` was already updated within the last `$3` seconds.
///
/// Parameters:
/// - `$1`: `id` (`UUID`)
/// - `$2`: `used_at` (`TIMESTAMPTZ`)
/// - `$3`: `throttle_secs` (`BIGINT`, e.g. `300`)
pub const TOUCH_API_TOKEN_LAST_USED_SQL: &str = r#"
UPDATE api_tokens
SET last_used_at = $2
WHERE id = $1
  AND revoked_at IS NULL
  AND (
      last_used_at IS NULL
      OR last_used_at <= $2 - make_interval(secs => $3::double precision)
  );
"#;

/// Revoke a single active API token owned by `user_id`.
///
/// Parameters:
/// - `$1`: `id` (`UUID`)
/// - `$2`: `user_id` (`UUID`)
pub const REVOKE_USER_API_TOKEN_BY_ID_SQL: &str = r#"
UPDATE api_tokens
SET revoked_at = now()
WHERE id = $1
  AND user_id = $2
  AND revoked_at IS NULL
RETURNING id, name, revoked_at;
"#;

/// Register a public Post-Quantum Cryptography key metadata row (`ML-KEM-768` or `ML-DSA-65`).
pub const INSERT_PQC_KEY_SQL: &str = r#"
INSERT INTO pqc_keys (
    key_id, purpose, algorithm, public_key_b64, fingerprint_sha256, active, created_by
) VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING key_id, purpose, algorithm, public_key_b64, fingerprint_sha256, active, created_at, rotated_at;
"#;

/// Insert an envelope-encrypted secret row (never plaintext, ADR 0008).
pub const INSERT_SECRET_SQL: &str = r#"
INSERT INTO secrets (
    id, name, purpose, ciphertext, nonce, wrapped_dek, dek_nonce,
    kek_id, algorithm, version, kem_ciphertext, pqc_key_id, created_by
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
RETURNING id, name, purpose, kek_id, algorithm, version, created_by, created_at, rotated_at;
"#;

/// Idempotently insert a column lineage edge for a run, ignoring duplicates reported across
/// partitions.
///
/// Parameters:
/// - `$1`: `id` (`UUID`)
/// - `$2`: `run_id` (`UUID`)
/// - `$3`: `policy_version_id` (`UUID`)
/// - `$4`: `source_table` (`TEXT`)
/// - `$5`: `source_column` (`TEXT`)
/// - `$6`: `rule` (`TEXT`)
/// - `$7`: `dest_table` (`TEXT`)
/// - `$8`: `dest_column` (`TEXT`)
pub const INSERT_LINEAGE_EDGE_SQL: &str = r#"
INSERT INTO lineage_edges (
    id, run_id, policy_version_id,
    source_table, source_column, rule, dest_table, dest_column
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (run_id, source_table, source_column, rule, dest_table, dest_column)
DO NOTHING
RETURNING id, run_id, policy_version_id,
          source_table, source_column, rule, dest_table, dest_column, created_at;
"#;

/// List policy versions for a policy sorted by version descending, optionally filtered by state.
///
/// Parameters:
/// - `$1`: `policy_id` (`UUID`)
/// - `$2`: optional `state` (`TEXT`, nullable)
pub const LIST_POLICY_VERSIONS_SQL: &str = r#"
SELECT id, policy_id, version, state, author_id, definition, definition_hash,
       created_at, submitted_at, finalized_at
FROM policy_versions
WHERE policy_id = $1
  AND ($2::text IS NULL OR state = $2)
ORDER BY version DESC;
"#;

/// List policy version metadata (excluding `definition`) for a policy sorted by version descending,
/// optionally filtered by state.
///
/// Parameters:
/// - `$1`: `policy_id` (`UUID`)
/// - `$2`: optional `state` (`TEXT`, nullable)
pub const LIST_POLICY_VERSION_SUMMARIES_SQL: &str = r#"
SELECT id, policy_id, version, state, author_id, definition_hash,
       created_at, submitted_at, finalized_at
FROM policy_versions
WHERE policy_id = $1
  AND ($2::text IS NULL OR state = $2)
ORDER BY version DESC;
"#;

/// Atomically lease the next pending or expired-lease snapshot discovery job using
/// `FOR UPDATE SKIP LOCKED`.
///
/// Parameters:
/// - `$1`: `worker_id` (`TEXT`)
/// - `$2`: `lease_ttl_secs` (`BIGINT`)
pub const LEASE_NEXT_DISCOVERY_JOB_SQL: &str = r#"
WITH candidate AS (
    SELECT id
    FROM discovery_jobs
    WHERE status = 'pending'
       OR (status = 'leased' AND lease_expires_at <= now())
    ORDER BY created_at ASC, id ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1
)
UPDATE discovery_jobs dj
SET status = 'leased',
    lease_owner = $1,
    lease_expires_at = now() + make_interval(secs => $2),
    started_at = COALESCE(dj.started_at, now())
FROM candidate
WHERE dj.id = candidate.id
RETURNING dj.*;
"#;

/// Renew the lease for an active snapshot discovery job owned by a worker.
///
/// Parameters:
/// - `$1`: `job_id` (`UUID`)
/// - `$2`: `worker_id` (`TEXT`)
/// - `$3`: `lease_ttl_secs` (`BIGINT`)
pub const HEARTBEAT_DISCOVERY_JOB_SQL: &str = r#"
UPDATE discovery_jobs
SET lease_expires_at = now() + make_interval(secs => $3)
WHERE id = $1
  AND status = 'leased'
  AND lease_owner = $2
RETURNING *;
"#;

/// Idempotently complete a leased snapshot discovery job within the same transaction that
/// registers the discovered `source_snapshots`, `catalog_*`, and `classification_suggestions` rows.
///
/// Parameters:
/// - `$1`: `job_id` (`UUID`)
/// - `$2`: `worker_id` (`TEXT`)
/// - `$3`: `snapshot_id` (`UUID`)
/// - `$4`: `tables_discovered` (`INTEGER`)
/// - `$5`: `suggestions_registered` (`INTEGER`)
pub const COMPLETE_DISCOVERY_JOB_SQL: &str = r#"
UPDATE discovery_jobs
SET status = 'completed',
    lease_expires_at = NULL,
    snapshot_id = $3,
    tables_discovered = $4,
    suggestions_registered = $5,
    error_detail = NULL,
    finished_at = COALESCE(finished_at, now())
WHERE id = $1
  AND (
      (status = 'leased' AND lease_owner = $2)
      OR (status = 'completed' AND lease_owner = $2 AND snapshot_id = $3)
  )
RETURNING *;
"#;

/// Mark a leased snapshot discovery job failed with a sanitized, value-free error diagnostic.
///
/// Parameters:
/// - `$1`: `job_id` (`UUID`)
/// - `$2`: `worker_id` (`TEXT`)
/// - `$3`: `error_detail` (`TEXT`)
pub const FAIL_DISCOVERY_JOB_SQL: &str = r#"
UPDATE discovery_jobs
SET status = 'failed',
    lease_expires_at = NULL,
    error_detail = $3,
    finished_at = now()
WHERE id = $1
  AND status = 'leased'
  AND lease_owner = $2
RETURNING *;
"#;

/// Idempotently insert a detected schema-change ledger row during snapshot discovery completion.
pub const INSERT_SCHEMA_CHANGE_SQL: &str = r#"
INSERT INTO schema_changes (
    id, connection_id, previous_snapshot_id, snapshot_id,
    schema_name, table_name, column_name, change_kind, severity, status,
    previous_native_type, new_native_type, previous_logical_type, new_logical_type,
    previous_nullable, new_nullable, previous_is_primary_key, new_is_primary_key,
    details, affected_policy_ids, detected_at
) VALUES (
    $1, $2, $3, $4,
    $5, $6, $7, $8, $9, 'unresolved',
    $10, $11, $12, $13,
    $14, $15, $16, $17,
    $18, $19, $20
)
ON CONFLICT (snapshot_id, schema_name, table_name, COALESCE(column_name, ''), change_kind)
DO NOTHING
RETURNING *;
"#;

/// List persisted schema changes with optional connection, snapshot, status, severity, and pagination filters.
///
/// Parameters:
/// - `$1`: optional `connection_id` (`UUID`, nullable)
/// - `$2`: optional `snapshot_id` (`UUID`, nullable)
/// - `$3`: optional `status` (`TEXT`, nullable)
/// - `$4`: optional `severity` (`TEXT`, nullable)
/// - `$5`: `limit` (`BIGINT`)
/// - `$6`: `offset` (`BIGINT`)
pub const LIST_SCHEMA_CHANGES_SQL: &str = r#"
SELECT id, connection_id, previous_snapshot_id, snapshot_id,
       schema_name, table_name, column_name, change_kind, severity, status,
       previous_native_type, new_native_type, previous_logical_type, new_logical_type,
       previous_nullable, new_nullable, previous_is_primary_key, new_is_primary_key,
       details, affected_policy_ids, detected_at, resolved_by, resolved_at, resolution_note
FROM schema_changes
WHERE ($1::uuid IS NULL OR connection_id = $1)
  AND ($2::uuid IS NULL OR snapshot_id = $2)
  AND ($3::text IS NULL OR status = $3)
  AND ($4::text IS NULL OR severity = $4)
ORDER BY detected_at DESC,
         CASE severity WHEN 'breaking' THEN 0 ELSE 1 END ASC,
         schema_name ASC,
         table_name ASC,
         COALESCE(column_name, '') ASC,
         id ASC
LIMIT $5
OFFSET $6;
"#;

/// Update resolution status (`acknowledged` or `resolved`) for a schema change record.
///
/// Parameters:
/// - `$1`: `id` (`UUID`)
/// - `$2`: `status` (`TEXT`, `'acknowledged'` or `'resolved'`)
/// - `$3`: `resolved_by` (`UUID`)
/// - `$4`: optional `resolution_note` (`TEXT`, nullable)
pub const RESOLVE_SCHEMA_CHANGE_SQL: &str = r#"
UPDATE schema_changes
SET status = $2,
    resolved_by = $3,
    resolved_at = now(),
    resolution_note = COALESCE($4, resolution_note)
WHERE id = $1
RETURNING *;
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
        // Lease SQL uses FOR UPDATE OF rp SKIP LOCKED.
        assert!(LEASE_NEXT_PARTITION_SQL.contains("FOR UPDATE OF rp SKIP LOCKED"));

        // Migration 0002: granular RBAC + NIST PQC metadata and clean rollback.
        let m2_tables = [
            "roles",
            "role_permissions",
            "user_permission_overrides",
            "pqc_keys",
        ];
        for table in m2_tables {
            assert!(
                MIGRATION_0002_UP.contains(&format!("CREATE TABLE {table} ")),
                "migration 0002 up missing table `{table}`"
            );
            assert!(
                MIGRATION_0002_DOWN.contains(&format!("DROP TABLE IF EXISTS {table};")),
                "migration 0002 down missing drop for `{table}`"
            );
        }
        assert!(MIGRATION_0002_UP.contains("'users:manage'"));
        assert!(MIGRATION_0002_UP.contains("'roles:manage'"));
        assert!(MIGRATION_0002_UP.contains("pqc_signature_b64"));
        assert!(MIGRATION_0002_UP.contains("kem_ciphertext"));
        assert!(MIGRATION_0002_DOWN.contains("fk_role_bindings_role"));
        assert!(RESOLVE_USER_PERMISSIONS_SQL.contains("effect = 'deny'"));
        assert!(REVOKE_USER_TOKENS_SQL.contains("revoked_at = now()"));
        assert!(INSERT_PQC_KEY_SQL.contains("pqc_keys"));

        // Migration 0003: composite policy binding constraints on policies and pipelines.
        assert!(MIGRATION_0003_UP.contains("ADD CONSTRAINT uq_policies_bindings"));
        assert!(MIGRATION_0003_UP.contains("UNIQUE (id, connection_id, sink_id, target_mode)"));
        assert!(MIGRATION_0003_UP.contains("ADD CONSTRAINT fk_pipelines_policy_bindings"));
        assert!(
            MIGRATION_0003_UP
                .contains("FOREIGN KEY (policy_id, connection_id, sink_id, target_mode)")
        );
        assert!(
            MIGRATION_0003_UP
                .contains("REFERENCES policies (id, connection_id, sink_id, target_mode)")
        );
        assert!(
            MIGRATION_0003_DOWN.contains("DROP CONSTRAINT IF EXISTS fk_pipelines_policy_bindings")
        );
        assert!(MIGRATION_0003_DOWN.contains("DROP CONSTRAINT IF EXISTS uq_policies_bindings"));

        // Migration 0004: deduplicate lineage_edges and enforce per-run uniqueness with rollback.
        assert!(MIGRATION_0004_UP.contains("DELETE FROM lineage_edges"));
        assert!(MIGRATION_0004_UP.contains("ROW_NUMBER() OVER"));
        assert!(MIGRATION_0004_UP.contains("CREATE UNIQUE INDEX idx_lineage_edges_run_unique"));
        assert!(MIGRATION_0004_UP.contains(
            "ON lineage_edges (run_id, source_table, source_column, rule, dest_table, dest_column)"
        ));
        assert!(MIGRATION_0004_DOWN.contains("DROP INDEX IF EXISTS idx_lineage_edges_run_unique;"));
        assert!(INSERT_LINEAGE_EDGE_SQL.contains("INSERT INTO lineage_edges"));
        assert!(INSERT_LINEAGE_EDGE_SQL.contains(
            "ON CONFLICT (run_id, source_table, source_column, rule, dest_table, dest_column)"
        ));
        assert!(INSERT_LINEAGE_EDGE_SQL.contains("DO NOTHING"));
        // Global run history & policy versions listing queries.
        assert!(LIST_RUNS_SQL.contains("FROM runs"));
        assert!(LIST_RUNS_SQL.contains("ORDER BY started_at DESC, id DESC"));
        assert!(LIST_RUNS_SQL.contains("LIMIT $3"));
        assert!(LIST_RUNS_SQL.contains("OFFSET $4"));
        assert!(LIST_POLICY_VERSIONS_SQL.contains("FROM policy_versions"));
        assert!(LIST_POLICY_VERSIONS_SQL.contains("ORDER BY version DESC"));
        assert!(LIST_POLICY_VERSION_SUMMARIES_SQL.contains("FROM policy_versions"));
        assert!(LIST_POLICY_VERSION_SUMMARIES_SQL.contains("ORDER BY version DESC"));
        assert!(LIST_POLICY_VERSION_SUMMARIES_SQL.contains("definition_hash"));
        assert!(!LIST_POLICY_VERSION_SUMMARIES_SQL.contains("definition,"));

        // Migration 0005: asynchronous snapshot discovery job queue and SKIP LOCKED lease SQL.
        assert!(MIGRATION_0005_UP.contains("CREATE TABLE discovery_jobs "));
        assert!(MIGRATION_0005_UP.contains("ux_discovery_jobs_active_connection"));
        assert!(MIGRATION_0005_UP.contains("idx_discovery_jobs_leaseable"));
        assert!(MIGRATION_0005_DOWN.contains("DROP TABLE IF EXISTS discovery_jobs;"));
        assert!(LEASE_NEXT_DISCOVERY_JOB_SQL.contains("FOR UPDATE SKIP LOCKED"));
        assert!(HEARTBEAT_DISCOVERY_JOB_SQL.contains("lease_expires_at"));
        assert!(COMPLETE_DISCOVERY_JOB_SQL.contains("status = 'completed'"));
        assert!(FAIL_DISCOVERY_JOB_SQL.contains("status = 'failed'"));

        // Migration 0006: audit_log filter indexes and filtered audit SQL queries.
        assert!(MIGRATION_0006_UP.contains("CREATE INDEX idx_audit_log_occurred_at_seq"));
        assert!(MIGRATION_0006_UP.contains("CREATE INDEX idx_audit_log_action_seq"));
        assert!(MIGRATION_0006_UP.contains("CREATE INDEX idx_audit_log_resource_kind_seq"));
        assert!(MIGRATION_0006_UP.contains("ON audit_log (lower(resource_kind), seq)"));
        assert!(MIGRATION_0006_UP.contains("CREATE INDEX idx_audit_log_actor_role_seq"));
        assert!(MIGRATION_0006_UP.contains("ON audit_log (lower(actor_role), seq)"));
        assert!(MIGRATION_0006_UP.contains("CREATE INDEX idx_audit_log_actor_id_seq"));
        assert!(
            MIGRATION_0006_DOWN.contains("DROP INDEX IF EXISTS idx_audit_log_occurred_at_seq;")
        );
        assert!(MIGRATION_0006_DOWN.contains("DROP INDEX IF EXISTS idx_audit_log_action_seq;"));
        assert!(
            MIGRATION_0006_DOWN.contains("DROP INDEX IF EXISTS idx_audit_log_resource_kind_seq;")
        );
        assert!(MIGRATION_0006_DOWN.contains("DROP INDEX IF EXISTS idx_audit_log_actor_role_seq;"));
        assert!(MIGRATION_0006_DOWN.contains("DROP INDEX IF EXISTS idx_audit_log_actor_id_seq;"));
        assert!(LIST_AUDIT_LOG_SQL.contains("FROM audit_log"));
        assert!(LIST_AUDIT_LOG_SQL.contains("starts_with(action, $3)"));
        assert!(LIST_AUDIT_LOG_SQL.contains("lower(resource_id) = lower($5)"));
        assert!(!LIST_AUDIT_LOG_SQL.contains("LIKE"));
        assert!(LIST_AUDIT_LOG_SQL.contains("ORDER BY seq ASC"));
        assert!(LIST_AUDIT_LOG_SQL.contains("LIMIT $8"));
        assert!(LIST_AUDIT_LOG_SQL.contains("OFFSET $9"));
        assert!(COUNT_AUDIT_LOG_SQL.contains("SELECT COUNT(*) AS total"));
        assert!(COUNT_AUDIT_LOG_SQL.contains("starts_with(action, $3)"));
        assert!(COUNT_AUDIT_LOG_SQL.contains("lower(resource_id) = lower($5)"));
        assert!(!COUNT_AUDIT_LOG_SQL.contains("LIKE"));

        // Migration 0007: composite runs listing indexes and clean rollback.
        assert!(MIGRATION_0007_UP.contains("CREATE INDEX idx_runs_started_at_id"));
        assert!(MIGRATION_0007_UP.contains("ON runs (started_at DESC, id DESC)"));
        assert!(MIGRATION_0007_UP.contains("CREATE INDEX idx_runs_pipeline_started_at_id"));
        assert!(MIGRATION_0007_UP.contains("ON runs (pipeline_id, started_at DESC, id DESC)"));
        assert!(MIGRATION_0007_UP.contains("CREATE INDEX idx_runs_status_started_at_id"));
        assert!(MIGRATION_0007_UP.contains("ON runs (status, started_at DESC, id DESC)"));
        assert!(MIGRATION_0007_DOWN.contains("DROP INDEX IF EXISTS idx_runs_started_at_id;"));
        assert!(
            MIGRATION_0007_DOWN.contains("DROP INDEX IF EXISTS idx_runs_pipeline_started_at_id;")
        );
        assert!(
            MIGRATION_0007_DOWN.contains("DROP INDEX IF EXISTS idx_runs_status_started_at_id;")
        );

        // Migration 0008: preserve run history across pipeline deletion.
        assert!(MIGRATION_0008_UP.contains("ADD COLUMN pipeline_name TEXT"));
        assert!(MIGRATION_0008_UP.contains("ALTER COLUMN pipeline_id DROP NOT NULL"));
        assert!(MIGRATION_0008_UP.contains("ON DELETE SET NULL"));
        assert!(MIGRATION_0008_DOWN.contains("DELETE FROM compliance_reports"));
        assert!(MIGRATION_0008_DOWN.contains("ALTER COLUMN pipeline_id SET NOT NULL"));
        assert!(MIGRATION_0008_DOWN.contains("DROP COLUMN IF EXISTS pipeline_name"));
        assert!(LIST_RUNS_SQL.contains("pipeline_name"));

        // Migration 0009: pipeline schedule execution state columns and due-schedule partial index.
        assert!(MIGRATION_0009_UP.contains("ADD COLUMN schedule_enabled"));
        assert!(MIGRATION_0009_UP.contains("ADD COLUMN next_run_at"));
        assert!(MIGRATION_0009_UP.contains("ADD COLUMN last_scheduled_at"));
        assert!(MIGRATION_0009_UP.contains("CREATE INDEX idx_pipelines_schedule_due"));
        assert!(MIGRATION_0009_DOWN.contains("DROP INDEX IF EXISTS idx_pipelines_schedule_due;"));
        assert!(MIGRATION_0009_DOWN.contains("DROP COLUMN IF EXISTS schedule_enabled;"));

        // Migration 0010: persisted schema drift ledger and pipeline drift gates.
        assert!(MIGRATION_0010_UP.contains("CREATE TABLE schema_changes "));
        assert!(MIGRATION_0010_UP.contains("ADD COLUMN drift_policy"));
        assert!(MIGRATION_0010_UP.contains("ux_schema_changes_snapshot_target_kind"));
        assert!(MIGRATION_0010_DOWN.contains("DROP TABLE IF EXISTS schema_changes;"));
        assert!(MIGRATION_0010_DOWN.contains("DROP COLUMN IF EXISTS drift_policy;"));
        assert!(INSERT_SCHEMA_CHANGE_SQL.contains("INSERT INTO schema_changes"));
        assert!(INSERT_SCHEMA_CHANGE_SQL.contains("DO NOTHING"));
        assert!(LIST_SCHEMA_CHANGES_SQL.contains("FROM schema_changes"));
        assert!(LIST_SCHEMA_CHANGES_SQL.contains("id ASC"));
        assert!(LIST_SCHEMA_CHANGES_SQL.contains("LIMIT $5"));
        assert!(LIST_SCHEMA_CHANGES_SQL.contains("OFFSET $6"));
        assert!(RESOLVE_SCHEMA_CHANGE_SQL.contains("UPDATE schema_changes"));
        assert!(RESOLVE_SCHEMA_CHANGE_SQL.contains("COALESCE($4, resolution_note)"));

        // Migration 0011: custom sensitivity rule packs and `classifications:rules_manage`.
        assert!(MIGRATION_0011_UP.contains("CREATE TABLE custom_rule_packs "));
        assert!(MIGRATION_0011_UP.contains("ux_custom_rule_packs_name_lower"));
        assert!(MIGRATION_0011_UP.contains("idx_custom_rule_packs_enabled"));
        assert!(MIGRATION_0011_UP.contains("'classifications:rules_manage'"));
        assert!(MIGRATION_0011_DOWN.contains("DROP TABLE IF EXISTS custom_rule_packs;"));
        assert!(LIST_CUSTOM_RULE_PACKS_SQL.contains("FROM custom_rule_packs"));
        assert!(LIST_ENABLED_CUSTOM_RULE_PACKS_SQL.contains("WHERE enabled = TRUE"));
        assert!(INSERT_CUSTOM_RULE_PACK_SQL.contains("INSERT INTO custom_rule_packs"));
        assert!(UPDATE_CUSTOM_RULE_PACK_SQL.contains("UPDATE custom_rule_packs"));
        assert!(DELETE_CUSTOM_RULE_PACK_SQL.contains("DELETE FROM custom_rule_packs"));

        // Migration 0012: soft-archive metadata on policies and active-only name uniqueness.
        assert!(MIGRATION_0012_UP.contains("ADD COLUMN archived_at TIMESTAMPTZ"));
        assert!(
            MIGRATION_0012_UP
                .contains("ADD COLUMN archived_by UUID REFERENCES users (id) ON DELETE SET NULL")
        );
        assert!(MIGRATION_0012_UP.contains("CREATE UNIQUE INDEX uq_policies_active_name"));
        assert!(MIGRATION_0012_UP.contains("WHERE archived_at IS NULL"));
        assert!(MIGRATION_0012_DOWN.contains("DROP INDEX IF EXISTS uq_policies_active_name;"));
        assert!(MIGRATION_0012_DOWN.contains("DROP COLUMN IF EXISTS archived_at;"));

        // Migration 0013: pipeline failure streak tracking and auto-pause thresholds.
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN consecutive_failures"));
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN first_failure_at"));
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN failure_warning_sent_at"));
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN auto_disabled_at"));
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN auto_disable_reason"));
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN failure_warning_count"));
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN failure_warning_window_hours"));
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN failure_auto_disable_count"));
        assert!(MIGRATION_0013_UP.contains("ADD COLUMN failure_auto_disable_window_hours"));
        assert!(MIGRATION_0013_UP.contains("chk_pipelines_failure_thresholds"));
        assert!(
            MIGRATION_0013_DOWN
                .contains("DROP CONSTRAINT IF EXISTS chk_pipelines_failure_thresholds")
        );
        assert!(MIGRATION_0013_DOWN.contains("DROP COLUMN IF EXISTS consecutive_failures;"));

        // Migration 0014: optional IANA schedule timezone on pipelines.
        assert!(MIGRATION_0014_UP.contains("ADD COLUMN schedule_timezone TEXT"));
        assert!(MIGRATION_0014_DOWN.contains("DROP COLUMN IF EXISTS schedule_timezone;"));

        // Migration 0015: bounded per-run structured execution logs.
        assert!(MIGRATION_0015_UP.contains("CREATE TABLE IF NOT EXISTS run_log_meta"));
        assert!(MIGRATION_0015_UP.contains("CREATE TABLE IF NOT EXISTS run_logs"));
        assert!(MIGRATION_0015_UP.contains("idx_run_logs_run_partition_attempt"));
        assert!(MIGRATION_0015_UP.contains("idx_run_logs_run_level"));
        assert!(MIGRATION_0015_DOWN.contains("DROP TABLE IF EXISTS run_logs;"));
        assert!(MIGRATION_0015_DOWN.contains("DROP TABLE IF EXISTS run_log_meta;"));

        // Migration 0016: workspace-scoped custom transform presets.
        assert!(MIGRATION_0016_UP.contains("CREATE TABLE transform_presets "));
        assert!(MIGRATION_0016_UP.contains("ux_transform_presets_name_lower"));
        assert!(MIGRATION_0016_UP.contains("idx_transform_presets_created_at"));
        assert!(MIGRATION_0016_UP.contains("ON DELETE SET NULL"));
        assert!(MIGRATION_0016_DOWN.contains("DROP TABLE IF EXISTS transform_presets;"));
        assert!(LIST_TRANSFORM_PRESETS_SQL.contains("FROM transform_presets"));
        assert!(INSERT_TRANSFORM_PRESET_SQL.contains("INSERT INTO transform_presets"));
        assert!(UPDATE_TRANSFORM_PRESET_SQL.contains("UPDATE transform_presets"));
        assert!(DELETE_TRANSFORM_PRESET_SQL.contains("DELETE FROM transform_presets"));

        // Migration 0017: cancelled status for discovery_jobs.
        assert!(MIGRATION_0017_UP.contains("discovery_jobs_status_check"));
        assert!(MIGRATION_0017_UP.contains("'cancelled'"));
        assert!(MIGRATION_0017_DOWN.contains("discovery_jobs_status_check"));
        assert!(MIGRATION_0017_DOWN.contains("WHERE status = 'cancelled'"));

        // Migration 0018: personal API token permission-subset scopes and last-used tracking.
        assert!(MIGRATION_0018_UP.contains("ADD COLUMN scopes TEXT[]"));
        assert!(MIGRATION_0018_UP.contains("ADD COLUMN last_used_at TIMESTAMPTZ"));
        assert!(MIGRATION_0018_UP.contains("api_tokens_scopes_non_empty"));
        assert!(
            MIGRATION_0018_DOWN.contains("DROP CONSTRAINT IF EXISTS api_tokens_scopes_non_empty")
        );
        assert!(MIGRATION_0018_DOWN.contains("DROP COLUMN IF EXISTS last_used_at"));
        assert!(MIGRATION_0018_DOWN.contains("DROP COLUMN IF EXISTS scopes;"));

        // Migration 0019: partition execution timing columns.
        assert!(MIGRATION_0019_UP.contains("ALTER TABLE run_partitions"));
        assert!(MIGRATION_0019_UP.contains("ADD COLUMN started_at TIMESTAMPTZ"));
        assert!(MIGRATION_0019_UP.contains("ADD COLUMN finished_at TIMESTAMPTZ"));
        assert!(MIGRATION_0019_DOWN.contains("DROP COLUMN IF EXISTS finished_at"));
        assert!(MIGRATION_0019_DOWN.contains("DROP COLUMN IF EXISTS started_at"));
        assert!(LEASE_NEXT_PARTITION_SQL.contains("started_at = COALESCE(rp.started_at, now())"));
        assert!(COMPLETE_PARTITION_SQL.contains("finished_at = COALESCE(finished_at, now())"));
        assert!(FAIL_PARTITION_SQL.contains("finished_at = CASE"));

        // Migration 0021: partition retry backoff timestamp & per-pipeline retry policy.
        assert!(MIGRATION_0021_UP.contains("ADD COLUMN retry_max_attempts"));
        assert!(MIGRATION_0021_UP.contains("ADD COLUMN retry_initial_delay_secs"));
        assert!(MIGRATION_0021_UP.contains("ADD COLUMN retry_max_delay_secs"));
        assert!(MIGRATION_0021_UP.contains("ADD COLUMN retry_backoff_multiplier"));
        assert!(MIGRATION_0021_UP.contains("chk_pipelines_retry_delay_bounds"));
        assert!(MIGRATION_0021_UP.contains("ADD COLUMN next_attempt_at TIMESTAMPTZ"));
        assert!(MIGRATION_0021_UP.contains("idx_run_partitions_leaseable"));
        assert!(MIGRATION_0021_DOWN.contains("DROP COLUMN IF EXISTS next_attempt_at;"));
        assert!(
            MIGRATION_0021_DOWN
                .contains("DROP CONSTRAINT IF EXISTS chk_pipelines_retry_delay_bounds")
        );
        assert!(
            LEASE_NEXT_PARTITION_SQL
                .contains("rp.next_attempt_at IS NULL OR rp.next_attempt_at <= now()")
        );
        assert!(LEASE_NEXT_PARTITION_SQL.contains("next_attempt_at = NULL"));
        assert!(FAIL_PARTITION_SQL.contains("next_attempt_at = CASE"));
        assert!(FAIL_PARTITION_SQL.contains("POWER(policy.multiplier"));

        // Migration 0022: pre-run schema freshness discovery gate & discovery job trigger source.
        assert!(MIGRATION_0022_UP.contains("ADD COLUMN pre_run_freshness_check_enabled"));
        assert!(MIGRATION_0022_UP.contains("ADD COLUMN pre_run_freshness_limit_secs"));
        assert!(MIGRATION_0022_UP.contains("ADD COLUMN pending_freshness_discovery_job_id"));
        assert!(MIGRATION_0022_UP.contains("ADD COLUMN pending_freshness_scheduled_for"));
        assert!(MIGRATION_0022_UP.contains("ADD COLUMN pending_freshness_snapshot_at"));
        assert!(MIGRATION_0022_UP.contains("idx_pipelines_pending_freshness_job"));
        assert!(
            MIGRATION_0022_UP.contains("ADD COLUMN trigger_source TEXT NOT NULL DEFAULT 'manual'")
        );
        assert!(MIGRATION_0022_DOWN.contains("DROP COLUMN IF EXISTS trigger_source;"));
        assert!(
            MIGRATION_0022_DOWN.contains("DROP COLUMN IF EXISTS pre_run_freshness_check_enabled;")
        );

        // Migration 0023: pipeline destination naming configuration & run target snapshots.
        assert!(MIGRATION_0023_UP.contains("ADD COLUMN IF NOT EXISTS destination_namespace_mode"));
        assert!(MIGRATION_0023_UP.contains("ADD COLUMN IF NOT EXISTS destination_targets"));
        assert!(MIGRATION_0023_DOWN.contains("DROP COLUMN IF EXISTS destination_targets"));

        // Migration 0024: workspace-managed pipeline tags and pipeline-tag associations.
        assert!(MIGRATION_0024_UP.contains("CREATE TABLE IF NOT EXISTS pipeline_tags"));
        assert!(
            MIGRATION_0024_UP
                .contains("CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_tags_name_lower")
        );
        assert!(MIGRATION_0024_UP.contains("CREATE TABLE IF NOT EXISTS pipeline_tag_assignments"));
        assert!(MIGRATION_0024_UP.contains("ON DELETE CASCADE"));
        assert!(MIGRATION_0024_DOWN.contains("DROP TABLE IF EXISTS pipeline_tag_assignments;"));
        assert!(MIGRATION_0024_DOWN.contains("DROP TABLE IF EXISTS pipeline_tags;"));

        // Migration 0025: stage timeline timestamps, wave order, and bounded attempt history.
        assert!(MIGRATION_0025_UP.contains("ADD COLUMN IF NOT EXISTS commit_started_at"));
        assert!(MIGRATION_0025_UP.contains("ADD COLUMN IF NOT EXISTS commit_finished_at"));
        assert!(MIGRATION_0025_UP.contains("ADD COLUMN IF NOT EXISTS post_job_started_at"));
        assert!(MIGRATION_0025_UP.contains("ADD COLUMN IF NOT EXISTS wave_order"));
        assert!(MIGRATION_0025_UP.contains("ADD COLUMN IF NOT EXISTS wave_index"));
        assert!(MIGRATION_0025_UP.contains("ADD COLUMN IF NOT EXISTS attempt_history"));
        assert!(MIGRATION_0025_DOWN.contains("DROP COLUMN IF EXISTS attempt_history"));
        assert!(MIGRATION_0025_DOWN.contains("DROP COLUMN IF EXISTS wave_index"));
        assert!(MIGRATION_0025_DOWN.contains("DROP COLUMN IF EXISTS wave_order"));
        assert!(MIGRATION_0025_DOWN.contains("DROP COLUMN IF EXISTS commit_started_at"));

        // Migration 0027: per-pipeline concurrency caps, execution timeouts, run failure_reason.
        assert!(MIGRATION_0027_UP.contains("ADD COLUMN max_concurrent_partitions"));
        assert!(MIGRATION_0027_UP.contains("ADD COLUMN run_timeout_secs"));
        assert!(MIGRATION_0027_UP.contains("ADD COLUMN partition_timeout_secs"));
        assert!(MIGRATION_0027_UP.contains("chk_pipelines_timeout_bounds"));
        assert!(MIGRATION_0027_UP.contains("ADD COLUMN failure_reason TEXT"));
        assert!(MIGRATION_0027_UP.contains("ADD COLUMN leased_at TIMESTAMPTZ"));
        assert!(
            MIGRATION_0027_DOWN.contains("DROP CONSTRAINT IF EXISTS chk_pipelines_timeout_bounds")
        );
        assert!(MIGRATION_0027_DOWN.contains("DROP COLUMN IF EXISTS max_concurrent_partitions"));
        assert!(MIGRATION_0027_DOWN.contains("DROP COLUMN IF EXISTS failure_reason"));
        assert!(MIGRATION_0027_DOWN.contains("DROP COLUMN IF EXISTS leased_at"));
        assert!(LOCK_PIPELINE_CONCURRENCY_SQL.contains("pg_advisory_xact_lock"));
        assert!(LEASE_NEXT_PARTITION_SQL.contains("p.max_concurrent_partitions"));
        assert!(LEASE_NEXT_PARTITION_SQL.contains("FOR UPDATE OF rp SKIP LOCKED"));
        assert!(HEARTBEAT_PARTITION_SQL.contains("p.run_timeout_secs"));
        assert!(HEARTBEAT_PARTITION_SQL.contains("p.partition_timeout_secs"));
    }

    #[test]
    fn docker_compose_mounts_all_up_migrations_in_lexical_order() {
        let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let migrations_dir = repo_root.join("migrations");

        let mut expected_up_migrations = Vec::new();
        for entry in std::fs::read_dir(&migrations_dir).expect("read migrations directory") {
            let entry = entry.expect("read migration dir entry");
            let file_name = entry.file_name().to_string_lossy().into_owned();
            if file_name.ends_with(".up.sql") {
                expected_up_migrations.push(file_name);
            }
        }
        expected_up_migrations.sort();
        assert!(
            !expected_up_migrations.is_empty(),
            "expected at least one migrations/*.up.sql file"
        );

        let compose_path = repo_root.join("deploy/docker-compose.yml");
        let compose =
            std::fs::read_to_string(&compose_path).expect("read deploy/docker-compose.yml");

        assert!(
            !compose.contains(".down.sql"),
            "deploy/docker-compose.yml must never mount *.down.sql rollback scripts"
        );

        let mut in_services = false;
        let mut postgres_indent: Option<usize> = None;
        let mut volumes_indent: Option<usize> = None;
        let mut mounted_migrations = Vec::new();

        for raw_line in compose.lines() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let indent = raw_line.len() - raw_line.trim_start_matches(' ').len();

            if !in_services {
                if indent == 0 && trimmed == "services:" {
                    in_services = true;
                }
                continue;
            }

            if indent == 0 {
                break;
            }

            if postgres_indent.is_none() {
                if trimmed == "postgres:" {
                    postgres_indent = Some(indent);
                }
                continue;
            }

            let pg_indent = postgres_indent.expect("postgres indent set");
            if indent <= pg_indent {
                break;
            }

            if volumes_indent.is_none() {
                if trimmed == "volumes:" {
                    volumes_indent = Some(indent);
                }
                continue;
            }

            let vol_indent = volumes_indent.expect("volumes indent set");
            if indent <= vol_indent {
                break;
            }

            let Some(item) = trimmed.strip_prefix('-') else {
                continue;
            };
            let mount = item.trim().trim_matches('"').trim_matches('\'');

            assert!(
                !mount.contains(".down.sql"),
                "postgres volumes must not mount rollback script: {mount}"
            );

            let parts: Vec<&str> = mount.split(':').collect();
            let Some(&source) = parts.first() else {
                continue;
            };
            let Some(&target) = parts.get(1) else {
                continue;
            };

            if source.trim_end_matches('/') == "../migrations"
                || target.trim_end_matches('/') == "/docker-entrypoint-initdb.d"
            {
                panic!(
                    "postgres volumes must mount individual *.up.sql files, not the whole migrations directory: {mount}"
                );
            }

            if let Some(target_file) = target.strip_prefix("/docker-entrypoint-initdb.d/") {
                let source_file = source.strip_prefix("../migrations/").unwrap_or_else(|| {
                    panic!("unexpected migration source path in mount: {mount}")
                });
                assert_eq!(
                    source_file, target_file,
                    "migration source and initdb target filenames must match: {mount}"
                );
                assert!(
                    source_file.ends_with(".up.sql"),
                    "only *.up.sql migrations may be mounted into initdb: {mount}"
                );
                assert_eq!(
                    parts.get(2).copied(),
                    Some("ro"),
                    "migration bind mount must be read-only (:ro): {mount}"
                );
                mounted_migrations.push(target_file.to_owned());
            }
        }

        assert_eq!(
            mounted_migrations, expected_up_migrations,
            "deploy/docker-compose.yml postgres volumes must mount every migrations/*.up.sql file in lexical order"
        );
    }

    #[test]
    fn migration_0020_defines_post_job_scripts_and_run_status() {
        assert!(MIGRATION_0020_UP.contains("post_job_scripts"));
        assert!(MIGRATION_0020_UP.contains("post_job"));
        assert!(MIGRATION_0020_UP.contains("data_committed"));
        assert!(MIGRATION_0020_UP.contains("run_post_job_executions"));
        assert!(MIGRATION_0020_DOWN.contains("DROP COLUMN IF EXISTS post_job_scripts"));
        assert!(MIGRATION_0020_DOWN.contains("DROP TABLE IF EXISTS run_post_job_executions"));
    }
}
