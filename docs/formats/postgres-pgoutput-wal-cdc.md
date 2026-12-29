# PostgreSQL Logical Replication (`pgoutput` v1) WAL CDC Specification

This document specifies the clean-room `pgoutput` v1 wire protocol decoder, single-slot LSN
checkpoint semantics, consistent initial snapshot binding, and memory-budget invariants implemented
in `crates/source-postgres/src/wal_cdc.rs` and `crates/source-postgres/src/source.rs`.

All wire-layout details follow **ADR 0007 (Clean-Room Licensing)** and are derived exclusively from
the public PostgreSQL Logical Streaming Replication Protocol documentation (`pgoutput`, protocol
version 1).

## Wire Message Framing (`pgoutput` v1)

Each `PgWalMessage` pairs a monotonic 64-bit PostgreSQL WAL LSN (`X/Y` hexadecimal) with a raw
`pgoutput` payload whose first byte identifies the message type:

| Tag | Message | Decoder behavior |
|---|---|---|
| `b'B'` | `Begin` | Parses `final_lsn` (`u64`), `commit_ts_micros` (`i64`), `xid` (`u32`). |
| `b'C'` | `Commit` | Parses `flags` (`u8`), `commit_lsn` (`u64`), `end_lsn` (`u64`), `commit_ts_micros` (`i64`). |
| `b'R'` | `Relation` | Caches `(relation_id -> TableId, projected_col_indices)` up to `MAX_WAL_RELATIONS` (`4_096`). |
| `b'I'` | `Insert` | Decodes `new_tuple` (`'N'`) and emits a row with `_version = lsn`, `_is_deleted = false`. |
| `b'U'` | `Update` | Decodes optional `old_tuple` (`'K'`/`'O'`) and `new_tuple` (`'N'`). If primary key columns changed, emits a delete tombstone (`_is_deleted = true`) for `old_tuple` before the upserted `new_tuple`. |
| `b'D'` | `Delete` | Decodes `old_tuple` (`'K'` key-only or `'O'` full) and emits a tombstone (`_version = lsn`, `_is_deleted = true`). |
| `b'T'` | `Truncate` | Fails closed (`PgSourceError::UnsupportedWalTruncate`) if any truncated relation OID matches the tracked table; ignores unrelated tables in the publication. |

### `TupleData` Column Encodings

Each column entry in `TupleData` begins with a 1-byte kind tag:
- `b'n'` (`Null`): SQL `NULL`.
- `b'u'` (`UnchangedToast`): PostgreSQL omitted an unchanged TOASTed value (`TEXT`, `JSONB`,
  `BYTEA`, etc.).
  - Unprojected columns are ignored (deny-by-default projection, ADR 0006).
  - For projected columns on `UPDATE`: if `old_tuple` carries a concrete value (e.g.
    `REPLICA IDENTITY FULL`), that concrete value is preserved; otherwise the decoder **rejects**
    the message with `PgSourceError::UnchangedToastColumn` rather than silently overwriting
    existing downstream data with `NULL`.
- `b't'` (`Text`): 32-bit big-endian byte length followed by UTF-8 text bytes.
- `b'b'` (`Binary`): 32-bit big-endian byte length followed by PostgreSQL binary wire bytes.
  Fixed-width binary types strictly require exact byte widths (`bool`/`int8`/`uint8` = 1 byte,
  `int16` = 2 bytes, `int32`/`date32`/`float32` = 4 bytes, `int64`/`float64`/`timestamp` = 8 bytes).

On the streaming hot path, `WalCdcBatchDecoder::push_message` parses `TupleData` into reusable
scratch buffers of `TupleColSpan` byte-offset spans and resolves projected columns as zero-copy
`BorrowedTupleColumn` slices straight into Arrow builders without allocating per-column owned
buffers.

### Preflight Validation, Bomb-Protection Caps & `ByteBudget` Deadlock Safety

- `WalPreflightReport::validate` verifies `wal_level = logical`, role `REPLICATION` privilege, and
  publication existence; when the publication is missing, it quotes the publication name via
  `crate::query::quote_ident` inside the `CREATE PUBLICATION` remediation hint.
- `MAX_WAL_MESSAGE_BYTES = 64 MiB` per `pgoutput` payload.
- `MAX_WAL_COLUMNS = 1_600` per `Relation` / `TupleData` (matching PostgreSQL's `MaxTupleAttributeNumber`).
- `MAX_WAL_RELATIONS = 4_096` distinct relation OIDs cached per `WalCdcBatchDecoder`.
- `WalCdcBatchDecoder` clamps `target_batch_bytes` to `budget.capacity()` and uses non-blocking
  `ByteBudget::try_acquire` first; if the budget cannot be satisfied while rows are buffered, it
  flushes the buffered batch and drops `held_permits` **before** calling
  `ByteBudget::acquire_cancellable`, preventing FIFO self-deadlocks.

## Consistent Initial Snapshot Binding

When an initial snapshot is required (`initial_snapshot_mode = initial` with no persisted LSN
checkpoint, or `initial_snapshot_mode = always`):

1. `PostgresBackend::ensure_replication_slot` creates/inspects the logical replication slot and
   returns `WalSlotInfo` with `consistent_point_lsn`, `current_wal_lsn`, and the exported
   PostgreSQL transaction snapshot identifier (`snapshot_name`, e.g. `00000003-00000001-1`).
2. `PostgresSource::read_wal_cdc` requires `slot_info.snapshot_name` to be present and strictly
   validated (`[0-9A-Fa-f-]{1,64}`), then passes it on `CopyRequest::snapshot_name`.
3. Live `PostgresBackend` drivers execute `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ
   ONLY` followed by `CopyRequest::set_transaction_snapshot_sql()` (`SET TRANSACTION SNAPSHOT
   '<snapshot_name>'`) before executing `COPY (SELECT ...) TO STDOUT (FORMAT binary)`, eliminating
   any consistency gap between slot creation and the initial snapshot.
4. WAL streaming then reads changes strictly in `(consistent_point_lsn, current_wal_lsn]`.

## Single-Slot & Value-Free LSN Checkpoint Semantics

- **Value-free checkpoints (ADR 0006 / ADR 0008)**: Only the 64-bit monotonic WAL offset
  (`CheckpointCursor::PgWalLsn { lsn }`, formatted as canonical `X/Y` hex) is persisted. No raw
  row values or PII ever enter checkpoint storage.
- **Single-slot ownership**: Each PostgreSQL logical replication slot tracks a single
  `confirmed_flush_lsn` per database. `PostgresSource::read_wal_cdc` **never** advances the slot
  during streaming; callers must invoke `PostgresSource::confirm_wal_lsn` strictly **after** the
  destination sink has durably committed all batches up to `summary.target_lsn`.
- **Crash recovery**: If a worker crashes before durable sink commit, both the control-plane LSN
  checkpoint and the PostgreSQL slot's `confirmed_flush_lsn` remain unchanged, so the next run
  replays the exact uncommitted WAL window idempotently (`ReplacingMergeTree(_version, _is_deleted)`
  on ClickHouse, append-only `_version`/`_is_deleted` snapshots on Iceberg).
- **Slot lag monitoring**: At run start, `slot_lag_bytes = current_wal_lsn.saturating_sub(confirmed_flush_lsn)`
  is checked against `WalCdcConfig::slot_lag_warning_bytes` (default `256 MiB`) and emits a
  `tracing::warn!` when exceeded.
