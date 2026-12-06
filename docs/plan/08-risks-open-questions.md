# 8 · Risks and open questions

## Top risks

| # | Risk | L | I | Mitigation |
|---|---|---|---|---|
| R1 | PAGE compression and columnstore formats cost more to reverse-engineer than estimated | M | H | Phase them late (P3), gate columnstore on a usage survey, and lean on the factory and oracle |
| R2 | Payer environments can't produce native `.bak` files (Azure SQL DB) | M | H | Survey in P0. The P4 live/CDC sources cover those cases |
| R3 | Fuzzy backups produce inconsistent rows | M | M | Page-LSN measurement, per-table re-pull or fail, reported in the compliance report |
| R4 | De-identified data still re-identifiable (quasi-identifiers, free text) | M | H | Drop free text by default, the quasi-identifier pack, steward plus approver review. Expert determination stays out of scope and that is stated in the reports |
| R5 | Entity key not present on every table, so date shifts and fakes are inconsistent | H | M | Declared FK paths plus an optional entity-map materialization (spike in P1) |
| R6 | Trait churn blocks the parallel workstreams | M | M | Freeze at P0, use ADR-gated changes, and depend on fixtures instead of live code |
| R7 | iceberg-rust write-path maturity (commits, partitioning, deletes for CDC) | M | M | Spike in early P2. The fallback is Parquet plus catalog commits via PyIceberg sidecar, or Delta via delta-rs |
| R8 | The UI scope grows faster than the engine | M | M | P1 UI covers screens 1–6 at minimum fidelity only. Docs, lineage and admin wait for P2 |
| R9 | Agent-written code in safety-critical paths | M | H | The security-reviewer and the human reviewer are both required on decoder, key, de-id and auth PRs. Fuzz and oracle tests are gates |
| R10 | Clean-room violation (GPL code copied) | L | H | cargo-deny, a provenance note in every format doc, review checklist |

## Open questions to settle (ordered by impact)

1. **Can production payer databases produce native `.bak` files at all**, and do they use PAGE compression or columnstore? This carries over from the original plan and decides P3.
2. **Which key management system:** Azure Key Vault, HashiCorp Vault, or AWS KMS? Is there one per environment?
3. **Iceberg catalog:** Lakekeeper, Apache Polaris, AWS Glue, or Unity? Where does object storage live (Azure Blob/ADLS, S3, MinIO)?
4. **Entity model:** what is the canonical subject key in the payer schemas (patient, member, both)? Is a cross-database entity map needed?
5. **Scale targets:** largest backup size, widest table, rows per day, and the time window an import must finish in.
6. **Lower-env consumers:** analytics and test datasets only (as decided), or will some tests need the app to run on it later? If so, that becomes a P4+ SQL Server/Postgres writer sink.
7. **Team:** how many engineers, and who owns review of agent-produced PRs in each area?
8. **Governor integration timing:** is P5 (the governor adapter) needed before or after Iceberg?
9. **Distribution:** will unbak stay internal, or ship to payers on-prem? That affects packaging, Windows support, licensing and telemetry.
