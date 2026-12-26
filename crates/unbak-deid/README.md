# `unbak-deid`

Arrow-native deterministic de-identification engine for unbak
([Governance & De-Identification Plan §3.4](../../docs/plan/03-governance-deid.md)).

## Purpose

Implements `unbak_core::Transform` via [`DeidTransform`](src/transform.rs) operating directly on
Arrow `RecordBatch`es with seven de-identification techniques:

1. **Deterministic Tokenization** (`tokenize.rs`): `HMAC-SHA256(key, entity_type | "|" | value)`
   encoded to the column's Arrow type, plus a bijective Feistel-based format-preserving mode
   preserving punctuation/length (e.g., SSN `XXX-XX-XXXX`, phones, MRNs).
2. **Realistic Consistent Fakes** (`fake.rs`): seeded by
   `HMAC-SHA256(key, entity_type | "|" | entity_key | "|" | column_name)` by default, or by an
   optional `link_group` via `fake_array_with_link_group` and `DOMAIN_FAKE_LINKED` so correlated
   columns share a synthetic persona, producing deterministic synthetic names, RFC 2606
   `@synthetic.invalid` emails, NANP 555-01xx phones, addresses, and MRNs.
3. **Per-Entity Date Shift** (`date_shift.rs`): `HMAC-SHA256(key, entity_type | "|" | entity_key)`
   mapped to a consistent non-zero offset in `[-max_days, +max_days]` preserving exact `b - a`
   intervals across all date/timestamp columns of the entity, with optional HIPAA Safe Harbor
   DOB > 89 age bucketing and optional `patient ↔ member` link inheritance.
4. **Null / Redact / Generalize / Cast** (`redact.rs`): all-null, partial masking (`***-**-1234`),
   HIPAA Safe Harbor ZIP3 (mapping all 17 low-population prefixes to `"000"`), year-only date
   generalization, numeric floor-bucketing, and Arrow type casting.
5. **Semi-Structured Path Masking** (`semi_structured.rs`): `mask_semi_structured_array` and
   `SemiStructuredFormat` (JSON backed by `serde_json` and XML) applying ordered path-targeted
   leaf transforms (`ColumnRule::JsonMask` / `ColumnRule::XmlMask`) with configurable
   `ParseErrorFallback` handling, a per-document traversal step cap of
   `MAX_PATH_TRAVERSAL_STEPS` (`100_000`, re-exported from `lib.rs`) that aborts with
   `DeidError::TraversalBudgetExceeded` when exceeded, XML `ColumnRule::Drop` semantics where
   dropping the root element emits Arrow `NULL` (`DocumentMaskOutcome::Dropped`) and `text()` drops
   remove `Text` and `CData` children, and mutation tracking that skips re-serialization
   (`DocumentMaskOutcome::Unmodified`) and emits original formatting verbatim when no rule mutates
   the parsed document.
6. **Character-Class Scrambling** (`character_scramble.rs`): `character_scramble_array` and
   `character_scramble_str` replace ASCII and Unicode letters with letters and digits with digits
   while preserving punctuation, whitespace, and symbols (with optional case preservation via
   `preserve_case`). When `consistent == false` (default), uses an unkeyed CSPRNG
   (`getrandom::fill`) buffered in zeroized scratch memory with no key required; when
   `consistent == true`, derives deterministic pseudorandom bytes via domain-separated HMAC-SHA256
   (`DOMAIN_CHAR_SCRAMBLE`) over `(entity_type, value, block_counter)`.
7. **Capture-Group Regex Masking** (`regex_mask.rs`): `regex_mask_array` evaluates ordered
   linear-time `regex` patterns, applies the first matching pattern (all non-overlapping matches
   when `replace_all == true` or the first match when `replace_all == false`), masks each
   participating top-level unnamed capture group with its assigned leaf rule, and applies
   `NoMatchFallback` when no pattern matches.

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
