//! Deterministic release-mode benchmark harness for `unbak-classify` on a synthetic 100-column
//! wide schema across 4 Arrow `RecordBatch`es at 256 rows and 10,000 rows.
//!
//! Run with:
//! `cargo bench -p unbak-classify --bench classify_wide_table`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow_array::{ArrayRef, Date32Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema};
use unbak_classify::Classifier;
use unbak_core::{ColumnMeta, TableId, TableMeta};
use unbak_types::{LogicalType, NativeType};

const TOTAL_COLUMNS: usize = 100;
const BATCH_COUNT: usize = 4;
const WARMUP_RUNS: usize = 2;
const TIMED_RUNS: usize = 7;

#[derive(Clone, Copy)]
enum ColKind {
    Ssn,
    Email,
    Phone,
    Zip,
    NpiStr,
    LuhnCard,
    Jwt,
    Secret,
    CodeText,
    DateDob,
    IntId,
    FreeTextNote,
}

fn col_spec(idx: usize) -> (String, ColKind) {
    // 10% long free-text notes (10 columns out of 100), plus a realistic mix of short structured
    // strings, plain text codes, dates, and integers.
    if idx % 10 == 9 {
        return (format!("clinical_note_{idx:03}"), ColKind::FreeTextNote);
    }
    match idx % 12 {
        0 => (format!("col_ssn_{idx:03}"), ColKind::Ssn),
        1 => (format!("col_email_{idx:03}"), ColKind::Email),
        2 => (format!("col_phone_{idx:03}"), ColKind::Phone),
        3 => (format!("col_zip_{idx:03}"), ColKind::Zip),
        4 => (format!("col_npi_{idx:03}"), ColKind::NpiStr),
        5 => (format!("col_card_{idx:03}"), ColKind::LuhnCard),
        6 => (format!("col_token_{idx:03}"), ColKind::Jwt),
        7 => (format!("col_secret_{idx:03}"), ColKind::Secret),
        8 => (format!("col_date_{idx:03}"), ColKind::DateDob),
        9 => (format!("col_num_{idx:03}"), ColKind::IntId),
        _ => (format!("col_code_{idx:03}"), ColKind::CodeText),
    }
}

fn build_wide_table(total_rows: usize) -> (TableMeta, Vec<RecordBatch>) {
    let mut columns = Vec::with_capacity(TOTAL_COLUMNS);
    let mut fields = Vec::with_capacity(TOTAL_COLUMNS);
    let mut kinds = Vec::with_capacity(TOTAL_COLUMNS);

    for idx in 0..TOTAL_COLUMNS {
        let (name, kind) = col_spec(idx);
        let (logical_type, data_type, native_type) = match kind {
            ColKind::DateDob => (LogicalType::Date32, DataType::Date32, "date"),
            ColKind::IntId => (LogicalType::Int64, DataType::Int64, "bigint"),
            _ => (LogicalType::Utf8, DataType::Utf8, "nvarchar"),
        };
        columns.push(ColumnMeta {
            name: name.clone(),
            ordinal: u32::try_from(idx).unwrap_or(u32::MAX),
            native_type: NativeType::new(native_type),
            logical_type,
            nullable: true,
            is_primary_key: idx == 0,
        });
        fields.push(Field::new(name, data_type, true));
        kinds.push(kind);
    }

    let table = TableMeta {
        id: TableId::new("dbo", "wide_bench_table"),
        columns,
        primary_key: vec!["col_ssn_000".to_owned()],
        foreign_keys: Vec::new(),
        estimated_rows: Some(total_rows as u64),
        estimated_bytes: None,
    };

    let schema = Arc::new(Schema::new(fields));
    let rows_per_batch = total_rows / BATCH_COUNT;
    let remainder = total_rows % BATCH_COUNT;
    let mut batches = Vec::with_capacity(BATCH_COUNT);

    for batch_idx in 0..BATCH_COUNT {
        let batch_rows = rows_per_batch + usize::from(batch_idx < remainder);
        let row_offset = batch_idx * rows_per_batch + batch_idx.min(remainder);
        let mut arrays: Vec<ArrayRef> = Vec::with_capacity(TOTAL_COLUMNS);

        for &kind in &kinds {
            let array: ArrayRef = match kind {
                ColKind::Ssn => {
                    let vals: Vec<Option<String>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            if id.is_multiple_of(17) {
                                None
                            } else {
                                Some(format!("900-{:02}-{:04}", (id % 89) + 10, (id % 9998) + 1))
                            }
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::Email => {
                    let vals: Vec<Option<String>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            Some(format!("patient{id:05}@synthetic.invalid"))
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::Phone => {
                    let vals: Vec<Option<String>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            Some(format!("212-555-{:04}", id % 10_000))
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::Zip => {
                    let vals: Vec<Option<String>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            if id.is_multiple_of(2) {
                                Some(format!("{:05}-{:04}", (id % 90_000) + 10_000, id % 10_000))
                            } else {
                                Some(format!("{:05}", (id % 90_000) + 10_000))
                            }
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::NpiStr => {
                    let vals: Vec<Option<&str>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            Some(if id.is_multiple_of(2) {
                                "1234567893"
                            } else {
                                "1245319599"
                            })
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::LuhnCard => {
                    let vals: Vec<Option<&str>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            Some(if id.is_multiple_of(2) {
                                "4111-1111-1111-1111"
                            } else {
                                "4000000000000002"
                            })
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::Jwt => {
                    let vals: Vec<Option<&str>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            if id.is_multiple_of(10) {
                                Some(
                                    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
                                )
                            } else {
                                Some("ACTIVE")
                            }
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::Secret => {
                    let vals: Vec<Option<&str>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            Some(if id.is_multiple_of(2) {
                                "k9XmP2vL8qR4wN7zB3cF6hJ1"
                            } else {
                                "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b"
                            })
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::CodeText => {
                    let vals: Vec<Option<String>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            Some(match id % 4 {
                                0 => format!("STATUS_ACTIVE_{:03}", id % 100),
                                1 => "CLOSED".to_owned(),
                                2 => format!("DEPT_{:02}", id % 50),
                                _ => "PENDING_REVIEW".to_owned(),
                            })
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
                ColKind::DateDob => {
                    let vals: Vec<Option<i32>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            let year_offset = i32::try_from(id % 40).unwrap_or(0);
                            Some(year_offset * 365)
                        })
                        .collect();
                    Arc::new(Date32Array::from(vals))
                }
                ColKind::IntId => {
                    let vals: Vec<Option<i64>> = (0..batch_rows)
                        .map(|r| Some(i64::try_from(row_offset + r + 1_000).unwrap_or(1_000)))
                        .collect();
                    Arc::new(Int64Array::from(vals))
                }
                ColKind::FreeTextNote => {
                    let vals: Vec<Option<&str>> = (0..batch_rows)
                        .map(|r| {
                            let id = row_offset + r;
                            Some(if id.is_multiple_of(5) {
                                "Patient Alice Smith reported mild headache and confirmed callback 212-555-0199 during synthetic intake."
                            } else {
                                "Routine synthetic encounter note recorded with standard vitals and no complications observed during visit."
                            })
                        })
                        .collect();
                    Arc::new(StringArray::from(vals))
                }
            };
            arrays.push(array);
        }

        let batch = RecordBatch::try_new(Arc::clone(&schema), arrays).expect("valid bench batch");
        batches.push(batch);
    }

    (table, batches)
}

fn run_case(classifier: &Classifier, total_rows: usize) {
    let (table, batches) = build_wide_table(total_rows);
    let total_cells = total_rows * TOTAL_COLUMNS;

    let mut expected_count = 0_usize;
    for _ in 0..WARMUP_RUNS {
        let out = classifier.classify_table(black_box(&table), black_box(&batches));
        expected_count = out.len();
        black_box(out);
    }

    let mut durations = Vec::with_capacity(TIMED_RUNS);
    for _ in 0..TIMED_RUNS {
        let start = Instant::now();
        let out = classifier.classify_table(black_box(&table), black_box(&batches));
        let elapsed = start.elapsed();
        assert_eq!(out.len(), expected_count);
        black_box(out);
        durations.push(elapsed);
    }

    durations.sort_unstable();
    let median: Duration = durations[durations.len() / 2];
    let median_ms = median.as_secs_f64() * 1_000.0;
    let cells_per_sec = (total_cells as f64) / median.as_secs_f64();

    println!(
        "classify_wide_table rows={total_rows:>5} cols={TOTAL_COLUMNS} batches={BATCH_COUNT} \
         suggestions={expected_count:>3} median_ms={median_ms:>8.3} throughput={cells_per_sec:>12.0} cells/s"
    );
}

fn main() {
    let classifier = Classifier::with_builtin_packs().expect("builtin classifier");
    run_case(&classifier, 256);
    run_case(&classifier, 10_000);
}
