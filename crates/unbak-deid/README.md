# `unbak-deid`

Arrow-native deterministic de-identification engine for unbak
([Governance & De-Identification Plan §3.4](../../docs/plan/03-governance-deid.md)).

## Purpose

Implements `unbak_core::Transform` via [`DeidTransform`](src/transform.rs) operating directly on
Arrow `RecordBatch`es with all four v1 de-identification techniques:

1. **Deterministic Tokenization** (`tokenize.rs`): `HMAC-SHA256(key, entity_type | "|" | value)`
   encoded to the column's Arrow type, plus a bijective Feistel-based format-preserving mode
   preserving punctuation/length (e.g., SSN `XXX-XX-XXXX`, phones, MRNs).
2. **Realistic Consistent Fakes** (`fake.rs`): seeded by
   `HMAC-SHA256(key, entity_type | "|" | entity_key | "|" | column_name)` producing deterministic
   synthetic names, RFC 2606 `@synthetic.invalid` emails, NANP 555-01xx phones, addresses, and MRNs.
3. **Per-Entity Date Shift** (`date_shift.rs`): `HMAC-SHA256(key, entity_type | "|" | entity_key)`
   mapped to a consistent non-zero offset in `[-max_days, +max_days]` preserving exact `b - a`
   intervals across all date/timestamp columns of the entity, with optional HIPAA Safe Harbor
   DOB > 89 age bucketing and optional `patient ↔ member` link inheritance.
4. **Null / Redact / Generalize / Cast** (`redact.rs`): all-null, partial masking (`***-**-1234`),
   HIPAA Safe Harbor ZIP3 (mapping all 17 low-population prefixes to `"000"`), year-only date
   generalization, numeric floor-bucketing, and Arrow type casting.

Also enforces compiled `RowRule::ExcludeWhen` row filtering, `RowRule::ConditionalColumn` per-row
overrides, and automatic dropping of hidden helper columns (`CompiledTablePlan::hidden_columns`).

## Invariants

- `#![forbid(unsafe_code)]`, `#![warn(clippy::pedantic)]`.
- Domain separation between `patient`, `member`, and custom entity types prevents cross-entity
  collisions even for identical raw IDs.
- All key material is retrieved via `unbak_core::KeyProvider` into zeroizing `SecretBytes` buffers.
- Extracted row values are wrapped in `unbak_core::Sensitive<T>` and never formatted into errors or
  logs.

## Owner

Governance agent role (`.claude/agents/governance.md`).
