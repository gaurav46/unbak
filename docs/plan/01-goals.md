# 1 · Goals, non-goals, success metrics

## Product goals

| # | Goal | Measured by |
|---|---|---|
| G1 | Read SQL Server `.bak` files **without a restore and without a SQL Server instance**. | The oracle suite: decoded rows equal a restore into a SQL Server container, byte for byte, across the factory matrix. |
| G2 | **Read only what is selected.** I/O and decode cost scale with the selection, not with the backup. | Selective mode reads ≤ 10% of a 2 TB backup for 3 typical tables. |
| G3 | **Flat memory per worker.** Each worker's peak RSS is bounded by `--memory-limit-bytes`, not by the backup size. | Peak RSS ≤ limit + fixed overhead at 10 GB, 100 GB, 1 TB and 10 TB synthetic backups. |
| G4 | **Scale out.** A full import of a **10 TB** backup (compressed, all stripes) finishes in **≤ 2 hours** on a sized cluster. | The nightly scale test at 1 TB extrapolates linearly, and a monthly 10 TB run meets the window ([ADR 0010](../adr/0010-distributed-runs.md)). |
| G5 | **Modular sources and sinks.** A new connector is one crate implementing stable traits, with no changes to core. | Adding the Postgres source in P4 touches no file outside `crates/source-postgres` and the registry. |
| G6 | **Nothing sensitive leaves unless a human approved it.** | Deny by default. The leak scan over every test sink output finds 0 unapproved PHI or secret values. |
| G7 | **De-identified data stays useful for testing.** | Foreign key joins still match after tokenization. Per-entity date intervals are preserved. Formats still pass the app's validators (checksums, lengths). |
| G8 | **Self-documenting.** Every exported column has a description, a classification, and lineage back to its source. | The compliance report for a run lists 100% of columns with classification, the rule applied, and the approver. |
| G9 | **Embeddable.** Any host system can drive the engine without the UI. | A library API, a stable CLI JSON protocol, and a worker lease API, each with a contract test. |
| G10 | **A healthy open-source project.** Outside contributors can build, test and add a connector without internal access. | `git clone && make dev` works on a clean machine. All tests use public, factory-made data. A connector guide exists. |

### What the scale target implies (to be confirmed in P0)

10 TB in 2 hours is about **1.4 GB/s of compressed backup**, sustained. At the ~2.8× compression
ratio the original design assumed, that is about **4 GB/s of page data** to decompress, decode and
write. Using the original planning figures (XPRESS at ~0.3 GB/s per core, ClickHouse at roughly
0.2–0.5 GB/s of ingest per node), a full import needs on the order of **50–100 worker cores**,
**8–20 ClickHouse ingest nodes**, and storage that serves ≥ 1.5 GB/s of parallel range reads. One
process can't do it, so the run has to be partitioned across workers
([ADR 0010](../adr/0010-distributed-runs.md)). Selective imports of a few tables stay in the
minutes range on a single worker.

The widest tables are sized to SQL Server's own limits: 1,024 regular columns, and up to 30,000 with sparse columns.

## Engineering goals

- Memory-safe parsing of hostile files: no `unsafe` in decoder crates, checked arithmetic, and fuzzing from P0.
- Reproducible runs: the same backup, policy version and key version give byte-identical sink output.
- Backpressure the whole way through: one byte budget per worker, and bounded queues between stages.
- Idempotent loads: stage, then swap or commit. Retries are safe because partition and block boundaries depend only on the data.

## Non-goals (for now)

- Writing back into OLTP databases (SQL Server, Postgres, MySQL) for lower environments. Analytic sinks only.
- Transaction log replay. A backup read is "as copied". Pages changed during the backup window are measured and either re-pulled or the run fails.
- Expert-determination de-identification or formal k-anonymity guarantees. v1 targets HIPAA Safe Harbor-style transforms plus steward review.
- A general ETL or transformation tool. Transforms are limited to selection, filtering, type mapping and de-identification.
- EKM-held keys. Backups that need them are refused up front.
- Azure SQL Database. It cannot produce native `.bak` files, so live and CDC sources will have to cover it.

## Personas and roles (RBAC)

| Role | Can |
|---|---|
| Viewer | Browse the catalog, docs and lineage. Cannot see sample values. |
| Data steward | Classify columns, write descriptions, draft policies, view masked samples. |
| Approver (privacy/security) | Approve or reject policy versions and classifications. Sees unmasked samples, and every such access is audited. |
| Operator | Configure connections and sinks, run and schedule pipelines. |
| Admin | Users, roles, keys, retention. |

A policy author cannot approve their own policy (four-eyes rule).
