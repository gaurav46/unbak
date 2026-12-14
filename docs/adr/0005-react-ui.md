# ADR 0005 · UI: React + TypeScript + Vite

- Status: accepted (2026-12-06)

## Decision
A single-page app with React, TypeScript and Vite. shadcn/ui and Tailwind for components, TanStack
Query for data, TanStack Table (virtualized) for schema grids, and React Flow for lineage. Types are
generated from the server's OpenAPI (openapi-typescript), with MSW mocks for parallel development.
E2E tests use Playwright. Axum serves the built assets in production.

## Implementation status
As declared in `ui/package.json`, the frontend uses React 19, TypeScript, Vite, Tailwind CSS
(`@tailwindcss/vite`), TanStack Query, TanStack Table, TanStack Virtual, Lucide (`lucide-react`),
and `@noble/post-quantum`, along with `openapi-typescript`, MSW, Vitest, and Playwright. It does
**not** use `shadcn/ui` or React Flow, and `unbak-server` does not serve built static UI assets
from Axum (the UI is built and served separately via Vite/frontend hosting).
