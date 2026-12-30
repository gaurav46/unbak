//! Focused throughput microbenchmark for `PgCopyStreamDecoder` and `decode_copy_binary`
//! across fixed wire chunk sizes and single-slice decoding.
//!
//! Run with:
//! `cargo bench -p source-postgres --bench pgcopy_stream_decode`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_array::{
    ArrayRef, BinaryArray, BooleanArray, Date32Array, Decimal128Array, Float32Array, Float64Array,
    Int16Array, Int32Array, Int64Array, RecordBatch, StringArray, TimestampMicrosecondArray,
};
use arrow_schema::{DataType, Field, Schema, SchemaRef, TimeUnit};
use source_postgres::{
    CopyBinaryConfig, PgCopyStreamDecoder, decode_copy_binary, encode_copy_binary_batch,
};
use tokio_util::sync::CancellationToken;

fn synthetic_utf8_wire(num_rows: usize, payload_bytes: usize) -> (SchemaRef, Vec<u8>) {
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("payload", DataType::Utf8, false),
    ]));
    let ids: Vec<i64> = (1..=i64::try_from(num_rows).expect("i64")).collect();
    let pad = "p".repeat(payload_bytes);
    let payloads: Vec<String> = (0..num_rows).map(|i| format!("row-{i:06}-{pad}")).collect();
    let batch = RecordBatch::try_new(
        Arc::clone(&schema),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(payloads)),
        ],
    )
    .expect("batch");
    let wire = encode_copy_binary_batch(&batch).expect("encode pgcopy");
    (schema, wire)
}

fn synthetic_binary_wire(num_rows: usize, payload_bytes: usize) -> (SchemaRef, Vec<u8>) {
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("payload", DataType::Binary, false),
    ]));
    let ids: Vec<i64> = (1..=i64::try_from(num_rows).expect("i64")).collect();
    let blob = vec![0x5Au8; payload_bytes];
    let payloads: Vec<&[u8]> = vec![blob.as_slice(); num_rows];
    let batch = RecordBatch::try_new(
        Arc::clone(&schema),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(BinaryArray::from_vec(payloads)),
        ],
    )
    .expect("batch");
    let wire = encode_copy_binary_batch(&batch).expect("encode pgcopy");
    (schema, wire)
}

fn synthetic_decimal_wire(num_rows: usize) -> (SchemaRef, Vec<u8>) {
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("amount_18_4", DataType::Decimal128(18, 4), false),
        Field::new("balance_28_6", DataType::Decimal128(28, 6), false),
        Field::new("metric_38_10", DataType::Decimal128(38, 10), false),
        Field::new("rate_10_2", DataType::Decimal128(10, 2), false),
    ]));
    let ids: Vec<i64> = (1..=i64::try_from(num_rows).expect("i64")).collect();
    let mut amounts = Vec::with_capacity(num_rows);
    let mut balances = Vec::with_capacity(num_rows);
    let mut metrics = Vec::with_capacity(num_rows);
    let mut rates = Vec::with_capacity(num_rows);

    for i in 0..num_rows {
        let idx = i128::try_from(i).expect("i128");
        let sign = if i.is_multiple_of(2) { 1_i128 } else { -1_i128 };
        amounts.push(sign * (123_456_789_012_345_i128 + idx * 9_876_543_i128));
        balances.push(sign * (98_765_432_109_876_543_210_123_i128 + idx * 1_234_567_890_123_i128));
        metrics.push(
            sign * (12_345_678_901_234_567_890_123_456_789_012_345_i128
                + idx * 999_999_999_999_999_i128),
        );
        rates.push(sign * (100_005_i128 + (idx % 900_000) * 17));
    }

    let amount_arr = Decimal128Array::from(amounts)
        .with_precision_and_scale(18, 4)
        .expect("decimal128(18,4)");
    let balance_arr = Decimal128Array::from(balances)
        .with_precision_and_scale(28, 6)
        .expect("decimal128(28,6)");
    let metric_arr = Decimal128Array::from(metrics)
        .with_precision_and_scale(38, 10)
        .expect("decimal128(38,10)");
    let rate_arr = Decimal128Array::from(rates)
        .with_precision_and_scale(10, 2)
        .expect("decimal128(10,2)");

    let batch = RecordBatch::try_new(
        Arc::clone(&schema),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(amount_arr),
            Arc::new(balance_arr),
            Arc::new(metric_arr),
            Arc::new(rate_arr),
        ],
    )
    .expect("batch");
    let wire = encode_copy_binary_batch(&batch).expect("encode pgcopy");
    (schema, wire)
}

#[expect(clippy::too_many_lines)]
fn synthetic_wide_wire(num_rows: usize) -> (SchemaRef, Vec<u8>) {
    let schema = Arc::new(Schema::new(vec![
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
        Field::new("label_b", DataType::Utf8, true),
        Field::new("note", DataType::Utf8, false),
    ]));

    let mut id = Vec::with_capacity(num_rows);
    let mut active = Vec::with_capacity(num_rows);
    let mut opt_flag = Vec::with_capacity(num_rows);
    let mut code_i16 = Vec::with_capacity(num_rows);
    let mut opt_i16 = Vec::with_capacity(num_rows);
    let mut count_i32 = Vec::with_capacity(num_rows);
    let mut rank_i32 = Vec::with_capacity(num_rows);
    let mut opt_i32 = Vec::with_capacity(num_rows);
    let mut metric_i64 = Vec::with_capacity(num_rows);
    let mut delta_i64 = Vec::with_capacity(num_rows);
    let mut opt_i64 = Vec::with_capacity(num_rows);
    let mut ratio_f32 = Vec::with_capacity(num_rows);
    let mut opt_f32 = Vec::with_capacity(num_rows);
    let mut score_f64 = Vec::with_capacity(num_rows);
    let mut opt_f64 = Vec::with_capacity(num_rows);
    let mut event_date = Vec::with_capacity(num_rows);
    let mut created_ts = Vec::with_capacity(num_rows);
    let mut updated_ts = Vec::with_capacity(num_rows);
    let mut tag_a = Vec::with_capacity(num_rows);
    let mut tag_b = Vec::with_capacity(num_rows);
    let mut tag_c = Vec::with_capacity(num_rows);
    let mut label_a = Vec::with_capacity(num_rows);
    let mut label_b = Vec::with_capacity(num_rows);
    let mut note = Vec::with_capacity(num_rows);

    for i in 0..num_rows {
        let i64_val = i64::try_from(i).expect("i64");
        let i32_val = i32::try_from(i).expect("i32");
        let i16_val = i16::try_from(i % 30_000).expect("i16");
        id.push(i64_val + 1);
        active.push(i.is_multiple_of(2));
        opt_flag.push((!i.is_multiple_of(5)).then_some(i.is_multiple_of(3)));
        code_i16.push(i16_val);
        opt_i16.push((!i.is_multiple_of(7)).then_some(i16_val.wrapping_mul(3)));
        count_i32.push(i32_val * 10);
        rank_i32.push(i32_val % 1024);
        opt_i32.push((!i.is_multiple_of(4)).then_some(i32_val + 42));
        metric_i64.push(i64_val * 1_000_003);
        delta_i64.push(if i.is_multiple_of(2) {
            i64_val
        } else {
            -i64_val
        });
        opt_i64.push((!i.is_multiple_of(6)).then_some(i64_val * 17));
        ratio_f32.push((i as f32) * 0.25);
        opt_f32.push((!i.is_multiple_of(8)).then_some((i as f32) * 0.125));
        score_f64.push((i as f64) * 1.5);
        opt_f64.push((!i.is_multiple_of(9)).then_some((i as f64) * 0.0625));
        event_date.push(19_000 + (i32_val % 1_000));
        let base_ts = 1_700_000_000_000_000_i64 + i64_val * 1_000_000;
        created_ts.push(base_ts);
        updated_ts.push((!i.is_multiple_of(3)).then_some(base_ts + 500_000));
        tag_a.push(format!("cat-{:03}", i % 128));
        tag_b.push(format!("region-{:02}", i % 16));
        tag_c.push(format!("tier-{}", i % 4));
        label_a.push((!i.is_multiple_of(5)).then(|| format!("synthetic-label-{i:06}")));
        label_b.push((!i.is_multiple_of(10)).then(|| format!("group-{:04}", i % 256)));
        note.push(format!("synthetic-wide-row-{i:06}-payload-data"));
    }

    let columns: Vec<ArrayRef> = vec![
        Arc::new(Int64Array::from(id)),
        Arc::new(BooleanArray::from(active)),
        Arc::new(BooleanArray::from(opt_flag)),
        Arc::new(Int16Array::from(code_i16)),
        Arc::new(Int16Array::from(opt_i16)),
        Arc::new(Int32Array::from(count_i32)),
        Arc::new(Int32Array::from(rank_i32)),
        Arc::new(Int32Array::from(opt_i32)),
        Arc::new(Int64Array::from(metric_i64)),
        Arc::new(Int64Array::from(delta_i64)),
        Arc::new(Int64Array::from(opt_i64)),
        Arc::new(Float32Array::from(ratio_f32)),
        Arc::new(Float32Array::from(opt_f32)),
        Arc::new(Float64Array::from(score_f64)),
        Arc::new(Float64Array::from(opt_f64)),
        Arc::new(Date32Array::from(event_date)),
        Arc::new(TimestampMicrosecondArray::from(created_ts)),
        Arc::new(TimestampMicrosecondArray::from(updated_ts)),
        Arc::new(StringArray::from(tag_a)),
        Arc::new(StringArray::from(tag_b)),
        Arc::new(StringArray::from(tag_c)),
        Arc::new(StringArray::from(label_a)),
        Arc::new(StringArray::from(label_b)),
        Arc::new(StringArray::from(note)),
    ];

    let batch = RecordBatch::try_new(Arc::clone(&schema), columns).expect("batch");
    let wire = encode_copy_binary_batch(&batch).expect("encode pgcopy");
    (schema, wire)
}

fn bench_chunked(
    label: &str,
    schema: &SchemaRef,
    wire: &[u8],
    chunk_bytes: usize,
    iterations: usize,
) {
    let cfg = CopyBinaryConfig {
        target_batch_bytes: 512 * 1024,
        ..CopyBinaryConfig::default()
    };
    let cancel = CancellationToken::new();

    // Warmup iteration.
    {
        let mut dec = PgCopyStreamDecoder::new(schema, cfg).expect("decoder");
        let mut out = Vec::new();
        for chunk in wire.chunks(chunk_bytes) {
            dec.push_chunk_cancellable(chunk, &mut out, &cancel)
                .expect("push");
        }
        if let Some(last) = dec.finish().expect("finish") {
            out.push(last);
        }
        black_box(out);
    }

    let mut total_rows = 0usize;
    let mut peak_pending = 0usize;
    let mut total_boundary_carry = 0usize;
    let started = Instant::now();
    for _ in 0..iterations {
        let mut dec = PgCopyStreamDecoder::new(schema, cfg).expect("decoder");
        let mut out = Vec::new();
        for chunk in wire.chunks(chunk_bytes) {
            dec.push_chunk_cancellable(black_box(chunk), &mut out, &cancel)
                .expect("push");
            let pending = dec.pending_bytes();
            peak_pending = peak_pending.max(pending);
            total_boundary_carry = total_boundary_carry.saturating_add(pending);
            for batch in out.drain(..) {
                black_box(batch);
            }
        }
        if let Some(last) = dec.finish().expect("finish") {
            black_box(last);
        }
        total_rows += dec.total_rows();
    }
    let elapsed = started.elapsed();

    let total_mib = (wire.len() * iterations) as f64 / (1024.0 * 1024.0);
    let throughput = total_mib / elapsed.as_secs_f64().max(1e-9);
    let carry_bytes_per_mib = total_boundary_carry as f64 / total_mib.max(1e-9);
    println!(
        "[pgcopy-stream-decode-bench] schema={label} mode=chunked chunk_bytes={chunk_bytes} \
         iterations={iterations} total_mib={total_mib:.2} elapsed={elapsed:?} \
         throughput={throughput:.1} MiB/s | rows={total_rows} peak_pending_bytes={peak_pending} \
         boundary_carry_bytes_per_mib={carry_bytes_per_mib:.0}"
    );
}

fn bench_single_slice(label: &str, schema: &SchemaRef, wire: &[u8], iterations: usize) {
    let cfg = CopyBinaryConfig {
        target_batch_bytes: 512 * 1024,
        ..CopyBinaryConfig::default()
    };
    let cancel = CancellationToken::new();

    // Warmup iteration.
    black_box(decode_copy_binary(wire, schema, cfg, &cancel).expect("warmup"));

    let mut total_rows = 0usize;
    let started = Instant::now();
    for _ in 0..iterations {
        let batches = decode_copy_binary(black_box(wire), schema, cfg, &cancel).expect("decode");
        total_rows += batches.iter().map(RecordBatch::num_rows).sum::<usize>();
        black_box(batches);
    }
    let elapsed = started.elapsed();

    let total_mib = (wire.len() * iterations) as f64 / (1024.0 * 1024.0);
    let throughput = total_mib / elapsed.as_secs_f64().max(1e-9);
    println!(
        "[pgcopy-stream-decode-bench] schema={label} mode=single_slice chunk_bytes={} \
         iterations={iterations} total_mib={total_mib:.2} elapsed={elapsed:?} \
         throughput={throughput:.1} MiB/s | rows={total_rows}",
        wire.len()
    );
}

fn main() {
    const NUM_ROWS: usize = 16_384;
    const PAYLOAD_BYTES: usize = 1024;
    const ITERATIONS: usize = 8;

    let (utf8_schema, utf8_wire) = synthetic_utf8_wire(NUM_ROWS, PAYLOAD_BYTES);
    for chunk_bytes in [512 * 1024, 64 * 1024, 16 * 1024] {
        bench_chunked("utf8", &utf8_schema, &utf8_wire, chunk_bytes, ITERATIONS);
    }
    bench_single_slice("utf8", &utf8_schema, &utf8_wire, ITERATIONS);

    let (bin_schema, bin_wire) = synthetic_binary_wire(NUM_ROWS, PAYLOAD_BYTES);
    for chunk_bytes in [512 * 1024, 64 * 1024, 16 * 1024] {
        bench_chunked("binary", &bin_schema, &bin_wire, chunk_bytes, ITERATIONS);
    }
    bench_single_slice("binary", &bin_schema, &bin_wire, ITERATIONS);

    let (dec_schema, dec_wire) = synthetic_decimal_wire(NUM_ROWS);
    for chunk_bytes in [512 * 1024, 64 * 1024, 16 * 1024] {
        bench_chunked("decimal", &dec_schema, &dec_wire, chunk_bytes, ITERATIONS);
    }
    bench_single_slice("decimal", &dec_schema, &dec_wire, ITERATIONS);

    let (wide_schema, wide_wire) = synthetic_wide_wire(NUM_ROWS);
    for chunk_bytes in [512 * 1024, 64 * 1024, 16 * 1024] {
        bench_chunked(
            "wide_24col",
            &wide_schema,
            &wide_wire,
            chunk_bytes,
            ITERATIONS,
        );
    }
    bench_single_slice("wide_24col", &wide_schema, &wide_wire, ITERATIONS);
}
