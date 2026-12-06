# ADR 0010 · Distributed runs: plan once, execute partitions on many workers, commit once

- Status: accepted (2026-12-06)

## Context
Target: a full import of a **10 TB** backup in **≤ 2 hours**, about 1.4 GB/s of compressed input
sustained and roughly 4 GB/s of page data to decode, de-identify and write. That needs tens of cores
and several sink nodes. One worker process cannot do it.

## Decision
- A run has three steps: **plan** (one leased job: header, seek index, catalog, allocation pages,
  read-mode choice), **execute** (N workers lease `run_partition` rows with `SKIP LOCKED`) and
  **commit** (a coordinator does one swap in ClickHouse or one Iceberg snapshot).
- Partition kinds: streaming = (stripe, compressed-block range) of ~1–4 GB; selective = (table,
  extent range) from IAM chains; columnstore = (table, rowgroup range).
- Partition boundaries depend only on the data, so retries rewrite the same ClickHouse blocks (dedup
  tokens) and the same Iceberg file names. A partition's write manifest is stored before its lease completes.
- Data that crosses partitions (LOB chains, row-overflow) is resolved by a bounded on-demand range
  fetch from the source, not by coordinating workers.
- Each worker has its own byte budget. Cluster throughput is set by the worker count, which the
  planner suggests from the measured per-core rate.

## Consequences
- The `Source` and `Sink` traits are partition-aware from v0 (`plan` → partitions, `read(partition)`,
  `write` per partition, a single `commit`), even though P1 runs mostly use one worker.
- Storage must sustain ~1.5 GB/s of parallel range reads for the full target. The docs publish a
  reference cluster and storage guidance.
