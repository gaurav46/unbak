# 7 · Security

## Threats and controls

| Threat | Control |
|---|---|
| Hostile backup files (from third parties) | Rust, no `unsafe` in decoders, checked arithmetic, a length check on every header field, decompression-bomb limits (a block can't claim more than 64 KiB × unit), all allocations through the ByteBudget, fuzzing, and a sandboxed worker (read-only root, no inbound port, resource limits) |
| Key exposure (backup certificates and passwords, tokenization and date-shift keys) | **Envelope encryption in the metadata DB** ([ADR 0008](../adr/0008-keys-in-metadata-db.md)): each secret is encrypted with its own DEK (AES-256-GCM, its id as AAD), and the DEK is wrapped by a KEK that is **never stored in the DB**. The KEK is mounted as a secret file, rotatable, with a key id per row. Workers fetch wrapped secrets for their lease only and unwrap them in `mlock`ed memory, zeroized on exit. Never in argv, env (except the KEK path), logs or errors. EKM-held keys are refused |
| Database dump or backup of the metadata DB is stolen | Holds only ciphertext and wrapped DEKs. Useless without the KEK, which lives in a different secret store, and the docs say so plainly |
| PHI leaving by mistake | Deny by default, mandatory projection pushdown, lower-env validation, four-eyes approval, canary leak scan in CI and optionally per run |
| PHI in the control plane | Samples are masked by default, unmasking needs the approver role and is audited, sample retention is limited (default 7 days), and the server never streams row data |
| PHI in logs, traces, errors | Typed `Sensitive<T>` wrappers with redacting `Debug`/`Display`, a clippy lint or CI grep for raw value formatting in decoder/de-id crates, and the canary log scan |
| Over-privileged sinks | The ClickHouse user may INSERT only into stage/scratch tables. Swaps are done by a separate role used only by the commit step. Object-store credentials are scoped to the sink's prefix |
| Object-store access | Source credentials are read-only and scoped to one container or prefix, and expire where the provider allows. LOB spill files are encrypted with an in-memory key, under a disk quota, and deleted on exit |
| Auth and session | argon2 local passwords, then OIDC. CSRF protection, secure cookies, and per-endpoint RBAC tests |
| Supply chain | `cargo-deny` (licences: blocks GPL/AGPL; advisories; bans), `cargo-audit`, `npm audit`, pinned toolchain, SBOM, signed images and release artifacts, reproducible builds where practical |
| Tamper with audit trail | An append-only, hash-chained `audit_log`, with periodic anchors exported to WORM storage (P2) |

## Open-source specifics

- **Vulnerability disclosure:** `SECURITY.md` with a private reporting channel (GitHub private
  advisories) and a response SLA. Decoder crashes found by fuzzing count as security issues until triaged.
- **Contributions to security-critical crates** (decoders, keys, de-id, policy, auth) need a
  maintainer review plus the `security-reviewer` pass, and CODEOWNERS enforces it.
- **Static analysis:** clippy (pedantic set for the critical crates), cargo-audit, cargo-deny,
  fuzzing (OSS-Fuzz application once public), CodeQL for the TypeScript UI, and Semgrep rules for
  "no value formatting" and "no `unsafe`".
- **No secrets in CI for PRs from forks.** Scale tests and anything credentialed run only on
  maintainer-approved workflows.
