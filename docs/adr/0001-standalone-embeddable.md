# ADR 0001 · Standalone product, embeddable core

- Status: accepted (2026-12-06)

## Context
The original design was a pull agent controlled by SI governor. unbak needs to serve other consumers,
other sources and other sinks, and it needs its own governance UI.

## Decision
unbak ships its own server, worker, CLI and UI. The engine crates form a library with a stable API.
The CLI speaks JSON, so a host system can drive it. A lease API lets an external scheduler (governor)
hand jobs to unbak workers. The governor adapter is phase P5.

## Consequences
- unbak owns the metadata, policy and audit concerns that governor owned in the original plan.
- The embedding API needs contract tests so that SI does not break when unbak evolves.
