//! Simulated-RTT throughput benchmarks for ClickHouse `FORMAT Native` HTTP insert coalescing
//! and pipelined in-flight flushes.
//!
//! Run with:
//! `cargo bench -p sink-clickhouse --bench coalescing_throughput`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::unwrap_used, clippy::cast_precision_loss)]

use std::collections::HashMap;
use std::hint::black_box;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arrow_array::{
    BinaryArray, BooleanArray, Decimal128Array, FixedSizeBinaryArray, Int64Array, RecordBatch,
    StringArray,
};
use arrow_schema::Schema;
use futures::stream;
use sink_clickhouse::native::{AppendBoundedOutcome, CachedNativeSchema};
use sink_clickhouse::{ClickHouseConfig, ClickHouseSink, PreparedNativeBlock};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, Partition, PartitionSpec, Projection, RunId, Selection, Sink, StageHandle,
    TableId, WriteMode,
};
use unbak_types::LogicalType;

struct MockClickHouseServer {
    endpoint: String,
    request_count: Arc<Mutex<usize>>,
    shutdown: CancellationToken,
}

impl MockClickHouseServer {
    async fn start(simulated_rtt: Duration) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let addr = listener.local_addr().expect("local_addr");
        let request_count = Arc::new(Mutex::new(0usize));
        let shutdown = CancellationToken::new();

        let count_clone = Arc::clone(&request_count);
        let cancel_clone = shutdown.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel_clone.cancelled() => break,
                    accept = listener.accept() => {
                        let Ok((mut stream, _)) = accept else { break };
                        let count = Arc::clone(&count_clone);
                        tokio::spawn(async move {
                            if read_http_request(&mut stream).await {
                                if !simulated_rtt.is_zero() {
                                    tokio::time::sleep(simulated_rtt).await;
                                }
                                *count.lock().expect("lock") += 1;
                                let _ = stream
                                    .write_all(
                                        b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                    )
                                    .await;
                                let _ = stream.shutdown().await;
                            }
                        });
                    }
                }
            }
        });

        Self {
            endpoint: format!("http://{addr}"),
            request_count,
            shutdown,
        }
    }

    fn request_count(&self) -> usize {
        *self.request_count.lock().expect("lock")
    }

    fn clear(&self) {
        *self.request_count.lock().expect("lock") = 0;
    }
}

impl Drop for MockClickHouseServer {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> bool {
    let mut buf = Vec::new();
    let mut tmp = vec![0u8; 64 * 1024];

    let header_end = loop {
        let Ok(n) = stream.read(&mut tmp).await else {
            return false;
        };
        if n == 0 {
            return false;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.array_windows().position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };

    let Ok(header_text) = std::str::from_utf8(&buf[..header_end]) else {
        return false;
    };
    let mut lines = header_text.split("\r\n");
    if lines.next().is_none() {
        return false;
    }

    let mut headers = HashMap::new();
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_owned();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.insert(key, val);
        }
    }

    let body_start = header_end + 4;
    let total_needed = body_start + content_length;
    if buf.capacity() < total_needed {
        buf.reserve(total_needed - buf.len());
    }
    while buf.len() < total_needed {
        let Ok(n) = stream.read(&mut tmp).await else {
            return false;
        };
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }

    true
}

fn int64_schema() -> Arc<Schema> {
    Arc::new(Schema::new(vec![
        LogicalType::Int64.to_arrow_field("id", false).unwrap(),
    ]))
}

fn make_int64_batch(schema: &Arc<Schema>, start: i64, rows: usize) -> RecordBatch {
    let values: Vec<i64> = (0..rows)
        .map(|i| start + i64::try_from(i).expect("i64"))
        .collect();
    RecordBatch::try_new(Arc::clone(schema), vec![Arc::new(Int64Array::from(values))]).unwrap()
}

fn bench_partition_and_handle() -> (Partition, StageHandle) {
    let table = TableId::new("analytics", "events");
    let sel = Selection::new(
        table.clone(),
        Projection::new(vec!["id".to_owned()]).unwrap(),
    );
    let part = Partition::new(
        "synthetic-src",
        sel,
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: 10_000_000,
        },
        None,
    );
    let handle = StageHandle {
        stage_id: "__unbak_stage_run_coalesce_events".to_owned(),
        target_table: table,
        mode: WriteMode::Raw,
    };
    (part, handle)
}

async fn bench_coalesced_vs_uncoalesced_with_simulated_rtt() {
    let rtt = Duration::from_millis(15);
    let server = MockClickHouseServer::start(rtt).await;
    let schema = int64_schema();
    let rows_per_batch = 524_280usize;
    let num_batches = 16usize;
    let batches: Vec<RecordBatch> = (0..num_batches)
        .map(|i| {
            let start = i64::try_from(i * rows_per_batch).expect("start");
            make_int64_batch(&schema, start, rows_per_batch)
        })
        .collect();
    let (part, handle) = bench_partition_and_handle();
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-bench"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    // Before (uncoalesced: 1 block per HTTP POST).
    let uncoalesced = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_target_insert_bytes(1),
    )
    .unwrap();
    let t0 = Instant::now();
    uncoalesced
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let before_elapsed = t0.elapsed();
    let before_posts = server.request_count();
    server.clear();

    // After (coalesced: default 16 MiB target_insert_bytes).
    let coalesced =
        ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "analytics")).unwrap();
    let t1 = Instant::now();
    coalesced
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let after_elapsed = t1.elapsed();
    let after_posts = server.request_count();

    let speedup = before_elapsed.as_secs_f64() / after_elapsed.as_secs_f64();
    println!(
        "Coalescing benchmark (16 x 4 MiB batches, simulated RTT = {rtt:?}):\n  Before (uncoalesced): {before_posts} HTTP POSTs in {before_elapsed:?}\n  After  (coalesced):   {after_posts} HTTP POSTs in {after_elapsed:?} ({speedup:.2}x speedup)"
    );
    assert_eq!(before_posts, 16);
    assert_eq!(after_posts, 4);
    assert_eq!(budget.stats().in_use, 0);
}

async fn bench_pipelined_vs_sequential_with_simulated_rtt() {
    let rtt = Duration::from_millis(25);
    let server = MockClickHouseServer::start(rtt).await;
    let schema = int64_schema();
    let rows_per_batch = 524_280usize;
    let num_batches = 16usize;
    let batches: Vec<RecordBatch> = (0..num_batches)
        .map(|i| {
            let start = i64::try_from(i * rows_per_batch).expect("start");
            make_int64_batch(&schema, start, rows_per_batch)
        })
        .collect();
    let (part, handle) = bench_partition_and_handle();
    let budget = Arc::new(ByteBudget::new(128 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-bench-pipeline"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    // Sequential baseline (max_in_flight_flushes = 1).
    let sequential = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_max_in_flight_flushes(1),
    )
    .unwrap();
    let t0 = Instant::now();
    let pw_seq = sequential
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let seq_elapsed = t0.elapsed();
    server.clear();

    // Pipelined (max_in_flight_flushes = 4).
    let pipelined = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_max_in_flight_flushes(4),
    )
    .unwrap();
    let t1 = Instant::now();
    let pw_pipe = pipelined
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let pipe_elapsed = t1.elapsed();

    let mb = pw_pipe.bytes_written as f64 / (1024.0 * 1024.0);
    let seq_mb_s = mb / seq_elapsed.as_secs_f64();
    let pipe_mb_s = mb / pipe_elapsed.as_secs_f64();
    let speedup = seq_elapsed.as_secs_f64() / pipe_elapsed.as_secs_f64();
    println!(
        "Pipeline benchmark (16 x 4 MiB batches -> 4 x 16 MiB flushes, simulated RTT = {rtt:?}):\n  Sequential (max_in_flight=1): {seq_elapsed:?} ({seq_mb_s:.1} MiB/s)\n  Pipelined  (max_in_flight=4): {pipe_elapsed:?} ({pipe_mb_s:.1} MiB/s, {speedup:.2}x speedup)"
    );
    assert_eq!(pw_seq.artifact_ids, pw_pipe.artifact_ids);
    assert_eq!(pw_seq.bytes_written, pw_pipe.bytes_written);
    assert_eq!(budget.stats().in_use, 0);
}

fn utf8_schema() -> Arc<Schema> {
    Arc::new(Schema::new(vec![
        LogicalType::Int64.to_arrow_field("id", false).unwrap(),
        LogicalType::Utf8.to_arrow_field("category", false).unwrap(),
        LogicalType::Utf8.to_arrow_field("payload", true).unwrap(),
    ]))
}

fn make_utf8_batch(schema: &Arc<Schema>, batch_idx: usize, rows: usize) -> RecordBatch {
    let ids: Vec<i64> = (0..rows)
        .map(|i| i64::try_from(batch_idx * rows + i).expect("i64"))
        .collect();
    let categories: Vec<String> = (0..rows)
        .map(|i| format!("cat_{:02}_{}", (batch_idx + i) % 32, i % 7))
        .collect();
    let payloads: Vec<Option<String>> = (0..rows)
        .map(|i| {
            if i.is_multiple_of(11) {
                None
            } else {
                let repeat = (i % 6) + 1;
                Some(format!(
                    "event-{batch_idx}-{i}-{}",
                    "abcdefghij".repeat(repeat)
                ))
            }
        })
        .collect();
    RecordBatch::try_new(
        Arc::clone(schema),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(StringArray::from(categories)),
            Arc::new(StringArray::from(payloads)),
        ],
    )
    .unwrap()
}

async fn bench_utf8_small_batches_zero_rtt() {
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let schema = utf8_schema();
    let rows_per_batch = 4_096usize;
    let num_batches = 2_000usize;
    let template_pool: Vec<RecordBatch> = (0..8)
        .map(|i| make_utf8_batch(&schema, i, rows_per_batch))
        .collect();
    let batches: Vec<RecordBatch> = (0..num_batches)
        .map(|i| template_pool[i % template_pool.len()].clone())
        .collect();

    let table = TableId::new("analytics", "utf8_events");
    let sel = Selection::new(
        table.clone(),
        Projection::new(vec![
            "id".to_owned(),
            "category".to_owned(),
            "payload".to_owned(),
        ])
        .unwrap(),
    );
    let part = Partition::new(
        "synthetic-src",
        sel,
        PartitionSpec::Range {
            ordinal: 0,
            start_offset: 0,
            end_offset: u64::try_from(num_batches * rows_per_batch).expect("end_offset"),
        },
        None,
    );
    let handle = StageHandle {
        stage_id: "__unbak_stage_run_utf8_events".to_owned(),
        target_table: table,
        mode: WriteMode::Raw,
    };

    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-bench-utf8"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let sink = ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "analytics")).unwrap();
    let t0 = Instant::now();
    let pw = sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let elapsed = t0.elapsed();
    let posts = server.request_count();
    let mib = pw.bytes_written as f64 / (1024.0 * 1024.0);
    let mib_s = mib / elapsed.as_secs_f64();

    println!(
        "Utf8 small-batch benchmark ({num_batches} x {rows_per_batch} rows, 0 RTT):\n  {posts} HTTP POSTs, {mib:.1} MiB ({} bytes, {} artifacts) in {elapsed:?} ({mib_s:.1} MiB/s)",
        pw.bytes_written,
        pw.artifact_ids.len()
    );
    assert_eq!(
        pw.rows_written,
        u64::try_from(num_batches * rows_per_batch).unwrap()
    );
    assert_eq!(pw.artifact_ids.len(), posts);
    assert_eq!(budget.stats().in_use, 0);
}

async fn bench_high_batch_count_small_batches_zero_rtt() {
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let schema = int64_schema();
    let rows_per_batch = 16usize;
    let num_batches = 10_000usize;
    let template = make_int64_batch(&schema, 0, rows_per_batch);
    let batches: Vec<RecordBatch> = (0..num_batches).map(|_| template.clone()).collect();

    let (part, handle) = bench_partition_and_handle();
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-bench-high-batch-count"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_target_insert_bytes(64 * 1024),
    )
    .unwrap();
    let t0 = Instant::now();
    let pw = sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let elapsed = t0.elapsed();
    let posts = server.request_count();
    let us_per_batch = elapsed.as_secs_f64() * 1_000_000.0 / num_batches as f64;
    let batches_per_sec = num_batches as f64 / elapsed.as_secs_f64();

    println!(
        "High-batch-count small-batch benchmark ({num_batches} x {rows_per_batch} rows, 64 KiB target, 0 RTT):\n  {posts} HTTP POSTs, {} bytes in {elapsed:?} ({us_per_batch:.2} us/batch, {batches_per_sec:.0} batches/s)",
        pw.bytes_written
    );
    assert_eq!(
        pw.rows_written,
        u64::try_from(num_batches * rows_per_batch).unwrap()
    );
    assert_eq!(pw.artifact_ids.len(), posts);
    assert_eq!(budget.stats().in_use, 0);
}

fn native_bool_uuid_decimal_schema(nullable: bool) -> Arc<Schema> {
    Arc::new(Schema::new(vec![
        LogicalType::Boolean
            .to_arrow_field("flag", nullable)
            .unwrap(),
        LogicalType::Uuid.to_arrow_field("uid", nullable).unwrap(),
        LogicalType::decimal(9, 2)
            .unwrap()
            .to_arrow_field("dec32", nullable)
            .unwrap(),
        LogicalType::decimal(18, 4)
            .unwrap()
            .to_arrow_field("dec64", nullable)
            .unwrap(),
    ]))
}

fn make_native_bool_uuid_decimal_batch(rows: usize, nullable: bool) -> RecordBatch {
    let schema = native_bool_uuid_decimal_schema(nullable);
    let bool_arr = if nullable {
        BooleanArray::from(
            (0..rows)
                .map(|i| {
                    if i.is_multiple_of(10) {
                        None
                    } else {
                        Some((i.wrapping_mul(37) ^ (i >> 3)) & 1 == 0)
                    }
                })
                .collect::<Vec<_>>(),
        )
    } else {
        BooleanArray::from(
            (0..rows)
                .map(|i| (i.wrapping_mul(37) ^ (i >> 3)) & 1 == 0)
                .collect::<Vec<_>>(),
        )
    };

    let uuid_bytes: Vec<[u8; 16]> = (0..rows)
        .map(|i| {
            let v = u64::try_from(i).expect("u64");
            let hi = v.wrapping_mul(0x9E37_79B9_7F4A_7C15).to_be_bytes();
            let lo = v.wrapping_mul(0xBF58_476D_1CE4_E5B9).to_be_bytes();
            let mut out = [0u8; 16];
            out[..8].copy_from_slice(&hi);
            out[8..].copy_from_slice(&lo);
            out
        })
        .collect();
    let uuid_arr = if nullable {
        FixedSizeBinaryArray::try_from_sparse_iter_with_size(
            uuid_bytes.iter().enumerate().map(|(i, b)| {
                if i.is_multiple_of(10) {
                    None
                } else {
                    Some(b.as_slice())
                }
            }),
            16,
        )
        .unwrap()
    } else {
        FixedSizeBinaryArray::try_from_iter(uuid_bytes.iter().map(|b| b.as_slice())).unwrap()
    };

    let dec32_arr = if nullable {
        Decimal128Array::from(
            (0..rows)
                .map(|i| {
                    if i.is_multiple_of(10) {
                        None
                    } else {
                        Some(i128::from(
                            i32::try_from((i % 200_000) as isize - 100_000).expect("i32"),
                        ))
                    }
                })
                .collect::<Vec<_>>(),
        )
    } else {
        Decimal128Array::from(
            (0..rows)
                .map(|i| i128::from(i32::try_from((i % 200_000) as isize - 100_000).expect("i32")))
                .collect::<Vec<_>>(),
        )
    }
    .with_precision_and_scale(9, 2)
    .unwrap();

    let dec64_arr = if nullable {
        Decimal128Array::from(
            (0..rows)
                .map(|i| {
                    if i.is_multiple_of(10) {
                        None
                    } else {
                        Some(i128::from(
                            i64::try_from(i).expect("i64").wrapping_mul(10_007) - 500_000_000,
                        ))
                    }
                })
                .collect::<Vec<_>>(),
        )
    } else {
        Decimal128Array::from(
            (0..rows)
                .map(|i| {
                    i128::from(i64::try_from(i).expect("i64").wrapping_mul(10_007) - 500_000_000)
                })
                .collect::<Vec<_>>(),
        )
    }
    .with_precision_and_scale(18, 4)
    .unwrap();

    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(bool_arr),
            Arc::new(uuid_arr),
            Arc::new(dec32_arr),
            Arc::new(dec64_arr),
        ],
    )
    .unwrap()
}

fn bench_native_bool_uuid_decimal_encoders() {
    const ROWS: usize = 65_536;
    const WARMUP: usize = 10;
    const ITERS: usize = 200;

    for (label, nullable) in [("non-null", false), ("10%-nullable", true)] {
        let batch = make_native_bool_uuid_decimal_batch(ROWS, nullable);
        let cached = CachedNativeSchema::prepare(batch.schema_ref(), WriteMode::Raw, &[]).unwrap();
        let prepared = PreparedNativeBlock::prepare(&batch, WriteMode::Raw, &[]).unwrap();
        let expected_bytes = prepared.encoded_bytes();

        let mut buf = Vec::with_capacity(expected_bytes);

        // Warmup + measure CachedNativeSchema::append_batch_bounded
        for _ in 0..WARMUP {
            buf.clear();
            let outcome = cached
                .append_batch_bounded(&batch, &mut buf, expected_bytes)
                .unwrap();
            assert_eq!(
                outcome,
                AppendBoundedOutcome::Appended {
                    bytes_written: expected_bytes,
                    rows: u64::try_from(ROWS).unwrap(),
                }
            );
            black_box(buf.as_slice());
        }
        let t0 = Instant::now();
        let mut bounded_total = 0usize;
        for _ in 0..ITERS {
            buf.clear();
            let outcome = cached
                .append_batch_bounded(black_box(&batch), &mut buf, expected_bytes)
                .unwrap();
            assert_eq!(
                outcome,
                AppendBoundedOutcome::Appended {
                    bytes_written: expected_bytes,
                    rows: u64::try_from(ROWS).unwrap(),
                }
            );
            bounded_total += expected_bytes;
            black_box(buf.as_slice());
        }
        let bounded_elapsed = t0.elapsed();
        assert_eq!(bounded_total, expected_bytes * ITERS);
        let bounded_mib_s =
            (bounded_total as f64 / (1024.0 * 1024.0)) / bounded_elapsed.as_secs_f64();

        // Warmup + measure PreparedNativeBlock::append_to
        for _ in 0..WARMUP {
            buf.clear();
            let written = prepared.append_to(&mut buf).unwrap();
            assert_eq!(written, expected_bytes);
            black_box(buf.as_slice());
        }
        let t1 = Instant::now();
        let mut prepared_total = 0usize;
        for _ in 0..ITERS {
            buf.clear();
            let written = prepared.append_to(&mut buf).unwrap();
            prepared_total += written;
            black_box(buf.as_slice());
        }
        let prepared_elapsed = t1.elapsed();
        assert_eq!(prepared_total, expected_bytes * ITERS);
        let prepared_mib_s =
            (prepared_total as f64 / (1024.0 * 1024.0)) / prepared_elapsed.as_secs_f64();

        println!(
            "Native encoder ({label}, {ROWS} rows x {ITERS} iters, {expected_bytes} B/block):\n  CachedNativeSchema::append_batch_bounded: {bounded_elapsed:?} ({bounded_mib_s:.1} MiB/s)\n  PreparedNativeBlock::append_to:           {prepared_elapsed:?} ({prepared_mib_s:.1} MiB/s)"
        );
    }
}

fn make_native_sparse_null_batch(rows: usize, null_stride: usize) -> RecordBatch {
    let schema = Arc::new(Schema::new(vec![
        LogicalType::Int64.to_arrow_field("c_i64", true).unwrap(),
        LogicalType::Uuid.to_arrow_field("c_uuid", true).unwrap(),
        LogicalType::Decimal {
            precision: 9,
            scale: 2,
        }
        .to_arrow_field("c_dec32", true)
        .unwrap(),
        LogicalType::Decimal {
            precision: 18,
            scale: 4,
        }
        .to_arrow_field("c_dec64", true)
        .unwrap(),
    ]));

    let i64_arr = Int64Array::from(
        (0..rows)
            .map(|i| {
                if i.is_multiple_of(null_stride) {
                    None
                } else {
                    Some(i64::try_from(i).expect("i64").wrapping_mul(1_000_003))
                }
            })
            .collect::<Vec<_>>(),
    );

    let uuid_bytes: Vec<[u8; 16]> = (0..rows)
        .map(|i| {
            let v = u64::try_from(i).expect("u64");
            let hi = v.wrapping_mul(0x9E37_79B9_7F4A_7C15).to_be_bytes();
            let lo = v.wrapping_mul(0xBF58_476D_1CE4_E5B9).to_be_bytes();
            let mut out = [0u8; 16];
            out[..8].copy_from_slice(&hi);
            out[8..].copy_from_slice(&lo);
            out
        })
        .collect();
    let uuid_arr = FixedSizeBinaryArray::try_from_sparse_iter_with_size(
        uuid_bytes.iter().enumerate().map(|(i, b)| {
            if i.is_multiple_of(null_stride) {
                None
            } else {
                Some(b.as_slice())
            }
        }),
        16,
    )
    .unwrap();

    let dec32_arr = Decimal128Array::from(
        (0..rows)
            .map(|i| {
                if i.is_multiple_of(null_stride) {
                    None
                } else {
                    Some(i128::from(
                        i32::try_from((i % 200_000) as isize - 100_000).expect("i32"),
                    ))
                }
            })
            .collect::<Vec<_>>(),
    )
    .with_precision_and_scale(9, 2)
    .unwrap();

    let dec64_arr = Decimal128Array::from(
        (0..rows)
            .map(|i| {
                if i.is_multiple_of(null_stride) {
                    None
                } else {
                    Some(i128::from(
                        i64::try_from(i).expect("i64").wrapping_mul(10_007) - 500_000_000,
                    ))
                }
            })
            .collect::<Vec<_>>(),
    )
    .with_precision_and_scale(18, 4)
    .unwrap();

    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(i64_arr),
            Arc::new(uuid_arr),
            Arc::new(dec32_arr),
            Arc::new(dec64_arr),
        ],
    )
    .unwrap()
}

fn bench_native_sparse_null_encoders() {
    const ROWS: usize = 65_536;
    const NULL_STRIDE: usize = 256;
    const WARMUP: usize = 10;
    const ITERS: usize = 200;

    let batch = make_native_sparse_null_batch(ROWS, NULL_STRIDE);
    let cached = CachedNativeSchema::prepare(batch.schema_ref(), WriteMode::Raw, &[]).unwrap();
    let prepared = PreparedNativeBlock::prepare(&batch, WriteMode::Raw, &[]).unwrap();
    let expected_bytes = prepared.encoded_bytes();

    let mut buf = Vec::with_capacity(expected_bytes);

    for _ in 0..WARMUP {
        buf.clear();
        let outcome = cached
            .append_batch_bounded(&batch, &mut buf, expected_bytes)
            .unwrap();
        assert_eq!(
            outcome,
            AppendBoundedOutcome::Appended {
                bytes_written: expected_bytes,
                rows: u64::try_from(ROWS).unwrap(),
            }
        );
        black_box(buf.as_slice());
    }
    let t0 = Instant::now();
    let mut bounded_total = 0usize;
    for _ in 0..ITERS {
        buf.clear();
        let outcome = cached
            .append_batch_bounded(black_box(&batch), &mut buf, expected_bytes)
            .unwrap();
        assert_eq!(
            outcome,
            AppendBoundedOutcome::Appended {
                bytes_written: expected_bytes,
                rows: u64::try_from(ROWS).unwrap(),
            }
        );
        bounded_total += expected_bytes;
        black_box(buf.as_slice());
    }
    let bounded_elapsed = t0.elapsed();
    assert_eq!(bounded_total, expected_bytes * ITERS);
    let bounded_mib_s = (bounded_total as f64 / (1024.0 * 1024.0)) / bounded_elapsed.as_secs_f64();

    for _ in 0..WARMUP {
        buf.clear();
        let written = prepared.append_to(&mut buf).unwrap();
        assert_eq!(written, expected_bytes);
        black_box(buf.as_slice());
    }
    let t1 = Instant::now();
    let mut prepared_total = 0usize;
    for _ in 0..ITERS {
        buf.clear();
        let written = prepared.append_to(&mut buf).unwrap();
        prepared_total += written;
        black_box(buf.as_slice());
    }
    let prepared_elapsed = t1.elapsed();
    assert_eq!(prepared_total, expected_bytes * ITERS);
    let prepared_mib_s =
        (prepared_total as f64 / (1024.0 * 1024.0)) / prepared_elapsed.as_secs_f64();

    println!(
        "Native sparse-null fixed/uuid/decimal encoder (1/{NULL_STRIDE} nulls, {ROWS} rows x {ITERS} iters, {expected_bytes} B/block):\n  CachedNativeSchema::append_batch_bounded: {bounded_elapsed:?} ({bounded_mib_s:.1} MiB/s)\n  PreparedNativeBlock::append_to:           {prepared_elapsed:?} ({prepared_mib_s:.1} MiB/s)"
    );
}

fn make_native_varlen_batch(rows: usize, nullable: bool) -> RecordBatch {
    let schema = Arc::new(Schema::new(vec![
        LogicalType::Utf8
            .to_arrow_field("c_utf8", nullable)
            .unwrap(),
        LogicalType::Binary
            .to_arrow_field("c_bin", nullable)
            .unwrap(),
    ]));

    let utf8_arr = if nullable {
        StringArray::from(
            (0..rows)
                .map(|i| {
                    if i.is_multiple_of(10) {
                        None
                    } else if i.is_multiple_of(64) {
                        Some(format!("long_synthetic_payload_{i:08}_").repeat(6))
                    } else {
                        Some(format!("row_val_{i:08}"))
                    }
                })
                .collect::<Vec<_>>(),
        )
    } else {
        StringArray::from(
            (0..rows)
                .map(|i| {
                    if i.is_multiple_of(64) {
                        format!("long_synthetic_payload_{i:08}_").repeat(6)
                    } else {
                        format!("row_val_{i:08}")
                    }
                })
                .collect::<Vec<_>>(),
        )
    };

    let bin_values: Vec<Vec<u8>> = (0..rows)
        .map(|i| {
            let len = if i.is_multiple_of(64) {
                160
            } else {
                16 + (i % 24)
            };
            let seed = (i & 0xFF) as u8;
            (0..len).map(|j| seed.wrapping_add(j as u8)).collect()
        })
        .collect();

    let bin_arr = if nullable {
        BinaryArray::from(
            bin_values
                .iter()
                .enumerate()
                .map(|(i, v)| {
                    if i.is_multiple_of(10) {
                        None
                    } else {
                        Some(v.as_slice())
                    }
                })
                .collect::<Vec<_>>(),
        )
    } else {
        BinaryArray::from(bin_values.iter().map(Vec::as_slice).collect::<Vec<_>>())
    };

    RecordBatch::try_new(schema, vec![Arc::new(utf8_arr), Arc::new(bin_arr)]).unwrap()
}

fn bench_native_varlen_encoders() {
    const ROWS: usize = 65_536;
    const WARMUP: usize = 10;
    const ITERS: usize = 200;

    for (label, nullable) in [("non-null", false), ("10%-nullable", true)] {
        let batch = make_native_varlen_batch(ROWS, nullable);
        let cached = CachedNativeSchema::prepare(batch.schema_ref(), WriteMode::Raw, &[]).unwrap();
        let prepared = PreparedNativeBlock::prepare(&batch, WriteMode::Raw, &[]).unwrap();
        let expected_bytes = prepared.encoded_bytes();

        let mut buf = Vec::with_capacity(expected_bytes);

        // Warmup + measure CachedNativeSchema::append_batch_bounded
        for _ in 0..WARMUP {
            buf.clear();
            let outcome = cached
                .append_batch_bounded(&batch, &mut buf, expected_bytes)
                .unwrap();
            assert_eq!(
                outcome,
                AppendBoundedOutcome::Appended {
                    bytes_written: expected_bytes,
                    rows: u64::try_from(ROWS).unwrap(),
                }
            );
            black_box(buf.as_slice());
        }
        let t0 = Instant::now();
        let mut bounded_total = 0usize;
        for _ in 0..ITERS {
            buf.clear();
            let outcome = cached
                .append_batch_bounded(black_box(&batch), &mut buf, expected_bytes)
                .unwrap();
            assert_eq!(
                outcome,
                AppendBoundedOutcome::Appended {
                    bytes_written: expected_bytes,
                    rows: u64::try_from(ROWS).unwrap(),
                }
            );
            bounded_total += expected_bytes;
            black_box(buf.as_slice());
        }
        let bounded_elapsed = t0.elapsed();
        assert_eq!(bounded_total, expected_bytes * ITERS);
        let bounded_mib_s =
            (bounded_total as f64 / (1024.0 * 1024.0)) / bounded_elapsed.as_secs_f64();

        // Warmup + measure PreparedNativeBlock::append_to
        for _ in 0..WARMUP {
            buf.clear();
            let written = prepared.append_to(&mut buf).unwrap();
            assert_eq!(written, expected_bytes);
            black_box(buf.as_slice());
        }
        let t1 = Instant::now();
        let mut prepared_total = 0usize;
        for _ in 0..ITERS {
            buf.clear();
            let written = prepared.append_to(&mut buf).unwrap();
            prepared_total += written;
            black_box(buf.as_slice());
        }
        let prepared_elapsed = t1.elapsed();
        assert_eq!(prepared_total, expected_bytes * ITERS);
        let prepared_mib_s =
            (prepared_total as f64 / (1024.0 * 1024.0)) / prepared_elapsed.as_secs_f64();

        println!(
            "Native varlen encoder ({label}, {ROWS} rows x {ITERS} iters, {expected_bytes} B/block):\n  CachedNativeSchema::append_batch_bounded: {bounded_elapsed:?} ({bounded_mib_s:.1} MiB/s)\n  PreparedNativeBlock::append_to:           {prepared_elapsed:?} ({prepared_mib_s:.1} MiB/s)"
        );
    }
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(async {
        println!("=== sink-clickhouse coalescing_throughput benchmark ===");
        bench_coalesced_vs_uncoalesced_with_simulated_rtt().await;
        bench_pipelined_vs_sequential_with_simulated_rtt().await;
        bench_utf8_small_batches_zero_rtt().await;
        bench_high_batch_count_small_batches_zero_rtt().await;
        bench_native_bool_uuid_decimal_encoders();
        bench_native_sparse_null_encoders();
        bench_native_varlen_encoders();
    });
}
