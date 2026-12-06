# ADR 0001 · Standalone product, embeddable core

- Status: accepted (2026-12-06)

## Context
The original design was a pull agent controlled by one host platform's scheduler. unbak needs to
serve any consumer, many sources and sinks, and it needs its own governance UI.

## Decision
unbak ships its own server, worker, CLI and UI. The engine crates form a library with a stable API.
The CLI speaks JSON, so a host system can drive it. A lease API lets an external scheduler hand
partitions to unbak workers. Adapters for specific host platforms live in their own repositories (ADR 0009).

## Consequences
- unbak owns metadata, policy, keys and audit.
- The embedding API needs contract tests and semver discipline, so that hosts don't break when unbak evolves.
