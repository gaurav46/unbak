//! Focused throughput microbenchmark for `WalCdcBatchDecoder` on wide multi-column WAL streams
//! and shared publications with high-volume untracked sibling tables.
//!
//! Run with:
//! `cargo bench -p source-postgres --bench wal_cdc_decode`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_schema::{DataType, Field, Schema, SchemaRef, TimeUnit};
use source_postgres::wal_cdc::{
    PgOutputColumn, PgTupleColumn, PgWalMessage, WalCdcBatchDecoder, encode_pgoutput_delete,
    encode_pgoutput_insert, encode_pgoutput_relation, encode_pgoutput_update,
};
use tokio_util::sync::CancellationToken;
use unbak_core::{ByteBudget, TableId};

const TRACKED_REL_ID: u32 = 16_384;
const UNTRACKED_REL_ID: u32 = 16_385;

fn wide_schema_and_pg_columns() -> (SchemaRef, Vec<PgOutputColumn>) {
    let fields = vec![
        Field::new("id", DataType::Int64, false),
        Field::new("active", DataType::Boolean, false),
        Field::new("opt_flag", DataType::Boolean, true),
        Field::new("code_i16", DataType::Int16, false),
        Field::new("opt_i16", DataType::Int16, true),
        Field::new("count_i32", DataType::Int32, false),
        Field::new("rank_i32", DataType::Int32, false),
        Field::new("opt_i32", DataType::Int32, true),
        Field::new("metric_i64", DataType::Int64, false),
        Field::new("delta_i64", DataType::Int64, false),
        Field::new("opt_i64", DataType::Int64, true),
        Field::new("ratio_f32", DataType::Float32, false),
        Field::new("opt_f32", DataType::Float32, true),
        Field::new("score_f64", DataType::Float64, false),
        Field::new("opt_f64", DataType::Float64, true),
        Field::new("event_date", DataType::Date32, false),
        Field::new(
            "created_ts",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            false,
        ),
        Field::new(
            "updated_ts",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new("tag_a", DataType::Utf8, false),
        Field::new("tag_b", DataType::Utf8, false),
        Field::new("tag_c", DataType::Utf8, false),
        Field::new("label_a", DataType::Utf8, true),
        Field::new("label_b", DataType::Binary, true),
        Field::new("note", DataType::Utf8, false),
    ];

    let pg_cols: Vec<PgOutputColumn> = fields
        .iter()
        .enumerate()
        .map(|(idx, f)| PgOutputColumn {
            flags: u8::from(idx == 0),
            name: f.name().clone(),
            type_oid: 25,
            type_modifier: -1,
        })
        .collect();

    (Arc::new(Schema::new(fields)), pg_cols)
}

fn wide_tuple(i: usize) -> Vec<PgTupleColumn> {
    let i64_val = i64::try_from(i).expect("i64") + 1;
    let i32_val = i32::try_from(i).expect("i32");
    let i16_val = i16::try_from(i % 30_000).expect("i16");
    let base_ts = 1_700_000_000_000_000_i64 + i64_val * 1_000_000;
    vec![
        PgTupleColumn::Text(i64_val.to_string().into_bytes()),
        PgTupleColumn::Text(if i.is_multiple_of(2) { b"t" } else { b"f" }.to_vec()),
        if i.is_multiple_of(5) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Text(if i.is_multiple_of(3) { b"t" } else { b"f" }.to_vec())
        },
        PgTupleColumn::Text(i16_val.to_string().into_bytes()),
        if i.is_multiple_of(7) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Text(i16_val.wrapping_mul(3).to_string().into_bytes())
        },
        PgTupleColumn::Text((i32_val * 10).to_string().into_bytes()),
        PgTupleColumn::Text((i32_val % 1024).to_string().into_bytes()),
        if i.is_multiple_of(4) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Text((i32_val + 42).to_string().into_bytes())
        },
        PgTupleColumn::Text((i64_val * 1_000_003).to_string().into_bytes()),
        PgTupleColumn::Text(
            (if i.is_multiple_of(2) {
                i64_val
            } else {
                -i64_val
            })
            .to_string()
            .into_bytes(),
        ),
        if i.is_multiple_of(6) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Text((i64_val * 17).to_string().into_bytes())
        },
        PgTupleColumn::Text(format!("{:.2}", (i as f32) * 0.25).into_bytes()),
        if i.is_multiple_of(8) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Text(format!("{:.3}", (i as f32) * 0.125).into_bytes())
        },
        PgTupleColumn::Text(format!("{:.2}", (i as f64) * 1.5).into_bytes()),
        if i.is_multiple_of(9) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Text(format!("{:.4}", (i as f64) * 0.0625).into_bytes())
        },
        PgTupleColumn::Text((19_000 + (i32_val % 1_000)).to_string().into_bytes()),
        PgTupleColumn::Text(base_ts.to_string().into_bytes()),
        if i.is_multiple_of(3) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Text((base_ts + 500).to_string().into_bytes())
        },
        PgTupleColumn::Text(format!("region-{}", i % 16).into_bytes()),
        PgTupleColumn::Text(format!("tier-{}", i % 4).into_bytes()),
        PgTupleColumn::Text(format!("group-{}", i % 64).into_bytes()),
        if i.is_multiple_of(3) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Text(format!("synthetic-label-{i:06}").into_bytes())
        },
        if i.is_multiple_of(4) {
            PgTupleColumn::Null
        } else {
            PgTupleColumn::Binary(vec![0x5A; 32])
        },
        PgTupleColumn::Text(
            format!("synthetic-wide-wal-payload-row-{i:06}-0123456789abcdef").into_bytes(),
        ),
    ]
}

fn build_wide_tracked_stream(num_messages: usize) -> (SchemaRef, Vec<PgWalMessage>) {
    let (schema, pg_cols) = wide_schema_and_pg_columns();
    let mut msgs = Vec::with_capacity(num_messages + 1);
    msgs.push(PgWalMessage {
        lsn: 0x100,
        payload: encode_pgoutput_relation(TRACKED_REL_ID, "public", "events", b'd', &pg_cols),
    });

    for i in 0..num_messages {
        let lsn = 0x200 + u64::try_from(i).expect("u64") * 0x10;
        let tuple = wide_tuple(i);
        let payload = match i % 10 {
            0..=6 => encode_pgoutput_insert(TRACKED_REL_ID, &tuple),
            7..=8 => encode_pgoutput_update(TRACKED_REL_ID, None, &tuple),
            _ => encode_pgoutput_delete(TRACKED_REL_ID, true, &tuple),
        };
        msgs.push(PgWalMessage { lsn, payload });
    }
    (schema, msgs)
}

fn build_mixed_publication_stream(
    num_messages: usize,
    untracked_ratio_of_10: usize,
) -> (SchemaRef, Vec<PgWalMessage>) {
    let (schema, pg_cols) = wide_schema_and_pg_columns();
    let mut msgs = Vec::with_capacity(num_messages + 2);
    msgs.push(PgWalMessage {
        lsn: 0x100,
        payload: encode_pgoutput_relation(TRACKED_REL_ID, "public", "events", b'd', &pg_cols),
    });
    msgs.push(PgWalMessage {
        lsn: 0x110,
        payload: encode_pgoutput_relation(
            UNTRACKED_REL_ID,
            "public",
            "audit_events",
            b'd',
            &pg_cols,
        ),
    });

    for i in 0..num_messages {
        let lsn = 0x200 + u64::try_from(i).expect("u64") * 0x10;
        let rel_id = if (i % 10) < untracked_ratio_of_10 {
            UNTRACKED_REL_ID
        } else {
            TRACKED_REL_ID
        };
        let tuple = wide_tuple(i);
        let payload = encode_pgoutput_insert(rel_id, &tuple);
        msgs.push(PgWalMessage { lsn, payload });
    }
    (schema, msgs)
}

fn run_bench(
    rt: &tokio::runtime::Runtime,
    label: &str,
    schema: &SchemaRef,
    messages: &[PgWalMessage],
    target_batch_bytes: usize,
    iterations: usize,
) {
    let cancel = CancellationToken::new();
    let budget = Arc::new(ByteBudget::new(16 * 1024 * 1024).expect("budget"));
    let total_wire_bytes: usize = messages.iter().map(|m| m.payload.len()).sum();

    // Warmup iteration.
    rt.block_on(async {
        let mut dec = WalCdcBatchDecoder::new(
            TableId::new("public", "events"),
            schema,
            &["id".to_owned()],
            target_batch_bytes,
            Arc::clone(&budget),
        );
        for msg in messages {
            let batches = dec.push_message(msg, &cancel).await.expect("push");
            black_box(batches);
        }
        black_box(dec.finish().expect("finish"));
    });

    let mut total_rows = 0usize;
    let mut total_batches = 0usize;
    let started = Instant::now();
    rt.block_on(async {
        for _ in 0..iterations {
            let mut dec = WalCdcBatchDecoder::new(
                TableId::new("public", "events"),
                schema,
                &["id".to_owned()],
                target_batch_bytes,
                Arc::clone(&budget),
            );
            for msg in messages {
                let batches = dec
                    .push_message(black_box(msg), &cancel)
                    .await
                    .expect("push");
                for (batch, lsn) in batches {
                    total_rows += batch.num_rows();
                    total_batches += 1;
                    black_box((batch, lsn));
                }
            }
            if let Some((batch, lsn)) = dec.finish().expect("finish") {
                total_rows += batch.num_rows();
                total_batches += 1;
                black_box((batch, lsn));
            }
        }
    });
    let elapsed = started.elapsed();

    let total_mib = (total_wire_bytes * iterations) as f64 / (1024.0 * 1024.0);
    let throughput = total_mib / elapsed.as_secs_f64().max(1e-9);
    let rows_per_sec = total_rows as f64 / elapsed.as_secs_f64().max(1e-9);
    println!(
        "[wal-cdc-decode-bench] scenario={label} target_batch_bytes={target_batch_bytes} \
         iterations={iterations} total_mib={total_mib:.2} elapsed={elapsed:?} \
         throughput={throughput:.1} MiB/s rows_per_sec={rows_per_sec:.0} \
         rows={total_rows} batches={total_batches}"
    );
}

fn main() {
    const NUM_MESSAGES: usize = 16_384;
    const TARGET_BATCH_BYTES: usize = 512 * 1024;
    const ITERATIONS: usize = 5;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let (wide_schema, wide_msgs) = build_wide_tracked_stream(NUM_MESSAGES);
    run_bench(
        &rt,
        "wide_24col_tracked",
        &wide_schema,
        &wide_msgs,
        TARGET_BATCH_BYTES,
        ITERATIONS,
    );

    let (mixed_schema, mixed_msgs) = build_mixed_publication_stream(NUM_MESSAGES, 9);
    run_bench(
        &rt,
        "wide_24col_90pct_untracked",
        &mixed_schema,
        &mixed_msgs,
        TARGET_BATCH_BYTES,
        ITERATIONS,
    );
}
