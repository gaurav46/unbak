//! Targeted batch throughput benchmark for `unbak-deid` covering:
//! - Multi-date-column batches (`dob`, `admit_date`, `discharge_date`) sharing an entity key
//! - Both integer (`Int64`) and string (`Utf8`) entity keys
//! - Partial redaction (`Redact`), HIPAA Safe Harbor ZIP3 generalization, fakes, and tokenization
//! - Sparse, zero-match, and full-match `ConditionalColumn` overrides
//!
//! Run with:
//! `cargo bench -p unbak-deid --bench deid_batch_throughput`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::cast_precision_loss)]

use std::collections::BTreeMap;
use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_array::{Date32Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use unbak_core::{ColumnMeta, TableId, TableMeta, Transform};
use unbak_deid::DeidTransform;
use unbak_keys::{EnvelopeKeyProvider, FileKekProvider};
use unbak_policy::{
    ClassificationLabel, ColumnPolicy, ColumnRule, EntityBinding, EntityType, EnvironmentTag,
    FakeKind, GeneralizeMode, PolicyCompiler, PolicySpec, PolicyState, RowPredicate, RowRule,
    TablePolicy,
};
use unbak_types::{LogicalType, NativeType};

const KEY_TOKENIZE: &str = "bench-tok";
const KEY_FAKE: &str = "bench-fake";
const KEY_SHIFT: &str = "bench-shift";

const ROWS_PER_BATCH: usize = 4_096;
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
            if i % 20 == 0 {
                format!("036{:02}", i % 100) // low-pop ZIP3 -> "000"
            } else {
                format!("{:05}", 10_000 + (i % 89_000))
            }
        })
        .collect();
    let dobs: Vec<i32> = (0..rows)
        .map(|i| {
            if i % 25 == 0 {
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
        .map(|i| if i % 50 == 0 { "VIP" } else { "STD" })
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
        subsetting: None,
        id: "pol-bench-clinical".to_owned(),
        version: 1,
        state: PolicyState::Approved,
        environment: EnvironmentTag::LowerEnv,
        tables: vec![TablePolicy {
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
                    },
                ),
                ColumnPolicy::new(
                    "last_name",
                    ColumnRule::Fake {
                        key_ref: KEY_FAKE.to_owned(),
                        kind: FakeKind::LastName,
                        link_group: None,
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
                    },
                ),
                ColumnPolicy::new(
                    "admit_date",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
                    },
                ),
                ColumnPolicy::new(
                    "discharge_date",
                    ColumnRule::DateShift {
                        key_ref: KEY_SHIFT.to_owned(),
                        max_days: 180,
                        entity_type: None,
                        generalize_over_89: false,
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

fn bench_scenario(label: &str, transform: &DeidTransform, batch: &RecordBatch) {
    for _ in 0..WARMUP_ITERS {
        let out = transform.apply(batch.clone()).expect("warmup apply");
        black_box(out);
    }

    let start = Instant::now();
    for _ in 0..BENCH_ITERS {
        let out = transform.apply(batch.clone()).expect("bench apply");
        black_box(out);
    }
    let elapsed = start.elapsed();
    let total_rows = (ROWS_PER_BATCH * BENCH_ITERS) as f64;
    let avg_batch_ms = (elapsed.as_secs_f64() * 1000.0) / BENCH_ITERS as f64;
    let rows_per_sec = total_rows / elapsed.as_secs_f64();
    println!(
        "{label:<44} avg_batch_ms={avg_batch_ms:>7.3}  throughput_rows_per_sec={rows_per_sec:>10.1}"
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
            "=== unbak-deid deid_batch_throughput benchmark (rows/batch={ROWS_PER_BATCH}, iters={BENCH_ITERS}) ==="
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
                },
            },
        ];
        let t_sparse = build_transform(&meta_i64, &keys, sparse_rules).await;
        bench_scenario("multi_date_int64_sparse_and_zero_cond", &t_sparse, &batch_i64);
    });
}
