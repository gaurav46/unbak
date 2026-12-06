# unbak-server

Axum control-plane REST API, RBAC enforcement, four-eyes policy approval workflow,
hash-chained audit log, partition lease queue, and OpenAPI 3.1 specification publisher for unbak.

## Owner

`control-plane` agent (see `.claude/agents/control-plane.md`).

## Invariants

- `#![forbid(unsafe_code)]`.
- **Never streams raw row data.** Sample values are stored masked; unmasking requires the
  `Approver` role, a non-empty business justification, and writes both `sample_access` and
  `audit_log`.
- **Per-endpoint RBAC** covering all five roles (`Viewer`, `DataSteward`, `Approver`, `Operator`,
  `Admin`).
- **Four-eyes enforcement:** a policy version author (`author_id`) can never approve their own
  policy version (`author_id != approver_id`), even if they also hold the `Approver` role.
- **Lower-environment validation:** a `lower-env` policy version cannot keep any column classified
  as `phi.direct` (rejected as a validation error).
- **Immutable policy versions:** once approved, policy versions cannot be mutated.
- **Append-only hash-chained audit log:** every mutating endpoint appends a SHA-256 hash-chained
  entry verifiable via [`audit::verify_chain`].
- **Secrets (ADR 0008):** envelope-encrypted ciphertext + wrapped DEK only; plaintext is never
  returned, logged, or persisted in the metadata store.
- **Distributed runs (ADR 0010):** atomic partition lease acquisition (matching Postgres
  `FOR UPDATE SKIP LOCKED`), heartbeat renewal, expired-lease reclaim, and idempotent completion.
- **OpenAPI 3.1:** served at `GET /api/openapi.json` and exported to `docs/api/openapi.json` so
  `ui/` generates TypeScript types directly from the server contract.
