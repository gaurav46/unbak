//! Simulated-RTT throughput benchmarks for ClickHouse `FORMAT Native` HTTP insert coalescing
//! and pipelined in-flight flushes.
//!
//! Run with:
//! `cargo bench -p sink-clickhouse --bench coalescing_throughput`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::unwrap_used, clippy::cast_precision_loss)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch, StringArray};
use arrow_schema::Schema;
use futures::stream;
use sink_clickhouse::{ClickHouseConfig, ClickHouseSink};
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
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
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
            if i % 11 == 0 {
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
    });
}
