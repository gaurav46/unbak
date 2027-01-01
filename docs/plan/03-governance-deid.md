# 3 · Governance, de-identification, documentation

## 3.1 Workflow

```
discover ─▶ classify (suggest) ─▶ steward review ─▶ document ─▶ draft policy ─▶ approve (4-eyes)
   │                                                                               │
   └── new snapshot? diff schema ─▶ new/changed columns default to EXCLUDED + flagged ◀┘
                                                                                   ▼
                                                    dry run (plan + masked preview) ─▶ run ─▶ compliance report
```

## 3.2 Sensitive-data detection: rules plus sampling, with human approval

| Layer | Examples | Notes |
|---|---|---|
| Name and type rules | `ssn`, `dob`, `birth`, `mrn`, `first_name`, `phone`, `email`, `addr*`, `zip`, `npi`, `password`, `secret`, `token`, `api_key` | Configurable rule packs (HIPAA-18 pack, secrets pack). Scored, not binary. |
| Value profilers | Regex plus validators: SSN area rules, Luhn (cards), NPI check digit, email/phone/ZIP formats, date ranges plausible for a DOB, high-entropy strings (secrets), JWT/PEM shapes | Run on a bounded **sample**, taken by a worker job (default 10k rows per table, stratified). |
| Free-text heuristic | Long varchar/nvarchar/ntext with name-like tokens | Flagged `free_text_possible_phi`. v1 policy default: **drop**, because redacting inside free text is out of scope. |
| Steward review | The UI shows each suggestion with its evidence: the rule hit and the match rate, never raw values unless an approver unmasks them | Approval writes a `classification` row. Every unmask is audited. |

Labels: `phi.direct` (the 18 Safe Harbor identifiers), `phi.quasi` (ZIP, dates, age), `pii`,
`secret`, `confidential`, `public`, `free_text_possible_phi` (long free-text columns with possible
embedded PHI; v1 default policy action: `drop`). Every column needs a label before any policy that
includes it can be approved.

## 3.3 Policies

A policy version is immutable once approved. It holds:

- **Table and column selection.** An allow-list. Anything not listed is excluded.
- **Column rules**: `keep | drop | null | redact(mask) | character_scramble | character_substitution | tokenize | integer_key | fake | date_shift | generalize | cast | json_mask | xml_mask | html_mask | csv_mask | regex_mask | find_and_replace | noise | constant | categorical | custom_categorical | sequential_integer | random_number | random_boolean | random_timestamp | continuous | template | algebraic | cross_table_sum | event_timestamps | geo | array_map`.
- **Output column aliasing (`output_name`)**: each allow-listed column may optionally specify a destination `output_name` alias emitted in output schemas and column lineage. Aliases must be valid ASCII identifiers (`1..=128` bytes, starting with an ASCII letter or `_` and containing only ASCII alphanumerics or `_`), must not use the reserved `_unbak_` metadata prefix (checked ASCII case-insensitively), and must be ASCII case-insensitively unique within each table.
- **Row rules**: an exclusion predicate, or a conditional column rule. Example for a feature-key table:

```yaml
# illustrative shape (stored as rows; YAML is the export/import format)
table: dbo.FeatureKeys
rows:
  - exclude_when: "key_name RLIKE '(?i)(secret|password|token|api[_-]?key|conn(ection)?str)'"
  - when: "category = 'integration'"
    columns: { key_value: redact }        # keep the row, mask the value
columns:
  key_name:  keep
  key_value: { tokenize: { key: lowerenv-2026, format: preserve_length } }
```

- **Entity bindings**: which **entity type** each table belongs to, and its key column (directly or
  through a declared FK path). There are two built-in entity types, **patient** and **member**, and more can
  be added. A table can carry both, for example a claim with `patient_id` and `member_id`. Each
  de-identified column then says which entity it follows (default: the table's primary entity).
- **Target**: sink, database/namespace, RAW or LAKE type mode, environment tag (`prod-analytics`,
  `lower-env`). Lower-env policies forbid `keep`, `cast`, `generalize`, `noise`, `find_and_replace`,
  `event_timestamps`, and `redact` with `keep_last > 4` on `phi.direct` / `free_text_possible_phi`
  columns; allow `categorical` on `phi.direct` / `free_text_possible_phi` only with differential
  privacy enabled (`dp_min_category_count >= 15`, `dp_epsilon <= 2.0`), `continuous` only with
  differential privacy enabled (`min_partition_size >= 25`, `epsilon <= 2.0`), and `geo` only with
  `min_cell_count >= 15`; unconditionally forbid `redact`, `categorical` (even with DP),
  `continuous` (even with DP), and `geo` on `secret` columns alongside the other banned rules;
  permit data-free generators (`sequential_integer`, `random_number`, `random_boolean`, and
  `random_timestamp`) on sensitive columns because source values are discarded; reject unsafe
  `on_parse_error` / `on_no_match` fallbacks, `default_rule`s, or leaf rules inside `json_mask`,
  `xml_mask`, `html_mask`, `csv_mask`, and `regex_mask`; and reject `array_map` when
  `on_element_error` is `Keep`, when `on_element_error` is `Redact` on `secret`, or when
  `enforce_lower_env_rule` rejects `element_rule`. Violations are compile-time validation errors,
  not warnings.

## 3.4 De-identification techniques

| Technique | How | Keeps |
|---|---|---|
| Deterministic tokenize | HMAC-SHA256(key, normalized value), encoded to the column's type and length. For format-preserving values (SSN, MRN, phone) the option is 8-round mixed-radix Feistel FPE (`crates/unbak-deid/src/tokenize.rs`) preserving character classes and skeleton delimiters | Joins and FKs across tables and runs, uniqueness, length/format |
| Realistic fake | A seeded generator (`HMAC(key, entity key, column)` or shared `link_group` persona) across 22 `FakeKind` categories (`first_name`, `last_name`, `full_name`, `email`, `unique_email`, `phone`, `address`, `mrn`, `city`, `company`, `ssn`, `credit_card`, `ip_address`, `uuid`, `state`, `zip`, `country`, `url`, `hostname`, `mac_address`, `iban`, `sin`) producing validator-friendly synthetic data | Consistency per entity (the same patient gets the same fake persona everywhere), plausible UI data |
| Date shift | Offset = HMAC(key, entity key) mod ±N days (default ±180), applied to all date/datetime columns tagged for the entity. Optional generalize-to-year for DOB, and ages over 89 bucketed | Intervals within an entity, day-of-week optional |
| Null / redact / generalize / cast | All-null, partial mask (`***-**-1234`), ZIP→3 digits (with the 17 Safe Harbor low-population ZIP3 prefixes → `000`), year-only date generalization, numeric floor-bucketing, and Arrow type casting | Schema shape |
| Semi-structured path & delimited masking (`json_mask`, `xml_mask`, `html_mask`, `csv_mask`) | Ordered `JSONPath` / `XPath` leaf transforms compiled into a single-pass path trie automaton (`path_automaton.rs`) for JSON, XML, and HTML5 with bounded traversal (`MAX_PATH_TRAVERSAL_STEPS`), plus RFC 4180 zero-based field-index CSV masking (`mask_csv_array`, `default_rule`), all with configurable `ParseErrorFallback` and `lower-env` leaf/fallback validation | Document or delimited-cell structure and unselected fields |
| Character-class scrambling (`character_scramble`) | Replaces ASCII/Unicode letters with letters and digits with digits in place (optional `preserve_case`), using unkeyed OS CSPRNG by default or keyed HMAC-SHA256 when `consistent == true` | Punctuation, whitespace, symbols, and length |
| Capture-group regex masking (`regex_mask`) | Evaluates ordered linear-time `regex` patterns, applies per-capture-group leaf rules on the first matching pattern (`replace_all` or first match), with `NoMatchFallback` | Surrounding non-sensitive text structure |
| Find and replace (`find_and_replace`) | Replaces every non-overlapping literal substring or linear-time `regex` match with literal replacement text (`regex::NoExpand`), leaving unmatched cells and `NULL`s untouched (bounded to `1 MiB` per cell; forbidden on sensitive `lower-env` columns) | Unmatched text and `NULL` values |
| Numeric noise perturbation (`noise`) | Additive or multiplicative perturbation on integer, floating-point, and `Decimal128` columns with optional `[min, max]` clamping (unkeyed CSPRNG or keyed deterministic HMAC-SHA256) | Approximate numeric distributions and schema types |
| Typed constant replacement (`constant`) | Parses a typed literal via `unbak_policy::parse_constant_literal` once per batch and fills the column (optionally preserving `NULL`s) | Schema type and optional `NULL` pattern |
| Categorical & custom categorical sampling (`categorical`, `custom_categorical`) | Two-pass frequency-preserving resampling with `max_categories` cap and optional differential privacy (`differential_privacy`, `dp_epsilon`, `dp_min_category_count`, Laplace noise + small-category suppression; DP mode with `dp_min_category_count >= 15` and `dp_epsilon <= 2.0` is permitted on `lower-env` PHI, while `secret` remains unconditionally forbidden), or single-pass weighted sampling from approved custom values (`custom_categorical`), unkeyed or entity-consistent | Category distributions and `NULL` rates |
| Sequential integer (`sequential_integer`) | Emits monotonically increasing integers (`start`, `step >= 1`, optional `preserve_nulls`) per partition (`DeidTransform` instance; restarts at `start` on each partition or retry, not globally unique across multi-partition runs; permitted on sensitive `lower-env` columns) | Schema integer type, source row order, and optional `NULL` pattern |
| Bounded random number (`random_number`) | Data-free uniform numeric generation in `[min, max)` auto-adapting to integer, floating-point, and `Decimal128` Arrow types, using unkeyed CSPRNG or keyed deterministic HMAC-SHA256 (`consistent`, optional `consistent_with`, `preserve_nulls`; permitted on sensitive `lower-env` columns) | Numeric schema type, configured `[min, max)` range, and optional `NULL` pattern |
| Random boolean (`random_boolean`) | Data-free boolean generation emitting `true` with probability `percent_true / 100.0` (`0.0..=100.0`, default `50.0`) for `Boolean` columns and semi-structured scalar leaves, using unkeyed CSPRNG or keyed deterministic HMAC-SHA256 (`consistent`, optional `consistent_with`, `preserve_nulls`; permitted on `phi.direct`, `free_text_possible_phi`, and `secret` columns in `lower-env`) | Boolean schema type, configured `percent_true` distribution, and optional `NULL` pattern |
| Bounded random timestamp (`random_timestamp`) | Data-free uniform temporal generation in `[start_timestamp, end_timestamp)` auto-adapting to `Date32`, `Time64Nanosecond`, `TimestampMicrosecond`, and `TimestampNanosecond` Arrow types while preserving input timezone metadata, using unkeyed CSPRNG or keyed deterministic HMAC-SHA256 (`consistent`, optional `consistent_with`, `preserve_nulls`; permitted on sensitive `lower-env` columns) | Temporal schema type, Arrow timezone metadata, configured `[start_timestamp, end_timestamp)` range, and optional `NULL` pattern |
| Multivariate continuous Gaussian synthesis (`continuous`) | Two-pass partitioned online Welford mean/variance/co-moment profiling and Cholesky-factored Gaussian sampling across linked numeric columns with optional approximate `(ε, δ)`-Differential Privacy clipping, Laplace noise, and small-partition suppression (DP mode with `min_partition_size >= 25` and `epsilon <= 2.0` is permitted on `lower-env` PHI; unconditionally forbidden on `secret`) | Marginal distributions, pairwise correlations within `link_group`, and optional `NULL` pattern |
| Sibling column template (`template`) | Compiles a Liquid-subset template expression referencing transformed sibling columns in the same row (for example `{{ first_name \| downcase }}.{{ last_name \| downcase }}@staging.example`) with configurable `preserve_nulls` and `on_null_reference` (`empty` or `propagate_null`) | Derived string formatting and cross-column consistency within each row |
| Sibling column algebraic formula (`algebraic`) | Compiles a bounded arithmetic AST (`+`, `-`, `*`, `/`, unary `+`/`-`, parentheses, literals, sibling columns) and evaluates over transformed sibling columns in exact checked scaled `i128` arithmetic for integers/`Decimal128` and finite `f64` for floats | Cross-column numeric invariants (e.g. `subtotal + tax - discount`) |
| Cross-table sum rollup (`cross_table_sum`) | Multi-wave child-before-parent aggregation (`AggregateExport` / `AggregateImport` in `subset.rs`) recomputing a parent rollup column from masked child numeric values, injected via `AGGREGATE_INJECTED_METADATA_KEY` with configurable `EmptyGroupFallback` and `preserve_nulls` | Parent-child financial/numeric sum consistency after child masking |
| Empirical event timestamp synthesis (`event_timestamps`) | Two-pass bounded histogram profiling and linked multi-column sequence synthesis (`stage[i] <= stage[i+1]`) across `Date32`, `TimestampMicrosecond`, and `TimestampNanosecond` columns, breaking exact source `b - a` intervals (forbidden on sensitive `lower-env` columns) | Temporal ordering, Arrow type/timezone, and empirical stage-duration distributions |
| Density-aware geographic coordinates (`geo`) | Two-pass global grid profiling (`GeoProfiler`, bounded by `ByteBudget`) and paired `(lat, lon)` resampling (`geo_pair_arrays`) across `geo_group`-linked `latitude`/`longitude` columns, sampling uniformly inside cells with `count >= min_cell_count` or from the nearest qualifying cell by Haversine distance (`min_cell_count >= 15` required on `lower-env` PHI; unconditionally forbidden on `secret`) | Paired `(lat, lon)` validity, coarse spatial density, and optional `NULL` pattern |
| Element-wise array mapping (`array_map`) | Flattens a 1D `LogicalType::List` / Arrow `ListArray` column, applies a single-pass element-wise `element_rule` across elements (broadcasting row-level entity/consistency keys under `ByteBudget`), and reconstructs the `ListArray` with configurable `preserve_null_elements` and `on_element_error` (`ParseErrorFallback`; validated in `lower-env` for safe fallbacks and `element_rule`) | List offsets, row `NULL`s, empty arrays, and optional element `NULL`s |
| Keyed monoalphabetic character substitution (`character_substitution`) | Builds deterministic keyed Fisher-Yates permutations (`DOMAIN_CHAR_SUBSTITUTION` in `crates/unbak-deid/src/character_substitution.rs`) mapping ASCII letters/digits and non-ASCII Unicode letter/digit blocks bijectively within their character class and Unicode block (combining upper/lower alphabets when `preserve_case == false`) while leaving whitespace, punctuation, and symbols unchanged | Uniqueness on PKs/unique text columns, substring consistency, length/punctuation, and FK referential integrity |
| Bijective integer key FPE (`integer_key`) | Permutes integer columns (`Int8`, `Int16`, `Int32`, `Int64`, `UInt8`) using deterministic bijective cycle-walking 8-round Feistel FPE (`DOMAIN_INTEGER_KEY` in `crates/unbak-deid/src/tokenize.rs`) over the inclusive domain `[min, max]` (defaulting to `[1, type_max]`), preserving `NULL`s and rejecting out-of-range values | Uniqueness, integer schema type, `[min, max]` bounds, and FK joins across tables and runs |

Key management ([ADR 0008](../adr/0008-keys-in-metadata-db.md)): tokenization, date-shift and fake-seed
keys are generated by unbak and stored **encrypted in the metadata DB** (envelope encryption: a
per-key DEK wrapped by a master KEK that is supplied outside the DB as a mounted secret). Keys are
referenced by id and version, and each run records the versions it used. Production and lower-env
keys are separate. Rotating a tokenization key breaks join continuity with earlier loads, and the UI
warns about that. Vault and cloud-KMS KEK providers come later behind the same trait.

**Two entity types.** Tokens, fakes and date offsets are derived per entity type:
`HMAC(key, "patient" | entity_key)` and `HMAC(key, "member" | entity_key)`. A patient and a member with
the same raw id therefore never collide, and each stays consistent across tables. Where one person is
both a patient and a member and must get the *same* date shift in both roles, the policy can declare a
**link table** (patient ↔ member). The member then inherits the patient's offset. This is opt-in,
because building the link materializes a mapping inside the run's byte budget.

Open design point (P1 spike): an **entity key reachable only through a join**, for example a child
table without `patient_id`. Options: (a) require the entity key column to be selected and
present; (b) materialize a small entity map first (`child_pk → entity_key`) and look it up within the
byte budget; (c) fall back to per-row keys and lose cross-table consistency. Default is (a), with (b)
as an opt-in.

## 3.5 Documentation, lineage, compliance

- **Data dictionary**: descriptions, owners, tags and glossary terms per table and column, with full-text
  search. Descriptions are inherited across snapshots when a column is unchanged.
- **Lineage**: `source column → rule (policy version) → sink column` edges recorded per run, and
  browsable as a graph per pipeline.
- **Docs export**: static Markdown or HTML of the catalog with classifications and lineage. An
  OpenMetadata/DataHub push connector comes in P3.
- **Compliance report** (per run, PDF/HTML/JSON): source snapshot and hash, policy version and
  approvers, key versions (ids only), each column's classification and applied rule, row-rule hit
  counts, the leak-scan result, fuzzy-page measurement, and row counts in and out. It is stored
  immutably and linked from the run.

## 3.6 UI surfaces (React)

Before sign-in, `ui/src/App.tsx` renders 4 public auth screens outside `AppShell` and `RealtimeProvider`: **`LoginScreen`** (sign-in, OIDC SSO, self-service signup, and self-service password reset requests), **`InviteActivationScreen`** (`/invite/:token`, self-service invitation link validation and PQC `ML-KEM-768` account activation), **`PasswordResetScreen`** (`/reset-password/:token`, reset token validation and PQC `ML-KEM-768` confirmation), and **`OidcCallbackScreen`** (`/auth/oidc/callback`, single-use SSO authorization code exchange). Once authenticated, `ui/src/AuthenticatedWorkspace.tsx` and `ui/src/components/AppShell.tsx` wire 14 authenticated screens grouped into **Workflow** and **Administration** sections:

1. **Connections & Snapshots** (`ConnectionsSnapshotsScreen`): create, edit, delete, and probe backup locations (blob or file share) and sinks, and list backup sets (full + diff chains).
2. **Catalog Explorer** (`CatalogExplorerScreen`): a tree of schemas and tables, and a virtualized column grid (TanStack Table + TanStack Virtual) with types, size, classification, docs, and "unsupported" flags.
3. **Classification Queue** (`ClassificationQueueScreen`): suggestions with evidence, bulk accept/reject, and an audited masked sample peek.
4. **Policy Editor** (`PolicyEditorScreen`): select tables and columns, choose a rule per column, a row-rule builder with expression validation, an entity-key picker, and a **masked preview** of N rows run through the policy.
5. **Transform Presets** (`TransformPresetsScreen`): built-in and custom masking presets, usage audit across active policies, draft-safe propagation, and portable JSON import/export.
6. **Approvals (Four-Eyes)** (`ApprovalsScreen`): a diff between policy versions, an approve/reject decision with a comment, and four-eyes enforcement.
7. **Pipelines & Runs** (`PipelinesRunsScreen`): dry-run plan (read mode, bytes to read, estimated time, warnings), run progress (byte budget, queue depth, rows/s), history, lineage, and the compliance report.
8. **Data Usage** (`DataUsageScreen`): workspace row and byte volume reporting across committed runs, per-pipeline and per-table rollups (including deleted pipelines), date presets, and audited formula-sanitized CSV download (`catalog:read`).
9. **Keys & Secrets** (`KeysSecretsScreen`): envelope-encrypted tokenization keys (refs only), connector credentials, and active/retired FIPS 203 `ML-KEM-768` and FIPS 204 `ML-DSA-65` post-quantum keys with rotation (`keys:manage`).
10. **Users & Access** (`UserManagementScreen`): users, custom roles, and granular permissions (including per-user overrides and scoped approver delegation).
11. **Alerts & Webhooks** (`AlertsScreen`): outbound webhook and email alert channels, workspace SMTP relay settings, scoped event routing, delivery history, and manual retries (`notifications:manage`).
12. **Audit Log** (`SecurityAuditScreen`): hash-chained audit log filtering and export, plus independent client-side and server-side `ML-DSA-65` signature verification (`audit:read`).
13. **System Status** (`SystemStatusScreen`): control-plane storage mode, live `unbak-worker` fleet health, and offline worker command builder.
14. **Account Settings** (`AccountScreen`): personal profile, effective permissions, and self-service `ML-DSA-65` personal API tokens for workers and automation.
