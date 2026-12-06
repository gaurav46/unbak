# 7 · Security

This carries over the posture of the original plan and extends it to a multi-user product.

## Threats and controls

| Threat | Control |
|---|---|
| Hostile backup files (payer-supplied) | Rust, no `unsafe` in decoders, checked arithmetic, a length check on every header field, decompression-bomb limits (a block can't claim more than 64 KiB × unit), all allocations through the ByteBudget, fuzzing, and a sandboxed worker (read-only root, no inbound port, resource limits) |
| Key exposure (backup certificates, tokenization keys) | Fetched just in time by the worker identity from Key Vault or Vault. Never in argv, env, files or logs. Held in `mlock`ed memory and zeroized on exit. EKM-held keys are refused. The metadata DB stores refs and versions only |
| PHI leaving by mistake | Deny by default, mandatory projection pushdown, lower-env validation, four-eyes approval, canary leak scan in CI and optionally per run |
| PHI in the control plane | Samples are masked by default, unmasking needs the approver role and is audited, sample retention is limited (default 7 days), and the server never streams row data |
| PHI in logs, traces, errors | Typed `Sensitive<T>` wrappers with redacting `Debug`/`Display`, a clippy lint or CI grep for raw value formatting in decoder/de-id crates, and the canary log scan |
| Over-privileged sinks | The ClickHouse user may INSERT only into stage/scratch tables. Swaps are done by a separate role used only by the commit step. Iceberg catalog credentials are scoped per namespace |
| Blob access | SAS/IAM scoped to one container, read-only, and expiring. LOB spill files are encrypted with an in-memory key, under a disk quota, and deleted on exit |
| Auth and session | argon2 local passwords, then OIDC. CSRF protection, secure cookies, and per-endpoint RBAC tests |
| Supply chain | `cargo-deny` (licences: blocks GPL/AGPL; advisories; bans), `cargo-audit`, `npm audit`, pinned toolchain, SBOM, signed images |
| Tamper with audit trail | An append-only, hash-chained `audit_log`, with periodic anchors exported to WORM storage (P2) |

## Process gap carried over

SAST coverage for Rust (Contrast does not cover Rust, and Sonar's Rust support needs confirming).
Until that is closed, the CI gates are clippy, cargo-audit, cargo-deny, fuzzing, and a
`security-reviewer` pass on every PR that touches decoders, keys, auth or de-id.
