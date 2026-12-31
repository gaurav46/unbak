//! Targeted batch throughput benchmark for `unbak-deid` covering:
//! - Multi-date-column batches (`dob`, `admit_date`, `discharge_date`) sharing an entity key
//! - Both integer (`Int64`) and string (`Utf8`) entity keys
//! - Partial redaction (`Redact`), HIPAA Safe Harbor ZIP3 generalization, fakes, and tokenization
//! - Sparse, zero-match, and full-match `ConditionalColumn` overrides
//! - Zero-match and partial-match (single & multi-predicate) `ExcludeWhen` row exclusions
//! - Ordered capture-group `RegexMask` (`replace_all` true/false and `NoMatchFallback::Redact`)
//! - Typed `Constant` replacement across primitive, decimal, string, and UUID columns
//!   (`preserve_nulls` enabled and disabled)
//!
//! Run with:
//! `cargo bench -p unbak-deid --bench deid_batch_throughput`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_array::builder::{ListBuilder, StringBuilder};
use arrow_array::{
    Date32Array, Decimal128Array, FixedSizeBinaryArray, Float64Array, Int64Array, RecordBatch,
    StringArray,
};
use arrow_schema::{DataType, Field, Schema};
use unbak_core::{ByteBudget, ColumnMeta, TableId, TableMeta, Transform};
use unbak_deid::{
    CategoricalProfiler, ContinuousProfiler, ContinuousProfilerConfig, DeidTransform,
    EntityLinkMap, GeoProfiler,
};
use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
use unbak_policy::{
    AlgebraicNullPolicy, ClassificationLabel, ColumnPolicy, ColumnRule, CsvIndexMaskRule,
    CustomCategoryValue, DivisionByZeroBehavior, EntityBinding, EntityType, EnvironmentTag,
    FakeKind, FiniteF64, GeneralizeMode, GeoRole, NoMatchFallback, NoiseMode,
    NullReferenceBehavior, ParseErrorFallback, PathMaskRule, PolicyCompiler, PolicySpec,
    PolicyState, RegexMaskRule, RowPredicate, RowRule, TablePolicy,
};
use unbak_types::{LogicalType, NativeType};

const KEY_TOKENIZE: &str = "bench-tok";
const KEY_FAKE: &str = "bench-fake";
const KEY_SHIFT: &str = "bench-shift";

const ROWS_PER_BATCH: usize = 4_096;
const LINKED_MEMBER_MAP_SIZE: usize = 65_536;
const SEMI_STRUCTURED_ROWS_PER_BATCH: usize = 1_024;
const WIDE_TABLE_ROWS_PER_BATCH: usize = 256;
const WIDE_TABLE_COLUMNS: usize = 200;
const WIDE_TABLE_CONDITIONAL_RULES: usize = 50;
const WARMUP_ITERS: usize = 3;
const BENCH_ITERS: usize = 25;

fn col_meta(ordinal: u32, name: &str, logical_type: LogicalType, nullable: bool) -> ColumnMeta {
    ColumnMeta {
        name: name.to_owned(),
        ordinal,
        native_type: NativeType::new(logical_type.to_string()),
        logical_type,
        nullable,
        is_primary_key: ordinal == 0,
    }
}

async fn build_key_provider() -> EnvelopeKeyProvider {
    let mut keks = BTreeMap::new();
    keks.insert("bench-kek".to_owned(), vec![0x5A_u8; 32]);
    let kek = Arc::new(FileKekProvider::from_map("bench-kek", keks).expect("kek map"));
    let store = EnvelopeKeyProvider::new(kek);
    store
        .wrap_and_store(KEY_TOKENIZE, "tokenize", &[0x11_u8; 32])
        .await
        .expect("tok key");
    store
        .wrap_and_store(KEY_FAKE, "fake", &[0x22_u8; 32])
        .await
        .expect("fake key");
    store
        .wrap_and_store(KEY_SHIFT, "date-shift", &[0x33_u8; 32])
        .await
        .expect("shift key");
    store
}

fn build_clinical_batch(rows: usize, string_keys: bool) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "clinical_bench");
    let key_logical = if string_keys {
        LogicalType::Utf8
    } else {
        LogicalType::Int64
    };
    let key_arrow = if string_keys {
        DataType::Utf8
    } else {
        DataType::Int64
    };

    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", key_logical, false),
            col_meta(1, "first_name", LogicalType::Utf8, false),
            col_meta(2, "last_name", LogicalType::Utf8, false),
            col_meta(3, "ssn", LogicalType::Utf8, false),
            col_meta(4, "zip_code", LogicalType::Utf8, false),
            col_meta(5, "dob", LogicalType::Date32, false),
            col_meta(6, "admit_date", LogicalType::Date32, false),
            col_meta(7, "discharge_date", LogicalType::Date32, false),
            col_meta(8, "program_flag", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", key_arrow, false),
        Field::new("first_name", DataType::Utf8, false),
        Field::new("last_name", DataType::Utf8, false),
        Field::new("ssn", DataType::Utf8, false),
        Field::new("zip_code", DataType::Utf8, false),
        Field::new("dob", DataType::Date32, false),
        Field::new("admit_date", DataType::Date32, false),
        Field::new("discharge_date", DataType::Date32, false),
        Field::new("program_flag", DataType::Utf8, false),
    ]));

    let key_col: arrow_array::ArrayRef = if string_keys {
        let vals: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
        Arc::new(StringArray::from(vals))
    } else {
        let vals: Vec<i64> = (0..rows)
            .map(|i| i64::try_from(100_000 + i).expect("i64"))
            .collect();
        Arc::new(Int64Array::from(vals))
    };

    let first_names: Vec<String> = (0..rows).map(|i| format!("SynthFirst{i:05}")).collect();
    let last_names: Vec<String> = (0..rows).map(|i| format!("SynthLast{i:05}")).collect();
    let ssns: Vec<String> = (0..rows)
        .map(|i| {
            format!(
                "{:03}-{:02}-{:04}",
                (i % 899) + 100,
                (i % 89) + 10,
                i % 10_000
            )
        })
        .collect();
    let zips: Vec<String> = (0..rows)
        .map(|i| {
            if i.is_multiple_of(20) {
                format!("036{:02}", i % 100) // low-pop ZIP3 -> "000"
            } else {
                format!("{:05}", 10_000 + (i % 89_000))
            }
        })
        .collect();
    let dobs: Vec<i32> = (0..rows)
        .map(|i| {
            if i.is_multiple_of(25) {
                -15_000 // > 89 years old relative to 2026-01-01
            } else {
                1_000 + i32::try_from(i % 15_000).expect("i32")
            }
        })
        .collect();
    let admits: Vec<i32> = (0..rows)
        .map(|i| 19_000 + i32::try_from(i % 1_000).expect("i32"))
        .collect();
    let discharges: Vec<i32> = admits.iter().map(|d| d + 4).collect();
    // 2% sparse match rate for "VIP", 0% for "NEVER", 100% for "ALL"
    let flags: Vec<&str> = (0..rows)
        .map(|i| if i.is_multiple_of(50) { "VIP" } else { "STD" })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            key_col,
            Arc::new(StringArray::from(first_names)),
            Arc::new(StringArray::from(last_names)),
            Arc::new(StringArray::from(ssns)),
            Arc::new(StringArray::from(zips)),
            Arc::new(Date32Array::from(dobs)),
            Arc::new(Date32Array::from(admits)),
            Arc::new(Date32Array::from(discharges)),
            Arc::new(StringArray::from(flags)),
        ],
    )
    .expect("clinical bench batch");

    (meta, batch)
}

async fn build_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    row_rules: Vec<RowRule>,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-clinical".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new(
                    "patient_id",
                    ColumnRule::Tokenize {
                        key_ref: KEY_TOKENIZE.to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Patient),
                ColumnPolicy::new(
                    "first_name",
                    ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "last_name",
                    ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::LastName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "ssn",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 4,
                    },
                ),
                ColumnPolicy::new(
                    "zip_code",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Zip3SafeHarbor,
                    },
                ),
                ColumnPolicy::new(
                    "dob",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: true,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new(
                    "admit_date",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new(
                    "discharge_date",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new("program_flag", ColumnRule::Keep),
            ],
            row_rules,
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let mut classifications = BTreeMap::new();
    classifications.insert("patient_id".to_owned(), ClassificationLabel::PhiDirect);
    classifications.insert("first_name".to_owned(), ClassificationLabel::PhiDirect);
    classifications.insert("last_name".to_owned(), ClassificationLabel::PhiDirect);
    classifications.insert("ssn".to_owned(), ClassificationLabel::PhiDirect);
    classifications.insert("zip_code".to_owned(), ClassificationLabel::PhiQuasi);
    classifications.insert("dob".to_owned(), ClassificationLabel::PhiQuasi);
    classifications.insert("admit_date".to_owned(), ClassificationLabel::PhiQuasi);
    classifications.insert("discharge_date".to_owned(), ClassificationLabel::PhiQuasi);
    classifications.insert("program_flag".to_owned(), ClassificationLabel::Public);

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build transform")
}

fn build_semi_structured_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "clinical_semi_structured_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Utf8, false),
            col_meta(1, "admit_date", LogicalType::Date32, false),
            col_meta(2, "payload_json", LogicalType::Utf8, false),
            col_meta(3, "payload_xml", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("admit_date", DataType::Date32, false),
        Field::new("payload_json", DataType::Utf8, false),
        Field::new("payload_xml", DataType::Utf8, false),
    ]));

    let patient_ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
    let admit_dates: Vec<i32> = (0..rows)
        .map(|i| 19_000 + i32::try_from(i % 1_000).expect("i32"))
        .collect();
    let json_docs: Vec<String> = (0..rows)
        .map(|i| {
            let dob_year = if i.is_multiple_of(25) { 1930 } else { 1950 + (i % 50) };
            let day = 1 + (i % 28);
            format!(
                r#"{{"patient":{{"mrn":"MRN-{i:08}","account":"ACC-{i:08}","full_name":"Synth Person {i}","dob":"{dob_year:04}-03-{day:02}","admit_date":"2024-06-{day:02}","discharge_date":"2024-06-{day:02}T14:30:00Z"}},"diagnosis_code":"J06.9"}}"#
            )
        })
        .collect();
    let xml_docs: Vec<String> = (0..rows)
        .map(|i| {
            let dob_year = if i.is_multiple_of(25) { 1930 } else { 1950 + (i % 50) };
            let day = 1 + (i % 28);
            format!(
                r#"<?xml version="1.0"?><encounter><patient mrn="MRN-{i:08}" account="ACC-{i:08}"><full_name>Synth Person {i}</full_name><dob>{dob_year:04}-03-{day:02}</dob><admit_date>2024-06-{day:02}</admit_date><discharge_date>2024-06-{day:02}T14:30:00Z</discharge_date></patient><diagnosis_code>J06.9</diagnosis_code></encounter>"#
            )
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(patient_ids)),
            Arc::new(Date32Array::from(admit_dates)),
            Arc::new(StringArray::from(json_docs)),
            Arc::new(StringArray::from(xml_docs)),
        ],
    )
    .expect("semi-structured bench batch");

    (meta, batch)
}

async fn build_semi_structured_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    include_json: bool,
    include_xml: bool,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let json_rule = if include_json {
        ColumnRule::JsonMask {
            path_rules: vec![
                PathMaskRule {
                    path: "$.patient.mrn".to_owned(),
                    rule: Box::new(ColumnRule::Tokenize {
                        key_ref: KEY_TOKENIZE.to_owned(),
                        format_preserving: true,
                    }),
                },
                PathMaskRule {
                    path: "$.patient.account".to_owned(),
                    rule: Box::new(ColumnRule::Tokenize {
                        key_ref: KEY_TOKENIZE.to_owned(),
                        format_preserving: false,
                    }),
                },
                PathMaskRule {
                    path: "$.patient.full_name".to_owned(),
                    rule: Box::new(ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::FullName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    }),
                },
                PathMaskRule {
                    path: "$.patient.dob".to_owned(),
                    rule: Box::new(ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: true,
                        consistent_with: None,
                    }),
                },
                PathMaskRule {
                    path: "$.patient.admit_date".to_owned(),
                    rule: Box::new(ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
                        consistent_with: None,
                    }),
                },
                PathMaskRule {
                    path: "$.patient.discharge_date".to_owned(),
                    rule: Box::new(ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
                        consistent_with: None,
                    }),
                },
            ],
            on_parse_error: ParseErrorFallback::FailRun,
        }
    } else {
        ColumnRule::Drop
    };

    let xml_rule = if include_xml {
        ColumnRule::XmlMask {
            path_rules: vec![
                PathMaskRule {
                    path: "//patient/@mrn".to_owned(),
                    rule: Box::new(ColumnRule::Tokenize {
                        key_ref: KEY_TOKENIZE.to_owned(),
                        format_preserving: true,
                    }),
                },
                PathMaskRule {
                    path: "//patient/@account".to_owned(),
                    rule: Box::new(ColumnRule::Tokenize {
                        key_ref: KEY_TOKENIZE.to_owned(),
                        format_preserving: false,
                    }),
                },
                PathMaskRule {
                    path: "//patient/full_name".to_owned(),
                    rule: Box::new(ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::FullName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    }),
                },
                PathMaskRule {
                    path: "//patient/dob".to_owned(),
                    rule: Box::new(ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: true,
                        consistent_with: None,
                    }),
                },
                PathMaskRule {
                    path: "//patient/admit_date".to_owned(),
                    rule: Box::new(ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
                        consistent_with: None,
                    }),
                },
                PathMaskRule {
                    path: "//patient/discharge_date".to_owned(),
                    rule: Box::new(ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
                        consistent_with: None,
                    }),
                },
            ],
            on_parse_error: ParseErrorFallback::FailRun,
        }
    } else {
        ColumnRule::Drop
    };

    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-semi-structured".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Drop),
                ColumnPolicy::new(
                    "admit_date",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new("payload_json", json_rule),
                ColumnPolicy::new("payload_xml", xml_rule),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
        ("admit_date".to_owned(), ClassificationLabel::PhiQuasi),
        ("payload_json".to_owned(), ClassificationLabel::PhiDirect),
        ("payload_xml".to_owned(), ClassificationLabel::PhiDirect),
    ]);

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build semi-structured transform")
}

fn build_leaf_rules_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "leaf_rules_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Utf8, false),
            col_meta(1, "payload_json", LogicalType::Utf8, false),
            col_meta(2, "payload_xml", LogicalType::Utf8, false),
            col_meta(3, "composite_ref", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("payload_json", DataType::Utf8, false),
        Field::new("payload_xml", DataType::Utf8, false),
        Field::new("composite_ref", DataType::Utf8, false),
    ]));

    let patient_ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
    let json_docs: Vec<String> = (0..rows)
        .map(|i| {
            let zip = if i.is_multiple_of(20) {
                format!("036{:02}", i % 100)
            } else {
                format!("{:05}", 10_000 + (i % 89_000))
            };
            let year = 1950 + (i % 50);
            let day = 1 + (i % 28);
            let score = 20 + (i % 80);
            let active = if i.is_multiple_of(2) { "YES" } else { "NO" };
            format!(
                r#"{{"patient":{{"ssn":"900-{:02}-{:04}","zip":"{zip}","birth_date":"{year:04}-05-{day:02}","score":"{score}","active":"{active}","code":"REF-{i:06}-AB"}}}}"#,
                10 + (i % 89),
                i % 10_000
            )
        })
        .collect();
    let xml_docs: Vec<String> = (0..rows)
        .map(|i| {
            let zip = if i.is_multiple_of(20) {
                format!("036{:02}", i % 100)
            } else {
                format!("{:05}", 10_000 + (i % 89_000))
            };
            let year = 1950 + (i % 50);
            let day = 1 + (i % 28);
            let score = 20 + (i % 80);
            let active = if i.is_multiple_of(2) { "YES" } else { "NO" };
            format!(
                r#"<?xml version="1.0"?><record><patient ssn="900-{:02}-{:04}" zip="{zip}"><birth_date>{year:04}-05-{day:02}</birth_date><score>{score}</score><active>{active}</active><code>REF-{i:06}-AB</code></patient></record>"#,
                10 + (i % 89),
                i % 10_000
            )
        })
        .collect();
    let regex_refs: Vec<String> = (0..rows)
        .map(|i| {
            let zip = if i.is_multiple_of(20) {
                format!("036{:02}", i % 100)
            } else {
                format!("{:05}", 10_000 + (i % 89_000))
            };
            let active = if i.is_multiple_of(2) { "YES" } else { "NO" };
            format!(
                "SSN=900-{:02}-{:04};ZIP={zip};ACTIVE={active};CODE=REF-{i:06}-AB",
                10 + (i % 89),
                i % 10_000
            )
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(patient_ids)),
            Arc::new(StringArray::from(json_docs)),
            Arc::new(StringArray::from(xml_docs)),
            Arc::new(StringArray::from(regex_refs)),
        ],
    )
    .expect("leaf rules bench batch");

    (meta, batch)
}

async fn build_leaf_rules_transform(meta: &TableMeta, keys: &EnvelopeKeyProvider) -> DeidTransform {
    let table_id = meta.id.clone();
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-leaf-rules".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Drop),
                ColumnPolicy::new(
                    "payload_json",
                    ColumnRule::JsonMask {
                        path_rules: vec![
                            PathMaskRule {
                                path: "$.patient.ssn".to_owned(),
                                rule: Box::new(ColumnRule::Redact {
                                    mask_char: '*',
                                    keep_last: 4,
                                }),
                            },
                            PathMaskRule {
                                path: "$.patient.zip".to_owned(),
                                rule: Box::new(ColumnRule::Generalize {
                                    mode: GeneralizeMode::Zip3SafeHarbor,
                                }),
                            },
                            PathMaskRule {
                                path: "$.patient.birth_date".to_owned(),
                                rule: Box::new(ColumnRule::Generalize {
                                    mode: GeneralizeMode::YearOnly,
                                }),
                            },
                            PathMaskRule {
                                path: "$.patient.score".to_owned(),
                                rule: Box::new(ColumnRule::Generalize {
                                    mode: GeneralizeMode::Bucket(10),
                                }),
                            },
                            PathMaskRule {
                                path: "$.patient.active".to_owned(),
                                rule: Box::new(ColumnRule::Cast(LogicalType::Boolean)),
                            },
                            PathMaskRule {
                                path: "$.patient.code".to_owned(),
                                rule: Box::new(ColumnRule::CharacterScramble {
                                    preserve_case: true,
                                    consistent: true,
                                    key_ref: Some(KEY_TOKENIZE.to_owned()),
                                    consistent_with: None,
                                }),
                            },
                        ],
                        on_parse_error: ParseErrorFallback::FailRun,
                    },
                ),
                ColumnPolicy::new(
                    "payload_xml",
                    ColumnRule::XmlMask {
                        path_rules: vec![
                            PathMaskRule {
                                path: "//patient/@ssn".to_owned(),
                                rule: Box::new(ColumnRule::Redact {
                                    mask_char: '*',
                                    keep_last: 4,
                                }),
                            },
                            PathMaskRule {
                                path: "//patient/@zip".to_owned(),
                                rule: Box::new(ColumnRule::Generalize {
                                    mode: GeneralizeMode::Zip3SafeHarbor,
                                }),
                            },
                            PathMaskRule {
                                path: "//patient/birth_date".to_owned(),
                                rule: Box::new(ColumnRule::Generalize {
                                    mode: GeneralizeMode::YearOnly,
                                }),
                            },
                            PathMaskRule {
                                path: "//patient/score".to_owned(),
                                rule: Box::new(ColumnRule::Generalize {
                                    mode: GeneralizeMode::Bucket(10),
                                }),
                            },
                            PathMaskRule {
                                path: "//patient/active".to_owned(),
                                rule: Box::new(ColumnRule::Cast(LogicalType::Boolean)),
                            },
                            PathMaskRule {
                                path: "//patient/code".to_owned(),
                                rule: Box::new(ColumnRule::CharacterScramble {
                                    preserve_case: true,
                                    consistent: true,
                                    key_ref: Some(KEY_TOKENIZE.to_owned()),
                                    consistent_with: None,
                                }),
                            },
                        ],
                        on_parse_error: ParseErrorFallback::FailRun,
                    },
                ),
                ColumnPolicy::new(
                    "composite_ref",
                    ColumnRule::RegexMask {
                        regex_rules: vec![RegexMaskRule {
                            pattern:
                                r"SSN=([0-9-]+);ZIP=([0-9]{5});ACTIVE=(YES|NO);CODE=([A-Z0-9-]+)"
                                    .to_owned(),
                            group_rules: vec![
                                ColumnRule::Redact {
                                    mask_char: '*',
                                    keep_last: 4,
                                },
                                ColumnRule::Generalize {
                                    mode: GeneralizeMode::Zip3SafeHarbor,
                                },
                                ColumnRule::Cast(LogicalType::Boolean),
                                ColumnRule::CharacterScramble {
                                    preserve_case: true,
                                    consistent: true,
                                    key_ref: Some(KEY_TOKENIZE.to_owned()),
                                    consistent_with: None,
                                },
                            ],
                        }],
                        replace_all: false,
                        on_no_match: NoMatchFallback::FailRun,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
        ("payload_json".to_owned(), ClassificationLabel::Public),
        ("payload_xml".to_owned(), ClassificationLabel::Public),
        ("composite_ref".to_owned(), ClassificationLabel::Public),
    ]);

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build leaf rules transform")
}

fn build_json_wildcard_array_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "json_wildcard_array_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Utf8, false),
            col_meta(1, "payload_json", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("payload_json", DataType::Utf8, false),
    ]));

    let patient_ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
    let json_docs: Vec<String> = (0..rows)
        .map(|i| {
            format!(
                r#"{{"tags":["TAG-{i:06}-0","TAG-{i:06}-1","TAG-{i:06}-2","TAG-{i:06}-3","TAG-{i:06}-4","TAG-{i:06}-5","TAG-{i:06}-6","TAG-{i:06}-7"],"records":[["REC-{i:06}-A","REC-{i:06}-B","REC-{i:06}-C"],["REC-{i:06}-D","REC-{i:06}-E","REC-{i:06}-F"],{{"notes":["NOTE-{i:06}-1","NOTE-{i:06}-2","NOTE-{i:06}-3","NOTE-{i:06}-4"]}}]}}"#
            )
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(patient_ids)),
            Arc::new(StringArray::from(json_docs)),
        ],
    )
    .expect("json wildcard array bench batch");

    (meta, batch)
}

async fn build_json_wildcard_array_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let policy = PolicySpec {
        subsetting: None,
        virtual_foreign_keys: Vec::new(),
        id: "pol-bench-json-wildcard-arrays".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Drop),
                ColumnPolicy::new(
                    "payload_json",
                    ColumnRule::JsonMask {
                        path_rules: vec![
                            PathMaskRule {
                                path: "$.tags[*]".to_owned(),
                                rule: Box::new(ColumnRule::Redact {
                                    mask_char: '*',
                                    keep_last: 4,
                                }),
                            },
                            PathMaskRule {
                                path: "$.records..*".to_owned(),
                                rule: Box::new(ColumnRule::Redact {
                                    mask_char: '*',
                                    keep_last: 4,
                                }),
                            },
                        ],
                        on_parse_error: ParseErrorFallback::FailRun,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            incremental: None,
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
        ("payload_json".to_owned(), ClassificationLabel::PhiDirect),
    ]);

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build json wildcard array transform")
}

fn build_linked_fake_batch(rows: usize, include_json: bool) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "linked_fake_bench");
    let mut meta_cols = vec![
        col_meta(0, "patient_id", LogicalType::Utf8, false),
        col_meta(1, "first_name", LogicalType::Utf8, false),
        col_meta(2, "last_name", LogicalType::Utf8, false),
        col_meta(3, "full_name", LogicalType::Utf8, false),
        col_meta(4, "email", LogicalType::Utf8, false),
    ];
    let mut fields = vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("first_name", DataType::Utf8, false),
        Field::new("last_name", DataType::Utf8, false),
        Field::new("full_name", DataType::Utf8, false),
        Field::new("email", DataType::Utf8, false),
    ];

    let patient_ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
    let first_names: Vec<String> = (0..rows).map(|i| format!("SynthFirst{i:05}")).collect();
    let last_names: Vec<String> = (0..rows).map(|i| format!("SynthLast{i:05}")).collect();
    let full_names: Vec<String> = (0..rows)
        .map(|i| format!("SynthFirst{i:05} SynthLast{i:05}"))
        .collect();
    let emails: Vec<String> = (0..rows)
        .map(|i| format!("synth.person.{i:05}@example.com"))
        .collect();

    let mut arrays: Vec<arrow_array::ArrayRef> = vec![
        Arc::new(StringArray::from(patient_ids)),
        Arc::new(StringArray::from(first_names)),
        Arc::new(StringArray::from(last_names)),
        Arc::new(StringArray::from(full_names)),
        Arc::new(StringArray::from(emails)),
    ];

    if include_json {
        meta_cols.push(col_meta(5, "payload_json", LogicalType::Utf8, false));
        fields.push(Field::new("payload_json", DataType::Utf8, false));
        let json_docs: Vec<String> = (0..rows)
            .map(|i| {
                format!(
                    r#"{{"patient":{{"first_name":"SynthFirst{i:05}","last_name":"SynthLast{i:05}","email":"synth.person.{i:05}@example.com"}}}}"#
                )
            })
            .collect();
        arrays.push(Arc::new(StringArray::from(json_docs)));
    }

    let meta = TableMeta {
        id: table_id,
        columns: meta_cols,
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays)
        .expect("linked fake bench batch");
    (meta, batch)
}

async fn build_linked_fake_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    include_json: bool,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let group = Some("patient_identity".to_owned());
    let mut columns = vec![
        ColumnPolicy::new("patient_id", ColumnRule::Drop),
        ColumnPolicy::new(
            "first_name",
            ColumnRule::Fake {
                key_ref: KEY_FAKE.to_owned(),
                kind: FakeKind::FirstName,
                link_group: group.clone(),
                consistent_with: None,
                email_domain: None,
            },
        ),
        ColumnPolicy::new(
            "last_name",
            ColumnRule::Fake {
                key_ref: KEY_FAKE.to_owned(),
                kind: FakeKind::LastName,
                link_group: group.clone(),
                consistent_with: None,
                email_domain: None,
            },
        ),
        ColumnPolicy::new(
            "full_name",
            ColumnRule::Fake {
                key_ref: KEY_FAKE.to_owned(),
                kind: FakeKind::FullName,
                link_group: group.clone(),
                consistent_with: None,
                email_domain: None,
            },
        ),
        ColumnPolicy::new(
            "email",
            ColumnRule::Fake {
                key_ref: KEY_FAKE.to_owned(),
                kind: FakeKind::Email,
                link_group: group.clone(),
                consistent_with: None,
                email_domain: None,
            },
        ),
    ];
    let mut classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
        ("first_name".to_owned(), ClassificationLabel::PhiDirect),
        ("last_name".to_owned(), ClassificationLabel::PhiDirect),
        ("full_name".to_owned(), ClassificationLabel::PhiDirect),
        ("email".to_owned(), ClassificationLabel::PhiDirect),
    ]);

    if include_json {
        columns.push(ColumnPolicy::new(
            "payload_json",
            ColumnRule::JsonMask {
                path_rules: vec![
                    PathMaskRule {
                        path: "$.patient.first_name".to_owned(),
                        rule: Box::new(ColumnRule::Fake {
                            key_ref: KEY_FAKE.to_owned(),
                            kind: FakeKind::FirstName,
                            link_group: group.clone(),
                            consistent_with: None,
                            email_domain: None,
                        }),
                    },
                    PathMaskRule {
                        path: "$.patient.last_name".to_owned(),
                        rule: Box::new(ColumnRule::Fake {
                            key_ref: KEY_FAKE.to_owned(),
                            kind: FakeKind::LastName,
                            link_group: group.clone(),
                            consistent_with: None,
                            email_domain: None,
                        }),
                    },
                    PathMaskRule {
                        path: "$.patient.email".to_owned(),
                        rule: Box::new(ColumnRule::Fake {
                            key_ref: KEY_FAKE.to_owned(),
                            kind: FakeKind::Email,
                            link_group: group,
                            consistent_with: None,
                            email_domain: None,
                        }),
                    },
                ],
                on_parse_error: ParseErrorFallback::FailRun,
            },
        ));
        classifications.insert("payload_json".to_owned(), ClassificationLabel::PhiDirect);
    }

    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-linked-fake".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns,
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build linked fake transform")
}

fn build_wide_table_batch(rows: usize, num_columns: usize) -> (TableMeta, RecordBatch) {
    assert!(
        num_columns >= 3,
        "wide table benchmark requires at least 3 columns"
    );
    let table_id = TableId::new("dbo", "wide_rule_heavy_bench");
    let mut meta_cols = Vec::with_capacity(num_columns);
    let mut fields = Vec::with_capacity(num_columns);
    let mut arrays: Vec<arrow_array::ArrayRef> = Vec::with_capacity(num_columns);

    meta_cols.push(col_meta(0, "patient_id", LogicalType::Int64, false));
    fields.push(Field::new("patient_id", DataType::Int64, false));
    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(100_000 + i).expect("i64"))
        .collect();
    arrays.push(Arc::new(Int64Array::from(ids)));

    meta_cols.push(col_meta(1, "program_flag", LogicalType::Utf8, false));
    fields.push(Field::new("program_flag", DataType::Utf8, false));
    let flags: Vec<&str> = (0..rows)
        .map(|i| if i.is_multiple_of(50) { "VIP" } else { "STD" })
        .collect();
    arrays.push(Arc::new(StringArray::from(flags)));

    let base_strings: Vec<String> = (0..rows).map(|i| format!("VAL-{i:06}")).collect();
    let shared_str_array: arrow_array::ArrayRef = Arc::new(StringArray::from(base_strings));
    for idx in 2..num_columns {
        let name = format!("attr_{idx:03}");
        meta_cols.push(col_meta(
            u32::try_from(idx).expect("u32"),
            &name,
            LogicalType::Utf8,
            false,
        ));
        fields.push(Field::new(name, DataType::Utf8, false));
        arrays.push(Arc::clone(&shared_str_array));
    }

    let meta = TableMeta {
        id: table_id,
        columns: meta_cols,
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays)
        .expect("wide table bench batch");
    (meta, batch)
}

async fn build_wide_table_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    num_conditional_rules: usize,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let mut columns = Vec::with_capacity(meta.columns.len());
    let mut classifications = BTreeMap::new();

    for col in &meta.columns {
        columns.push(ColumnPolicy::new(&col.name, ColumnRule::Keep));
        classifications.insert(col.name.clone(), ClassificationLabel::Public);
    }

    let mut row_rules = Vec::with_capacity(num_conditional_rules);
    let attr_count = meta.columns.len().saturating_sub(2);
    for rule_idx in 0..num_conditional_rules {
        let target_col_idx = 2 + (rule_idx % attr_count);
        let target_col = &meta.columns[target_col_idx].name;
        let predicate = if rule_idx.is_multiple_of(3) {
            "program_flag = 'VIP'"
        } else {
            "program_flag = 'NEVER_MATCHES'"
        };
        row_rules.push(RowRule::ConditionalColumn {
            when: RowPredicate::parse(predicate).expect("wide rule predicate"),
            column: target_col.clone(),
            rule: ColumnRule::Redact {
                mask_char: '*',
                keep_last: 2,
            },
        });
    }

    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-wide-table".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns,
            row_rules,
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build wide table transform")
}

fn build_regex_mask_batch(rows: usize, matched: bool) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "regex_mask_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Int64, false),
            col_meta(1, "order_note", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, false),
        Field::new("order_note", DataType::Utf8, false),
    ]));

    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(100_000 + i).expect("i64"))
        .collect();
    let notes: Vec<String> = if matched {
        (0..rows)
            .map(|i| {
                format!(
                    "Order ID:{:06} ref ACC-{:06} alt ID:{:06} tail ID:{:06}",
                    100_000 + (i % 900_000),
                    200_000 + (i % 800_000),
                    300_000 + (i % 700_000),
                    400_000 + (i % 600_000),
                )
            })
            .collect()
    } else {
        (0..rows)
            .map(|i| {
                format!(
                    "Unmatched clinical note {:06} with code REF-{:06} status OK",
                    100_000 + (i % 900_000),
                    200_000 + (i % 800_000),
                )
            })
            .collect()
    };

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(notes)),
        ],
    )
    .expect("regex_mask bench batch");

    (meta, batch)
}

async fn build_regex_mask_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    replace_all: bool,
    on_no_match: NoMatchFallback,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-regex-mask".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id,
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "order_note",
                    ColumnRule::RegexMask {
                        regex_rules: vec![
                            RegexMaskRule {
                                pattern: r"ID:([0-9]{6})".to_owned(),
                                group_rules: vec![ColumnRule::Redact {
                                    mask_char: '#',
                                    keep_last: 2,
                                }],
                            },
                            RegexMaskRule {
                                pattern: r"ALT-([A-Z]{4})".to_owned(),
                                group_rules: vec![ColumnRule::Redact {
                                    mask_char: 'X',
                                    keep_last: 0,
                                }],
                            },
                        ],
                        replace_all,
                        on_no_match,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Public),
        ("order_note".to_owned(), ClassificationLabel::PhiDirect),
    ]);

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build regex_mask transform")
}

fn build_regex_mask_multi_rule_low_match_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "regex_mask_multi_rule_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Int64, false),
            col_meta(1, "clinical_note", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, false),
        Field::new("clinical_note", DataType::Utf8, false),
    ]));

    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(100_000 + i).expect("i64"))
        .collect();
    // ~5% match rate hitting the 8th rule; ~95% non-matching free text.
    let notes: Vec<String> = (0..rows)
        .map(|i| match i % 20 {
            0 => format!(
                "Follow-up visit summary for encounter {:06}; callback number (555) {:03}-{:04} confirmed.",
                100_000 + i,
                200 + (i % 700),
                1000 + (i % 9000),
            ),
            _ => format!(
                "Routine clinical progress note {:06}: vitals stable, medication list reviewed, follow up in thirty days.",
                100_000 + i,
            ),
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(notes)),
        ],
    )
    .expect("regex_mask multi-rule bench batch");

    (meta, batch)
}

async fn build_regex_mask_multi_rule_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let redact_rule = || {
        vec![ColumnRule::Redact {
            mask_char: '*',
            keep_last: 2,
        }]
    };
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-regex-mask-multi-rule".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id,
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "clinical_note",
                    ColumnRule::RegexMask {
                        regex_rules: vec![
                            RegexMaskRule {
                                pattern: r"([0-9]{3}-[0-9]{2}-[0-9]{4})".to_owned(),
                                group_rules: redact_rule(),
                            },
                            RegexMaskRule {
                                pattern: r"([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})"
                                    .to_owned(),
                                group_rules: redact_rule(),
                            },
                            RegexMaskRule {
                                pattern: r"([0-9]{4}-[0-9]{2}-[0-9]{2})".to_owned(),
                                group_rules: redact_rule(),
                            },
                            RegexMaskRule {
                                pattern: r"([0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{4})".to_owned(),
                                group_rules: redact_rule(),
                            },
                            RegexMaskRule {
                                pattern: r"([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})"
                                    .to_owned(),
                                group_rules: redact_rule(),
                            },
                            RegexMaskRule {
                                pattern: r"([0-9]{5}-[0-9]{4})".to_owned(),
                                group_rules: redact_rule(),
                            },
                            RegexMaskRule {
                                pattern: r"([A-Z]{2}[0-9]{6})".to_owned(),
                                group_rules: redact_rule(),
                            },
                            RegexMaskRule {
                                pattern: r"(\([0-9]{3}\) [0-9]{3}-[0-9]{4})".to_owned(),
                                group_rules: redact_rule(),
                            },
                        ],
                        replace_all: true,
                        on_no_match: NoMatchFallback::Null,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Public),
        ("clinical_note".to_owned(), ClassificationLabel::PhiDirect),
    ]);

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build regex_mask multi-rule transform")
}

fn build_multi_override_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "multi_override_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Int64, false),
            col_meta(1, "bucket", LogicalType::Int64, false),
            col_meta(2, "ssn", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, false),
        Field::new("bucket", DataType::Int64, false),
        Field::new("ssn", DataType::Utf8, false),
    ]));

    let patient_ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(100_000 + i).expect("i64"))
        .collect();
    // 20 buckets (0..20): each `bucket = k` matches 5% of rows (disjoint sparse),
    // and each `bucket >= k` for k in 1..=8 matches 60%-95% of rows (overlapping dense).
    let buckets: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(i % 20).expect("i64"))
        .collect();
    let ssns: Vec<String> = (0..rows)
        .map(|i| {
            format!(
                "{:03}-{:02}-{:04}",
                (i % 899) + 100,
                (i % 89) + 10,
                i % 10_000
            )
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(patient_ids)),
            Arc::new(Int64Array::from(buckets)),
            Arc::new(StringArray::from(ssns)),
        ],
    )
    .expect("multi_override bench batch");

    (meta, batch)
}

async fn build_multi_override_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    override_count: usize,
    dense_overlapping: bool,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let mask_chars = ['*', '#', 'X', '9', '@', '%', '&', '?'];
    let mut row_rules = Vec::with_capacity(override_count);
    for idx in 0..override_count {
        let pred_expr = if dense_overlapping {
            // bucket >= (idx + 1) matches 95%, 90%, ..., 60% of rows (dense & overlapping).
            format!("bucket >= {}", idx + 1)
        } else {
            // bucket = idx matches 5% of rows each (disjoint & sparse).
            format!("bucket = {idx}")
        };
        let mask_char = mask_chars[idx % mask_chars.len()];
        let keep_last = (idx % 4) + 1;
        row_rules.push(RowRule::ConditionalColumn {
            when: RowPredicate::parse(&pred_expr).expect("multi_override pred"),
            column: "ssn".to_owned(),
            rule: ColumnRule::Redact {
                mask_char,
                keep_last,
            },
        });
    }

    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: format!(
            "pol-bench-multi-override-{}-{override_count}",
            if dense_overlapping { "dense" } else { "sparse" }
        ),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id,
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new("bucket", ColumnRule::Keep),
                ColumnPolicy::new(
                    "ssn",
                    ColumnRule::Redact {
                        mask_char: '0',
                        keep_last: 4,
                    },
                ),
            ],
            row_rules,
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Public),
        ("bucket".to_owned(), ClassificationLabel::Public),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
    ]);

    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build multi_override transform")
}

fn build_nested_50node_json_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "json_multi_rule_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Utf8, false),
            col_meta(1, "payload_json", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("payload_json", DataType::Utf8, false),
    ]));
    let ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
    let docs: Vec<String> = (0..rows)
        .map(|i| {
            let ssn = format!("900-{:02}-{:04}", 10 + (i % 89), i % 10_000);
            let mrn = format!("{:08}", 10_000_000 + i);
            let zip = format!("{:05}", 10_000 + (i % 89_000));
            let phone = format!("555-{:03}-{:04}", 200 + (i % 700), i % 10_000);
            format!(
                r#"{{"encounter":{{"id":"ENC-{i:06}","facility":"F-01","dept":"CARD","status":"FINAL","patient":{{"mrn":"{mrn}","ssn":"{ssn}","first_name":"SynthFirst{i}","last_name":"SynthLast{i}","dob":"1984-03-19","email":"p{i}@example.test","phone":"{phone}","address":{{"line1":"{i} Oak St","city":"Metropolis","state":"NY","zip":"{zip}"}},"contacts":[{{"kind":"home","phone":"{phone}","email":"c1-{i}@example.test","name":"ContactA{i}"}},{{"kind":"work","phone":"{phone}","email":"c2-{i}@example.test","name":"ContactB{i}"}}]}},"provider":{{"npi":"1234567890","name":"Dr Synth{i}","phone":"{phone}","email":"dr{i}@example.test","clinic":"North","tax_id":"99-{i:07}"}},"claims":[{{"claim_id":"CLM-{i:06}-1","member_id":"MEM-{i:06}","ssn":"{ssn}","amount":"125.00","code":"J06.9","note":"routine"}},{{"claim_id":"CLM-{i:06}-2","member_id":"MEM-{i:06}","ssn":"{ssn}","amount":"250.00","code":"I10","note":"followup"}}],"meta":{{"source":"ehr","version":"2","region":"east","batch":"b1","tag":"t1","audit_id":"AUD-{i:06}"}}}}}}"#
            )
        })
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(ids)),
            Arc::new(StringArray::from(docs)),
        ],
    )
    .expect("json multi-rule batch");
    (meta, batch)
}

fn build_nested_50node_xml_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "xml_multi_rule_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Utf8, false),
            col_meta(1, "payload_xml", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("payload_xml", DataType::Utf8, false),
    ]));
    let ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
    let docs: Vec<String> = (0..rows)
        .map(|i| {
            let ssn = format!("900-{:02}-{:04}", 10 + (i % 89), i % 10_000);
            let mrn = format!("{:08}", 10_000_000 + i);
            let zip = format!("{:05}", 10_000 + (i % 89_000));
            let phone = format!("555-{:03}-{:04}", 200 + (i % 700), i % 10_000);
            format!(
                r#"<?xml version="1.0"?><encounter id="ENC-{i:06}" facility="F-01" dept="CARD" status="FINAL"><patient mrn="{mrn}" ssn="{ssn}"><first_name>SynthFirst{i}</first_name><last_name>SynthLast{i}</last_name><dob>1984-03-19</dob><email>p{i}@example.test</email><phone>{phone}</phone><address><line1>{i} Oak St</line1><city>Metropolis</city><state>NY</state><zip>{zip}</zip></address><contacts><contact kind="home"><phone>{phone}</phone><email>c1-{i}@example.test</email><name>ContactA{i}</name></contact><contact kind="work"><phone>{phone}</phone><email>c2-{i}@example.test</email><name>ContactB{i}</name></contact></contacts></patient><provider npi="1234567890"><name>Dr Synth{i}</name><phone>{phone}</phone><email>dr{i}@example.test</email><clinic>North</clinic><tax_id>99-{i:07}</tax_id></provider><claims><claim id="CLM-{i:06}-1"><member_id>MEM-{i:06}</member_id><ssn>{ssn}</ssn><amount>125.00</amount><code>J06.9</code><note>routine</note></claim><claim id="CLM-{i:06}-2"><member_id>MEM-{i:06}</member_id><ssn>{ssn}</ssn><amount>250.00</amount><code>I10</code><note>followup</note></claim></claims><meta><source>ehr</source><version>2</version><region>east</region><batch>b1</batch><tag>t1</tag><audit_id>AUD-{i:06}</audit_id></meta></encounter>"#
            )
        })
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(ids)),
            Arc::new(StringArray::from(docs)),
        ],
    )
    .expect("xml multi-rule batch");
    (meta, batch)
}

fn build_mixed_json_rules(rule_count: usize) -> Vec<PathMaskRule> {
    let base_paths = [
        "$.encounter.patient.ssn",
        "$..ssn",
        "$..phone",
        "$.encounter.claims[*].member_id",
        "$.encounter.patient.contacts[*].email",
        "$.encounter.patient.mrn",
        "$..tax_id",
        "$.encounter.patient.address.zip",
    ];
    let mut rules = Vec::with_capacity(rule_count);
    for idx in 0..rule_count {
        let path = if idx < base_paths.len() {
            base_paths[idx].to_owned()
        } else {
            match idx % 3 {
                0 => format!("$..ext_secret_{idx}"),
                1 => format!("$.encounter.claims[*].ext_field_{idx}"),
                _ => format!("$.encounter.patient.ext_direct_{idx}"),
            }
        };
        rules.push(PathMaskRule {
            path,
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 4,
            }),
        });
    }
    rules
}

fn build_mixed_xml_rules(rule_count: usize) -> Vec<PathMaskRule> {
    let base_paths = [
        "/encounter/patient/@ssn",
        "//ssn",
        "//phone",
        "/encounter/claims/*/member_id",
        "//contact/email",
        "/encounter/patient/@mrn",
        "//tax_id",
        "/encounter/patient/address/zip",
    ];
    let mut rules = Vec::with_capacity(rule_count);
    for idx in 0..rule_count {
        let path = if idx < base_paths.len() {
            base_paths[idx].to_owned()
        } else {
            match idx % 3 {
                0 => format!("//ext_secret_{idx}"),
                1 => format!("/encounter/claims/*/ext_field_{idx}"),
                _ => format!("/encounter/patient/ext_direct_{idx}"),
            }
        };
        rules.push(PathMaskRule {
            path,
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 4,
            }),
        });
    }
    rules
}

async fn build_multi_rule_semi_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    is_json: bool,
    rule_count: usize,
) -> DeidTransform {
    let col_name = if is_json {
        "payload_json"
    } else {
        "payload_xml"
    };
    let rule = if is_json {
        ColumnRule::JsonMask {
            path_rules: build_mixed_json_rules(rule_count),
            on_parse_error: ParseErrorFallback::FailRun,
        }
    } else {
        ColumnRule::XmlMask {
            path_rules: build_mixed_xml_rules(rule_count),
            on_parse_error: ParseErrorFallback::FailRun,
        }
    };
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: format!("pol-bench-multi-{col_name}-{rule_count}"),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new(col_name, rule),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Public),
        (col_name.to_owned(), ClassificationLabel::PhiDirect),
    ]);
    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build multi-rule semi transform")
}

fn build_sparse_50node_json_batch(
    rows: usize,
    match_every: Option<usize>,
) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "json_sparse_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Utf8, false),
            col_meta(1, "payload_json", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("payload_json", DataType::Utf8, false),
    ]));
    let ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
    let docs: Vec<String> = (0..rows)
        .map(|i| {
            let mrn = format!("{:08}", 10_000_000 + i);
            let zip = format!("{:05}", 10_000 + (i % 89_000));
            let phone = format!("555-{:03}-{:04}", 200 + (i % 700), i % 10_000);
            let sensitive_fragment = if match_every.is_some_and(|n| i.is_multiple_of(n)) {
                let ssn = format!("900-{:02}-{:04}", 10 + (i % 89), i % 10_000);
                format!(r#","sensitive_ssn":"{ssn}""#)
            } else {
                String::new()
            };
            format!(
                r#"{{"encounter":{{"id":"ENC-{i:06}","facility":"F-01","dept":"CARD","status":"FINAL","patient":{{"mrn":"{mrn}","first_name":"SynthFirst{i}","last_name":"SynthLast{i}","dob":"1984-03-19","email":"p{i}@example.test","phone":"{phone}"{sensitive_fragment},"address":{{"line1":"{i} Oak St","city":"Metropolis","state":"NY","zip":"{zip}"}},"contacts":[{{"kind":"home","phone":"{phone}","email":"c1-{i}@example.test","name":"ContactA{i}"}},{{"kind":"work","phone":"{phone}","email":"c2-{i}@example.test","name":"ContactB{i}"}}]}},"provider":{{"npi":"1234567890","name":"Dr Synth{i}","phone":"{phone}","email":"dr{i}@example.test","clinic":"North","tax_id":"99-{i:07}"}},"claims":[{{"claim_id":"CLM-{i:06}-1","member_id":"MEM-{i:06}","amount":"125.00","code":"J06.9","note":"routine"}},{{"claim_id":"CLM-{i:06}-2","member_id":"MEM-{i:06}","amount":"250.00","code":"I10","note":"followup"}}],"meta":{{"source":"ehr","version":"2","region":"east","batch":"b1","tag":"t1","audit_id":"AUD-{i:06}"}}}}}}"#
            )
        })
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(ids)),
            Arc::new(StringArray::from(docs)),
        ],
    )
    .expect("json sparse batch");
    (meta, batch)
}

fn build_sparse_50node_xml_batch(
    rows: usize,
    match_every: Option<usize>,
) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "xml_sparse_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Utf8, false),
            col_meta(1, "payload_xml", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("payload_xml", DataType::Utf8, false),
    ]));
    let ids: Vec<String> = (0..rows).map(|i| format!("PAT-{i:08}")).collect();
    let docs: Vec<String> = (0..rows)
        .map(|i| {
            let mrn = format!("{:08}", 10_000_000 + i);
            let zip = format!("{:05}", 10_000 + (i % 89_000));
            let phone = format!("555-{:03}-{:04}", 200 + (i % 700), i % 10_000);
            let sensitive_fragment = if match_every.is_some_and(|n| i.is_multiple_of(n)) {
                let ssn = format!("900-{:02}-{:04}", 10 + (i % 89), i % 10_000);
                format!("<sensitive_ssn>{ssn}</sensitive_ssn>")
            } else {
                String::new()
            };
            format!(
                r#"<?xml version="1.0"?><encounter id="ENC-{i:06}" facility="F-01" dept="CARD" status="FINAL"><patient mrn="{mrn}"><first_name>SynthFirst{i}</first_name><last_name>SynthLast{i}</last_name><dob>1984-03-19</dob><email>p{i}@example.test</email><phone>{phone}</phone>{sensitive_fragment}<address><line1>{i} Oak St</line1><city>Metropolis</city><state>NY</state><zip>{zip}</zip></address><contacts><contact kind="home"><phone>{phone}</phone><email>c1-{i}@example.test</email><name>ContactA{i}</name></contact><contact kind="work"><phone>{phone}</phone><email>c2-{i}@example.test</email><name>ContactB{i}</name></contact></contacts></patient><provider npi="1234567890"><name>Dr Synth{i}</name><phone>{phone}</phone><email>dr{i}@example.test</email><clinic>North</clinic><tax_id>99-{i:07}</tax_id></provider><claims><claim id="CLM-{i:06}-1"><member_id>MEM-{i:06}</member_id><amount>125.00</amount><code>J06.9</code><note>routine</note></claim><claim id="CLM-{i:06}-2"><member_id>MEM-{i:06}</member_id><amount>250.00</amount><code>I10</code><note>followup</note></claim></claims><meta><source>ehr</source><version>2</version><region>east</region><batch>b1</batch><tag>t1</tag><audit_id>AUD-{i:06}</audit_id></meta></encounter>"#
            )
        })
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(ids)),
            Arc::new(StringArray::from(docs)),
        ],
    )
    .expect("xml sparse batch");
    (meta, batch)
}

async fn build_sparse_semi_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    is_json: bool,
) -> DeidTransform {
    let (col_name, rule) = if is_json {
        (
            "payload_json",
            ColumnRule::JsonMask {
                path_rules: vec![
                    PathMaskRule {
                        path: "$.encounter.patient.sensitive_ssn".to_owned(),
                        rule: Box::new(ColumnRule::Redact {
                            mask_char: '*',
                            keep_last: 4,
                        }),
                    },
                    PathMaskRule {
                        path: "$.encounter.sensitive_note".to_owned(),
                        rule: Box::new(ColumnRule::Drop),
                    },
                ],
                on_parse_error: ParseErrorFallback::FailRun,
            },
        )
    } else {
        (
            "payload_xml",
            ColumnRule::XmlMask {
                path_rules: vec![
                    PathMaskRule {
                        path: "/encounter/patient/sensitive_ssn".to_owned(),
                        rule: Box::new(ColumnRule::Redact {
                            mask_char: '*',
                            keep_last: 4,
                        }),
                    },
                    PathMaskRule {
                        path: "/encounter/@sensitive_tag".to_owned(),
                        rule: Box::new(ColumnRule::Drop),
                    },
                ],
                on_parse_error: ParseErrorFallback::FailRun,
            },
        )
    };
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: format!("pol-bench-sparse-{col_name}"),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new(col_name, rule),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Public),
        (col_name.to_owned(), ClassificationLabel::PhiDirect),
    ]);
    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build sparse semi transform")
}

async fn run_multi_rule_semi_structured_benches(keys: &EnvelopeKeyProvider) {
    let (meta_json, batch_json) = build_nested_50node_json_batch(ROWS_PER_BATCH);
    for rule_count in [1_usize, 8, 32, 64] {
        let t = build_multi_rule_semi_transform(&meta_json, keys, true, rule_count).await;
        let label = format!("json_mask_nested50_{rule_count}rules");
        bench_scenario(&label, &t, &batch_json);
    }

    let (meta_xml, batch_xml) = build_nested_50node_xml_batch(ROWS_PER_BATCH);
    for rule_count in [1_usize, 8, 32, 64] {
        let t = build_multi_rule_semi_transform(&meta_xml, keys, false, rule_count).await;
        let label = format!("xml_mask_nested50_{rule_count}rules");
        bench_scenario(&label, &t, &batch_xml);
    }

    let (meta_sparse_json, batch_sparse_json_5pct) =
        build_sparse_50node_json_batch(ROWS_PER_BATCH, Some(20));
    let (_, batch_sparse_json_0pct) = build_sparse_50node_json_batch(ROWS_PER_BATCH, None);
    let t_sparse_json = build_sparse_semi_transform(&meta_sparse_json, keys, true).await;
    bench_scenario(
        "json_mask_nested50_sparse_5pct",
        &t_sparse_json,
        &batch_sparse_json_5pct,
    );
    bench_scenario(
        "json_mask_nested50_unmodified_0pct",
        &t_sparse_json,
        &batch_sparse_json_0pct,
    );

    let (meta_sparse_xml, batch_sparse_xml_5pct) =
        build_sparse_50node_xml_batch(ROWS_PER_BATCH, Some(20));
    let (_, batch_sparse_xml_0pct) = build_sparse_50node_xml_batch(ROWS_PER_BATCH, None);
    let t_sparse_xml = build_sparse_semi_transform(&meta_sparse_xml, keys, false).await;
    bench_scenario(
        "xml_mask_nested50_sparse_5pct",
        &t_sparse_xml,
        &batch_sparse_xml_5pct,
    );
    bench_scenario(
        "xml_mask_nested50_unmodified_0pct",
        &t_sparse_xml,
        &batch_sparse_xml_0pct,
    );
}

fn bench_scenario(label: &str, transform: &DeidTransform, batch: &RecordBatch) {
    bench_scenario_iters(label, transform, batch, BENCH_ITERS);
}

fn bench_scenario_iters(label: &str, transform: &DeidTransform, batch: &RecordBatch, iters: usize) {
    if let Some(filter) = std::env::args().nth(1)
        && !filter.starts_with('-')
        && !label.contains(&filter)
    {
        return;
    }

    for _ in 0..WARMUP_ITERS {
        let out = transform.apply(batch.clone()).expect("warmup apply");
        black_box(out);
    }

    let mut iter_secs = Vec::with_capacity(iters);
    for _ in 0..iters {
        let start = Instant::now();
        let out = transform.apply(batch.clone()).expect("bench apply");
        black_box(out);
        iter_secs.push(start.elapsed().as_secs_f64());
    }
    let total_secs: f64 = iter_secs.iter().sum();
    iter_secs.sort_by(f64::total_cmp);
    let median_secs = iter_secs[iter_secs.len() / 2];
    let rows = batch.num_rows() as f64;
    let total_rows = (batch.num_rows() * iters) as f64;
    let median_batch_ms = median_secs * 1000.0;
    let avg_batch_ms = (total_secs * 1000.0) / iters as f64;
    let rows_per_sec = rows / median_secs;
    let us_per_row = (total_secs * 1_000_000.0) / total_rows;
    println!(
        "{label:<48} median_batch_ms={median_batch_ms:>7.3}  avg_batch_ms={avg_batch_ms:>7.3}  us_per_row={us_per_row:>6.2}  throughput_rows_per_sec={rows_per_sec:>10.1}"
    );
}

fn bench_profiler_scenario(label: &str, batch: &RecordBatch, max_categories: usize) {
    let col = batch.column(1);
    for _ in 0..WARMUP_ITERS {
        let mut profiler = CategoricalProfiler::new(max_categories);
        profiler
            .observe_array("category", col.as_ref())
            .expect("warmup observe");
        black_box(profiler.finish());
    }

    let mut iter_secs = Vec::with_capacity(BENCH_ITERS);
    for _ in 0..BENCH_ITERS {
        let start = Instant::now();
        let mut profiler = CategoricalProfiler::new(max_categories);
        profiler
            .observe_array("category", col.as_ref())
            .expect("bench observe");
        black_box(profiler.finish());
        iter_secs.push(start.elapsed().as_secs_f64());
    }
    let total_secs: f64 = iter_secs.iter().sum();
    iter_secs.sort_by(f64::total_cmp);
    let median_secs = iter_secs[iter_secs.len() / 2];
    let rows = batch.num_rows() as f64;
    let total_rows = (batch.num_rows() * BENCH_ITERS) as f64;
    let median_batch_ms = median_secs * 1000.0;
    let avg_batch_ms = (total_secs * 1000.0) / BENCH_ITERS as f64;
    let rows_per_sec = rows / median_secs;
    let us_per_row = (total_secs * 1_000_000.0) / total_rows;
    println!(
        "{label:<44} median_batch_ms={median_batch_ms:>7.3}  avg_batch_ms={avg_batch_ms:>7.3}  us_per_row={us_per_row:>6.2}  throughput_rows_per_sec={rows_per_sec:>10.1}"
    );
}

fn build_categorical_batch(rows: usize, distinct_categories: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "categorical_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "id", LogicalType::Int64, false),
            col_meta(1, "category", LogicalType::Utf8, true),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("category", DataType::Utf8, true),
    ]));
    let ids: Vec<i64> = (0..rows).map(|i| i64::try_from(i).expect("i64")).collect();
    let vals: Vec<Option<String>> = (0..rows)
        .map(|i| {
            if i.is_multiple_of(50) {
                None
            } else {
                Some(format!("category_value_{:04}", i % distinct_categories))
            }
        })
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(vals)),
        ],
    )
    .expect("categorical batch");
    (meta, batch)
}

async fn build_categorical_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    max_categories: usize,
    consistent: bool,
) -> DeidTransform {
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-categorical".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns: vec![
                ColumnPolicy::new("id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "category",
                    ColumnRule::Categorical {
                        consistent,
                        key_ref: consistent.then(|| KEY_TOKENIZE.to_owned()),
                        max_categories: Some(max_categories),
                        consistent_with: None,
                        partition_by: Vec::new(),
                        max_partitions: None,
                        differential_privacy: false,
                        dp_epsilon: None,
                        dp_min_category_count: None,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let classifications = BTreeMap::from([
        ("id".to_owned(), ClassificationLabel::Public),
        ("category".to_owned(), ClassificationLabel::PhiQuasi),
    ]);
    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("from_plan")
}

async fn build_custom_categorical_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    num_categories: usize,
    consistent: bool,
) -> DeidTransform {
    let values: Vec<CustomCategoryValue> = (0..num_categories)
        .map(|i| CustomCategoryValue {
            value: format!("custom_tier_{i:04}"),
            weight: Some(u32::try_from((i % 10) + 1).expect("u32")),
        })
        .collect();
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-custom-categorical".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns: vec![
                ColumnPolicy::new("id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "category",
                    ColumnRule::CustomCategorical {
                        values,
                        consistent,
                        key_ref: consistent.then(|| KEY_TOKENIZE.to_owned()),
                        consistent_with: None,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let classifications = BTreeMap::from([
        ("id".to_owned(), ClassificationLabel::Public),
        ("category".to_owned(), ClassificationLabel::PhiQuasi),
    ]);
    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("from_plan")
}

async fn build_json_custom_categorical_leaf_transform(
    keys: &EnvelopeKeyProvider,
    rows: usize,
) -> (DeidTransform, RecordBatch) {
    let table_id = TableId::new("dbo", "json_custom_cat_bench");
    let meta = TableMeta {
        id: table_id.clone(),
        columns: vec![
            col_meta(0, "id", LogicalType::Int64, false),
            col_meta(1, "payload", LogicalType::Utf8, false),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("payload", DataType::Utf8, false),
    ]));
    let ids: Vec<i64> = (0..rows).map(|i| i64::try_from(i).expect("i64")).collect();
    let payloads: Vec<String> = (0..rows)
        .map(|i| format!(r#"{{"a":"v{i}","b":"w{i}","c":"x{i}","d":"y{i}"}}"#,))
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(payloads)),
        ],
    )
    .expect("json custom cat batch");

    let values: Vec<CustomCategoryValue> = (0..32)
        .map(|i| CustomCategoryValue {
            value: format!("leaf_cat_{i:02}"),
            weight: Some(u32::try_from((i % 5) + 1).expect("u32")),
        })
        .collect();
    let leaf_rule = ColumnRule::CustomCategorical {
        values,
        consistent: false,
        key_ref: None,
        consistent_with: None,
    };
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-json-custom-cat".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id,
            columns: vec![
                ColumnPolicy::new("id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "payload",
                    ColumnRule::JsonMask {
                        path_rules: vec![
                            PathMaskRule {
                                path: "$.a".to_owned(),
                                rule: Box::new(leaf_rule.clone()),
                            },
                            PathMaskRule {
                                path: "$.b".to_owned(),
                                rule: Box::new(leaf_rule.clone()),
                            },
                            PathMaskRule {
                                path: "$.c".to_owned(),
                                rule: Box::new(leaf_rule.clone()),
                            },
                            PathMaskRule {
                                path: "$.d".to_owned(),
                                rule: Box::new(leaf_rule),
                            },
                        ],
                        on_parse_error: ParseErrorFallback::FailRun,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let classifications = BTreeMap::from([
        ("id".to_owned(), ClassificationLabel::Public),
        ("payload".to_owned(), ClassificationLabel::PhiQuasi),
    ]);
    let plan = PolicyCompiler::compile(&policy, &meta, &classifications).expect("compile");
    let transform = DeidTransform::from_plan(plan, keys)
        .await
        .expect("from_plan");
    (transform, batch)
}

fn build_partitioned_multi_col_categorical_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "partitioned_categorical_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "id", LogicalType::Int64, false),
            col_meta(1, "region", LogicalType::Utf8, false),
            col_meta(2, "dept", LogicalType::Utf8, false),
            col_meta(3, "cat_a", LogicalType::Utf8, true),
            col_meta(4, "cat_b", LogicalType::Utf8, true),
            col_meta(5, "cat_c", LogicalType::Utf8, true),
            col_meta(6, "cat_d", LogicalType::Utf8, true),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("region", DataType::Utf8, false),
        Field::new("dept", DataType::Utf8, false),
        Field::new("cat_a", DataType::Utf8, true),
        Field::new("cat_b", DataType::Utf8, true),
        Field::new("cat_c", DataType::Utf8, true),
        Field::new("cat_d", DataType::Utf8, true),
    ]));
    let ids: Vec<i64> = (0..rows).map(|i| i64::try_from(i).expect("i64")).collect();
    let regions: Vec<String> = (0..rows).map(|i| format!("region_{:02}", i % 8)).collect();
    let depts: Vec<String> = (0..rows)
        .map(|i| format!("dept_{:02}", (i / 8) % 16))
        .collect();
    let make_cat = |prefix: &str, stride: usize| -> Vec<Option<String>> {
        (0..rows)
            .map(|i| {
                if i.is_multiple_of(50) {
                    None
                } else {
                    Some(format!("{prefix}_{:03}", (i * stride) % 32))
                }
            })
            .collect()
    };
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(regions)),
            Arc::new(StringArray::from(depts)),
            Arc::new(StringArray::from(make_cat("a", 1))),
            Arc::new(StringArray::from(make_cat("b", 3))),
            Arc::new(StringArray::from(make_cat("c", 5))),
            Arc::new(StringArray::from(make_cat("d", 7))),
        ],
    )
    .expect("partitioned categorical batch");
    (meta, batch)
}

async fn build_partitioned_multi_col_categorical_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    consistent: bool,
) -> DeidTransform {
    let make_rule = || ColumnRule::Categorical {
        consistent,
        key_ref: consistent.then(|| KEY_TOKENIZE.to_owned()),
        max_categories: Some(64),
        consistent_with: None,
        partition_by: vec!["region".to_owned(), "dept".to_owned()],
        max_partitions: Some(256),
        differential_privacy: false,
        dp_epsilon: None,
        dp_min_category_count: None,
    };
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-partitioned-categorical".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns: vec![
                ColumnPolicy::new("id", ColumnRule::Keep),
                ColumnPolicy::new("region", ColumnRule::Keep),
                ColumnPolicy::new("dept", ColumnRule::Keep),
                ColumnPolicy::new("cat_a", make_rule()),
                ColumnPolicy::new("cat_b", make_rule()),
                ColumnPolicy::new("cat_c", make_rule()),
                ColumnPolicy::new("cat_d", make_rule()),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let classifications = BTreeMap::from([
        ("id".to_owned(), ClassificationLabel::Public),
        ("region".to_owned(), ClassificationLabel::Public),
        ("dept".to_owned(), ClassificationLabel::Public),
        ("cat_a".to_owned(), ClassificationLabel::PhiQuasi),
        ("cat_b".to_owned(), ClassificationLabel::PhiQuasi),
        ("cat_c".to_owned(), ClassificationLabel::PhiQuasi),
        ("cat_d".to_owned(), ClassificationLabel::PhiQuasi),
    ]);
    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("from_plan")
}

async fn bench_partitioned_profile_batch_scenario(
    label: &str,
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    batch: &RecordBatch,
) {
    for _ in 0..WARMUP_ITERS {
        let mut t = build_partitioned_multi_col_categorical_transform(meta, keys, false).await;
        t.profile_batch(batch).expect("warmup profile_batch");
        t.finalize_categorical_profiles()
            .expect("warmup finalize_categorical_profiles");
        black_box(&t);
    }

    let mut iter_secs = Vec::with_capacity(BENCH_ITERS);
    for _ in 0..BENCH_ITERS {
        let mut t = build_partitioned_multi_col_categorical_transform(meta, keys, false).await;
        let start = Instant::now();
        t.profile_batch(batch).expect("bench profile_batch");
        t.finalize_categorical_profiles()
            .expect("bench finalize_categorical_profiles");
        black_box(&t);
        iter_secs.push(start.elapsed().as_secs_f64());
    }
    let total_secs: f64 = iter_secs.iter().sum();
    iter_secs.sort_by(f64::total_cmp);
    let median_secs = iter_secs[iter_secs.len() / 2];
    let rows = batch.num_rows() as f64;
    let total_rows = (batch.num_rows() * BENCH_ITERS) as f64;
    let median_batch_ms = median_secs * 1000.0;
    let avg_batch_ms = (total_secs * 1000.0) / BENCH_ITERS as f64;
    let rows_per_sec = rows / median_secs;
    let us_per_row = (total_secs * 1_000_000.0) / total_rows;
    println!(
        "{label:<44} median_batch_ms={median_batch_ms:>7.3}  avg_batch_ms={avg_batch_ms:>7.3}  us_per_row={us_per_row:>6.2}  throughput_rows_per_sec={rows_per_sec:>10.1}"
    );
}

async fn run_categorical_benches(keys: &EnvelopeKeyProvider) {
    let (meta_cat64, batch_cat64) = build_categorical_batch(ROWS_PER_BATCH, 64);
    let mut t_cat = build_categorical_transform(&meta_cat64, keys, 128, false).await;
    t_cat.profile_batch(&batch_cat64).expect("profile");
    t_cat
        .finalize_categorical_profiles()
        .expect("finalize categorical profiles");
    bench_scenario("categorical_unkeyed_64cats", &t_cat, &batch_cat64);

    let mut t_cat_consistent = build_categorical_transform(&meta_cat64, keys, 128, true).await;
    t_cat_consistent
        .profile_batch(&batch_cat64)
        .expect("profile consistent");
    t_cat_consistent
        .finalize_categorical_profiles()
        .expect("finalize consistent categorical profiles");
    bench_scenario(
        "categorical_consistent_64cats",
        &t_cat_consistent,
        &batch_cat64,
    );

    let t_cc_256 = build_custom_categorical_transform(&meta_cat64, keys, 256, false).await;
    bench_scenario(
        "custom_categorical_unkeyed_256cats",
        &t_cc_256,
        &batch_cat64,
    );

    let t_cc_256_consistent =
        build_custom_categorical_transform(&meta_cat64, keys, 256, true).await;
    bench_scenario(
        "custom_categorical_consistent_256cats",
        &t_cc_256_consistent,
        &batch_cat64,
    );

    let t_cc_1024 = build_custom_categorical_transform(&meta_cat64, keys, 1_024, false).await;
    bench_scenario(
        "custom_categorical_unkeyed_1024cats",
        &t_cc_1024,
        &batch_cat64,
    );

    let (t_json_cc, batch_json_cc) =
        build_json_custom_categorical_leaf_transform(keys, SEMI_STRUCTURED_ROWS_PER_BATCH).await;
    bench_scenario(
        "json_custom_categorical_unkeyed_4leaves",
        &t_json_cc,
        &batch_json_cc,
    );

    let (_meta_prof, batch_prof) = build_categorical_batch(ROWS_PER_BATCH, 1_024);
    bench_profiler_scenario("categorical_profile_pass1_1024cats", &batch_prof, 2_048);

    let (meta_part, batch_part) = build_partitioned_multi_col_categorical_batch(ROWS_PER_BATCH);
    bench_partitioned_profile_batch_scenario(
        "categorical_profile_pass1_part_4cols",
        &meta_part,
        keys,
        &batch_part,
    )
    .await;
    let mut t_part =
        build_partitioned_multi_col_categorical_transform(&meta_part, keys, false).await;
    t_part.profile_batch(&batch_part).expect("profile part");
    t_part
        .finalize_categorical_profiles()
        .expect("finalize partitioned categorical profiles");
    bench_scenario("categorical_apply_pass2_part_4cols", &t_part, &batch_part);

    let mut t_part_consistent =
        build_partitioned_multi_col_categorical_transform(&meta_part, keys, true).await;
    t_part_consistent
        .profile_batch(&batch_part)
        .expect("profile part consistent");
    t_part_consistent
        .finalize_categorical_profiles()
        .expect("finalize consistent partitioned categorical profiles");
    bench_scenario(
        "categorical_apply_pass2_part_4cols_consist",
        &t_part_consistent,
        &batch_part,
    );
}

fn build_constant_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "constant_bench");
    let dec_ty = LogicalType::decimal(10, 2).expect("decimal(10, 2)");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "id", LogicalType::Int64, false),
            col_meta(1, "counter", LogicalType::Int64, true),
            col_meta(2, "amount", dec_ty, true),
            col_meta(3, "status", LogicalType::Utf8, true),
            col_meta(4, "external_id", LogicalType::Uuid, true),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("counter", DataType::Int64, true),
        Field::new("amount", DataType::Decimal128(10, 2), true),
        Field::new("status", DataType::Utf8, true),
        Field::new("external_id", DataType::FixedSizeBinary(16), true),
    ]));

    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(i + 1).expect("i64"))
        .collect();
    let counters: Vec<Option<i64>> = (0..rows)
        .map(|i| (!i.is_multiple_of(10)).then(|| i64::try_from(i).expect("i64")))
        .collect();
    let amounts: Vec<Option<i128>> = (0..rows)
        .map(|i| (!i.is_multiple_of(10)).then(|| i128::try_from(i * 100 + 25).expect("i128")))
        .collect();
    let statuses: Vec<Option<&str>> = (0..rows)
        .map(|i| (!i.is_multiple_of(10)).then_some("PENDING"))
        .collect();
    let uuids = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
        (0..rows).map(|i| {
            (!i.is_multiple_of(10)).then(|| {
                let mut bytes = [0_u8; 16];
                bytes[..8].copy_from_slice(&(i as u64).to_be_bytes());
                bytes
            })
        }),
        16,
    )
    .expect("uuid array");

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(Int64Array::from(counters)),
            Arc::new(Decimal128Array::from(amounts).with_data_type(DataType::Decimal128(10, 2))),
            Arc::new(StringArray::from(statuses)),
            Arc::new(uuids),
        ],
    )
    .expect("constant bench batch");

    (meta, batch)
}

async fn build_constant_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    preserve_nulls: bool,
) -> DeidTransform {
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: format!("pol-bench-constant-preserve-{preserve_nulls}"),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns: vec![
                ColumnPolicy::new("id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "counter",
                    ColumnRule::Constant {
                        value: "42".to_owned(),
                        preserve_nulls,
                    },
                ),
                ColumnPolicy::new(
                    "amount",
                    ColumnRule::Constant {
                        value: "99.95".to_owned(),
                        preserve_nulls,
                    },
                ),
                ColumnPolicy::new(
                    "status",
                    ColumnRule::Constant {
                        value: "REDACTED_STATUS".to_owned(),
                        preserve_nulls,
                    },
                ),
                ColumnPolicy::new(
                    "external_id",
                    ColumnRule::Constant {
                        value: "00112233-4455-6677-8899-aabbccddeeff".to_owned(),
                        preserve_nulls,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let classifications = BTreeMap::from([
        ("id".to_owned(), ClassificationLabel::Public),
        ("counter".to_owned(), ClassificationLabel::PhiQuasi),
        ("amount".to_owned(), ClassificationLabel::PhiQuasi),
        ("status".to_owned(), ClassificationLabel::PhiQuasi),
        ("external_id".to_owned(), ClassificationLabel::PhiDirect),
    ]);
    let plan = PolicyCompiler::compile(&policy, meta, &classifications).expect("compile constant");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build constant transform")
}

async fn run_constant_benches(keys: &EnvelopeKeyProvider) {
    let (meta_const, batch_const) = build_constant_batch(ROWS_PER_BATCH);
    let t_keep_nulls = build_constant_transform(&meta_const, keys, true).await;
    bench_scenario(
        "constant_4cols_prim_dec_str_uuid_preserve_nulls",
        &t_keep_nulls,
        &batch_const,
    );

    let t_overwrite_nulls = build_constant_transform(&meta_const, keys, false).await;
    bench_scenario(
        "constant_4cols_prim_dec_str_uuid_overwrite_nulls",
        &t_overwrite_nulls,
        &batch_const,
    );
}

fn build_wide_small_batch_keyed_hmac(rows: usize, groups: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "wide_small_batch_keyed_hmac");
    let mut columns = vec![
        col_meta(0, "patient_id", LogicalType::Utf8, false),
        col_meta(1, "ref_key", LogicalType::Utf8, false),
    ];
    let mut fields = vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("ref_key", DataType::Utf8, false),
    ];
    let mut arrays: Vec<arrow_array::ArrayRef> = vec![
        Arc::new(StringArray::from(
            (0..rows).map(|i| format!("PAT-{i:06}")).collect::<Vec<_>>(),
        )),
        Arc::new(StringArray::from(
            (0..rows).map(|i| format!("REF-{i:06}")).collect::<Vec<_>>(),
        )),
    ];

    let mut ordinal = 2_u32;
    for g in 0..groups {
        let specs = [
            (format!("fake_{g:02}"), LogicalType::Utf8, DataType::Utf8),
            (
                format!("date_{g:02}"),
                LogicalType::Date32,
                DataType::Date32,
            ),
            (
                format!("noise_{g:02}"),
                LogicalType::Float64,
                DataType::Float64,
            ),
            (format!("cat_{g:02}"), LogicalType::Utf8, DataType::Utf8),
            (format!("ccat_{g:02}"), LogicalType::Utf8, DataType::Utf8),
            (format!("scr_{g:02}"), LogicalType::Utf8, DataType::Utf8),
        ];
        for (name, lt, dt) in specs {
            columns.push(col_meta(ordinal, &name, lt, false));
            fields.push(Field::new(name, dt, false));
            ordinal += 1;
        }
        arrays.push(Arc::new(StringArray::from(
            (0..rows)
                .map(|i| format!("Name_{g}_{i}"))
                .collect::<Vec<_>>(),
        )));
        arrays.push(Arc::new(Date32Array::from(
            (0..rows)
                .map(|i| 19_000 + i32::try_from(i + g).expect("i32"))
                .collect::<Vec<_>>(),
        )));
        arrays.push(Arc::new(Float64Array::from(
            (0..rows)
                .map(|i| 100.0 + (i + g) as f64)
                .collect::<Vec<_>>(),
        )));
        arrays.push(Arc::new(StringArray::from(
            (0..rows)
                .map(|i| match (i + g) % 3 {
                    0 => "Gold",
                    1 => "Silver",
                    _ => "Bronze",
                })
                .collect::<Vec<_>>(),
        )));
        arrays.push(Arc::new(StringArray::from(
            (0..rows)
                .map(|i| format!("Plan{}", (i + g) % 4))
                .collect::<Vec<_>>(),
        )));
        arrays.push(Arc::new(StringArray::from(
            (0..rows)
                .map(|i| format!("MRN-{g:02}-{i:04}"))
                .collect::<Vec<_>>(),
        )));
    }

    let meta = TableMeta {
        id: table_id,
        columns,
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays)
        .expect("wide small keyed batch");
    (meta, batch)
}

async fn build_wide_small_batch_keyed_hmac_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    batch: &RecordBatch,
    groups: usize,
) -> DeidTransform {
    let custom_vals = vec![
        CustomCategoryValue {
            value: "Alpha".into(),
            weight: Some(3),
        },
        CustomCategoryValue {
            value: "Beta".into(),
            weight: Some(7),
        },
    ];
    let noise_scale = FiniteF64::new(5.0).expect("scale");
    let mut columns = vec![
        ColumnPolicy::new("patient_id", ColumnRule::Keep),
        ColumnPolicy::new("ref_key", ColumnRule::Keep),
    ];
    let mut classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Public),
        ("ref_key".to_owned(), ClassificationLabel::Public),
    ]);

    for g in 0..groups {
        let cw = if g.is_multiple_of(2) {
            None
        } else {
            Some("ref_key".to_owned())
        };
        columns.push(ColumnPolicy::new(
            format!("fake_{g:02}"),
            ColumnRule::Fake {
                key_ref: KEY_FAKE.to_owned(),
                kind: FakeKind::FirstName,
                link_group: None,
                consistent_with: None,
                email_domain: None,
            },
        ));
        columns.push(ColumnPolicy::new(
            format!("date_{g:02}"),
            ColumnRule::DateShift {
                entity_type: None,
                key_ref: KEY_SHIFT.to_owned(),
                max_days: 90,
                generalize_over_89: false,
                consistent_with: None,
            },
        ));
        columns.push(ColumnPolicy::new(
            format!("noise_{g:02}"),
            ColumnRule::Noise {
                mode: NoiseMode::Additive,
                scale: noise_scale,
                min: None,
                max: None,
                consistent: true,
                key_ref: Some(KEY_SHIFT.to_owned()),
                preserve_nulls: true,
                consistent_with: cw.clone(),
            },
        ));
        columns.push(ColumnPolicy::new(
            format!("cat_{g:02}"),
            ColumnRule::Categorical {
                consistent: true,
                key_ref: Some(KEY_FAKE.to_owned()),
                max_categories: Some(16),
                consistent_with: None,
                partition_by: Vec::new(),
                max_partitions: None,
                differential_privacy: false,
                dp_epsilon: None,
                dp_min_category_count: None,
            },
        ));
        columns.push(ColumnPolicy::new(
            format!("ccat_{g:02}"),
            ColumnRule::CustomCategorical {
                values: custom_vals.clone(),
                consistent: true,
                key_ref: Some(KEY_FAKE.to_owned()),
                consistent_with: cw.clone(),
            },
        ));
        columns.push(ColumnPolicy::new(
            format!("scr_{g:02}"),
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: true,
                key_ref: Some(KEY_SHIFT.to_owned()),
                consistent_with: cw,
            },
        ));
        for prefix in ["fake", "date", "noise", "cat", "ccat", "scr"] {
            classifications.insert(format!("{prefix}_{g:02}"), ClassificationLabel::Public);
        }
    }

    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-wide-small-keyed-hmac".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns,
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: meta.id.clone(),
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let plan =
        PolicyCompiler::compile(&policy, meta, &classifications).expect("compile wide small keyed");
    let mut transform = DeidTransform::from_plan(plan, keys)
        .await
        .expect("build wide small keyed transform");
    transform.profile_batch(batch).expect("profile batch");
    transform
        .finalize_categorical_profiles()
        .expect("finalize categorical profiles");
    transform
}

fn build_wide_small_batch_unkeyed_scramble(rows: usize, cols: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "wide_small_batch_unkeyed_scramble");
    let mut columns = vec![col_meta(0, "id", LogicalType::Int64, false)];
    let mut fields = vec![Field::new("id", DataType::Int64, false)];
    let mut arrays: Vec<arrow_array::ArrayRef> = vec![Arc::new(Int64Array::from(
        (0..rows)
            .map(|i| i64::try_from(i).expect("i64"))
            .collect::<Vec<_>>(),
    ))];

    for c in 0..cols {
        let name = format!("scr_{c:02}");
        columns.push(col_meta(
            u32::try_from(c + 1).expect("u32"),
            &name,
            LogicalType::Utf8,
            false,
        ));
        fields.push(Field::new(name, DataType::Utf8, false));
        arrays.push(Arc::new(StringArray::from(
            (0..rows)
                .map(|i| format!("CODE-{c:02}-{i:04}"))
                .collect::<Vec<_>>(),
        )));
    }

    let meta = TableMeta {
        id: table_id,
        columns,
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays)
        .expect("wide small unkeyed scramble batch");
    (meta, batch)
}

async fn build_wide_small_batch_unkeyed_scramble_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    cols: usize,
) -> DeidTransform {
    let mut columns = vec![ColumnPolicy::new("id", ColumnRule::Keep)];
    let mut classifications = BTreeMap::from([("id".to_owned(), ClassificationLabel::Public)]);
    for c in 0..cols {
        let name = format!("scr_{c:02}");
        columns.push(ColumnPolicy::new(
            name.clone(),
            ColumnRule::CharacterScramble {
                preserve_case: true,
                consistent: false,
                key_ref: None,
                consistent_with: None,
            },
        ));
        classifications.insert(name, ClassificationLabel::Public);
    }
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-wide-small-unkeyed-scramble".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns,
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let plan = PolicyCompiler::compile(&policy, meta, &classifications)
        .expect("compile wide small unkeyed scramble");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build wide small unkeyed scramble transform")
}

async fn run_wide_small_batch_columnar_hmac_benches(keys: &EnvelopeKeyProvider) {
    let small_rows = 16;
    let small_iters = 200;

    let (meta_keyed, batch_keyed) = build_wide_small_batch_keyed_hmac(small_rows, 20);
    let t_keyed =
        build_wide_small_batch_keyed_hmac_transform(&meta_keyed, keys, &batch_keyed, 20).await;
    bench_scenario_iters(
        "wide_small_batch_16rows_120cols_6keyed_rules",
        &t_keyed,
        &batch_keyed,
        small_iters,
    );

    let (meta_scr, batch_scr) = build_wide_small_batch_unkeyed_scramble(small_rows, 64);
    let t_scr = build_wide_small_batch_unkeyed_scramble_transform(&meta_scr, keys, 64).await;
    bench_scenario_iters(
        "wide_small_batch_16rows_64cols_unkeyed_scramble",
        &t_scr,
        &batch_scr,
        small_iters,
    );
}

async fn build_linked_member_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-linked-member".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new(
                    "patient_id",
                    ColumnRule::Tokenize {
                        key_ref: KEY_TOKENIZE.to_owned(),
                        format_preserving: false,
                    },
                )
                .with_entity(EntityType::Member),
                ColumnPolicy::new(
                    "first_name",
                    ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::FirstName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "last_name",
                    ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::LastName,
                        link_group: None,
                        consistent_with: None,
                        email_domain: None,
                    },
                ),
                ColumnPolicy::new(
                    "ssn",
                    ColumnRule::Redact {
                        mask_char: '*',
                        keep_last: 4,
                    },
                ),
                ColumnPolicy::new(
                    "zip_code",
                    ColumnRule::Generalize {
                        mode: GeneralizeMode::Zip3SafeHarbor,
                    },
                ),
                ColumnPolicy::new(
                    "dob",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: Some(EntityType::Member),
                        generalize_over_89: true,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new(
                    "admit_date",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: Some(EntityType::Member),
                        generalize_over_89: false,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new(
                    "discharge_date",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: Some(EntityType::Member),
                        generalize_over_89: false,
                        consistent_with: None,
                    },
                ),
                ColumnPolicy::new("program_flag", ColumnRule::Keep),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Member,
                key_column: "patient_id".to_owned(),
                link_entity: Some(EntityType::Patient),
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
        ("first_name".to_owned(), ClassificationLabel::PhiDirect),
        ("last_name".to_owned(), ClassificationLabel::PhiDirect),
        ("ssn".to_owned(), ClassificationLabel::PhiDirect),
        ("zip_code".to_owned(), ClassificationLabel::PhiQuasi),
        ("dob".to_owned(), ClassificationLabel::PhiQuasi),
        ("admit_date".to_owned(), ClassificationLabel::PhiQuasi),
        ("discharge_date".to_owned(), ClassificationLabel::PhiQuasi),
        ("program_flag".to_owned(), ClassificationLabel::Public),
    ]);

    let mut links = EntityLinkMap::new();
    for i in 0..LINKED_MEMBER_MAP_SIZE {
        links.insert_member_to_patient(format!("{}", 100_000 + i), format!("PAT-{i:08}"));
    }

    let plan = PolicyCompiler::compile(&policy, meta, &classifications)
        .expect("compile linked member policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build linked member transform")
        .with_entity_links(links)
}

async fn run_linked_member_bench(keys: &EnvelopeKeyProvider) {
    let (meta_i64, batch_i64) = build_clinical_batch(ROWS_PER_BATCH, false);
    let t_linked = build_linked_member_transform(&meta_i64, keys).await;
    bench_scenario("multi_date_int64_linked_members", &t_linked, &batch_i64);
}

fn build_template_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "template_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Int64, false),
            col_meta(1, "first_name", LogicalType::Utf8, false),
            col_meta(2, "last_name", LogicalType::Utf8, false),
            col_meta(3, "department", LogicalType::Utf8, false),
            col_meta(4, "notes", LogicalType::Utf8, false),
            col_meta(5, "work_email", LogicalType::Utf8, false),
            col_meta(6, "summary", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, false),
        Field::new("first_name", DataType::Utf8, false),
        Field::new("last_name", DataType::Utf8, false),
        Field::new("department", DataType::Utf8, false),
        Field::new("notes", DataType::Utf8, false),
        Field::new("work_email", DataType::Utf8, false),
        Field::new("summary", DataType::Utf8, false),
    ]));

    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(100_000 + i).expect("i64"))
        .collect();
    let first_names: Vec<String> = (0..rows).map(|i| format!("SynthFirst{i:04}")).collect();
    let last_names: Vec<String> = (0..rows).map(|i| format!("Synth Last {i:04}")).collect();
    let departments: Vec<String> = (0..rows)
        .map(|i| format!("Cardiology/North Wing/Ward-{}", i % 16))
        .collect();
    let notes: Vec<String> = (0..rows)
        .map(|i| format!("routine follow up visit {} completed successfully", i % 100))
        .collect();
    let emails: Vec<&str> = vec!["placeholder@example.test"; rows];
    let summaries: Vec<&str> = vec!["placeholder"; rows];

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(first_names)),
            Arc::new(StringArray::from(last_names)),
            Arc::new(StringArray::from(departments)),
            Arc::new(StringArray::from(notes)),
            Arc::new(StringArray::from(emails)),
            Arc::new(StringArray::from(summaries)),
        ],
    )
    .expect("template bench batch");

    (meta, batch)
}

async fn build_template_transform(meta: &TableMeta, keys: &EnvelopeKeyProvider) -> DeidTransform {
    let table_id = meta.id.clone();
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-template".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id,
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new("first_name", ColumnRule::Keep),
                ColumnPolicy::new("last_name", ColumnRule::Keep),
                ColumnPolicy::new("department", ColumnRule::Keep),
                ColumnPolicy::new("notes", ColumnRule::Keep),
                ColumnPolicy::new(
                    "work_email",
                    ColumnRule::Template {
                        template: "{{ first_name | downcase | slice: 0, 1 }}.{{ last_name | downcase | replace: ' ', '-' }}@{{ department | split: '/', 0 | downcase }}.example.test".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
                ColumnPolicy::new(
                    "summary",
                    ColumnRule::Template {
                        template: "[{{ patient_id }}] {{ last_name | upcase }}, {{ first_name | capitalize }} - {{ notes | truncatewords: 3 }} ({{ department | split: '/', -1 | url_encode }})".to_owned(),
                        preserve_nulls: true,
                        on_null_reference: NullReferenceBehavior::Empty,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications: BTreeMap<String, ClassificationLabel> = meta
        .columns
        .iter()
        .map(|c| (c.name.clone(), ClassificationLabel::Public))
        .collect();

    let plan =
        PolicyCompiler::compile(&policy, meta, &classifications).expect("compile template policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build template transform")
}

async fn run_template_benches(keys: &EnvelopeKeyProvider) {
    let (meta, batch) = build_template_batch(ROWS_PER_BATCH);
    let transform = build_template_transform(&meta, keys).await;
    bench_scenario(
        "template_multi_placeholder_filters_4096",
        &transform,
        &batch,
    );
}

fn build_find_and_replace_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "find_and_replace_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Int64, false),
            col_meta(1, "webhook_url", LogicalType::Utf8, false),
            col_meta(2, "audit_note", LogicalType::Utf8, false),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, false),
        Field::new("webhook_url", DataType::Utf8, false),
        Field::new("audit_note", DataType::Utf8, false),
    ]));

    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(100_000 + i).expect("i64"))
        .collect();
    let urls: Vec<String> = (0..rows)
        .map(|i| {
            if i.is_multiple_of(10) {
                format!("https://partner.example.org/events/{i:06}")
            } else {
                format!("https://prod.example.test/hooks/{i:06}/prod.example.test/events")
            }
        })
        .collect();
    let notes: Vec<String> = (0..rows)
        .map(|i| {
            if i.is_multiple_of(10) {
                format!("routine status check #{i:06} completed")
            } else {
                format!(
                    "order-{:06} synced with order-{:06} at clinic-north",
                    i,
                    i + 1_000
                )
            }
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(urls)),
            Arc::new(StringArray::from(notes)),
        ],
    )
    .expect("find_and_replace bench batch");

    (meta, batch)
}

async fn build_find_and_replace_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    use_regex: bool,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let columns = if use_regex {
        vec![
            ColumnPolicy::new("patient_id", ColumnRule::Keep),
            ColumnPolicy::new("webhook_url", ColumnRule::Keep),
            ColumnPolicy::new(
                "audit_note",
                ColumnRule::FindAndReplace {
                    find: r"order-(\d+)".to_owned(),
                    replace: "order-REDACTED".to_owned(),
                    use_regex: true,
                },
            ),
        ]
    } else {
        vec![
            ColumnPolicy::new("patient_id", ColumnRule::Keep),
            ColumnPolicy::new(
                "webhook_url",
                ColumnRule::FindAndReplace {
                    find: "prod.example.test".to_owned(),
                    replace: "staging.example.test".to_owned(),
                    use_regex: false,
                },
            ),
            ColumnPolicy::new("audit_note", ColumnRule::Keep),
        ]
    };

    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: if use_regex {
            "pol-bench-find-and-replace-regex".to_owned()
        } else {
            "pol-bench-find-and-replace-literal".to_owned()
        },
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id,
            columns,
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications: BTreeMap<String, ClassificationLabel> = meta
        .columns
        .iter()
        .map(|c| (c.name.clone(), ClassificationLabel::Public))
        .collect();

    let plan = PolicyCompiler::compile(&policy, meta, &classifications)
        .expect("compile find_and_replace policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build find_and_replace transform")
}

async fn run_find_and_replace_benches(keys: &EnvelopeKeyProvider) {
    let (meta, batch) = build_find_and_replace_batch(ROWS_PER_BATCH);
    let t_literal = build_find_and_replace_transform(&meta, keys, false).await;
    bench_scenario("find_and_replace_literal_4096", &t_literal, &batch);

    let t_regex = build_find_and_replace_transform(&meta, keys, true).await;
    bench_scenario("find_and_replace_regex_4096", &t_regex, &batch);
}

fn build_algebraic_batch(rows: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "algebraic_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "id", LogicalType::Int64, false),
            col_meta(1, "qty", LogicalType::Int64, false),
            col_meta(2, "unit_cents", LogicalType::Int64, false),
            col_meta(3, "discount_cents", LogicalType::Int64, false),
            col_meta(4, "fee_cents", LogicalType::Int64, false),
            col_meta(5, "net_cents", LogicalType::Int64, false),
            col_meta(6, "price_f64", LogicalType::Float64, false),
            col_meta(7, "tax_rate_f64", LogicalType::Float64, false),
            col_meta(
                8,
                "dec_subtotal",
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
            col_meta(
                9,
                "dec_tax",
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
            col_meta(
                10,
                "dec_discount",
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
            col_meta(
                11,
                "dec_total",
                LogicalType::Decimal {
                    precision: 18,
                    scale: 2,
                },
                false,
            ),
            col_meta(12, "gross_f64", LogicalType::Float64, false),
        ],
        primary_key: vec!["id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("qty", DataType::Int64, false),
        Field::new("unit_cents", DataType::Int64, false),
        Field::new("discount_cents", DataType::Int64, false),
        Field::new("fee_cents", DataType::Int64, false),
        Field::new("net_cents", DataType::Int64, false),
        Field::new("price_f64", DataType::Float64, false),
        Field::new("tax_rate_f64", DataType::Float64, false),
        Field::new("dec_subtotal", DataType::Decimal128(18, 2), false),
        Field::new("dec_tax", DataType::Decimal128(18, 2), false),
        Field::new("dec_discount", DataType::Decimal128(18, 2), false),
        Field::new("dec_total", DataType::Decimal128(18, 2), false),
        Field::new("gross_f64", DataType::Float64, false),
    ]));

    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(100_000 + i).expect("i64"))
        .collect();
    let qty: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(1 + (i % 20)).expect("i64"))
        .collect();
    let unit_cents: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(500 + (i % 10_000)).expect("i64"))
        .collect();
    let discount_cents: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(i % 250).expect("i64"))
        .collect();
    let fee_cents: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(50 + (i % 100)).expect("i64"))
        .collect();
    let net_cents: Vec<i64> = vec![0; rows];
    let price_f64: Vec<f64> = (0..rows).map(|i| 12.5 + (i % 500) as f64 * 0.25).collect();
    let tax_rate_f64: Vec<f64> = (0..rows).map(|i| 1.05 + (i % 5) as f64 * 0.01).collect();
    let dec_subtotal: Vec<i128> = (0..rows)
        .map(|i| i128::try_from(10_000 + (i % 50_000)).expect("i128"))
        .collect();
    let dec_tax: Vec<i128> = (0..rows)
        .map(|i| i128::try_from(500 + (i % 2_500)).expect("i128"))
        .collect();
    let dec_discount: Vec<i128> = (0..rows)
        .map(|i| i128::try_from(100 + (i % 800)).expect("i128"))
        .collect();
    let dec_total: Vec<i128> = vec![0; rows];
    let gross_f64: Vec<f64> = vec![0.0; rows];

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(Int64Array::from(qty)),
            Arc::new(Int64Array::from(unit_cents)),
            Arc::new(Int64Array::from(discount_cents)),
            Arc::new(Int64Array::from(fee_cents)),
            Arc::new(Int64Array::from(net_cents)),
            Arc::new(Float64Array::from(price_f64)),
            Arc::new(Float64Array::from(tax_rate_f64)),
            Arc::new(
                Decimal128Array::from(dec_subtotal)
                    .with_precision_and_scale(18, 2)
                    .expect("dec_subtotal"),
            ),
            Arc::new(
                Decimal128Array::from(dec_tax)
                    .with_precision_and_scale(18, 2)
                    .expect("dec_tax"),
            ),
            Arc::new(
                Decimal128Array::from(dec_discount)
                    .with_precision_and_scale(18, 2)
                    .expect("dec_discount"),
            ),
            Arc::new(
                Decimal128Array::from(dec_total)
                    .with_precision_and_scale(18, 2)
                    .expect("dec_total"),
            ),
            Arc::new(Float64Array::from(gross_f64)),
        ],
    )
    .expect("algebraic bench batch");

    (meta, batch)
}

async fn build_algebraic_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    mode: &str,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let columns = vec![
        ColumnPolicy::new("id", ColumnRule::Keep),
        ColumnPolicy::new("qty", ColumnRule::Keep),
        ColumnPolicy::new("unit_cents", ColumnRule::Keep),
        ColumnPolicy::new("discount_cents", ColumnRule::Keep),
        ColumnPolicy::new("fee_cents", ColumnRule::Keep),
        ColumnPolicy::new(
            "net_cents",
            if mode == "int64" || mode == "mixed" {
                ColumnRule::Algebraic {
                    expression: "(qty * unit_cents) - discount_cents + fee_cents".to_owned(),
                    preserve_nulls: true,
                    on_null_reference: AlgebraicNullPolicy::PropagateNull,
                    on_divide_by_zero: DivisionByZeroBehavior::Null,
                }
            } else {
                ColumnRule::Keep
            },
        ),
        ColumnPolicy::new("price_f64", ColumnRule::Keep),
        ColumnPolicy::new("tax_rate_f64", ColumnRule::Keep),
        ColumnPolicy::new("dec_subtotal", ColumnRule::Keep),
        ColumnPolicy::new("dec_tax", ColumnRule::Keep),
        ColumnPolicy::new("dec_discount", ColumnRule::Keep),
        ColumnPolicy::new(
            "dec_total",
            if mode == "decimal128" || mode == "mixed" {
                ColumnRule::Algebraic {
                    expression: "dec_subtotal + dec_tax - dec_discount".to_owned(),
                    preserve_nulls: true,
                    on_null_reference: AlgebraicNullPolicy::PropagateNull,
                    on_divide_by_zero: DivisionByZeroBehavior::Null,
                }
            } else {
                ColumnRule::Keep
            },
        ),
        ColumnPolicy::new(
            "gross_f64",
            if mode == "float64" || mode == "mixed" {
                ColumnRule::Algebraic {
                    expression: "(price_f64 * tax_rate_f64) + dec_subtotal - dec_discount"
                        .to_owned(),
                    preserve_nulls: true,
                    on_null_reference: AlgebraicNullPolicy::PropagateNull,
                    on_divide_by_zero: DivisionByZeroBehavior::Null,
                }
            } else {
                ColumnRule::Keep
            },
        ),
    ];

    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: format!("pol-bench-algebraic-{mode}"),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id,
            columns,
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications: BTreeMap<String, ClassificationLabel> = meta
        .columns
        .iter()
        .map(|c| (c.name.clone(), ClassificationLabel::Public))
        .collect();

    let plan =
        PolicyCompiler::compile(&policy, meta, &classifications).expect("compile algebraic policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build algebraic transform")
}

async fn run_algebraic_benches(keys: &EnvelopeKeyProvider) {
    let (meta, batch) = build_algebraic_batch(ROWS_PER_BATCH);
    let t_int = build_algebraic_transform(&meta, keys, "int64").await;
    bench_scenario("algebraic_multi_sibling_int64_4096", &t_int, &batch);

    let t_f64 = build_algebraic_transform(&meta, keys, "float64").await;
    bench_scenario("algebraic_multi_sibling_float64_dec_4096", &t_f64, &batch);

    let t_dec = build_algebraic_transform(&meta, keys, "decimal128").await;
    bench_scenario("algebraic_multi_sibling_decimal128_4096", &t_dec, &batch);

    let t_mixed = build_algebraic_transform(&meta, keys, "mixed").await;
    bench_scenario("algebraic_multi_sibling_mixed_4096", &t_mixed, &batch);
}

fn build_continuous_batch(rows: usize, sparse_nulls: bool) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "continuous_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Int64, true),
            col_meta(1, "region", LogicalType::Utf8, false),
            col_meta(2, "dept", LogicalType::Utf8, false),
            col_meta(3, "category", LogicalType::Utf8, true),
            col_meta(4, "salary", LogicalType::Float64, true),
            col_meta(5, "bonus", LogicalType::Float64, true),
            col_meta(6, "age", LogicalType::Int64, true),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, true),
        Field::new("region", DataType::Utf8, false),
        Field::new("dept", DataType::Utf8, false),
        Field::new("category", DataType::Utf8, true),
        Field::new("salary", DataType::Float64, true),
        Field::new("bonus", DataType::Float64, true),
        Field::new("age", DataType::Int64, true),
    ]));

    let regions = ["North", "South", "East", "West"];
    let depts = ["Cardio", "Onc", "Ortho", "Neuro"];
    let cats = ["A", "B", "C", "D", "E", "F"];

    let patient_ids: Vec<Option<i64>> = (0..rows)
        .map(|i| {
            if i.is_multiple_of(10) {
                None
            } else {
                Some(i64::try_from(100_000 + i).expect("i64"))
            }
        })
        .collect();
    let region_vals: Vec<&str> = (0..rows).map(|i| regions[i % regions.len()]).collect();
    let dept_vals: Vec<&str> = (0..rows).map(|i| depts[(i / 4) % depts.len()]).collect();
    let cat_vals: Vec<Option<&str>> = (0..rows).map(|i| Some(cats[i % cats.len()])).collect();
    let salary_vals: Vec<Option<f64>> = (0..rows)
        .map(|i| {
            if sparse_nulls && !i.is_multiple_of(10) {
                None
            } else {
                Some(50_000.0 + (i % 500) as f64 * 125.0)
            }
        })
        .collect();
    let bonus_vals: Vec<Option<f64>> = (0..rows)
        .map(|i| {
            if sparse_nulls && !i.is_multiple_of(10) {
                None
            } else {
                Some(5_000.0 + (i % 500) as f64 * 15.0)
            }
        })
        .collect();
    let age_vals: Vec<Option<i64>> = (0..rows)
        .map(|i| {
            if sparse_nulls && !i.is_multiple_of(10) {
                None
            } else {
                Some(i64::try_from(22 + (i % 55)).expect("i64"))
            }
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(patient_ids)),
            Arc::new(StringArray::from(region_vals)),
            Arc::new(StringArray::from(dept_vals)),
            Arc::new(StringArray::from(cat_vals)),
            Arc::new(Float64Array::from(salary_vals)),
            Arc::new(Float64Array::from(bonus_vals)),
            Arc::new(Int64Array::from(age_vals)),
        ],
    )
    .expect("continuous bench batch");

    (meta, batch)
}

async fn build_continuous_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    partitioned: bool,
    consistent: bool,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let part_by = if partitioned {
        vec!["region".to_owned(), "dept".to_owned()]
    } else {
        vec![]
    };
    let key_ref = if consistent {
        Some(KEY_TOKENIZE.to_owned())
    } else {
        None
    };

    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: format!("pol-bench-continuous-{partitioned}-{consistent}"),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new("region", ColumnRule::Keep),
                ColumnPolicy::new("dept", ColumnRule::Keep),
                ColumnPolicy::new(
                    "category",
                    ColumnRule::Categorical {
                        max_categories: Some(64),
                        consistent: false,
                        key_ref: None,
                        consistent_with: None,
                        partition_by: part_by.clone(),
                        max_partitions: Some(64),
                        differential_privacy: false,
                        dp_epsilon: None,
                        dp_min_category_count: None,
                    },
                ),
                ColumnPolicy::new(
                    "salary",
                    ColumnRule::Continuous {
                        link_group: Some("comp".to_owned()),
                        partition_by: part_by.clone(),
                        max_partitions: Some(64),
                        min: Some(FiniteF64::new(0.0).expect("finite")),
                        max: Some(FiniteF64::new(500_000.0).expect("finite")),
                        differential_privacy: false,
                        epsilon: None,
                        min_partition_size: None,
                        consistent,
                        key_ref: key_ref.clone(),
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
                ColumnPolicy::new(
                    "bonus",
                    ColumnRule::Continuous {
                        link_group: Some("comp".to_owned()),
                        partition_by: part_by.clone(),
                        max_partitions: Some(64),
                        min: Some(FiniteF64::new(0.0).expect("finite")),
                        max: Some(FiniteF64::new(100_000.0).expect("finite")),
                        differential_privacy: false,
                        epsilon: None,
                        min_partition_size: None,
                        consistent,
                        key_ref: key_ref.clone(),
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
                ColumnPolicy::new(
                    "age",
                    ColumnRule::Continuous {
                        link_group: None,
                        partition_by: part_by,
                        max_partitions: Some(64),
                        min: Some(FiniteF64::new(18.0).expect("finite")),
                        max: Some(FiniteF64::new(100.0).expect("finite")),
                        differential_privacy: false,
                        epsilon: None,
                        min_partition_size: None,
                        consistent,
                        key_ref,
                        consistent_with: None,
                        preserve_nulls: true,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications: BTreeMap<String, ClassificationLabel> = meta
        .columns
        .iter()
        .map(|c| (c.name.clone(), ClassificationLabel::Public))
        .collect();

    let plan = PolicyCompiler::compile(&policy, meta, &classifications)
        .expect("compile continuous policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build continuous transform")
}

async fn bench_continuous_profile_batch_scenario(
    name: &str,
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    batch: &RecordBatch,
    partitioned: bool,
) {
    let mut warmup_t = build_continuous_transform(meta, keys, partitioned, false).await;
    for _ in 0..WARMUP_ITERS {
        warmup_t.profile_batch(batch).expect("warmup profile");
    }

    let mut total_elapsed = std::time::Duration::ZERO;
    for _ in 0..BENCH_ITERS {
        let mut t = build_continuous_transform(meta, keys, partitioned, false).await;
        let start = Instant::now();
        t.profile_batch(batch).expect("bench profile");
        total_elapsed += start.elapsed();
        black_box(t);
    }

    let total_rows = (batch.num_rows() * BENCH_ITERS) as f64;
    let ms_per_batch = (total_elapsed.as_secs_f64() * 1000.0) / BENCH_ITERS as f64;
    let rows_per_sec = total_rows / total_elapsed.as_secs_f64();
    println!("  {name:<42} | {ms_per_batch:7.3} ms/batch | {rows_per_sec:12.0} rows/sec");
}

fn bench_continuous_profiler_direct(name: &str, batch: &RecordBatch, partitioned: bool) {
    let salary = batch.column(4).as_ref();
    let bonus = batch.column(5).as_ref();
    let region = batch.column(1).as_ref();
    let dept = batch.column(2).as_ref();
    let parts: Vec<&dyn arrow_array::Array> = if partitioned {
        vec![region, dept]
    } else {
        vec![]
    };

    for _ in 0..WARMUP_ITERS {
        let mut p = ContinuousProfiler::new(ContinuousProfilerConfig {
            columns: vec!["salary".to_owned(), "bonus".to_owned()],
            bounds: vec![(Some(0.0), Some(500_000.0)), (Some(0.0), Some(100_000.0))],
            max_partitions: 64,
            differential_privacy: false,
            epsilon: 1.0,
            min_partition_size: 25,
        });
        p.observe_arrays_with_partitions(&[salary, bonus], &parts)
            .expect("warmup observe");
        black_box(p);
    }

    let start = Instant::now();
    for _ in 0..BENCH_ITERS {
        let mut p = ContinuousProfiler::new(ContinuousProfilerConfig {
            columns: vec!["salary".to_owned(), "bonus".to_owned()],
            bounds: vec![(Some(0.0), Some(500_000.0)), (Some(0.0), Some(100_000.0))],
            max_partitions: 64,
            differential_privacy: false,
            epsilon: 1.0,
            min_partition_size: 25,
        });
        p.observe_arrays_with_partitions(&[salary, bonus], &parts)
            .expect("bench observe");
        black_box(p);
    }
    let elapsed = start.elapsed();
    let total_rows = (batch.num_rows() * BENCH_ITERS) as f64;
    let ms_per_batch = (elapsed.as_secs_f64() * 1000.0) / BENCH_ITERS as f64;
    let rows_per_sec = total_rows / elapsed.as_secs_f64();
    println!("  {name:<42} | {ms_per_batch:7.3} ms/batch | {rows_per_sec:12.0} rows/sec");
}

async fn run_continuous_benches(keys: &EnvelopeKeyProvider) {
    let (meta_dense, batch_dense) = build_continuous_batch(ROWS_PER_BATCH, false);
    let (meta_sparse, batch_sparse) = build_continuous_batch(ROWS_PER_BATCH, true);

    bench_continuous_profiler_direct("continuous_pass1_direct_unpart_4096", &batch_dense, false);
    bench_continuous_profiler_direct("continuous_pass1_direct_part_4096", &batch_dense, true);

    bench_continuous_profile_batch_scenario(
        "continuous_pass1_batch_unpart_4096",
        &meta_dense,
        keys,
        &batch_dense,
        false,
    )
    .await;
    bench_continuous_profile_batch_scenario(
        "continuous_pass1_batch_part_shared_4096",
        &meta_dense,
        keys,
        &batch_dense,
        true,
    )
    .await;

    for (label, meta, batch, partitioned, consistent) in [
        (
            "continuous_pass2_unpart_unkeyed_4096",
            &meta_dense,
            &batch_dense,
            false,
            false,
        ),
        (
            "continuous_pass2_unpart_keyed_4096",
            &meta_dense,
            &batch_dense,
            false,
            true,
        ),
        (
            "continuous_pass2_part_keyed_4096",
            &meta_dense,
            &batch_dense,
            true,
            true,
        ),
        (
            "continuous_pass2_sparse_null_keyed_4096",
            &meta_sparse,
            &batch_sparse,
            false,
            true,
        ),
        (
            "continuous_pass2_sparse_null_unkeyed_4096",
            &meta_sparse,
            &batch_sparse,
            false,
            false,
        ),
    ] {
        let mut t = build_continuous_transform(meta, keys, partitioned, consistent).await;
        t.profile_batch(batch).expect("profile continuous");
        t.finalize_continuous_profiles()
            .expect("finalize continuous");
        bench_scenario(label, &t, batch);
    }
}

fn build_wide_csv_batch(rows: usize, fields_per_row: usize) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "csv_wide_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "row_id", LogicalType::Int64, false),
            col_meta(1, "csv_payload", LogicalType::Utf8, false),
        ],
        primary_key: vec!["row_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };
    let schema = Arc::new(Schema::new(vec![
        Field::new("row_id", DataType::Int64, false),
        Field::new("csv_payload", DataType::Utf8, false),
    ]));
    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(i + 1).expect("i64"))
        .collect();
    let payloads: Vec<String> = (0..rows)
        .map(|r| {
            let mut row = String::with_capacity(fields_per_row * 16);
            for f in 0..fields_per_row {
                if f > 0 {
                    row.push(',');
                }
                if f % 16 == 3 {
                    row.push_str(&format!("\"Field {r}-{f}, quoted\""));
                } else {
                    row.push_str(&format!("val_{r:04}_{f:03}"));
                }
            }
            row
        })
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(payloads)),
        ],
    )
    .expect("wide csv bench batch");
    (meta, batch)
}

async fn build_wide_csv_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    rule_count: usize,
    budget: Option<Arc<ByteBudget>>,
) -> DeidTransform {
    let index_rules: Vec<CsvIndexMaskRule> = (0..rule_count)
        .map(|i| CsvIndexMaskRule {
            index: i * 2,
            rule: Box::new(ColumnRule::Redact {
                mask_char: '*',
                keep_last: 4,
            }),
        })
        .collect();
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: format!("pol-bench-csv-wide-{rule_count}"),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: meta.id.clone(),
            columns: vec![
                ColumnPolicy::new("row_id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "csv_payload",
                    ColumnRule::CsvMask {
                        delimiter: ',',
                        quote_char: Some('"'),
                        preserve_quotes: true,
                        index_rules,
                        default_rule: None,
                        on_parse_error: ParseErrorFallback::Null,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: None,
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };
    let classifications: BTreeMap<String, ClassificationLabel> = meta
        .columns
        .iter()
        .map(|c| (c.name.clone(), ClassificationLabel::Public))
        .collect();
    let plan =
        PolicyCompiler::compile(&policy, meta, &classifications).expect("compile csv wide policy");
    let transform = DeidTransform::from_plan(plan, keys)
        .await
        .expect("build csv wide transform");
    match budget {
        Some(b) => transform.with_byte_budget(b),
        None => transform,
    }
}

async fn run_csv_mask_benches(keys: &EnvelopeKeyProvider) {
    let (meta, batch) = build_wide_csv_batch(SEMI_STRUCTURED_ROWS_PER_BATCH, 128);
    let t_unbudgeted = build_wide_csv_transform(&meta, keys, 64, None).await;
    bench_scenario("csv_mask_wide_128fields_64rules", &t_unbudgeted, &batch);

    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).expect("csv bench budget"));
    let t_budgeted = build_wide_csv_transform(&meta, keys, 64, Some(budget)).await;
    bench_scenario(
        "csv_mask_wide_128fields_64rules_budgeted",
        &t_budgeted,
        &batch,
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");

    rt.block_on(async {
        let keys = build_key_provider().await;

        println!(
            "=== unbak-deid deid_batch_throughput benchmark (rows/batch={ROWS_PER_BATCH}, semi_structured_rows/batch={SEMI_STRUCTURED_ROWS_PER_BATCH}, iters={BENCH_ITERS}) ==="
        );

        // 1. Multi-date-column clinical batch with Int64 entity keys (no conditional rules).
        let (meta_i64, batch_i64) = build_clinical_batch(ROWS_PER_BATCH, false);
        let t_i64 = build_transform(&meta_i64, &keys, vec![]).await;
        bench_scenario("multi_date_int64_keys", &t_i64, &batch_i64);

        // 2. Multi-date-column clinical batch with Utf8 entity keys (no conditional rules).
        let (meta_str, batch_str) = build_clinical_batch(ROWS_PER_BATCH, true);
        let t_str = build_transform(&meta_str, &keys, vec![]).await;
        bench_scenario("multi_date_utf8_keys", &t_str, &batch_str);

        // 3. Sparse ConditionalColumn override (2% matching rows) + zero-match override (0%).
        let sparse_rules = vec![
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("program_flag = 'VIP'").expect("vip pred"),
                column: "ssn".to_owned(),
                rule: ColumnRule::Tokenize {
                    key_ref: KEY_TOKENIZE.to_owned(),
                    format_preserving: true,
                },
            },
            RowRule::ConditionalColumn {
                when: RowPredicate::parse("program_flag = 'NEVER_MATCHES'").expect("zero pred"),
                column: "first_name".to_owned(),
                rule: ColumnRule::Fake {
                    key_ref: KEY_FAKE.to_owned(),
                    kind: FakeKind::FullName,
                    link_group: None,
                 consistent_with: None,
email_domain: None, },
            },
        ];
        let t_sparse = build_transform(&meta_i64, &keys, sparse_rules).await;
        bench_scenario("multi_date_int64_sparse_and_zero_cond", &t_sparse, &batch_i64);

        // 3b. Zero-match ExcludeWhen row exclusion (0% matching rows).
        let zero_exclude_rules = vec![RowRule::ExcludeWhen(
            RowPredicate::parse("program_flag = 'NEVER_MATCHES'").expect("zero exclude pred"),
        )];
        let t_zero_exclude = build_transform(&meta_i64, &keys, zero_exclude_rules.clone()).await;
        bench_scenario(
            "multi_date_int64_zero_match_exclude",
            &t_zero_exclude,
            &batch_i64,
        );

        let build_keep_exclude_transform = |policy_id: &str, row_rules: Vec<RowRule>| {
            let policy = PolicySpec {
                virtual_foreign_keys: Vec::new(),
                subsetting: None,
                id: policy_id.to_owned(),
                version: 1,
                state: PolicyState::Approved,
                environment: EnvironmentTag::LowerEnv,
                tables: vec![TablePolicy {
                    incremental: None,
                    mode: unbak_policy::TableMode::DeIdentify,
                    table: meta_i64.id.clone(),
                    columns: meta_i64
                        .columns
                        .iter()
                        .map(|c| ColumnPolicy::new(&c.name, ColumnRule::Keep))
                        .collect(),
                    row_rules,
                    entity_binding: None,
                    extra_entity_keys: BTreeMap::new(),
                    where_filter: None,
                }],
            };
            let classifications: BTreeMap<String, ClassificationLabel> = meta_i64
                .columns
                .iter()
                .map(|c| (c.name.clone(), ClassificationLabel::Public))
                .collect();
            let plan = PolicyCompiler::compile(&policy, &meta_i64, &classifications)
                .expect("compile keep policy");
            DeidTransform::from_plan(plan, &keys)
        };

        let t_zero_exclude_keep =
            build_keep_exclude_transform("pol-bench-zero-exclude-keep", zero_exclude_rules)
                .await
                .expect("build keep transform");
        bench_scenario(
            "zero_match_exclude_keep_9cols",
            &t_zero_exclude_keep,
            &batch_i64,
        );

        // 3c. Partial-match ExcludeWhen row exclusions (single and multi-predicate).
        let partial_single_rules = vec![RowRule::ExcludeWhen(
            RowPredicate::parse("program_flag = 'VIP'").expect("partial single exclude pred"),
        )];
        let t_partial_single =
            build_keep_exclude_transform("pol-bench-partial-single-exclude", partial_single_rules)
                .await
                .expect("build partial single exclude transform");
        bench_scenario(
            "partial_exclude_single_keep_9cols",
            &t_partial_single,
            &batch_i64,
        );

        let partial_multi_rules = vec![
            RowRule::ExcludeWhen(
                RowPredicate::parse("program_flag = 'VIP'").expect("partial multi pred 1"),
            ),
            RowRule::ExcludeWhen(
                RowPredicate::parse("patient_id >= 103000").expect("partial multi pred 2"),
            ),
        ];
        let t_partial_multi =
            build_keep_exclude_transform("pol-bench-partial-multi-exclude", partial_multi_rules)
                .await
                .expect("build partial multi exclude transform");
        bench_scenario(
            "partial_exclude_multi_keep_9cols",
            &t_partial_multi,
            &batch_i64,
        );

        // 4. Multi-batch semi-structured JSON + XML workloads with Tokenize (std + FPE), Fake, and DateShift.
        let (meta_semi, batch_semi) = build_semi_structured_batch(SEMI_STRUCTURED_ROWS_PER_BATCH);
        let t_json = build_semi_structured_transform(&meta_semi, &keys, true, false).await;
        bench_scenario("semi_structured_json_multi_leaf", &t_json, &batch_semi);

        let t_xml = build_semi_structured_transform(&meta_semi, &keys, false, true).await;
        bench_scenario("semi_structured_xml_multi_leaf", &t_xml, &batch_semi);

        let (meta_leaf, batch_leaf) = build_leaf_rules_batch(SEMI_STRUCTURED_ROWS_PER_BATCH);
        let t_leaf = build_leaf_rules_transform(&meta_leaf, &keys).await;
        bench_scenario("leaf_rules_json_xml_regex", &t_leaf, &batch_leaf);

        let (meta_wc_json, batch_wc_json) =
            build_json_wildcard_array_batch(SEMI_STRUCTURED_ROWS_PER_BATCH);
        let t_wc_json = build_json_wildcard_array_transform(&meta_wc_json, &keys).await;
        bench_scenario(
            "semi_structured_json_wildcard_arrays",
            &t_wc_json,
            &batch_wc_json,
        );

        // 5. Linked fake-group workloads (columnar-only and columnar + JSON leaves sharing a group).
        let (meta_lf, batch_lf) = build_linked_fake_batch(ROWS_PER_BATCH, false);
        let t_lf = build_linked_fake_transform(&meta_lf, &keys, false).await;
        bench_scenario("linked_fake_columnar_4cols", &t_lf, &batch_lf);

        let (meta_lf_json, batch_lf_json) =
            build_linked_fake_batch(SEMI_STRUCTURED_ROWS_PER_BATCH, true);
        let t_lf_json = build_linked_fake_transform(&meta_lf_json, &keys, true).await;
        bench_scenario("linked_fake_columnar_and_json_7rules", &t_lf_json, &batch_lf_json);

        // 6. Wide-table, rule-heavy workload (200 columns, 50 conditional rules).
        let (meta_wide, batch_wide) =
            build_wide_table_batch(WIDE_TABLE_ROWS_PER_BATCH, WIDE_TABLE_COLUMNS);
        let t_wide =
            build_wide_table_transform(&meta_wide, &keys, WIDE_TABLE_CONDITIONAL_RULES).await;
        bench_scenario("wide_table_200cols_50rules", &t_wide, &batch_wide);

        // 7. Ordered capture-group regex_mask workloads (replace_all true/false and Redact fallback).
        let (meta_rm_match, batch_rm_match) = build_regex_mask_batch(ROWS_PER_BATCH, true);
        let t_rm_all =
            build_regex_mask_transform(&meta_rm_match, &keys, true, NoMatchFallback::Redact).await;
        bench_scenario("regex_mask_replace_all_multi_match", &t_rm_all, &batch_rm_match);

        let t_rm_first =
            build_regex_mask_transform(&meta_rm_match, &keys, false, NoMatchFallback::Redact).await;
        bench_scenario("regex_mask_first_match_only", &t_rm_first, &batch_rm_match);

        let (meta_rm_nomatch, batch_rm_nomatch) = build_regex_mask_batch(ROWS_PER_BATCH, false);
        let t_rm_redact =
            build_regex_mask_transform(&meta_rm_nomatch, &keys, true, NoMatchFallback::Redact)
                .await;
        bench_scenario("regex_mask_no_match_redact", &t_rm_redact, &batch_rm_nomatch);

        let (meta_rm_multi, batch_rm_multi) =
            build_regex_mask_multi_rule_low_match_batch(ROWS_PER_BATCH);
        let t_rm_multi = build_regex_mask_multi_rule_transform(&meta_rm_multi, &keys).await;
        bench_scenario(
            "regex_mask_multi_rule_8_low_match",
            &t_rm_multi,
            &batch_rm_multi,
        );

        // 8. Multi-override single-column workloads (K = 1, 4, 8; disjoint sparse & overlapping dense).
        let (meta_mo, batch_mo) = build_multi_override_batch(ROWS_PER_BATCH);
        for k in [1_usize, 4, 8] {
            let t_sparse = build_multi_override_transform(&meta_mo, &keys, k, false).await;
            bench_scenario(
                &format!("multi_override_disjoint_sparse_k{k}"),
                &t_sparse,
                &batch_mo,
            );
            let t_dense = build_multi_override_transform(&meta_mo, &keys, k, true).await;
            bench_scenario(
                &format!("multi_override_overlapping_dense_k{k}"),
                &t_dense,
                &batch_mo,
            );
        }

        // 9. Multi-rule (1, 8, 32, 64) nested ~50-node JSON and XML path-trie benchmarks (4,096 rows).
        run_multi_rule_semi_structured_benches(&keys).await;

        // 10. Unkeyed categorical, custom_categorical, JSON leaf custom_categorical, and Pass 1 profiling.
        run_categorical_benches(&keys).await;

        // 11. Typed Constant replacement across primitive, decimal, string, and UUID columns.
        run_constant_benches(&keys).await;

        // 12. Small-batch wide-table keyed columnar HMAC prefixes and shared unkeyed scramble CSPRNG.
        run_wide_small_batch_columnar_hmac_benches(&keys).await;

        // 13. Linked-member EntityLinkMap + Int64 RedactedKeyArena multi-date clinical batch.
        run_linked_member_bench(&keys).await;

        // 14. Multi-placeholder ColumnRule::Template with Liquid filters on 4,096-row batches.
        run_template_benches(&keys).await;

        // 15. Literal and regex ColumnRule::FindAndReplace on 4,096-row batches.
        run_find_and_replace_benches(&keys).await;

        // 16. Multi-sibling ColumnRule::Algebraic over Int64, Float64, and Decimal128 batches.
        run_algebraic_benches(&keys).await;

        // 17. Continuous Pass 1 profiling and Pass 2 sampling (unpartitioned, partitioned, sparse-null).
        run_continuous_benches(&keys).await;

        // 18. Wide CSV masking (128 fields/row, 64 index rules, with and without active ByteBudget).
        run_csv_mask_benches(&keys).await;

        // 19. Geo Pass 1 profiling and Pass 2 resampling (dense, repeated keys, sparse/all-null preserved).
        run_geo_benches(&keys).await;

        // 20. ArrayMap vectorized happy path vs single-element error recovery (bisection).
        run_array_map_error_recovery_benches(&keys).await;
    });
}

fn build_geo_batch(
    rows: usize,
    null_every: Option<usize>,
    unique_entities: usize,
) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "geo_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Utf8, false),
            col_meta(1, "lat", LogicalType::Float64, true),
            col_meta(2, "lon", LogicalType::Float64, true),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Utf8, false),
        Field::new("lat", DataType::Float64, true),
        Field::new("lon", DataType::Float64, true),
    ]));

    let keys: Vec<String> = (0..rows)
        .map(|i| format!("PAT-{:08}", i % unique_entities.max(1)))
        .collect();
    let lats: Vec<Option<f64>> = (0..rows)
        .map(|i| match null_every {
            Some(1) => None,
            Some(step) if i % step != 0 => None,
            _ => Some(37.7749 + ((i % 200) as f64) * 0.0001),
        })
        .collect();
    let lons: Vec<Option<f64>> = (0..rows)
        .map(|i| match null_every {
            Some(1) => None,
            Some(step) if i % step != 0 => None,
            _ => Some(-122.4194 + ((i % 200) as f64) * 0.0001),
        })
        .collect();

    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(keys)),
            Arc::new(Float64Array::from(lats)),
            Arc::new(Float64Array::from(lons)),
        ],
    )
    .expect("geo bench batch");

    (meta, batch)
}

async fn build_geo_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    consistent: bool,
    preserve_nulls: bool,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let key_ref = consistent.then(|| KEY_TOKENIZE.to_owned());
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-geo".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Drop),
                ColumnPolicy::new(
                    "lat",
                    ColumnRule::Geo {
                        role: GeoRole::Latitude,
                        geo_group: "home_geo".to_owned(),
                        grid_size_km: FiniteF64::new(4.9).expect("finite grid"),
                        min_cell_count: 15,
                        consistent,
                        key_ref: key_ref.clone(),
                        consistent_with: None,
                        preserve_nulls,
                    },
                ),
                ColumnPolicy::new(
                    "lon",
                    ColumnRule::Geo {
                        role: GeoRole::Longitude,
                        geo_group: "home_geo".to_owned(),
                        grid_size_km: FiniteF64::new(4.9).expect("finite grid"),
                        min_cell_count: 15,
                        consistent,
                        key_ref,
                        consistent_with: None,
                        preserve_nulls,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::PhiDirect),
        ("lat".to_owned(), ClassificationLabel::PhiQuasi),
        ("lon".to_owned(), ClassificationLabel::PhiQuasi),
    ]);

    let plan =
        PolicyCompiler::compile(&policy, meta, &classifications).expect("compile geo policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build geo transform")
}

fn bench_geo_profiler_direct(name: &str, batch: &RecordBatch) {
    if let Some(filter) = std::env::args().nth(1)
        && !filter.starts_with('-')
        && !name.contains(&filter)
    {
        return;
    }
    let lat = batch.column(1).as_ref();
    let lon = batch.column(2).as_ref();

    for _ in 0..WARMUP_ITERS {
        let mut p = GeoProfiler::new("home_geo", 4.9, 15);
        p.observe_pair_arrays("lat", lat, "lon", lon)
            .expect("warmup geo observe");
        black_box(p);
    }

    let start = Instant::now();
    for _ in 0..BENCH_ITERS {
        let mut p = GeoProfiler::new("home_geo", 4.9, 15);
        p.observe_pair_arrays("lat", lat, "lon", lon)
            .expect("bench geo observe");
        black_box(p);
    }
    let elapsed = start.elapsed();
    let total_rows = (batch.num_rows() * BENCH_ITERS) as f64;
    let ms_per_batch = (elapsed.as_secs_f64() * 1000.0) / BENCH_ITERS as f64;
    let rows_per_sec = total_rows / elapsed.as_secs_f64();
    println!("  {name:<42} | {ms_per_batch:7.3} ms/batch | {rows_per_sec:12.0} rows/sec");
}

async fn run_geo_benches(keys: &EnvelopeKeyProvider) {
    let (meta_dense, batch_dense) = build_geo_batch(ROWS_PER_BATCH, None, ROWS_PER_BATCH);
    let (meta_repeat, batch_repeat) = build_geo_batch(ROWS_PER_BATCH, None, 64);
    let (meta_all_null, batch_all_null) = build_geo_batch(ROWS_PER_BATCH, Some(1), 64);

    bench_geo_profiler_direct("geo_pass1_direct_dense_4096", &batch_dense);

    for (label, meta, profile_batch, apply_batch, consistent) in [
        (
            "geo_pass2_consistent_unique_4096",
            &meta_dense,
            &batch_dense,
            &batch_dense,
            true,
        ),
        (
            "geo_pass2_consistent_repeat64_4096",
            &meta_repeat,
            &batch_repeat,
            &batch_repeat,
            true,
        ),
        (
            "geo_pass2_nonconsistent_dense_4096",
            &meta_dense,
            &batch_dense,
            &batch_dense,
            false,
        ),
        (
            "geo_pass2_consistent_all_null_4096",
            &meta_all_null,
            &batch_dense,
            &batch_all_null,
            true,
        ),
        (
            "geo_pass2_nonconsistent_all_null_4096",
            &meta_all_null,
            &batch_dense,
            &batch_all_null,
            false,
        ),
    ] {
        let mut t = build_geo_transform(meta, keys, consistent, true).await;
        t.profile_batch(profile_batch).expect("profile geo");
        t.finalize_categorical_profiles().expect("finalize geo");
        bench_scenario(label, &t, apply_batch);
    }
}

fn build_array_map_json_batch(
    rows: usize,
    elems_per_row: usize,
    malformed_elem_idx: Option<usize>,
) -> (TableMeta, RecordBatch) {
    let table_id = TableId::new("dbo", "array_map_bench");
    let meta = TableMeta {
        id: table_id,
        columns: vec![
            col_meta(0, "patient_id", LogicalType::Int64, false),
            col_meta(
                1,
                "payloads",
                LogicalType::list(LogicalType::Utf8).expect("list type"),
                true,
            ),
        ],
        primary_key: vec!["patient_id".to_owned()],
        foreign_keys: vec![],
        estimated_rows: Some(rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(vec![
        Field::new("patient_id", DataType::Int64, false),
        Field::new(
            "payloads",
            DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
            true,
        ),
    ]));

    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(100_000 + i).expect("i64"))
        .collect();
    let mut builder = ListBuilder::new(StringBuilder::new());
    let mut flat_idx = 0_usize;
    for row_idx in 0..rows {
        for elem_idx in 0..elems_per_row {
            if malformed_elem_idx == Some(flat_idx) {
                builder.values().append_value("not-valid-json");
            } else {
                builder.values().append_value(format!(
                    r#"{{"mrn":"MRN-{row_idx:05}-{elem_idx}","dept":"cardiology"}}"#
                ));
            }
            flat_idx += 1;
        }
        builder.append(true);
    }

    let batch = RecordBatch::try_new(
        schema,
        vec![Arc::new(Int64Array::from(ids)), Arc::new(builder.finish())],
    )
    .expect("array_map bench batch");

    (meta, batch)
}

async fn build_array_map_json_transform(
    meta: &TableMeta,
    keys: &EnvelopeKeyProvider,
    on_element_error: ParseErrorFallback,
) -> DeidTransform {
    let table_id = meta.id.clone();
    let policy = PolicySpec {
        virtual_foreign_keys: Vec::new(),
        subsetting: None,
        id: "pol-bench-array-map".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
            incremental: None,
            mode: unbak_policy::TableMode::DeIdentify,
            table: table_id.clone(),
            columns: vec![
                ColumnPolicy::new("patient_id", ColumnRule::Keep),
                ColumnPolicy::new(
                    "payloads",
                    ColumnRule::ArrayMap {
                        element_rule: Box::new(ColumnRule::JsonMask {
                            path_rules: vec![PathMaskRule {
                                path: "$.mrn".to_owned(),
                                rule: Box::new(ColumnRule::Redact {
                                    mask_char: '*',
                                    keep_last: 0,
                                }),
                            }],
                            on_parse_error: ParseErrorFallback::FailRun,
                        }),
                        preserve_null_elements: true,
                        on_element_error,
                    },
                ),
            ],
            row_rules: vec![],
            entity_binding: Some(EntityBinding {
                table: table_id,
                primary_entity: EntityType::Patient,
                key_column: "patient_id".to_owned(),
                link_entity: None,
            }),
            extra_entity_keys: BTreeMap::new(),
            where_filter: None,
        }],
    };

    let classifications = BTreeMap::from([
        ("patient_id".to_owned(), ClassificationLabel::Public),
        ("payloads".to_owned(), ClassificationLabel::PhiDirect),
    ]);

    let plan =
        PolicyCompiler::compile(&policy, meta, &classifications).expect("compile array_map policy");
    DeidTransform::from_plan(plan, keys)
        .await
        .expect("build array_map transform")
}

async fn run_array_map_error_recovery_benches(keys: &EnvelopeKeyProvider) {
    // 1,024 rows x 4 JSON elements = 4,096 flattened elements.
    let elems_per_row = 4;
    let total_elems = SEMI_STRUCTURED_ROWS_PER_BATCH * elems_per_row;
    let (meta_clean, batch_clean) =
        build_array_map_json_batch(SEMI_STRUCTURED_ROWS_PER_BATCH, elems_per_row, None);
    let (meta_single_err, batch_single_err) = build_array_map_json_batch(
        SEMI_STRUCTURED_ROWS_PER_BATCH,
        elems_per_row,
        Some(total_elems / 2 + 13),
    );

    let t_clean = build_array_map_json_transform(&meta_clean, keys, ParseErrorFallback::Null).await;
    bench_scenario("array_map_json_4096elems_clean", &t_clean, &batch_clean);

    let t_single_err =
        build_array_map_json_transform(&meta_single_err, keys, ParseErrorFallback::Null).await;
    bench_scenario(
        "array_map_json_4096elems_single_error_null",
        &t_single_err,
        &batch_single_err,
    );
}
