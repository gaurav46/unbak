//! Focused throughput microbenchmark for `PgCopyStreamDecoder` and `decode_copy_binary`
//! across fixed wire chunk sizes and single-slice decoding.
//!
//! Run with:
//! `cargo bench -p source-postgres --bench pgcopy_stream_decode`

#![forbid(unsafe_code)]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use arrow_array::{BinaryArray, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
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
}
