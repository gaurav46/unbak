# ADR 0007 · Apache-2.0 and clean-room format work

- Status: accepted (2026-12-06)

## Decision
unbak is Apache-2.0. MIT and other permissive specs (e.g. hugr-lab) may be used with attribution.
GPL projects (OrcaMDF, Internals Viewer) are reading material for understanding only, and their code
is never copied or translated. `cargo-deny` blocks GPL/AGPL dependencies. Each format note in
`docs/formats/` cites its sources.
