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
