# `unbak-deid`

Arrow-native deterministic de-identification engine for unbak
([Governance & De-Identification Plan §3.4](../../docs/plan/03-governance-deid.md)).

## Purpose

Implements `unbak_core::Transform` via [`DeidTransform`](src/transform.rs) operating directly on
Arrow `RecordBatch`es with 23 de-identification techniques:

1. **Deterministic Tokenization** (`tokenize.rs`): domain-separated, `u32` big-endian
   length-prefixed `HMAC-SHA256` via `hmac_sha256_framed` / `FramedHmacPrefix` (`DOMAIN_TOKENIZE`
   over `[entity_type, value]`) encoded to the column's Arrow type, plus a bijective Feistel-based
   format-preserving mode (`DOMAIN_FPE`) preserving punctuation/length (e.g., SSN `XXX-XX-XXXX`,
   phones, MRNs).
2. **Realistic Consistent Fakes** (`fake.rs`): seeded by domain-separated, `u32` big-endian
   length-prefixed `HMAC-SHA256` via `hmac_sha256_framed` / `FramedHmacPrefix` (`DOMAIN_FAKE` over
   `[entity_type, ENTITY_KEY_PRESENT_TAG, entity_key, column_name]`, or `ENTITY_KEY_ABSENT_TAG`
   when the key is `NULL`, using `consistency_key_column` when `consistent_with` is set, otherwise
   `entity_key_column`), or by an optional `link_group` via `fake_array_with_link_group` and
   `DOMAIN_FAKE_LINKED` so correlated columns share a synthetic persona, covering all 22
   `FakeKind` generators: `FirstName`, `LastName`, `FullName`, `Email` (RFC 2606
   `@synthetic.invalid`), `UniqueEmail` (deterministic RFC 4122 v4 UUID `{uuid}@{domain}` safe for
   `UNIQUE` constraints), `Phone` (NANP `555-01xx`), `Address`, `Mrn` (`SYN-MRN-...`), `City`,
   `Company`, `Ssn` (non-issued SSA `900..=999` area range), `CreditCard` (Luhn-valid 16-digit test
   BIN `400000...`), `IpAddress` (RFC 5737 documentation IPv4 `TEST-NET-1/2/3`), `Url` (RFC 2606
   `https://*.example/...`), `Hostname` (RFC 2606 `*.example`), `MacAddress` (locally administered
   unicast MAC-48), `Uuid` (RFC 4122 v4), `State` (2-letter US postal code), `Zip` (5-digit US
   ZIP), `Country` (ISO 3166-1 country name), `Iban` (ISO 13616 mod-97 valid European IBAN), and
   `Sin` (Luhn-valid Canadian SIN `NNN-NNN-NNN`).
3. **Per-Entity Date Shift** (`date_shift.rs`): domain-separated, `u32` big-endian length-prefixed
   `HMAC-SHA256` via `hmac_sha256_framed` / `FramedHmacPrefix` (`DOMAIN_DATE_SHIFT` over
   `[entity_type, ENTITY_KEY_PRESENT_TAG, entity_key]`, or `ENTITY_KEY_ABSENT_TAG` when the key is
   `NULL`, using `consistency_key_column` when `consistent_with` is set, otherwise
   `entity_key_column`) mapped to a consistent non-zero offset in `[-max_days, +max_days]`
   preserving exact `b - a` intervals across all date/timestamp columns of the entity, with
   optional HIPAA Safe Harbor DOB > 89 age bucketing and optional `patient ↔ member` link
   inheritance.
4. **Null / Redact / Generalize / Cast** (`redact.rs`): all-null, partial masking (`***-**-1234`),
   HIPAA Safe Harbor ZIP3 (mapping all 17 low-population prefixes to `"000"`), date/timestamp
   generalization across six granularities (`YearOnly`, `MonthOnly`, `DayOnly`, `HourOnly`,
   `MinuteOnly`, and `SecondOnly`), numeric floor-bucketing, and Arrow type casting.
5. **Semi-Structured Path & Delimited Masking** (`semi_structured.rs`, `path_automaton.rs`):
   `mask_semi_structured_array`, `mask_csv_array`, and `SemiStructuredFormat` (`Json` backed by
   `serde_json`, `Xml`, `Html` HTML5 fragments/documents via `XPath`, and `Csv` RFC 4180
   index-targeted cells) applying ordered path- or index-targeted leaf transforms
   (`ColumnRule::JsonMask`, `ColumnRule::XmlMask`, `ColumnRule::HtmlMask`, and
   `ColumnRule::CsvMask`) with configurable `ParseErrorFallback` handling, a per-document traversal
   step cap of `MAX_PATH_TRAVERSAL_STEPS` (`100_000`, re-exported from `lib.rs`) that aborts with
   `DeidError::TraversalBudgetExceeded` when exceeded, `MAX_CSV_FIELDS_PER_CELL` bounding CSV
   field counts, XML/HTML `ColumnRule::Drop` semantics where dropping the root element emits Arrow
   `NULL` (`DocumentMaskOutcome::Dropped`) and `text()` drops remove `Text` and `CData` children,
   and mutation tracking that skips re-serialization (`DocumentMaskOutcome::Unmodified`) and emits
   original formatting verbatim when no rule mutates the parsed document. Rule execution is
   accelerated by a compiled single-pass path trie automaton (`path_automaton.rs`) that partitions
   ordered `JSONPath`/`XPath` rules into minimal contiguous dependency epochs and evaluates each
   epoch in one DOM traversal using reusable, zeroized scratch buffers.
6. **Character-Class Scrambling** (`character_scramble.rs`): `character_scramble_array` replaces
   ASCII and Unicode letters with letters and digits with digits while preserving punctuation,
   whitespace, and symbols (with optional case preservation via `preserve_case`). When
   `consistent == false` (default), uses an unkeyed CSPRNG
   (`getrandom::fill`) buffered in zeroized scratch memory with no key required; when
   `consistent == true`, derives deterministic pseudorandom bytes via domain-separated HMAC-SHA256
   (`DOMAIN_CHAR_SCRAMBLE`) over `(entity_type, value, block_counter)`, or seeded by a reference
   column (`consistent_with` / `consistency_key_column`) when configured.
7. **Capture-Group Regex Masking** (`regex_mask.rs`): `regex_mask_array` evaluates ordered
   linear-time `regex` patterns, applies the first matching pattern (all non-overlapping matches
   when `replace_all == true` or the first match when `replace_all == false`), masks each
   participating top-level unnamed capture group with its assigned leaf rule, and applies
   `NoMatchFallback` when no pattern matches.
8. **Numeric Noise Perturbation** (`noise.rs`): `noise_array` applies `Additive` (`v + u * scale`)
   or `Multiplicative` (`v * (1.0 + u * scale)`) perturbation across `Int8`, `Int16`, `Int32`,
   `Int64`, `UInt8`, `Float32`, `Float64`, and `Decimal128` columns with optional `[min, max]`
   clamping and target Arrow type bounds. Uses unkeyed OS CSPRNG (`getrandom::fill`) in zeroized
   scratch memory when `consistent == false` (default), or deterministic HMAC-SHA256
   (`DOMAIN_NOISE`, optionally seeded by a `consistent_with` / `consistency_key_column` reference
   column) when `consistent == true`, and preserves `NULL` cells when `preserve_nulls == true`.
9. **Typed Constant Replacement** (`constant.rs`): `constant_array` parses the configured literal
   once per batch via `unbak_policy::parse_constant_literal` and materializes an Arrow array
   matching the source column's `LogicalType` and `DataType`, preserving `NULL`s when
   `preserve_nulls == true` or overwriting every row when `preserve_nulls == false`.
10. **Categorical & Custom Categorical Sampling** (`categorical.rs`): `categorical_array` and
    `categorical_array_partitioned` perform two-pass frequency-preserving resampling via
    `CategoricalProfiler` / `CategoricalProfile` (supporting optional sibling-column partitioning
    with `CategoricalPartitionStats` summaries, optional differential privacy via
    `CategoricalDpConfig` and `CategoricalDpStats` using Laplace noise and small-category
    suppression under `DOMAIN_CATEGORICAL_DP`, enforcing `max_categories` and `max_partitions`
    caps with `DeidError::CategoricalCardinalityExceeded` and
    `DeidError::CategoricalPartitionLimitExceeded`, and preserving `NULL`s), while
    `custom_categorical_array` performs single-pass `O(log K)` weighted sampling from a compiled
    `WeightedCategoryTable` of approved `CustomCategoryValue` entries. Both support unkeyed OS
    CSPRNG (`consistent == false`) or domain-separated HMAC-SHA256 entity seeds
    (`DOMAIN_CATEGORICAL` / `DOMAIN_CATEGORICAL_DP` / `DOMAIN_CUSTOM_CATEGORICAL` when
    `consistent == true`, using `consistency_key_column` when `consistent_with` is set or falling
    back to `entity_key_column`).
11. **Sequential Integer Generation** (`sequential.rs`): `sequential_integer_array_with_counter`
    emits strictly increasing integers (`start`, `start + step`, …) across `Int8`, `Int16`, `Int32`,
    `Int64`, and `UInt8` columns using a lock-free per-`DeidTransform` `SequentialCounter`,
    preserving `NULL`s when `preserve_nulls == true` and failing closed with
    `DeidError::IntegerOverflow` on overflow. **Partition scope (ADR 0010):** counters are scoped
    per partition (`DeidTransform` instance) and restart from `start` on each partition or retry,
    so values are per-partition monotonic and not globally unique across multi-partition runs until
    coordinator-backed range leasing is implemented.
12. **Bounded Random Number Generation** (`random_number.rs`): `random_number_array` emits
    data-free uniform random numbers in `[min, max)` adapted to `Int8`, `Int16`, `Int32`, `Int64`,
    `UInt8`, `Float32`, `Float64`, and `Decimal128`, supporting both unkeyed counter-mode
    `HMAC-SHA256` CSPRNG (`consistent == false`) and keyed deterministic `HMAC-SHA256`
    (`DOMAIN_RANDOM_NUMBER` / `DOMAIN_RANDOM_NUMBER_REF`, optionally seeded by `consistent_with`).
13. **Liquid-Subset Text Templates** (`template.rs`): `evaluate_template_row` (and batch
    evaluation via `DeidTransform`) renders precompiled `unbak_policy::CompiledTemplate` expressions
    against already-transformed sibling columns in topological DAG order, respecting
    `preserve_nulls` and `NullReferenceBehavior` while enforcing per-row output and filter bounds
    (`MAX_RENDERED_TEMPLATE_BYTES` = `65_536` bytes and `MAX_SPLIT_PARTS` = `4_096` parts).
14. **Find and Replace** (`find_and_replace.rs`): `find_and_replace_array` and
    `find_and_replace_array_compiled` (via `CompiledFindAndReplacePlan`) replace every
    non-overlapping literal substring or linear-time `regex` match with literal replacement text
    (`regex::NoExpand`), leaving unmatched cells and `NULL`s untouched while enforcing the per-cell
    output bound `MAX_FIND_REPLACE_OUTPUT_BYTES` (`1 MiB`).
15. **Empirical Event Timestamp Synthesis** (`event_timestamps.rs`): two-pass
    `EventTimestampsProfiler` / `EventTimestampsProfile` and `event_timestamps_sequence_arrays`
    observe bounded `O(bins)` histograms (`BoundedHistogram`, capped by
    `DEFAULT_MAX_EVENT_TIMESTAMP_TOTAL_BINS` and `DEFAULT_EVENT_TIMESTAMP_PROFILER_BUDGET_BYTES`,
    with `EventTimestampsPartitionStats` summaries) and synthesize ordered linked multi-column
    temporal sequences (`stage[i] <= stage[i+1]`) across `Date32`, `TimestampMicrosecond`, and
    `TimestampNanosecond` columns using unkeyed CSPRNG or keyed HMAC-SHA256
    (`DOMAIN_EVENT_TIMESTAMPS` / `DOMAIN_EVENT_TIMESTAMPS_REF`, optionally seeded by
    `consistent_with`).
16. **Checked Sibling-Column Algebraic Expressions** (`algebraic.rs`): `evaluate_algebraic_array`
    evaluates precompiled `unbak_policy::CompiledAlgebraicExpr` formulas over already-transformed
    sibling Arrow arrays in exact checked scaled `i128` arithmetic for integer and `Decimal128`
    targets (and finite IEEE-754 `f64` for `Float32`/`Float64`), honoring `AlgebraicNullPolicy`
    and `DivisionByZeroBehavior`.
17. **Multivariate Continuous Gaussian Synthesis** (`continuous.rs`): two-pass
    `ContinuousProfiler` / `ContinuousProfile` and `continuous_arrays_partitioned` accumulate
    online Welford means, variances, and pairwise co-moments per partition (`O(d^2)` memory) with
    optional approximate `(ε, δ)`-Differential Privacy clipping, Laplace noise, and small-partition
    suppression, then sample correlated Gaussian vectors via Cholesky factorization (`L`) using
    unkeyed CSPRNG or keyed HMAC-SHA256 (`DOMAIN_CONTINUOUS` / `DOMAIN_CONTINUOUS_LINKED` /
    `DOMAIN_CONTINUOUS_REF` / `DOMAIN_CONTINUOUS_LINKED_REF`, optionally seeded by
    `consistent_with`).
18. **Bounded Random Timestamp Generation** (`random_timestamp.rs`): `random_timestamp_array` emits
    data-free uniform timestamps strictly inside `[start_timestamp, end_timestamp)` across
    `Date32`, `Time64Nanosecond`, `TimestampMicrosecond`, and `TimestampNanosecond` columns
    (preserving input Arrow timezone metadata verbatim and honoring `preserve_nulls`), supporting
    both unkeyed counter-mode `HMAC-SHA256` CSPRNG (`consistent == false`) and keyed deterministic
    `HMAC-SHA256` (`DOMAIN_RANDOM_TIMESTAMP` / `DOMAIN_RANDOM_TIMESTAMP_REF`, optionally seeded by
    `consistent_with`).
19. **Density-Aware Geographic Coordinate Synthesis** (`geo.rs`): two-pass `GeoProfiler` /
    `GeoProfile` (charging grid cell allocations against `ByteBudget`, default
    `DEFAULT_GEO_PROFILER_BUDGET_BYTES`) and `geo_pair_arrays` resample paired `(lat, lon)`
    coordinates uniformly within their `grid_size_km` x `grid_size_km` grid cell when
    `count >= min_cell_count`, or from the nearest qualifying cell by Haversine distance when
    sparse (clamping latitude to `[-90.0, 90.0]`, wrapping longitude into `[-180.0, 180.0]`, and
    returning `DeidError::GeoNoQualifyingCells` when zero cells qualify), using unkeyed CSPRNG or
    keyed `HMAC-SHA256` (`DOMAIN_GEO` / `DOMAIN_GEO_REF`, optionally seeded by `consistent_with`).
20. **Random Boolean Generation** (`random_boolean.rs`): `random_boolean_array` emits data-free
    boolean values (`true` with probability `percent_true / 100.0`, default `50.0`, clamping `0.0`
    and `100.0` without floating-point drift) for Arrow `BooleanArray` columns and semi-structured
    scalar leaves (honoring `preserve_nulls`), supporting both unkeyed counter-mode `HMAC-SHA256`
    CSPRNG (`consistent == false`) and keyed deterministic `HMAC-SHA256` (`DOMAIN_RANDOM_BOOLEAN`
    / `DOMAIN_RANDOM_BOOLEAN_REF`, optionally seeded by `consistent_with`).
21. **Element-Wise Array Mapping** (`array_map.rs`): executes `ColumnRule::ArrayMap` over 1D
    `LogicalType::List` / Arrow `ListArray` columns by flattening the contiguous child values
    array, broadcasting row-level entity/consistency helper columns to element alignment under
    `ByteBudget`, applying the configured single-pass `element_rule` (honoring
    `preserve_null_elements` and `on_element_error` via `ParseErrorFallback`), and reconstructing
    the output `ListArray` while preserving list offsets, row `NULL`s, empty arrays, and optional
    element `NULL`s.
22. **Keyed Monoalphabetic Character Substitution** (`character_substitution.rs`):
    `character_substitution_array` builds deterministic keyed Fisher-Yates permutations from
    `FramedHmacPrefix` (`DOMAIN_CHAR_SUBSTITUTION`) so ASCII uppercase/lowercase letters, ASCII
    digits, and non-ASCII Unicode letter/digit blocks map bijectively within their character class
    and Unicode block (combining uppercase and lowercase into a single bijective alphabet when
    `preserve_case == false`) while leaving whitespace, punctuation, and symbols untouched,
    preserving uniqueness, substring consistency, and referential integrity across foreign keys.
23. **Bijective Integer Key FPE** (`tokenize.rs`): `integer_key_array` deterministically permutes
    `Int8`, `Int16`, `Int32`, `Int64`, and `UInt8` columns via bijective cycle-walking 8-round
    Feistel FPE (`DOMAIN_INTEGER_KEY`) over the inclusive integer domain `[min, max]` (defaulting
    to `[1, type_max]` when omitted), preserving `NULL`s and failing closed with
    `DeidError::ValueOutOfRange` if any non-null source value falls outside `[min, max]`.

Also enforces compiled `RowRule::ExcludeWhen` row filtering, `RowRule::ConditionalColumn` per-row
overrides, `consistent_with` / `consistency_key_column` reference-column seeding across
`character_scramble`, `date_shift`, `fake`, `noise`, `categorical`, `custom_categorical`,
`random_number`, `random_boolean`, `random_timestamp`, `continuous`, `event_timestamps`, and `geo`,
cross-table sum aggregate injection (`AGGREGATE_INJECTED_METADATA_KEY`), and automatic dropping of
hidden helper columns (`CompiledTablePlan::hidden_columns`).

## Feature Gates

- **`test-support`** (`Cargo.toml`, off by default): opt-in feature enabling 11 scalar/unit helper
  re-exports in `src/lib.rs` (`character_scramble_str`, `compute_entity_day_offset`,
  `compute_entity_day_offset_opt`, `is_age_over_89`, `safe_harbor_over_89_bucket_day`,
  `extract_entity_keys`, `generate_fake`, `generate_fake_opt`, `generalize_zip3_safe_harbor`,
  `evaluate_template_array`, and `tokenize_str`) plus `GeoProfile::qualifying_cell_count`
  (`src/geo.rs`) for integration tests and benchmarks without exposing them in default production
  builds.

## Invariants

- `#![forbid(unsafe_code)]`, `#![warn(clippy::pedantic)]`.
- Domain separation between `patient`, `member`, and custom entity types prevents cross-entity
  collisions even for identical raw IDs.
- All key material is retrieved via `unbak_core::KeyProvider` into zeroizing `SecretBytes` buffers.
- Extracted row values are wrapped in `unbak_core::Sensitive<T>` and never formatted into errors or
  logs.

## Owner

Governance agent role (`.claude/agents/governance.md`).
