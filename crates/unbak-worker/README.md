# unbak-worker

Partition-aware execution engine and control-plane lease loop for unbak (ADR 0010).

## Owner

`control-plane` agent (see `.claude/agents/control-plane.md`).

## Invariants

- `#![forbid(unsafe_code)]`.
- **Single bounded memory budget:** every Arrow `RecordBatch` flowing through `Source -> Transform -> Sink`
  reserves permits from [`unbak_core::ByteBudget`] and releases them promptly on drop or cancellation.
- **Cancellation-aware:** every partition loop, batch boundary, and lease poll observes
  [`tokio_util::sync::CancellationToken`].
- **Deterministic & idempotent:** N concurrent workers executing a partitioned source produce
  byte-identical sink output to a single worker, sorted deterministically by [`unbak_core::PartitionId`].
- **Value-free diagnostics:** logs, errors, checkpoints, and lineage reports record table/column/partition
  identifiers and counts — never row values or key bytes.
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
- **Asynchronous snapshot discovery loop:** [`WorkerRunner::run_lease_loop_with_discovery`] polls
  both discovery jobs (`POST /api/worker/discovery/lease`, which also dispatches enabled
  `custom_rule_packs`) and run partitions with bounded backoff on transient control-plane HTTP
  errors. During discovery, `unbak-worker` reads local sources (`source-mssql-bak`), samples rows
  under [`unbak_core::ByteBudget`] permits, runs `unbak-classify` + `SampleMasker` (with
  `execute_discovery_job` and `discover_and_classify_source` loading dispatched
  `custom_rule_packs` alongside `RulePack::hipaa_18()` and `RulePack::secrets()`), periodically
  renews leases via `POST /api/worker/discovery/{job_id}/heartbeat`, releases leases cleanly on
  graceful shutdown without marking jobs failed, and posts only catalog metadata and masked sample
  previews back to `unbak-server`.
