# 8 · Risks and open questions

## Top risks

| # | Risk | L | I | Mitigation |
|---|---|---|---|---|
| R1 | PAGE compression and columnstore (now committed scope) cost more to reverse-engineer than estimated | H | H | Start the research in late P1 against the factory, keep exact oracle tests, and ship RAW fallbacks per table (skip and report) until each is done |
| R2 | The 10 TB / 2 h target is not reachable at a sensible cluster size | M | H | Measure per-core throughput in P0 (W0.5). Partition-parallel design from P1. Profile the hot loops (XPRESS, record decode, Native encode). The reference cluster size goes in the docs |
| R3 | Storage can't serve ~1.5 GB/s of range reads | M | H | Parallel range reads across stripes, read-ahead under the byte budget, and guidance on storage tiers and stripe counts in the docs |
| R4 | Fuzzy backups produce inconsistent rows | M | M | Page-LSN measurement, per-table re-pull or fail, reported in the compliance report |
| R5 | De-identified data still re-identifiable (quasi-identifiers, free text) | M | H | Drop free text by default, the quasi-identifier pack, steward plus approver review. Expert determination stays out of scope and that is stated in the reports |
| R6 | Patient/member entity keys missing on some tables, so shifts and fakes are inconsistent | H | M | Declared FK paths, an optional entity map, and an optional patient ↔ member link table (P1 spike) |
| R7 | The KEK and the metadata DB end up in the same blast radius (for example both in one k8s namespace with broad access) | M | H | Deployment docs and the Helm chart keep the KEK in a separate secret with narrow RBAC. Vault/KMS providers come in P4 |
| R8 | Iceberg v2 write-path and catalog maintenance (resolved: `crates/sink-iceberg` does not depend on `iceberg-rust` and implements a custom pure-Rust Iceberg v2 writer with local `warehouse_root` ZSTD Parquet writes, `InMemorySqlCatalog` + canonical Postgres CAS SQL queries, and DuckDB views; see ADR 0004) | L | M | Maintain DuckDB `iceberg_scan` round-trip and Iceberg v2 metadata/CAS contract tests in CI; keep future live Postgres driver, cloud `object_store` backends, REST catalog, and CDC deletes behind `LakeCatalog` |
| R9 | Agent-written code in safety-critical paths | M | H | The security-reviewer and a maintainer must both review decoder, key, de-id and auth PRs. Fuzz and oracle tests are gates |
| R10 | Open-source exposure: internal names, data or backups leak into the public repo or its history | M | H | No internal data from day one, a CI grep for internal identifiers, and squash or fresh-history the repo before it goes public (see Q2 below) |

## Resolved (2026-12-06)

| Question | Answer |
|---|---|
| Can production sources produce native `.bak` files, and do they use PAGE or columnstore? | Yes. Both are committed scope (P3) |
| Key management system | Keys encrypted in the metadata DB for now (ADR 0008). Vault and KMS come later |
| Iceberg catalog and object store | The SQL catalog in unbak's Postgres. S3-compatible, Azure Blob/ADLS Gen2, GCS and local filesystem (ADR 0004) |
| Canonical entity key | Both patient and member, as separate entity types with an optional link |
| Scale | 10 TB+ backups, with a full import in ≤ 2 hours (ADR 0010) |
| Distribution | Open source (ADR 0009) |

## Still open

1. **Reference cluster:** what hardware and cloud should the 10 TB / 2 h claim be benchmarked and documented on?
2. **Going public:** when does the repo go public? Should it start from a fresh history or a squashed `main`, so early internal-context commits are not published?
3. **Governance of the project:** who are the maintainers? Is a DCO enough, or is a CLA needed? Where do discussions happen?
4. **KEK delivery in production:** a mounted k8s secret is the default. Is that acceptable to your security team until the Vault/KMS providers land?
5. **Patient ↔ member link:** is there an authoritative mapping source, or is the link only needed for some datasets?
6. **Team:** how many engineers, and who owns review of agent-produced PRs in each area?
