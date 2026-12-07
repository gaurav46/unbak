# unbak Governance UI (`ui/`)

React + TypeScript + Vite single-page console for `unbak` governance, de-identification, four-eyes approvals, and pipeline runs (ADR 0005).

## Screens

1. **Connections & Snapshots**: register source connections (`mssql-bak`, `postgres`) and ClickHouse/Iceberg sinks; list the snapshots discovered for each source.
2. **Catalog Explorer**: connection → snapshot picker, schema/table tree and a virtualized column grid (`@tanstack/react-table` + `@tanstack/react-virtual`) for tables with 1,000+ columns.
3. **Classification Queue**: detector evidence and score, accept / reject / override (one at a time or for a selection), server-masked samples, and Approver-only audited unmask.
4. **Policy Editor**: deny-by-default table/column allow-list built from the source's latest catalog, per-column action and classification, entity binding, row rules. Saving creates a new draft version (versions are immutable); the server validates it.
5. **Approvals (Four-Eyes)**: in-review versions with a diff against the previous version; approve / reject.
6. **Pipelines & Runs**: create pipelines, dry-run plan, start runs, follow a run's partitions to commit, abort, compliance report and column lineage.

## Theme

The console uses a Material 3 colour scheme seeded from teal, with Light (the default, on a white surface), Dark and System modes. The switch is in the header and on the sign-in screen; the choice is stored in `localStorage` under `unbak.theme` (nothing else is stored there).

- `src/index.css` holds the Material 3 colour roles (`--md-*`) for light and for `html[data-theme='dark']`, and remaps the Tailwind palette the screens use onto them (slate = neutrals, indigo = primary, emerald / amber / rose / sky = success / warning / error / info). Screens therefore follow the theme without `dark:` variants. New code can use the semantic utilities (`bg-surface`, `text-on-surface-variant`, `bg-primary`, `bg-secondary-container`, …).
- `src/context/ThemeContext.tsx` resolves the preference (System follows `prefers-color-scheme`) and sets `data-theme` on `<html>`; `main.tsx` applies the stored choice before the first render.
- Fonts (Roboto Flex, Roboto Mono) are bundled from `@fontsource-variable`, so the console makes no requests to font CDNs.

## API contract

The UI talks to `unbak-server`'s control-plane API, served unversioned under `/api` (pre-1.0; the OpenAPI spec is the contract).

- `src/api/openapi.json` is the server's spec. Regenerate it, and the TypeScript types, whenever the server's API changes:

  ```bash
  cargo run -p unbak-cli -- openapi --output ui/src/api/openapi.json
  (cd ui && npm run gen:api)
  ```

  Never edit `src/api/generated/schema.ts` by hand. `src/api/contract.test.ts` fails if `src/api/openapi.json` differs from `docs/api/openapi.json`.
- `API_BASE` in `src/api/client.ts` is the only place the `/api` prefix appears (a test enforces it).
- Every call goes through `apiCall(method, route, …)`. The route, method, path/query parameters, request body and response are typed from the generated schema, so calling an endpoint the server does not serve does not compile. The MSW handlers in `src/mocks/handlers.ts` are registered the same way.
- Where the server has no endpoint for a view, the UI composes existing ones: snapshots per connection, the approval queue from `GET /api/policies` plus `GET /api/policies/{id}/export?version=N`, bulk review as one review call per suggestion, and runs started in the current session (there is no runs list).

## Sign-in

The server authenticates with `Authorization: Bearer <token>` from `POST /api/auth/login`; roles come from the server's user profile. The token is kept in memory only, so a reload signs the user out, and a 401 returns to the login screen.

With the mock API, sign in as `pat.viewer`, `alex.steward`, `morgan.approver`, `jordan.approver`, `riley.operator` or `casey.admin` with password `demo-password` (synthetic, mock-only accounts).

## Scripts

```bash
npm ci               # Install locked dependencies
npm run gen:api      # Regenerate src/api/generated/schema.ts from src/api/openapi.json
npm run dev          # Vite dev server with MSW mocks
npm run lint         # ESLint (typescript-eslint, react-hooks, jsx-a11y)
npm run typecheck    # TypeScript strict + noUncheckedIndexedAccess check
npm test             # Vitest + Testing Library + MSW single run
npm run build        # Production bundle in ui/dist/
npm run test:e2e     # Playwright smoke test (ui/e2e/smoke.spec.ts)
```

Against a running server instead of the mocks (Vite proxies `/api`):

```bash
VITE_USE_MOCKS=false VITE_API_PROXY_TARGET=http://localhost:8080 npm run dev
```

The compose `ui` profile (`docker compose -f deploy/docker-compose.yml --profile app --profile ui up`) sets both variables.

## Security & Governance Invariants

- Unmasked sample values are never rendered unless the user holds the `approver` role and explicitly calls the audited unmask endpoint with a reason. Revealed values are dropped after two minutes, on "Re-mask", and whenever the signed-in user changes.
- Viewers receive no sample values at all (the server omits them).
- Four-eyes approval, RBAC and lower-env validation are enforced by the server; the UI only reflects them and shows the server's error.
- All mock data is synthetic.
