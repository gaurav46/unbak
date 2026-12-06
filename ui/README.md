# unbak Governance UI (`ui/`)

React + TypeScript + Vite single-page console for `unbak` governance, de-identification, four-eyes approvals, and pipeline runs (ADR 0005).

## Screens (v1)

1. **Connections & Snapshots** — Register S3/Azure/GCS/local backup sources and ClickHouse/Iceberg sinks; inspect full + differential snapshot chains.
2. **Catalog Explorer** — Schema/table tree and virtualized column grid (`@tanstack/react-table` + `@tanstack/react-virtual`) supporting wide tables with 1,000+ columns.
3. **Classification Queue** — Detector evidence, confidence/match-rate bars, bulk accept/reject, and server-masked sample peek with Approver-only audited unmask.
4. **Policy Editor** — Deny-by-default table/column allow-list, entity bindings (`patient` / `member`), row-rule builder, server validation banner (blocking `keep` on `phi.direct` in `lower-env`), and masked worker preview.
5. **Approvals (Four-Eyes)** — Policy version diffs and server-enforced dual-control approval guard.
6. **Pipelines & Runs** — Dry-run plan (`Selective` / `Streaming`), live worker progress (byte budget, leased partitions, throughput), run history, and immutable Compliance Report viewer.

## Scripts

```bash
npm ci               # Install locked dependencies
npm run gen:api      # Regenerate src/api/generated/schema.ts from src/api/openapi.json
npm run dev          # Start Vite dev server (MSW mocks active by default; set VITE_USE_MOCKS=false for live unbak-server)
npm run lint         # ESLint (typescript-eslint, react-hooks, jsx-a11y)
npm run typecheck    # TypeScript strict + noUncheckedIndexedAccess check
npm test             # Vitest + Testing Library + MSW single run
npm run build        # Production bundle in ui/dist/
npm run test:e2e     # Playwright smoke test (ui/e2e/smoke.spec.ts)
```

## Security & Governance Invariants

- API types are generated from `src/api/openapi.json` via `openapi-typescript`. Never hand-edit `src/api/generated/schema.ts`.
- Unmasked sample values are never rendered unless the active session holds the `Approver` role and explicitly invokes the server-audited unmask endpoint. Leaving the `Approver` role clears any in-memory unmasked samples immediately.
- Four-eyes approval and lower-env validation rules are enforced on the server and reflected in the UI.
