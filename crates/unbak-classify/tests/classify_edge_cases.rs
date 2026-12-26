//! Comprehensive edge-case, validator, masker, rule-pack, and classifier scoring tests
//! for `unbak-classify`.

#![forbid(unsafe_code)]
#![expect(clippy::unwrap_used)]

use std::sync::Arc;

use arrow_array::{
    BooleanArray, Date32Array, FixedSizeBinaryArray, Int32Array, Int64Array, LargeBinaryArray,
    LargeStringArray, RecordBatch, StringArray, TimestampMicrosecondArray,
    TimestampMillisecondArray, TimestampNanosecondArray, TimestampSecondArray,
};
use arrow_schema::{DataType, Field, Schema, TimeUnit};
use unbak_classify::{
    Classifier, ClassifierConfig, ClassifyError, ColumnRule, ColumnTypeClass, ProfilerConfig,
    RulePack, SampleMasker, SensitivityLabel, SensitivityLabelExt, contains_free_text_phi_token,
    is_high_entropy_secret, is_jwt, is_pem_material, is_valid_email, is_valid_luhn_card,
    is_valid_npi, is_valid_ssn, is_valid_us_phone, is_valid_us_zip, luhn_check,
    timestamp_year_and_is_midnight,
};
use unbak_core::{ColumnMeta, Sensitive, TableId, TableMeta};
use unbak_types::{LogicalType, NativeType};

fn col(ordinal: u32, name: &str, logical_type: LogicalType) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new("nvarchar"),
        logical_type,
        nullable: true,
        is_primary_key: false,
    }
}

fn table(name: &str, cols: &[(&str, LogicalType)]) -> TableMeta {
    TableMeta {
        id: TableId::new("dbo", name),
        columns: cols
            .iter()
            .enumerate()
            .map(|(i, (n, lt))| col(u32::try_from(i).unwrap(), n, lt.clone()))
            .collect(),
        primary_key: Vec::new(),
        foreign_keys: Vec::new(),
        estimated_rows: None,
        estimated_bytes: None,
    }
}

#[test]
fn sensitivity_label_recommended_v1_actions_cover_all_variants() {
    assert_eq!(SensitivityLabel::Secret.recommended_v1_action(), "drop");
    assert_eq!(
        SensitivityLabel::FreeTextPossiblePhi.recommended_v1_action(),
        "drop"
    );
    assert_eq!(
        SensitivityLabel::PhiDirect.recommended_v1_action(),
        "tokenize_or_fake"
    );
    assert_eq!(
        SensitivityLabel::Pii.recommended_v1_action(),
        "tokenize_or_fake"
    );
    assert_eq!(
        SensitivityLabel::PhiQuasi.recommended_v1_action(),
        "generalize_or_date_shift"
    );
    assert_eq!(
        SensitivityLabel::Confidential.recommended_v1_action(),
        "review"
    );
    assert_eq!(SensitivityLabel::Public.recommended_v1_action(), "keep");
}

#[test]
fn column_type_class_and_rule_pack_validation_and_accessors() {
    assert!(ColumnTypeClass::Any.matches(&LogicalType::Boolean));
    assert!(ColumnTypeClass::Binary.matches(&LogicalType::Binary));
    assert!(ColumnTypeClass::Binary.matches(&LogicalType::LargeBinary));
    assert!(ColumnTypeClass::Binary.matches(&LogicalType::FixedSizeBinary(16)));
    assert!(!ColumnTypeClass::Binary.matches(&LogicalType::Utf8));
    assert!(ColumnTypeClass::Uuid.matches(&LogicalType::Uuid));
    assert!(!ColumnTypeClass::Uuid.matches(&LogicalType::Int64));

    let compiled = RulePack::hipaa_18().compile().expect("compile hipaa18");
    assert_eq!(compiled.name(), "hipaa-18");
    assert_eq!(compiled.version(), "1.0.0");
    assert!(compiled.len() >= 14);
    assert!(!compiled.is_empty());

    // Custom rule with required_types and preferred_types non-matching (type_bonus = 0.0).
    let custom = RulePack {
        name: "custom".to_owned(),
        version: "0.1.0".to_owned(),
        description: "custom rules".to_owned(),
        rules: vec![
            ColumnRule {
                id: "custom.bin_only".to_owned(),
                description: "binary secret blob".to_owned(),
                label: SensitivityLabel::Secret,
                name_pattern: "vault_blob".to_owned(),
                preferred_types: vec![ColumnTypeClass::Uuid],
                required_types: vec![ColumnTypeClass::Binary],
                base_score: 0.70,
                type_match_bonus: 0.15,
                recommended_preset_id: None,
            },
            ColumnRule {
                id: "custom.any_tag".to_owned(),
                description: "any type rule".to_owned(),
                label: SensitivityLabel::Confidential,
                name_pattern: "internal_code".to_owned(),
                preferred_types: vec![ColumnTypeClass::Any],
                required_types: vec![],
                base_score: 0.50,
                type_match_bonus: 0.10,
                recommended_preset_id: None,
            },
        ],
    }
    .compile()
    .expect("compile custom");

    // Required type mismatch -> skipped.
    assert!(
        custom
            .evaluate_column(&col(0, "vault_blob", LogicalType::Utf8))
            .is_empty()
    );
    // Required type matches, preferred type does NOT match -> score == base_score (0.70).
    let bin_hits = custom.evaluate_column(&col(0, "vault_blob", LogicalType::Binary));
    assert_eq!(bin_hits.len(), 1);
    assert!((bin_hits[0].score - 0.70).abs() < 1e-6);

    // Preferred type Any matches -> score == 0.60.
    let any_hits = custom.evaluate_column(&col(0, "internal_code", LogicalType::Boolean));
    assert_eq!(any_hits.len(), 1);
    assert!((any_hits[0].score - 0.60).abs() < 1e-6);

    // RulePack::compile error cases: empty id, invalid type_match_bonus.
    let empty_id_pack = RulePack {
        name: "bad".to_owned(),
        version: "1.0.0".to_owned(),
        description: "bad".to_owned(),
        rules: vec![ColumnRule {
            id: "   ".to_owned(),
            description: "empty".to_owned(),
            label: SensitivityLabel::Public,
            name_pattern: "foo".to_owned(),
            preferred_types: vec![],
            required_types: vec![],
            base_score: 0.5,
            type_match_bonus: 0.0,
            recommended_preset_id: None,
        }],
    };
    assert!(matches!(
        empty_id_pack.compile(),
        Err(ClassifyError::InvalidConfig { .. })
    ));

    for bad_bonus in [-0.1_f32, 0.6, f32::NAN] {
        let bad_bonus_pack = RulePack {
            name: "bad".to_owned(),
            version: "1.0.0".to_owned(),
            description: "bad".to_owned(),
            rules: vec![ColumnRule {
                id: "bad.bonus".to_owned(),
                description: "bad".to_owned(),
                label: SensitivityLabel::Public,
                name_pattern: "foo".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.5,
                type_match_bonus: bad_bonus,
                recommended_preset_id: None,
            }],
        };
        assert!(matches!(
            bad_bonus_pack.compile(),
            Err(ClassifyError::InvalidConfig { .. })
        ));
    }
}

#[test]
fn classifier_config_and_profiler_config_validation_errors() {
    for bad_thresh in [-0.01_f32, 1.01, f32::NAN, f32::INFINITY] {
        let cfg = ClassifierConfig {
            min_score_threshold: bad_thresh,
            ..ClassifierConfig::default()
        };
        assert!(matches!(
            Classifier::new(&[], cfg),
            Err(ClassifyError::InvalidConfig { .. })
        ));
    }

    let bad_profilers = [
        ProfilerConfig {
            reference_year: 1899,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            reference_year: 2201,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            min_secret_len: 0,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            min_secret_entropy: 0.0,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            min_secret_entropy: 8.5,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            min_secret_entropy: f64::NAN,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            free_text_min_avg_len: -1.0,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            free_text_min_avg_len: f64::NAN,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            min_profiler_match_rate: -0.1,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            min_profiler_match_rate: 1.1,
            ..ProfilerConfig::default()
        },
        ProfilerConfig {
            min_profiler_match_rate: f32::NAN,
            ..ProfilerConfig::default()
        },
    ];

    for pcfg in bad_profilers {
        assert!(matches!(
            pcfg.validate(),
            Err(ClassifyError::InvalidConfig { .. })
        ));
    }
}

#[test]
fn classifier_all_signals_tie_breaking_threshold_filtering_and_accessors() {
    // Construct a custom pack where multiple rules hit the same column with identical scores
    // across different sensitivity labels to exercise severity_rank tie-breaking AND
    // classify_table_all_signals() AND threshold filtering.
    let pack = RulePack {
        name: "tie-break".to_owned(),
        version: "1.0.0".to_owned(),
        description: "tie-breaking and multi-signal tests".to_owned(),
        rules: vec![
            // Duplicate rule_id and higher/lower scores on the same label.
            ColumnRule {
                id: "tie.pub".to_owned(),
                description: "public hit".to_owned(),
                label: SensitivityLabel::Public,
                name_pattern: "multi_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.70,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
            ColumnRule {
                id: "tie.conf".to_owned(),
                description: "confidential hit".to_owned(),
                label: SensitivityLabel::Confidential,
                name_pattern: "multi_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.70,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
            ColumnRule {
                id: "tie.quasi".to_owned(),
                description: "quasi hit".to_owned(),
                label: SensitivityLabel::PhiQuasi,
                name_pattern: "multi_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.70,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
            ColumnRule {
                id: "tie.pii".to_owned(),
                description: "pii hit".to_owned(),
                label: SensitivityLabel::Pii,
                name_pattern: "multi_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.70,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
            ColumnRule {
                id: "tie.freetext".to_owned(),
                description: "free text hit".to_owned(),
                label: SensitivityLabel::FreeTextPossiblePhi,
                name_pattern: "multi_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.70,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
            ColumnRule {
                id: "tie.phi".to_owned(),
                description: "phi direct hit".to_owned(),
                label: SensitivityLabel::PhiDirect,
                name_pattern: "multi_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.70,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
            ColumnRule {
                id: "tie.secret".to_owned(),
                description: "secret hit".to_owned(),
                label: SensitivityLabel::Secret,
                name_pattern: "multi_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.70,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
            // Same rule_id added twice to exercise dedup branch + lower score branch.
            ColumnRule {
                id: "tie.secret".to_owned(),
                description: "duplicate secret rule".to_owned(),
                label: SensitivityLabel::Secret,
                name_pattern: "multi_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.60,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
            // Below-threshold rule (score 0.20 < 0.35).
            ColumnRule {
                id: "low.signal".to_owned(),
                description: "weak signal".to_owned(),
                label: SensitivityLabel::Confidential,
                name_pattern: "weak_col".to_owned(),
                preferred_types: vec![],
                required_types: vec![],
                base_score: 0.20,
                type_match_bonus: 0.0,
                recommended_preset_id: None,
            },
        ],
    };

    let classifier = Classifier::new(&[pack], ClassifierConfig::default()).expect("classifier");
    assert_eq!(classifier.config().max_sample_rows, 10_000);
    assert_eq!(classifier.rule_packs().len(), 1);

    let tbl = table(
        "tie_tbl",
        &[
            ("multi_col", LogicalType::Utf8),
            ("weak_col", LogicalType::Utf8),
        ],
    );

    // Winner on equal 0.70 scores MUST be `Secret` (highest severity_rank = 7).
    let winners = classifier.classify_table(&tbl, &[]);
    assert_eq!(winners.len(), 1);
    assert_eq!(winners[0].column, "multi_col");
    assert_eq!(winners[0].suggested_label, SensitivityLabel::Secret);

    // All signals returns all 7 distinct labels for `multi_col`, and filters out `weak_col`.
    let all = classifier.classify_table_all_signals(&tbl, &[]);
    assert_eq!(all.len(), 7);
    assert!(all.iter().all(|s| s.column == "multi_col"));
}

#[test]
fn profilers_cover_all_arrow_types_batches_caps_and_edge_cases() {
    let classifier = Classifier::new(
        &[],
        ClassifierConfig {
            max_sample_rows: 12,
            ..ClassifierConfig::default()
        },
    )
    .expect("empty pack classifier");

    let tbl = table(
        "types_tbl",
        &[
            ("col_large_str", LogicalType::LargeUtf8),
            ("col_date_few_years", LogicalType::Date32),
            ("col_date_out_of_range", LogicalType::Date32),
            ("col_date_all_null", LogicalType::Date32),
            ("col_ts_sec", LogicalType::TimestampMicrosecond),
            ("col_ts_ms", LogicalType::TimestampMicrosecond),
            ("col_ts_ns", LogicalType::TimestampNanosecond),
            ("col_ts_broad_span", LogicalType::TimestampMicrosecond),
            ("col_ts_all_null", LogicalType::TimestampMicrosecond),
            ("col_int_npi_low", LogicalType::Int64),
            ("col_int_all_null", LogicalType::Int64),
            ("col_bool_unsupported", LogicalType::Boolean),
            ("col_missing_from_batch", LogicalType::Utf8),
        ],
    );

    // Batch 1 is missing some columns (exercises `let Ok(col_idx) ... else { continue; }` across profilers).
    let schema1 = Arc::new(Schema::new(vec![Field::new(
        "unrelated",
        DataType::Utf8,
        true,
    )]));
    let batch1 = RecordBatch::try_new(
        schema1,
        vec![Arc::new(StringArray::from(vec![Some("hello")]))],
    )
    .expect("batch1");

    let secs_per_day: i64 = 86_400;
    let ms_per_day: i64 = 86_400_000;
    let us_per_day: i64 = 86_400_000_000;
    let ns_per_day: i64 = 86_400_000_000_000;

    // 14 rows (> max_sample_rows = 12) so every profiler hits its `visited_rows >= max_sample_rows` cap!
    let n = 14_usize;
    let large_vals: Vec<Option<&str>> = (0..n).map(|_| Some("900-11-1234")).collect();
    let date_few: Vec<Option<i32>> = (0..n)
        .map(|i| if i == 0 { None } else { Some(10_000) }) // all 1997 (< 5 distinct years)
        .collect();
    let date_oor: Vec<Option<i32>> = (0..n).map(|_| Some(-100_000)).collect(); // year ~1696 (< 1900)
    let date_nulls: Vec<Option<i32>> = vec![None; n];
    let ts_sec: Vec<Option<i64>> = (0..n)
        .map(|i| {
            if i == 0 {
                None
            } else {
                Some(i64::try_from(i).unwrap() * 365 * secs_per_day)
            }
        })
        .collect();
    let ts_ms: Vec<Option<i64>> = (0..n)
        .map(|i| Some(i64::try_from(i).unwrap() * 365 * ms_per_day))
        .collect();
    let ts_ns: Vec<Option<i64>> = (0..n)
        .map(|i| Some(i64::try_from(i).unwrap() * 365 * ns_per_day))
        .collect();
    // Broad span: 12 distinct years (1970..1981) with non-midnight time (+3600s) -> hits `has_broad_birth_span`!
    let ts_broad: Vec<Option<i64>> = (0..n)
        .map(|i| Some(i64::try_from(i).unwrap() * 366 * us_per_day + 3_600_000_000))
        .collect();
    let ts_nulls: Vec<Option<i64>> = vec![None; n];
    // Int64 with only 1 valid NPI out of 12 sampled rows (rate < 0.50 -> no hit) + out of range ints.
    let mut int_npi_low: Vec<Option<i64>> = vec![Some(42); n];
    int_npi_low[0] = Some(1_234_567_893);
    int_npi_low[1] = Some(1_234_567_890); // in range, invalid check digit
    int_npi_low[2] = None;
    let int_nulls: Vec<Option<i64>> = vec![None; n];
    let bools: Vec<Option<bool>> = vec![Some(true); n];

    let schema2 = Arc::new(Schema::new(vec![
        Field::new("col_large_str", DataType::LargeUtf8, true),
        Field::new("col_date_few_years", DataType::Date32, true),
        Field::new("col_date_out_of_range", DataType::Date32, true),
        Field::new("col_date_all_null", DataType::Date32, true),
        Field::new(
            "col_ts_sec",
            DataType::Timestamp(TimeUnit::Second, None),
            true,
        ),
        Field::new(
            "col_ts_ms",
            DataType::Timestamp(TimeUnit::Millisecond, None),
            true,
        ),
        Field::new(
            "col_ts_ns",
            DataType::Timestamp(TimeUnit::Nanosecond, None),
            true,
        ),
        Field::new(
            "col_ts_broad_span",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "col_ts_all_null",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new("col_int_npi_low", DataType::Int64, true),
        Field::new("col_int_all_null", DataType::Int64, true),
        Field::new("col_bool_unsupported", DataType::Boolean, true),
    ]));
    let batch2 = RecordBatch::try_new(
        schema2,
        vec![
            Arc::new(LargeStringArray::from(large_vals)),
            Arc::new(Date32Array::from(date_few)),
            Arc::new(Date32Array::from(date_oor)),
            Arc::new(Date32Array::from(date_nulls)),
            Arc::new(TimestampSecondArray::from(ts_sec)),
            Arc::new(TimestampMillisecondArray::from(ts_ms)),
            Arc::new(TimestampNanosecondArray::from(ts_ns)),
            Arc::new(TimestampMicrosecondArray::from(ts_broad)),
            Arc::new(TimestampMicrosecondArray::from(ts_nulls)),
            Arc::new(Int64Array::from(int_npi_low)),
            Arc::new(Int64Array::from(int_nulls)),
            Arc::new(BooleanArray::from(bools)),
        ],
    )
    .expect("batch2");

    let suggestions = classifier.classify_table(&tbl, &[batch1, batch2]);
    let cols: Vec<&str> = suggestions.iter().map(|s| s.column.as_str()).collect();
    assert!(cols.contains(&"col_large_str"));
    assert!(cols.contains(&"col_date_few_years"));
    assert!(cols.contains(&"col_ts_sec"));
    assert!(cols.contains(&"col_ts_ms"));
    assert!(cols.contains(&"col_ts_ns"));
    assert!(cols.contains(&"col_ts_broad_span"));
    assert!(!cols.contains(&"col_date_out_of_range"));
    assert!(!cols.contains(&"col_date_all_null"));
    assert!(!cols.contains(&"col_ts_all_null"));
    assert!(!cols.contains(&"col_int_npi_low"));
    assert!(!cols.contains(&"col_int_all_null"));
    assert!(!cols.contains(&"col_bool_unsupported"));
    assert!(!cols.contains(&"col_missing_from_batch"));
}

#[test]
fn sample_masker_covers_all_arrow_types_and_edge_cases() {
    let masker_strict = SampleMasker::new().with_synthetic_ssns(false);
    // With synthetic SSNs disabled, 900-xx-xxxx falls back to <redacted:N chars>.
    assert_eq!(
        masker_strict.mask_value(&Sensitive::new("900-16-1234"), SensitivityLabel::PhiDirect),
        "<redacted:11 chars>"
    );
    // Real-format SSN still masks as ***-**-xxxx.
    assert_eq!(
        masker_strict.mask_value(&Sensitive::new("123-45-6789"), SensitivityLabel::PhiDirect),
        "***-**-6789"
    );
    // PhiQuasi fallback on non-ZIP non-date string.
    assert_eq!(
        masker_strict.mask_value(&Sensitive::new("unknown-quasi"), SensitivityLabel::PhiQuasi),
        "<redacted:13 chars>"
    );

    let masker = SampleMasker::new();
    let schema = Arc::new(Schema::new(vec![
        Field::new("lstr", DataType::LargeUtf8, true),
        Field::new("lbin", DataType::LargeBinary, true),
        Field::new("fbin", DataType::FixedSizeBinary(4), true),
        Field::new("scalar_i32", DataType::Int32, true),
        Field::new("ts_s", DataType::Timestamp(TimeUnit::Second, None), true),
        Field::new(
            "ts_ms",
            DataType::Timestamp(TimeUnit::Millisecond, None),
            true,
        ),
        Field::new(
            "ts_us",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new(
            "ts_ns",
            DataType::Timestamp(TimeUnit::Nanosecond, None),
            true,
        ),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(LargeStringArray::from(vec![Some("900-12-3456"), None])),
            Arc::new(LargeBinaryArray::from(vec![
                Some(b"abcde".as_slice()),
                None,
            ])),
            Arc::new(
                FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                    vec![Some(b"1234".as_slice()), None].into_iter(),
                    4,
                )
                .expect("fixed bin"),
            ),
            Arc::new(Int32Array::from(vec![Some(42), None])),
            Arc::new(TimestampSecondArray::from(vec![Some(0), None])),
            Arc::new(TimestampMillisecondArray::from(vec![Some(0), None])),
            Arc::new(TimestampMicrosecondArray::from(vec![Some(0), None])),
            Arc::new(TimestampNanosecondArray::from(vec![Some(0), None])),
        ],
    )
    .expect("batch");

    // max_samples == 0 and absent column return empty vec.
    assert!(
        masker
            .mask_column(&batch, "lstr", SensitivityLabel::PhiDirect, 0)
            .is_empty()
    );
    assert!(
        masker
            .mask_column(&batch, "absent_col", SensitivityLabel::PhiDirect, 5)
            .is_empty()
    );

    assert_eq!(
        masker.mask_column(&batch, "lstr", SensitivityLabel::PhiDirect, 5),
        vec![Some("***-**-3456".to_owned()), None]
    );
    assert_eq!(
        masker.mask_column(&batch, "lbin", SensitivityLabel::Secret, 5),
        vec![Some("<redacted:5 bytes>".to_owned()), None]
    );
    assert_eq!(
        masker.mask_column(&batch, "fbin", SensitivityLabel::Secret, 5),
        vec![Some("<redacted:4 bytes>".to_owned()), None]
    );
    assert_eq!(
        masker.mask_column(&batch, "scalar_i32", SensitivityLabel::Pii, 5),
        vec![Some("<redacted:scalar>".to_owned()), None]
    );

    for ts_col in ["ts_s", "ts_ms", "ts_us", "ts_ns"] {
        assert_eq!(
            masker.mask_column(&batch, ts_col, SensitivityLabel::PhiQuasi, 5),
            vec![Some("1970-**-**T**:**:**".to_owned()), None]
        );
        assert_eq!(
            masker.mask_column(&batch, ts_col, SensitivityLabel::PhiDirect, 5),
            vec![Some("<redacted:timestamp>".to_owned()), None]
        );
    }
}

#[test]
fn validator_negative_and_boundary_cases() {
    // luhn_check edge cases
    assert!(!luhn_check(b""));
    assert!(!luhn_check(b"4111a111"));

    // is_valid_luhn_card edge cases: > 19 digits, trailing separator
    assert!(!is_valid_luhn_card("12345678901234567890"));
    assert!(!is_valid_luhn_card("4111-1111-1111-1111-"));

    // is_valid_npi non-digit 10 chars starting with '1'
    assert!(!is_valid_npi("123456789a"));

    // is_valid_email edge cases
    assert!(!is_valid_email("a@b@c.com"));
    assert!(!is_valid_email("bad space@example.com"));
    assert!(!is_valid_email("user@bad..example.com"));
    assert!(!is_valid_email("user@-bad.example.com"));
    assert!(!is_valid_email("user@bad-.example.com"));
    assert!(!is_valid_email("user@bad_domain.com"));

    // is_valid_us_phone edge cases
    assert!(!is_valid_us_phone("212+555-0199"));
    assert!(!is_valid_us_phone("((212)) 555-0199"));
    assert!(!is_valid_us_phone(")212( 555-0199"));
    assert!(!is_valid_us_phone("(212 555-0199"));
    assert!(!is_valid_us_phone("+1-212-555-01999"));
    assert!(!is_valid_us_phone("+2-212-555-0199"));
    assert!(!is_valid_us_phone("212-555-01ab"));

    // is_valid_us_zip
    assert!(!is_valid_us_zip("12345_6789"));

    // is_jwt wrong segment count
    assert!(!is_jwt("eyJhbGciOiJIUzI1NiJ9.onlytwoparts"));
    assert!(!is_jwt("eyJhbGciOiJIUzI1NiJ9.a.b.c"));

    // is_pem_material edge cases
    assert!(!is_pem_material("-----BEGIN UNTERMINATED"));
    assert!(!is_pem_material("-----BEGIN -----"));
    assert!(!is_pem_material(&format!(
        "-----BEGIN {}-----",
        "A".repeat(70)
    )));

    // contains_free_text_phi_token edge cases
    assert!(!contains_free_text_phi_token("", true));
    assert!(contains_free_text_phi_token("mrn: 12345678", true));
    assert!(contains_free_text_phi_token("patient: smith", true));
    assert!(contains_free_text_phi_token("member: 998877", true));
    assert!(contains_free_text_phi_token("ssn: 1234", true));
    assert!(!contains_free_text_phi_token(
        "I went to the lab today",
        true
    ));
    assert!(!contains_free_text_phi_token("... --- !!!", true));

    // is_valid_ssn & is_high_entropy_secret quick boundaries
    assert!(!is_valid_ssn("123-45-678", true));
    assert!(!is_high_entropy_secret(
        "has space in token 1234567890!",
        16,
        3.8
    ));

    // timestamp_year_and_is_midnight for Second, Millisecond, Nanosecond
    assert_eq!(
        timestamp_year_and_is_midnight(0, TimeUnit::Second),
        (1970, true)
    );
    assert_eq!(
        timestamp_year_and_is_midnight(1, TimeUnit::Second),
        (1970, false)
    );
    assert_eq!(
        timestamp_year_and_is_midnight(0, TimeUnit::Millisecond),
        (1970, true)
    );
    assert_eq!(
        timestamp_year_and_is_midnight(0, TimeUnit::Nanosecond),
        (1970, true)
    );
}
