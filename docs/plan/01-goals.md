# 1 · Goals, non-goals, success metrics

## Product goals

| # | Goal | Measured by |
|---|---|---|
| G1 | Read SQL Server `.bak` files **without a restore and without a SQL Server instance**. | The oracle suite: decoded rows equal a restore into a SQL Server container, byte for byte, across the factory matrix. |
| G2 | **Read only what is selected.** I/O and decode cost scale with the selection, not with the backup. | Selective mode reads ≤ 10% of a 2 TB backup for 3 typical tables (measured with the backup factory and on a real payer backup in P0). |
| G3 | **Flat memory.** Peak RSS is bounded by `--memory-limit`, not by the backup size. | Peak RSS ≤ limit + fixed overhead at 10 GB, 100 GB and 1 TB synthetic backups. |
| G4 | **Modular sources and sinks.** A new connector is one crate implementing stable traits, with no changes to core. | Adding the Postgres source in P4 touches no file outside `crates/source-postgres` and the registry. |
| G5 | **Nothing sensitive leaves unless a human approved it.** | Deny by default. The leak scan over every test sink output finds 0 unapproved PHI or secret values. |
| G6 | **De-identified data stays useful for testing.** | Foreign key joins still match after tokenization. Per-entity date intervals are preserved. Formats still pass the app's validators (checksums, lengths). |
| G7 | **Self-documenting.** Every exported column has a description, a classification, and lineage back to its source. | The compliance report for a run lists 100% of columns with classification, the rule applied, and the approver. |
| G8 | **Embeddable.** SI governor (or any host) can drive the engine without the UI. | A library API, a stable CLI JSON protocol, and a worker lease API, each with a contract test. |

## Engineering goals

- Memory-safe parsing of hostile files: no `unsafe` in decoder crates, checked arithmetic, and fuzzing from P0.
- Reproducible runs: the same backup, policy version and key version give byte-identical sink output.
- Backpressure the whole way through: one global byte budget, and bounded queues between stages.
- Idempotent loads: stage, then swap or commit. Retries are safe because block boundaries depend only on the data.

## Non-goals (for now)

- Writing back into OLTP databases (SQL Server, Postgres, MySQL) for lower environments. Analytic sinks only.
- Transaction log replay. A backup read is "as copied". Pages changed during the backup window are measured and either re-pulled or the run fails, as in the original plan.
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
