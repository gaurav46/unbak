# `unbak-policy`

Deny-by-default governance policy model, safe row-predicate parser/evaluator, and policy compiler
for unbak ([ADR 0006](../../docs/adr/0006-deny-by-default.md),
[Governance & De-Identification Plan](../../docs/plan/03-governance-deid.md)).

## Purpose

- Defines the canonical policy model (`PolicySpec`, `TablePolicy`, `ColumnPolicy`, `ColumnRule`,
  `RowRule`, `EntityBinding`, `EnvironmentTag`, `EntityType`, `PolicyState`) and re-exports
  `ClassificationLabel` from `unbak-core`, with deterministic JSON and YAML serialization.
- Implements a bounded, recursive-descent `RowPredicate` parser and Arrow `RecordBatch` evaluator
  supporting `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=`, `AND`, `OR`, `NOT`, `IS NULL`, `IS NOT NULL`,
  `IN (...)`, `NOT IN (...)`, and ReDoS-safe `RLIKE 'regex'` (finite-automaton `regex` with strict
  compiled size limits).
- Implements `PolicyCompiler::compile` producing a `CompiledTablePlan` with the minimal
  `unbak_core::Selection` required from the source.

## Invariants

- `#![forbid(unsafe_code)]`, `#![warn(clippy::pedantic)]`.
- **Deny by default**: unlisted tables and unlisted columns are excluded; `ColumnRule::Drop`
  columns are never emitted.
- **Classification required**: every included column must carry an approved `ClassificationLabel`
  (re-exported from `unbak-core`).
- **Lower-env guard**: when `environment == EnvironmentTag::LowerEnv`, `ColumnRule::Keep` (as well
  as `Cast`, `Generalize`, and overly-permissive `Redact`) on any `ClassificationLabel::PhiDirect`,
  `ClassificationLabel::FreeTextPossiblePhi`, or `ClassificationLabel::Secret` column (whether
  directly or inside a `RowRule::ConditionalColumn`) is a hard compile error.
- **Hidden helper columns**: entity key columns and row-predicate columns not explicitly selected
  for output are added to `Selection::projection` for transform execution and recorded in
  `CompiledTablePlan::hidden_columns` so the transform drops them before emitting.

## Owner

Governance agent role (`.claude/agents/governance.md`).
