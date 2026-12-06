//! Integration test matrix and property tests for `unbak-classify`.
//!
//! Exercises the classifier end-to-end against `unbak-testkit`'s canonical
//! `dbo.p0_synthetic_patients` oracle fixture, verifies zero planted canary leakage with
//! [`CanaryScanner`], and validates every built-in rule pack, value profiler, free-text heuristic,
//! and [`SampleMasker`] behavior.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock};

use arrow_array::{
    BinaryArray, Date32Array, Int64Array, LargeStringArray, RecordBatch, StringArray,
    TimestampMicrosecondArray,
};
use arrow_schema::{DataType, Field, Schema, TimeUnit};
use proptest::prelude::*;
use unbak_classify::{
    ClassificationSuggestion, Classifier, ClassifierConfig, ProfilerConfig, RulePack, SampleMasker,
    SensitivityLabel, is_high_entropy_secret, is_jwt, is_pem_material, is_valid_luhn_card,
    is_valid_npi, is_valid_ssn, shannon_entropy,
};
use unbak_core::{ColumnMeta, Sensitive, TableId, TableMeta};
use unbak_testkit::{
    CanaryScanner, OracleTable, SyntheticPatientBatch, load_p0_synthetic_patients,
    parse_mssql_native_type,
};
use unbak_types::{LogicalType, NativeType};

fn table_meta_from_oracle(oracle: &OracleTable) -> TableMeta {
    let meta = oracle.metadata();
    let columns = meta
        .columns
        .iter()
        .zip(oracle.logical_types().iter())
        .enumerate()
        .map(|(idx, (col_spec, logical))| {
            let native_type = parse_mssql_native_type(&col_spec.sql_type, col_spec.nullable)
                .expect("parse oracle sql_type");
            ColumnMeta {
                name: col_spec.name.clone(),
                ordinal: u32::try_from(idx).expect("column ordinal fits in u32"),
                native_type,
                logical_type: logical.clone(),
                nullable: col_spec.nullable,
                is_primary_key: meta.order_by.iter().any(|pk| pk == &col_spec.name),
            }
        })
        .collect();

    TableMeta {
        id: TableId::new(&meta.schema, &meta.table),
        columns,
        primary_key: meta.order_by.clone(),
        foreign_keys: Vec::new(),
        estimated_rows: Some(u64::try_from(meta.row_count).expect("row_count fits in u64")),
        estimated_bytes: None,
    }
}

fn make_column(name: &str, logical_type: LogicalType, ordinal: u32) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new("nvarchar"),
        logical_type,
        nullable: true,
        is_primary_key: false,
    }
}

fn make_table(name: &str, cols: &[(&str, LogicalType)]) -> TableMeta {
    TableMeta {
        id: TableId::new("dbo", name),
        columns: cols
            .iter()
            .enumerate()
            .map(|(i, (col_name, lt))| {
                make_column(col_name, lt.clone(), u32::try_from(i).expect("ordinal"))
            })
            .collect(),
        primary_key: Vec::new(),
        foreign_keys: Vec::new(),
        estimated_rows: None,
        estimated_bytes: None,
    }
}

#[test]
fn p0_synthetic_patients_oracle_classification_and_zero_canary_leaks() {
    let oracle = load_p0_synthetic_patients().expect("load p0_synthetic_patients oracle");
    assert_eq!(oracle.row_count(), 50);

    let table = table_meta_from_oracle(&oracle);
    let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
    let suggestions = classifier.classify_table(&table, std::slice::from_ref(oracle.batch()));

    // Deterministic ordering and repeatability.
    let repeat = classifier.classify_table(&table, std::slice::from_ref(oracle.batch()));
    assert_eq!(suggestions, repeat);
    assert!(
        suggestions
            .windows(2)
            .all(|w| (w[0].table.as_str(), w[0].column.as_str())
                <= (w[1].table.as_str(), w[1].column.as_str())),
        "suggestions must be deterministically sorted by (table, column)"
    );

    let by_col: BTreeMap<&str, &ClassificationSuggestion> =
        suggestions.iter().map(|s| (s.column.as_str(), s)).collect();

    // Required PhiDirect columns.
    for direct_col in ["ssn", "mrn", "email", "first_name", "last_name"] {
        let s = by_col
            .get(direct_col)
            .unwrap_or_else(|| panic!("expected suggestion for `{direct_col}`"));
        assert_eq!(
            s.suggested_label,
            SensitivityLabel::PhiDirect,
            "column `{direct_col}` should be PhiDirect"
        );
        assert!(
            (0.0..=1.0).contains(&s.score) && s.score >= 0.85,
            "column `{direct_col}` score out of expected range: {}",
            s.score
        );
    }

    // First-class entity types (patient & member) are also detected.
    assert_eq!(
        by_col["patient_id"].suggested_label,
        SensitivityLabel::PhiDirect
    );
    assert_eq!(
        by_col["member_id"].suggested_label,
        SensitivityLabel::PhiDirect
    );

    // Required PhiQuasi columns.
    for quasi_col in ["dob", "zip_code"] {
        let s = by_col
            .get(quasi_col)
            .unwrap_or_else(|| panic!("expected suggestion for `{quasi_col}`"));
        assert_eq!(
            s.suggested_label,
            SensitivityLabel::PhiQuasi,
            "column `{quasi_col}` should be PhiQuasi"
        );
        assert!(
            (0.0..=1.0).contains(&s.score) && s.score >= 0.85,
            "column `{quasi_col}` score out of expected range: {}",
            s.score
        );
    }

    // Value profilers fired on ssn, email, dob, zip_code with high match rates.
    assert!(by_col["ssn"].detector.contains("profiler.ssn"));
    assert!(by_col["ssn"].match_rate > 0.99);
    assert!(by_col["email"].detector.contains("profiler.email"));
    assert!(by_col["email"].match_rate > 0.99);
    assert!(by_col["dob"].detector.contains("profiler.dob"));
    assert!(by_col["dob"].match_rate > 0.99);
    assert!(by_col["zip_code"].detector.contains("profiler.us_zip"));
    assert!(by_col["zip_code"].match_rate > 0.99);

    // System audit timestamp `created_at` must not be falsely classified as DOB.
    assert!(
        !by_col.contains_key("created_at"),
        "created_at should not be flagged as sensitive; got {:?}",
        by_col.get("created_at")
    );

    // CRITICAL (ADR 0009): Zero planted canaries may appear in Display, Debug, or JSON of ANY
    // ClassificationSuggestion — verified directly with CanaryScanner!
    let scanner = CanaryScanner::load_p0().expect("load P0 canary scanner");
    assert!(scanner.canary_count() >= 25);

    // Sanity check: the raw oracle batch itself DOES contain the planted canaries.
    assert!(
        !scanner.scan_batch(oracle.batch()).is_empty(),
        "sanity check: oracle batch must contain planted canaries"
    );

    for suggestion in &suggestions {
        let display_text = format!("{suggestion}");
        let debug_text = format!("{suggestion:?}");
        let json_text = serde_json::to_string(suggestion).expect("serialize suggestion");

        scanner
            .assert_clean_text("suggestion.display", &display_text)
            .expect("zero canaries in Display");
        scanner
            .assert_clean_text("suggestion.debug", &debug_text)
            .expect("zero canaries in Debug");
        scanner
            .assert_clean_text("suggestion.json", &json_text)
            .expect("zero canaries in serde_json");
    }

    // Verify SampleMasker also leaks zero planted canaries across every oracle column.
    let masker = SampleMasker::new();
    for col in &table.columns {
        let label = by_col
            .get(col.name.as_str())
            .map_or(SensitivityLabel::Public, |s| s.suggested_label);
        let previews = masker.mask_column(oracle.batch(), &col.name, label, 50);
        let joined = serde_json::to_string(&previews).expect("serialize previews");
        scanner
            .assert_clean_text(&format!("masked_preview.{}", col.name), &joined)
            .expect("zero canaries in masked previews");
    }

    // Check specific masked formats on the first synthetic canary row.
    let ssn_previews = masker.mask_column(oracle.batch(), "ssn", SensitivityLabel::PhiDirect, 1);
    assert_eq!(ssn_previews, vec![Some("***-**-0001".to_owned())]);
    let email_previews =
        masker.mask_column(oracle.batch(), "email", SensitivityLabel::PhiDirect, 1);
    assert_eq!(email_previews, vec![Some("c***@***.invalid".to_owned())]);
    let fname_previews =
        masker.mask_column(oracle.batch(), "first_name", SensitivityLabel::PhiDirect, 1);
    assert_eq!(fname_previews, vec![Some("<redacted:11 chars>".to_owned())]);
    let dob_previews = masker.mask_column(oracle.batch(), "dob", SensitivityLabel::PhiQuasi, 1);
    assert_eq!(dob_previews, vec![Some("1971-**-**".to_owned())]);
}

#[test]
fn opaque_columns_are_classified_purely_by_value_profilers() {
    let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
    let table = make_table(
        "opaque_payloads",
        &[
            ("c1_card", LogicalType::Utf8),
            ("c2_npi_str", LogicalType::Utf8),
            ("c3_npi_int", LogicalType::Int64),
            ("c4_phone", LogicalType::Utf8),
            ("c5_jwt", LogicalType::Utf8),
            ("c6_pem", LogicalType::LargeUtf8),
            ("c7_entropy", LogicalType::Utf8),
            ("c8_dob_ts", LogicalType::TimestampMicrosecond),
            ("c9_audit_ts", LogicalType::TimestampMicrosecond),
            ("c10_free_text", LogicalType::Utf8),
            ("c11_benign_long", LogicalType::Utf8),
        ],
    );

    let schema = Arc::new(Schema::new(vec![
        Field::new("c1_card", DataType::Utf8, true),
        Field::new("c2_npi_str", DataType::Utf8, true),
        Field::new("c3_npi_int", DataType::Int64, true),
        Field::new("c4_phone", DataType::Utf8, true),
        Field::new("c5_jwt", DataType::Utf8, true),
        Field::new("c6_pem", DataType::LargeUtf8, true),
        Field::new("c7_entropy", DataType::Utf8, true),
        Field::new(
            "c8_dob_ts",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "c9_audit_ts",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new("c10_free_text", DataType::Utf8, true),
        Field::new("c11_benign_long", DataType::Utf8, true),
    ]));

    let micros_per_day: i64 = 86_400 * 1_000_000;
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(vec![
                Some("4111-1111-1111-1111"),
                Some("378282246310005"),
                None,
            ])),
            Arc::new(StringArray::from(vec![
                Some("1234567893"),
                Some("1245319599"),
                Some("2000000002"),
            ])),
            Arc::new(Int64Array::from(vec![
                Some(1_234_567_893),
                Some(1_245_319_599),
                Some(2_000_000_002),
            ])),
            Arc::new(StringArray::from(vec![
                Some("(212) 555-0101"),
                Some("+1-312-555-0199"),
                Some("415.555.0144"),
            ])),
            Arc::new(StringArray::from(vec![
                Some("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
                Some("non-jwt-placeholder"),
                None,
            ])),
            Arc::new(LargeStringArray::from(vec![
                Some("-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsynthetic...\n-----END RSA PRIVATE KEY-----"),
                None,
                None,
            ])),
            Arc::new(StringArray::from(vec![
                Some("k9XmP2vL8qR4wN7zB3cF6hJ1aS5dG0"),
                Some("9f86d081884c7d659a2feaa0c55ad015a3bf4f1b"),
                Some("zQ7!wE2@rT5#yU8$iO1%pA4^sD6&fG"),
            ])),
            // Midnight timestamps for 1970-01-01, 1980-01-01, 1990-01-01
            Arc::new(TimestampMicrosecondArray::from(vec![
                Some(0),
                Some(3_652 * micros_per_day),
                Some(7_305 * micros_per_day),
            ])),
            // Non-midnight audit timestamps all in 2026
            Arc::new(TimestampMicrosecondArray::from(vec![
                Some(20_454 * micros_per_day + 3_600_000_000),
                Some(20_454 * micros_per_day + 7_200_000_000),
                Some(20_455 * micros_per_day + 9_000_000_000),
            ])),
            Arc::new(StringArray::from(vec![
                Some("Encounter summary: Patient Alice Smith called regarding lab results and gave callback 212-555-0199."),
                Some("No acute findings observed during routine annual synthetic preventive care follow-up."),
                None,
            ])),
            Arc::new(StringArray::from(vec![
                Some("automated pipeline completed verification check without warnings or errors"),
                Some("synthetic benchmark payload containing only lowercase non identifying words"),
                Some("another long descriptive status message for batch processing telemetry output"),
            ])),
        ],
    )
    .expect("opaque batch");

    let suggestions = classifier.classify_table(&table, std::slice::from_ref(&batch));
    let by_col: BTreeMap<&str, &ClassificationSuggestion> =
        suggestions.iter().map(|s| (s.column.as_str(), s)).collect();

    assert_eq!(by_col["c1_card"].suggested_label, SensitivityLabel::Pii);
    assert!(by_col["c1_card"].detector.contains("profiler.luhn_card"));

    assert_eq!(
        by_col["c2_npi_str"].suggested_label,
        SensitivityLabel::PhiDirect
    );
    assert!(by_col["c2_npi_str"].detector.contains("profiler.npi"));

    assert_eq!(
        by_col["c3_npi_int"].suggested_label,
        SensitivityLabel::PhiDirect
    );
    assert!(by_col["c3_npi_int"].detector.contains("profiler.npi"));

    assert_eq!(
        by_col["c4_phone"].suggested_label,
        SensitivityLabel::PhiDirect
    );
    assert!(by_col["c4_phone"].detector.contains("profiler.us_phone"));

    assert_eq!(by_col["c5_jwt"].suggested_label, SensitivityLabel::Secret);
    assert!(by_col["c5_jwt"].detector.contains("profiler.jwt"));

    assert_eq!(by_col["c6_pem"].suggested_label, SensitivityLabel::Secret);
    assert!(by_col["c6_pem"].detector.contains("profiler.pem"));

    assert_eq!(
        by_col["c7_entropy"].suggested_label,
        SensitivityLabel::Secret
    );
    assert!(
        by_col["c7_entropy"]
            .detector
            .contains("profiler.high_entropy_secret")
    );

    assert_eq!(
        by_col["c8_dob_ts"].suggested_label,
        SensitivityLabel::PhiQuasi
    );
    assert!(by_col["c8_dob_ts"].detector.contains("profiler.dob"));

    // Non-midnight 2026 audit timestamp should NOT be flagged as DOB.
    assert!(!by_col.contains_key("c9_audit_ts"));

    // Long free-text column with embedded PHI tokens -> FreeTextPossiblePhi recommending drop.
    assert_eq!(
        by_col["c10_free_text"].suggested_label,
        SensitivityLabel::FreeTextPossiblePhi
    );
    assert!(by_col["c10_free_text"].rationale.contains("drop"));

    // Long benign text without PHI tokens -> not flagged.
    assert!(!by_col.contains_key("c11_benign_long"));
}

#[test]
fn sample_cap_and_synthetic_ssn_toggle_are_respected() {
    let table = make_table("capped", &[("opaque_id", LogicalType::Utf8)]);
    let schema = Arc::new(Schema::new(vec![Field::new(
        "opaque_id",
        DataType::Utf8,
        true,
    )]));

    // First 5 rows are benign; rows 5..15 are synthetic SSNs.
    let mut vals: Vec<Option<&str>> = vec![Some("BENIGN"); 5];
    vals.extend(std::iter::repeat_n(Some("900-12-3456"), 10));
    let batch =
        RecordBatch::try_new(schema, vec![Arc::new(StringArray::from(vals))]).expect("batch");

    // With max_sample_rows = 5, only the first 5 benign rows are inspected -> no hit.
    let capped_classifier = Classifier::new(
        &[RulePack::hipaa_18(), RulePack::secrets()],
        ClassifierConfig {
            max_sample_rows: 5,
            ..ClassifierConfig::default()
        },
    )
    .expect("capped classifier");
    assert!(
        capped_classifier
            .classify_table(&table, std::slice::from_ref(&batch))
            .is_empty()
    );

    // With default cap (10_000) and detect_synthetic_ssns = true, synthetic SSNs are detected.
    let default_classifier = Classifier::with_builtin_packs().expect("default classifier");
    let hits = default_classifier.classify_table(&table, std::slice::from_ref(&batch));
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].suggested_label, SensitivityLabel::PhiDirect);
    assert_eq!(hits[0].sample_size, 15);

    // With detect_synthetic_ssns = false, SSA-invalid 900-xx-xxxx values are ignored.
    let strict_classifier = Classifier::new(
        &[RulePack::hipaa_18(), RulePack::secrets()],
        ClassifierConfig {
            profiler: ProfilerConfig {
                detect_synthetic_ssns: false,
                ..ProfilerConfig::default()
            },
            ..ClassifierConfig::default()
        },
    )
    .expect("strict classifier");
    assert!(
        strict_classifier
            .classify_table(&table, std::slice::from_ref(&batch))
            .is_empty()
    );
}

#[test]
fn rule_packs_roundtrip_via_json_and_masker_handles_binary_and_dates() {
    let hipaa_json = serde_json::to_string(&RulePack::hipaa_18()).expect("serialize hipaa18");
    let hipaa_decoded: RulePack = serde_json::from_str(&hipaa_json).expect("deserialize hipaa18");
    assert_eq!(hipaa_decoded, RulePack::hipaa_18());

    let secrets_json = serde_json::to_string(&RulePack::secrets()).expect("serialize secrets");
    let secrets_decoded: RulePack =
        serde_json::from_str(&secrets_json).expect("deserialize secrets");
    assert_eq!(secrets_decoded, RulePack::secrets());

    let schema = Arc::new(Schema::new(vec![
        Field::new("raw_blob", DataType::Binary, true),
        Field::new("birth_day", DataType::Date32, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(BinaryArray::from(vec![
                Some(b"secret-bytes".as_slice()),
                None,
            ])),
            Arc::new(Date32Array::from(vec![Some(0), None])),
        ],
    )
    .expect("batch");

    let masker = SampleMasker::new();
    assert_eq!(
        masker.mask_column(&batch, "raw_blob", SensitivityLabel::Secret, 5),
        vec![Some("<redacted:12 bytes>".to_owned()), None]
    );
    assert_eq!(
        masker.mask_column(&batch, "birth_day", SensitivityLabel::PhiQuasi, 5),
        vec![Some("1970-**-**".to_owned()), None]
    );
    assert_eq!(
        masker.mask_column(&batch, "birth_day", SensitivityLabel::PhiDirect, 5),
        vec![Some("<redacted:date>".to_owned()), None]
    );
}

#[test]
fn synthetic_patient_generator_with_canaries_stays_clean_in_classifier_output() {
    let batch = SyntheticPatientBatch::new(64)
        .with_seed(42)
        .with_canaries(true)
        .build()
        .expect("build synthetic patient batch");
    let oracle = load_p0_synthetic_patients().expect("load oracle schema");
    let table = table_meta_from_oracle(&oracle);

    let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
    let suggestions = classifier.classify_table(&table, std::slice::from_ref(&batch));
    let scanner = CanaryScanner::load_p0().expect("load canary scanner");

    for suggestion in &suggestions {
        let json = serde_json::to_string(suggestion).expect("serialize suggestion");
        scanner
            .assert_clean_text("synthetic_batch.suggestion", &json)
            .expect("zero canary leaks");
    }
}

#[test]
fn direct_validator_sanity_checks() {
    assert!(is_valid_ssn("123-45-6789", false));
    assert!(is_valid_ssn("900-00-0001", true));
    assert!(!is_valid_ssn("900-00-0001", false));
    assert!(is_valid_luhn_card("4111111111111111"));
    assert!(is_valid_npi("1234567893"));
    assert!(shannon_entropy("aB3$fG7!kL9@pQ2#") >= 3.99);
    assert!(is_high_entropy_secret("aB3$fG7!kL9@pQ2#xZ8*", 16, 3.8));
    assert!(is_jwt(
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0In0.signature_segment_123"
    ));
    assert!(is_pem_material("-----BEGIN EC PRIVATE KEY-----\n..."));
}

static BUILTIN_CLASSIFIER: LazyLock<Classifier> =
    LazyLock::new(|| Classifier::with_builtin_packs().expect("builtin classifier"));

proptest! {
    #[test]
    fn prop_classifier_never_leaks_unique_sentinel_and_keeps_scores_calibrated(
        sentinel in "[A-Z]{6}[0-9]{6}[a-z]{6}",
        col_name in prop_oneof![
            Just("ssn".to_owned()),
            Just("email".to_owned()),
            Just("api_key".to_owned()),
            Just("clinical_notes".to_owned()),
            Just("opaque_col".to_owned()),
        ]
    ) {
        let classifier = &*BUILTIN_CLASSIFIER;
        let table = make_table("prop_tbl", &[(&col_name, LogicalType::Utf8)]);
        let schema = Arc::new(Schema::new(vec![Field::new(&col_name, DataType::Utf8, true)]));
        let note = format!("Patient Alice Smith sentinel {sentinel} email {sentinel}@synthetic.invalid");
        let batch = RecordBatch::try_new(
            schema,
            vec![Arc::new(StringArray::from(vec![Some(note.as_str()), Some(sentinel.as_str())]))],
        ).expect("batch");

        let suggestions = classifier.classify_table(&table, std::slice::from_ref(&batch));
        let suggestions_repeat = classifier.classify_table(&table, std::slice::from_ref(&batch));
        prop_assert_eq!(&suggestions, &suggestions_repeat);

        for s in &suggestions {
            prop_assert!(s.score.is_finite() && (0.0..=1.0).contains(&s.score));
            prop_assert!(s.match_rate.is_finite() && (0.0..=1.0).contains(&s.match_rate));
            prop_assert_eq!(s.evidence_hash.len(), 64);

            let display = format!("{s}");
            let debug = format!("{s:?}");
            let json = serde_json::to_string(s).expect("json");
            prop_assert!(!display.contains(&sentinel));
            prop_assert!(!debug.contains(&sentinel));
            prop_assert!(!json.contains(&sentinel));
        }

        let masker = SampleMasker::new();
        for label in [
            SensitivityLabel::PhiDirect,
            SensitivityLabel::PhiQuasi,
            SensitivityLabel::Pii,
            SensitivityLabel::Secret,
            SensitivityLabel::Confidential,
            SensitivityLabel::Public,
            SensitivityLabel::FreeTextPossiblePhi,
        ] {
            let masked = masker.mask_value(&Sensitive::new(&sentinel), label);
            prop_assert!(!masked.contains(&sentinel));
        }
    }

    #[test]
    fn prop_npi_check_digit_detects_single_digit_corruption(
        prefix in prop_oneof![Just(1_u8), Just(2_u8)],
        body in 0_u32..100_000_000_u32,
        corrupt_pos in 0_usize..10_usize,
        delta in 1_u8..=9_u8,
    ) {
        let nine = format!("{prefix}{body:08}");
        // Compute CMS 80840-prefixed Luhn check digit.
        let prefixed = format!("80840{nine}");
        let mut sum: u32 = 0;
        let mut double = true; // check digit sits at index 0 from right, so body starts at doubled position
        for b in prefixed.bytes().rev() {
            let mut d = u32::from(b - b'0');
            if double {
                d *= 2;
                if d > 9 {
                    d -= 9;
                }
            }
            sum += d;
            double = !double;
        }
        let check = (10 - (sum % 10)) % 10;
        let valid_npi = format!("{nine}{check}");
        prop_assert!(is_valid_npi(&valid_npi));

        let mut corrupted = valid_npi.into_bytes();
        corrupted[corrupt_pos] = b'0' + ((corrupted[corrupt_pos] - b'0' + delta) % 10);
        let corrupted_str = String::from_utf8(corrupted).expect("ascii");
        prop_assert!(!is_valid_npi(&corrupted_str));
    }
}
