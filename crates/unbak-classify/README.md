# unbak-classify

Sensitive-data classification engine for unbak (`docs/plan/03-governance-deid.md`, §3.2):
configurable name/type rule packs (built-in HIPAA-18 and Secrets packs), Arrow `RecordBatch` value
profilers, free-text possible-PHI heuristics, calibrated confidence scoring, and steward-safe
masked sample previews.

## Architecture

- **Labels & suggestions (`types.rs`):** `SensitivityLabel` (`phi.direct`, `phi.quasi`, `pii`,
  `secret`, `confidential`, `public`, `free_text_possible_phi`) and `ClassificationSuggestion`.
- **Rule packs (`rules.rs`):** Serializable `RulePack` and `ColumnRule` (including optional
  `recommended_preset_id: Option<String>` to suggest a workspace transform preset when a rule
  matches) with bounded-size regex compilation (`RegexBuilder::size_limit` / `dfa_size_limit`).
  Ships with `RulePack::hipaa_18()` (covering both `patient` and `member` first-class identifiers)
  and `RulePack::secrets()`.
- **Value profilers (`profilers.rs`):** Operate directly on bounded Arrow `RecordBatch` samples:
  - SSN format & SSA area/group/serial validation (with optional synthetic `900-xx-xxxx` pattern
    detection)
  - Luhn payment card validator (13–19 digits)
  - CMS NPI check-digit validator (10-digit Luhn with `80840` prefix)
  - Email, US NANP phone, and US 5-digit / ZIP+4 profilers
  - Plausible human DOB profiler for `Date32` and `Timestamp` columns (1900..=`reference_year`)
  - High-entropy secret detector (Shannon entropy), JWT (`eyJ...`), and PEM key/certificate
    detectors
  - Free-text possible-PHI heuristic for long string columns (`avg_len > 40` or `max_len > 80`)
    containing name/SSN/phone/email-like tokens (`free_text_possible_phi`, v1 default: `drop`)
- **Combiner & scoring (`classifier.rs`):** `Classifier::classify_table` combines name/type rule
  scores and value profiler match rates via calibrated noisy-OR scoring in `0.0..=1.0` with
  deterministic output ordering.
- **Steward-safe previews (`masker.rs`):** `SampleMasker` formats previews (`***-**-1234`,
  `j***@***.invalid`, `<redacted:N chars>`) without exposing raw cell values.

## Invariants

- `#![forbid(unsafe_code)]` and `#![warn(clippy::pedantic)]`.
- Zero `unwrap()`, `expect()`, or `panic!` on any input-reachable library path.
- **No raw cell value leaks (ADR 0009):** `ClassificationSuggestion::rationale`,
  `ClassificationSuggestion::evidence_hash` (SHA-256 over rule IDs, label, and counts only),
  `Display`, `Debug`, and serialized JSON never include raw sample cell values.
- **Bounded resource usage:** All regexes compile under explicit NFA/DFA size limits, and value
  profiling respects a configurable sample row cap (`max_sample_rows`, default 10,000).
- **Deterministic output:** Identical metadata and samples always yield identical suggestions,
  scores, evidence hashes, and ordering.

## Owner

`governance` (`.claude/agents/governance.md`).
