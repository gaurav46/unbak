# ADR 0005 · UI: React + TypeScript + Vite

- Status: accepted (2026-12-06)

## Decision
A single-page app with React, TypeScript and Vite. shadcn/ui and Tailwind for components, TanStack
Query for data, TanStack Table (virtualized) for schema grids, and React Flow for lineage. Types are
generated from the server's OpenAPI (openapi-typescript), with MSW mocks for parallel development.
E2E tests use Playwright. Axum serves the built assets in production.
