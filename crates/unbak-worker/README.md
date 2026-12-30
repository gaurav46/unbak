# unbak-worker

Partition-aware execution engine and control-plane lease loop for unbak (ADR 0010).

## Owner

`control-plane` agent (see `.claude/agents/control-plane.md`).

## Invariants

- `#![forbid(unsafe_code)]`.
- **Single bounded memory budget:** every Arrow `RecordBatch` flowing through `Source -> Transform -> Sink`
  reserves permits from [`unbak_core::ByteBudget`] and releases them promptly on drop or cancellation.
  `WorkerConfig::max_byte_budget_bytes` (configured via `--max-memory-limit-bytes`, falling back to
  `UNBAK_WORKER_MAX_MEMORY_LIMIT_BYTES` when omitted; blank values are treated as unset, while
  non-UTF-8, unparseable, or out-of-range values below `--memory-limit-bytes` or above
  `MAX_BUDGET_CAPACITY` fail closed at startup) sets an optional worker-side ceiling for per-pipeline
  `memory_limit_bytes` overrides (defaulting to `WorkerConfig::byte_budget_bytes` when `None`,
  capped at `MAX_BUDGET_CAPACITY`). `WorkerRunner::effective_memory_ceiling` computes the active
  cap, and `resolve_partition_budget` clamps non-zero per-pipeline `memory_limit_bytes` overrides to
  that ceiling while falling back to the worker default when the override is `None` or `0`.
- **Cancellation-aware & lease-loss safe:** every partition loop, batch boundary, and lease poll
  observes [`tokio_util::sync::CancellationToken`]. Leased partitions receive a child token derived
  from the worker shutdown token (`SIGINT`/`SIGTERM`), and terminal heartbeat lease loss (HTTP
  409/404) immediately cancels the active partition token, waits up to `cancel_grace_period` for
  unwind before dropping the execution future, records a `"cancelled"` log entry, and skips
  `complete`/`fail` reporting so the worker returns to polling. Transient heartbeat failures (5xx,
  429, transport timeouts) never cancel execution, and operators can tighten abort latency via
  `WorkerConfig::heartbeat_interval` / `--heartbeat-interval-ms` (up to half the lease TTL).
- **Deterministic & idempotent:** N concurrent workers executing a partitioned source produce
  byte-identical sink output to a single worker, sorted deterministically by [`unbak_core::PartitionId`].
- **Value-free diagnostics, checkpoint parsing, failure attribution & bounded partition log shipping
  (`runner.rs`, `error.rs`):** logs, errors, checkpoints, and lineage reports record
  table/column/partition identifiers and counts — never row values or key bytes. `FailureOrigin`
  (re-exported from `error.rs` / `unbak_core::FailureOrigin`) attributes partition and pipeline
  failures to `Source`, `Sink`, `Policy`, `Worker`, or `ControlPlane` for control-plane triage.
  `parse_partition_checkpoint` validates control-plane `PartitionCheckpoint` JSON payloads before
  initializing `CheckpointTracker`, logging a value-free warning and falling back to row `0` when a
  checkpoint payload is missing, unrecognized, or structurally invalid. `PartitionLogShipper`
  buffers structured partition log entries scrubbed through `sanitize_run_log_stage` and
  `sanitize_run_log_message`, caps batches at `MAX_RUN_LOG_BATCH_ENTRIES` and
  `MAX_RUN_LOG_BATCH_BYTES`, and drains buffered logs via `take_batch()` into inline `log_entries`
  on `POST /api/worker/partitions/{id}/complete` and `POST /api/worker/partitions/{id}/fail`.
  Standalone fail-open flushes to `POST /api/worker/partitions/{id}/logs` run only when the buffer
  hits capacity or on cancellation, so upload failures never abort partition execution or delay
  heartbeats.
- **Multi-table FK-graph subsetting & incremental watermark execution (`subset.rs`,
  `watermark.rs`):** `WorkerRunner::run_policy_plan` executes a compiled `CompiledPolicyPlan` in
  topological wave order while preserving deterministic `PartitionId` commit ordering via
  `WorkerRunner::run_coordinated_pool`. Root table sampling via `RootSampleTransform::row_in_sample`
  hashes keys into `BUCKETS = 1_000_000` deterministic buckets to support sub-1% decimal
  `sample_percent` targets (`0.01..=100.0`). Root and dependent tables pass compact kept-key sets
  across waves through a memory-bounded, disk-spilling `KeptKeyStore` that indexes spilled digest
  files with 4 KiB sparse fence-key pages (`SPILL_PAGE_BYTES`, `DIGESTS_PER_PAGE`) and performs
  page-coalesced spill reads. During key-scan-only subsetting waves,
  `WorkerRunner::execute_partition_scan_only` pipelines non-empty scan-only transforms over a
  bounded channel to `tokio::task::spawn_blocking` via `spawn_scan_only_producer` so synchronous
  transform work cannot starve Tokio async worker threads.
  For `TableMode::Incremental` tables, `WorkerRunner::run_policy_plan_with_watermarks` integrates
  `watermark.rs` (`WatermarkStore`, `InMemoryWatermarkStore`, `TableWatermarkState`,
  `WatermarkValue`, `WatermarkTracker`, `WatermarkFilterAndTrackTransform`, and
  `compose_watermark_predicate`): when a prior watermark exists for `(pipeline_id, table)`, it
  composes a validated watermark predicate onto `Selection::row_predicate`, filters non-pushdown
  sources in Arrow, and prepares the sink with `WriteMode::Incremental`; when no watermark exists
  (initial load or after reset), it executes a full load and persists the maximum observed source
  watermark (recorded on `TableExecutionReport::committed_watermark`) only after `Sink::commit`
  succeeds, leaving the stored watermark unchanged on pre-commit failure or cancellation.
  Tables configured with `TableMode::Truncate` skip `source.plan` and `source.read` entirely,
  preparing the sink with the exact compiled Arrow output schema and committing zero rows. Tables
  configured with `TableMode::PreserveDestination` skip `source.plan`, `source.read`,
  `sink.prepare`, `sink.write`, and `sink.commit` entirely, leaving existing destination rows
  untouched and emitting a zero-row `TableExecutionReport`. For destination clear-only runs,
  `WorkerRunner::run_policy_plan_clear_only` invokes `run_policy_plan_inner` with `clear_only = true`
  and optional `selected_tables` filtering (`None` targets all policy tables; `Some` targets only
  the requested `TableId` subset), routing every targeted table through `TableMode::Truncate`
  (`sink.prepare` followed by a zero-row `sink.commit`) and skipping `source.plan`, `source.read`,
  and `post_job_scripts` unconditionally.
- **Disk-spilling cross-table sum rollups (`aggregate.rs`):** supports wave-based
  `ColumnRule::CrossTableSum` execution through `AggregateStore`, `AggregateAccum`,
  `AggregateAccumulatingTransform`, and `AggregateInjectTransform`. `AggregateStore` bounds
  in-memory state against `ByteBudget` (defaulting to `DEFAULT_AGGREGATE_MEMORY_BUDGET`, `16 MiB`,
  with fixed 64-byte `AGGREGATE_ENTRY_BYTES` records) and spills sorted `(KeyDigest, sum)` runs to
  disk indexed by 4 KiB sparse fence-key pages (`SPILL_PAGE_BYTES`) for coalesced positional reads.
  Under `ByteBudget` pressure when no mutable bucket can be spilled, `AggregateStore` evicts the
  largest sealed in-memory bucket to disk via `try_detach_sealed_in_memory_victim` and
  `complete_sealed_spill`, coordinating concurrent spills with `spill_done` (`Condvar`) and
  `active_spills`. The `test-support` Cargo feature (`crates/unbak-worker/Cargo.toml`) gates public
  visibility of `AggregateStore::insert_sorted_entries`, `AggregateStore::spill_count`,
  `AggregateStore::spilled_page_reads`, `KeptKeyStore::spill_count`,
  `MultiTableExecutionReport::kept_key_spills`, and `execute_probe_job` (re-exported from
  `probes::execute_probe_job`).
- **Worker zone tagging (`--zone`, `UNBAK_WORKER_ZONE`):** optional network/environment zone tag
  configured via `--zone` (falling back to `UNBAK_WORKER_ZONE` when omitted; trimmed and
  ASCII-lowercased via `normalize_worker_zone`, then validated as 1–63 lowercase ASCII letters,
  digits, or hyphens starting and ending with an alphanumeric character). When omitted or blank,
  the worker maps to the unzoned default and serves unzoned default jobs only; invalid or
  non-UTF-8 values fail closed at startup.
- **Governed dead-letter capture (`dead_letter.rs`):** when a pipeline opts into
  `DeadLetterMode::QuarantineContinue` via `DeadLetterPolicy`, `DeadLetterAccumulator` isolates
  malformed rows triggering non-retryable data errors at row granularity, projects them strictly to
  the policy's explicit `allowed_columns` allowlist (ADR 0006 deny-by-default), annotates them with
  closed-set value-free error reason codes, enforces the per-partition rejection limit, encodes
  chunked Parquet artifacts under [`unbak_core::ByteBudget`] accounting, applies mandatory
  AES-256-GCM envelope encryption via `unbak_keys::EnvelopeCipher` (ADR 0008, failing closed with
  no plaintext fallback), and writes encrypted artifacts through `DeadLetterStore` (including
  `LocalFileDeadLetterStore` for confined `file:///` targets).
- **Post-commit SQL script execution (`post_job.rs`):** `execute_post_job_scripts`
  (`post_job.rs`) runs enabled `PostJobScriptSpec` scripts sequentially immediately after
  `Sink::commit` succeeds, observing `ctx.cancel()` and each script's `timeout`, and sanitizing SQL
  errors via `unbak_core::sanitize_sql_error`. A failing script never rolls back committed sink
  data:
  `PostJobFailurePolicy::FailRun` (`fail_run`) marks the script `failed`, skips remaining scripts,
  and sets `PostJobExecutionSummary::failed = true` while preserving `CommitInfo`, whereas
  `PostJobFailurePolicy::WarnContinue` (`warn_continue`) records a sanitized warning, marks the
  script `warned`, and continues to subsequent scripts.
- **Confined local `mssql-bak` discovery (`--allowed-backup-dir`, fail-closed):** local `mssql-bak`
  discovery fails closed unless `unbak-worker` is started with `--allowed-backup-dir`
  (`WorkerConfig::allowed_backup_dir`). Before reading, the worker rejects traversal (`..`,
  `%2e%2e`), backslashes, NUL/control bytes, and non-`file://` schemes, canonicalizes both the
  backup root and candidate path on `tokio::task::spawn_blocking`, verifies canonical containment
  (blocking symlink escapes), and opens the confined regular file directly via
  `BakReader::open_path_nofollow` (`O_NONBLOCK | O_NOFOLLOW` + `fstat` `is_file()` on Unix) before
  constructing `MssqlBakSource::from_reader` to eliminate symlink-swap TOCTOU races and FIFO
  blocking. Confinement, I/O open, non-regular file, and decode failures collapse into
  [`UNIFORM_LOCAL_SOURCE_ERROR`] so `DiscoveryJob.error_detail` cannot act as a file-existence
  oracle.
- **Unified work-lease loop (probes, discovery, and partitions):**
  [`WorkerRunner::run_lease_loop_with_discovery`] polls `POST /api/worker/work/lease` first via
  `HttpLeaseClient::lease_work_with_telemetry` (sending `default_memory_limit_bytes` and
  `effective_memory_ceiling_bytes` telemetry alongside each lease request and handling tagged
  `LeasedWork::{Probe, Discovery, Partition, None}` with bounded backoff on transient control-plane
  HTTP errors). Only when the server responds with HTTP `404` or `405` (for example during rolling
  upgrades) does `HttpLeaseClient::lease_work_with_telemetry` cache
  `unified_work_lease_supported = false` and fall back to the three legacy lease endpoints: probe
  jobs (`POST /api/worker/probes/lease`), discovery jobs (`POST /api/worker/discovery/lease`, which
  also dispatches enabled `custom_rule_packs`), and run partitions (`POST /api/worker/lease` via
  `HttpLeaseClient::lease_next_with_telemetry`, which likewise reports
  `default_memory_limit_bytes` and `effective_memory_ceiling_bytes`). During discovery,
  `unbak-worker` reads local sources (`source-mssql-bak`), samples and classifies tables with
  bounded concurrency via `discover_and_classify_source_with_concurrency` (configured via
  `WorkerConfig::discovery_table_concurrency`, defaulting to
  `DEFAULT_DISCOVERY_TABLE_CONCURRENCY` (`4`) capped by available host parallelism and clamped to
  `1..=MAX_DISCOVERY_TABLE_CONCURRENCY` (`16`), and automatically reduced down to `1` when
  [`unbak_core::ByteBudget`] headroom cannot safely hold multiple sampled tables concurrently while
  preserving deterministic `catalog.tables` suggestion ordering), runs `unbak-classify` +
  `SampleMasker` (with `execute_discovery_job_with_options` and
  `discover_and_classify_source_with_concurrency` loading dispatched `custom_rule_packs` alongside
  `RulePack::hipaa_18()` and `RulePack::secrets()`), periodically
  renews leases via `POST /api/worker/discovery/{job_id}/heartbeat`, releases leases cleanly on
  graceful shutdown without marking jobs failed, and posts only catalog metadata, masked sample
  previews, and bounded leaf-masked `json_schemas` payloads (extracted from JSON-bearing string
  columns via `extract_table_json_schemas` in `json_schema.rs` and `discovery.rs`, with leaf values
  and sensitive-shaped object keys masked through `SampleMasker` under [`unbak_core::ByteBudget`]
  accounting) back to `unbak-server`.
- **Dedicated Prometheus `/metrics` listener (`--metrics-bind`, `UNBAK_METRICS_BIND`, `metrics.rs`):**
  when configured via `--metrics-bind` (falling back to `UNBAK_METRICS_BIND` when omitted),
  `unbak-worker` binds a separate OpenMetrics text exposition listener serving `GET /metrics` from
  `WorkerMetrics` (partition lease/completion/failure counters, poll iteration counts, and
  `ByteBudget` capacity/in-use gauges) and stops it cleanly on `CancellationToken` shutdown. When
  unset, no metrics port is opened.
- **Authenticated worker-side connection and sink probes (`probes.rs`):** `WorkerProbeRuntime`
  executes live data-plane connectivity, TLS, authentication, and non-destructive checks for
  `postgres` and `mssql-bak` source connections as well as `clickhouse` and `iceberg` target sinks.
  Workers coordinate with the control plane through `ProbeLeaseClient` over
  `/api/worker/probes/lease`, `/api/worker/probes/{job_id}/progress`,
  `/api/worker/probes/{job_id}/complete`, and `/api/worker/probes/{job_id}/fail`. KEK-wrapped
  `WrappedSecret` envelopes delivered by `unbak-server` are first validated against
  `ALLOWED_CREDENTIAL_SECRET_PURPOSES` (`connection_credential`, `sink_credential`, `backup_cert`,
  `connection_auth`) for primary credentials (`is_allowed_credential_secret_purpose`),
  `ALLOWED_SSH_TUNNEL_SECRET_PURPOSES` (`ssh_tunnel_credential`,
  `is_allowed_ssh_tunnel_secret_purpose`) for SSH bastion tunnels, and
  `ALLOWED_TLS_CLIENT_SECRET_PURPOSES` (`tls_client_cert`,
  `is_allowed_tls_client_secret_purpose`) for PostgreSQL mTLS in `unbak-server`, and `unbak-worker`
  (`crates/unbak-worker/src/probes.rs`) rejects `tokenization`, `kek`, or cross-purpose private-key
  secrets fail-closed before KEK unwrapping (including non-credential or wrong-role purposes such as
  de-identification, signing, or mTLS/SSH keys in primary `secret_id`), then unwraps permitted
  envelopes locally via `--kek-file` (or the `UNBAK_KEK_FILE` environment fallback) into zeroizing
  `SecretBytes` buffers and drops them immediately on completion. At startup, `unbak-worker` also
  initializes `ExternalSecretStoreRegistry::from_env()` and wires it into `WorkerProbeRuntime` via
  `with_external_secret_stores`, allowing probes referencing external secret stores (AWS Secrets
  Manager, Google Cloud Secret Manager, Azure Key Vault, or HashiCorp Vault) to enforce the same
  allowed-purpose checks before resolving credentials directly into zeroizing `SecretBytes` buffers.
  Each probe enforces a hard `WORKER_PROBE_TIMEOUT` (`15 s`) wall-clock
  cap and per-worker concurrency limit (`DEFAULT_MAX_CONCURRENT_PROBES = 4`), applies SSRF and
  DNS-rebinding defenses (blocking RFC 1918, CGNAT, and IPv6 ULA private networks by default unless
  `--allow-private-probe-networks` is explicitly passed, blocking loopback by default unless
  dev-only `--allow-loopback-probes` is explicitly passed, and always blocking link-local and cloud
  metadata addresses), and confines local `file://` backup and warehouse
  probes to `--allowed-backup-dir` (collapsing confinement and I/O failures into
  `UNIFORM_LOCAL_PROBE_ERROR` to prevent filesystem existence oracles). For object-store Iceberg
  warehouses, `probe_gcs_iceberg_warehouse_write` and `probe_azure_iceberg_warehouse_write` perform
  non-destructive marker upload and delete checks while rejecting `.` or `..` URI path segments via
  `has_dot_path_segment` and validating Azure storage `account_name` values (3–24 lowercase ASCII
  alphanumeric characters, from `config.account_name` or an `@<account>.(dfs|blob).core.windows.net`
  URI authority) via `unbak_server::store::is_valid_azure_account_name` and
  `resolve_azure_account_name` when no custom endpoint is set. When a PostgreSQL connection
  includes WAL configuration (`replication_slot` and `publication_name`), PostgreSQL `Read Access`
  probes validate `replication_slot` and `publication_name` identifiers via
  `validate_pg_wal_identifiers`, execute a single bounded query built by `build_postgres_probe_sql`
  (combining schema visibility, `current_setting('wal_level')`, `pg_roles` `REPLICATION`/superuser
  privilege checks, and exact plus lowercase case-folded `pg_publication` lookups), and evaluate the
  returned row via `evaluate_postgres_wal_probe_row` — verifying `wal_level = logical`, confirming
  `REPLICATION` privilege (or superuser), detecting lowercase case-folded `pg_publication` matches
  when a mixed-case publication name is configured, and quoting publication names in remediation SQL
  (`CREATE PUBLICATION "<name>" FOR TABLE ...`).
- **Connection credential secret formats (`connection_credential`):** `ProbeCredentials::from_secret_bytes`
  accepts either a structured JSON object (produced automatically by the UI's `ConnectionCredentialFields`
  subform before browser `ML-KEM-768` sealing) or a plain-text string for single-token / legacy secrets:
  - **AWS / S3 Access Keys** (`s3://`, `s3a://`): `{"access_key_id": "...", "secret_access_key": "...", "session_token": "...", "region": "..."}` (`session_token` and `region` optional; aliases `aws_access_key_id`, `aws_secret_access_key`, `aws_session_token`, `aws_region` are also recognized).
  - **Azure Blob SAS / Token** (`az://`, `abfs://`, `abfss://`): `{"sas_token": "sv=...&sig=..."}` (leading `?` trimmed; alias `sas`) or `{"token": "..."}` for Entra ID / OAuth bearer tokens (aliases `bearer_token`, `access_token`).
  - **Database Credentials** (`postgres`, `clickhouse`): `{"username": "...", "password": "..."}` (`username` optional — PostgreSQL defaults to `postgres` and ClickHouse omits `X-ClickHouse-User` when absent; aliases `user`, `pass`, `key`).
  - **Raw Token / Password**: plain UTF-8 secret string (used directly as password or bearer token for single-token connectors and backward-compatible legacy secrets).
- **Pure-Rust SSH bastion tunneling (`ssh.rs`):** `crates/unbak-worker/src/ssh.rs` (`russh` +
  `aws-lc-rs`, zero OpenSSL) provides bastion tunneling for `postgres` sources and `clickhouse`
  sinks: `SshTunnelCredentials` wraps zeroizing PEM private-key, passphrase, and password buffers
  unwrapped strictly inside `unbak-worker` from `ssh_tunnel_credential` secrets; `SshTunnelSession`
  enforces strict constant-time SHA-256 bastion host-key verification (no TOFU and no implicit
  `~/.ssh/known_hosts` trust) and opens `direct-tcpip` channels with inactivity and keepalive
  timeouts; and `SshLoopbackForwarder` exposes
  an ephemeral `127.0.0.1:0` loopback listener backed by SSH `direct-tcpip` channels (for HTTP(S)
  clients such as ClickHouse probes and `ClickHouseSink`) with automatic teardown on drop or
  [`tokio_util::sync::CancellationToken`] cancellation.
