//! Integration tests for ClickHouse `FORMAT Native` multi-block HTTP insert coalescing,
//! determinism, tight `ByteBudget` safety, and simulated-RTT throughput benchmarking.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use arrow_array::{Int64Array, RecordBatch};
use arrow_schema::Schema;
use futures::{Stream, stream};
use sink_clickhouse::{
    ClickHouseConfig, ClickHouseSink, DEFAULT_MAX_IN_FLIGHT_FLUSHES, DEFAULT_TARGET_INSERT_BYTES,
    PreparedNativeBlock,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{Barrier, Notify, mpsc};
use tokio_util::sync::CancellationToken;
use unbak_core::{
    BudgetPermit, ByteBudget, Ctx, Error, ErrorKind, Partition, PartitionSpec, Projection, RunId,
    Selection, SendableBatchStream, Sink, StageHandle, TableId, WriteMode,
};
use unbak_types::LogicalType;

#[derive(Debug, Clone)]
struct RecordedRequest {
    target: String,
    body: Vec<u8>,
}

struct MockClickHouseServer {
    endpoint: String,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    shutdown: CancellationToken,
}

impl MockClickHouseServer {
    async fn start(simulated_rtt: Duration) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
        let addr = listener.local_addr().expect("local_addr");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let shutdown = CancellationToken::new();

        let reqs_clone = Arc::clone(&requests);
        let cancel_clone = shutdown.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel_clone.cancelled() => break,
                    accept = listener.accept() => {
                        let Ok((mut stream, _)) = accept else { break };
                        let reqs = Arc::clone(&reqs_clone);
                        tokio::spawn(async move {
                            if let Some(req) = read_http_request(&mut stream).await {
                                if !simulated_rtt.is_zero() {
                                    tokio::time::sleep(simulated_rtt).await;
                                }
                                reqs.lock().expect("lock").push(req);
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
            requests,
            shutdown,
        }
    }

    fn recorded(&self) -> Vec<RecordedRequest> {
        self.requests.lock().expect("lock").clone()
    }

    fn clear(&self) {
        self.requests.lock().expect("lock").clear();
    }
}

impl Drop for MockClickHouseServer {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<RecordedRequest> {
    let mut buf = Vec::new();
    let mut tmp = vec![0u8; 64 * 1024];

    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
    };

    let header_text = std::str::from_utf8(&buf[..header_end]).ok()?;
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let _method = parts.next()?;
    let target = parts.next()?.to_owned();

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
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }

    let body = buf[body_start..body_start + content_length].to_vec();
    Some(RecordedRequest { target, body })
}

fn read_leb128(mut slice: &[u8]) -> (u64, &[u8]) {
    let mut value = 0u64;
    let mut shift = 0u32;
    loop {
        let b = slice[0];
        slice = &slice[1..];
        value |= u64::from(b & 0x7F) << shift;
        if b & 0x80 == 0 {
            return (value, slice);
        }
        shift += 7;
    }
}

fn read_str(slice: &[u8]) -> (String, &[u8]) {
    let (len, rest) = read_leb128(slice);
    let len = usize::try_from(len).expect("len");
    let s = std::str::from_utf8(&rest[..len]).expect("utf8").to_owned();
    (s, &rest[len..])
}

/// Decode a sequence of concatenated single-column `Int64` ClickHouse `FORMAT Native` blocks,
/// returning `(block_count, decoded_values)`.
fn decode_concatenated_int64_native_blocks(mut bytes: &[u8]) -> (usize, Vec<i64>) {
    let mut block_count = 0usize;
    let mut values = Vec::new();
    while !bytes.is_empty() {
        let (num_cols, rest) = read_leb128(bytes);
        assert_eq!(num_cols, 1, "expected 1 column per block");
        let (num_rows, rest) = read_leb128(rest);
        let (col_name, rest) = read_str(rest);
        let (col_type, rest) = read_str(rest);
        assert_eq!(col_name, "id");
        assert_eq!(col_type, "Int64");
        let rows = usize::try_from(num_rows).expect("rows");
        let payload_len = rows * 8;
        assert!(
            rest.len() >= payload_len,
            "truncated Native block payload: need {payload_len}, have {}",
            rest.len()
        );
        let (chunks, remainder) = rest[..payload_len].as_chunks::<8>();
        assert!(remainder.is_empty());
        for chunk in chunks {
            values.push(i64::from_le_bytes(*chunk));
        }
        bytes = &rest[payload_len..];
        block_count += 1;
    }
    (block_count, values)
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

fn test_partition_and_handle() -> (Partition, StageHandle) {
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

#[tokio::test]
async fn coalesces_sixteen_4mib_batches_into_four_http_posts_by_default_with_valid_native_blocks() {
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let sink = ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "analytics")).unwrap();
    assert_eq!(
        sink.config().target_insert_bytes,
        DEFAULT_TARGET_INSERT_BYTES
    );
    assert_eq!(DEFAULT_TARGET_INSERT_BYTES, 16 * 1024 * 1024);

    let schema = int64_schema();
    // Target ~4 MiB per batch (524_280 Int64 rows = 4,194,240 bytes + 15-byte Native header =
    // 4,194,255 bytes <= 4 MiB, matching source connectors' 4 MiB target batch size).
    let rows_per_batch = 524_280usize;
    let num_batches = 16usize;
    let batches: Vec<RecordBatch> = (0..num_batches)
        .map(|i| {
            let start = i64::try_from(i * rows_per_batch).expect("start");
            make_int64_batch(&schema, start, rows_per_batch)
        })
        .collect();

    let single_block_bytes = PreparedNativeBlock::prepare(&batches[0], WriteMode::Raw, &[])
        .unwrap()
        .encoded_bytes();
    assert!(
        single_block_bytes <= 4 * 1024 * 1024 && single_block_bytes > 4 * 1024 * 1024 - 1024,
        "expected ~4 MiB encoded block, got {single_block_bytes}"
    );

    // 64 MiB budget (matches unbak-worker's DEFAULT_BYTE_BUDGET): default threshold = 16 MiB.
    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-coalesce-16x4m"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let (part, handle) = test_partition_and_handle();

    let pw = sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        )
        .await
        .unwrap();

    let reqs = server.recorded();
    assert_eq!(
        reqs.len(),
        4,
        "expected 4 coalesced HTTP POST requests for 16 x 4 MiB batches at 16 MiB default, got {}",
        reqs.len()
    );

    let part_hex = part.id.to_hex();
    assert_eq!(
        pw.artifact_ids,
        vec![
            format!("{part_hex}-0"),
            format!("{part_hex}-1"),
            format!("{part_hex}-2"),
            format!("{part_hex}-3"),
        ]
    );
    assert_eq!(
        pw.rows_written,
        u64::try_from(num_batches * rows_per_batch).unwrap()
    );
    assert_eq!(
        pw.bytes_written,
        u64::try_from(num_batches * single_block_bytes).unwrap()
    );

    // Verify ByteBudget accounting: with `DEFAULT_MAX_IN_FLIGHT_FLUSHES` concurrent flushes plus
    // 1 pending payload buffer, peak memory stays within `(max_in_flight + 1) * target_insert_bytes`
    // and within `budget.capacity()`.
    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak_in_use <= budget.capacity());
    assert!(
        budget.stats().peak_in_use
            <= (DEFAULT_MAX_IN_FLIGHT_FLUSHES + 1) * DEFAULT_TARGET_INSERT_BYTES
    );

    // Decode every concatenated FORMAT Native block across all HTTP POST bodies (keyed by
    // deterministic `insert_deduplication_token` since concurrent flushes may arrive in any order)
    // and verify every single row value is intact.
    let mut total_blocks = 0usize;
    let mut expected_next_val = 0i64;
    for idx in 0..4usize {
        let expected_token = format!("insert_deduplication_token={part_hex}-{idx}");
        let req = reqs
            .iter()
            .find(|r| r.target.contains(&expected_token))
            .unwrap_or_else(|| panic!("missing recorded request with `{expected_token}`"));
        let (blocks, values) = decode_concatenated_int64_native_blocks(&req.body);
        assert_eq!(blocks, 4);
        total_blocks += blocks;
        for v in values {
            assert_eq!(v, expected_next_val);
            expected_next_val += 1;
        }
    }
    assert_eq!(total_blocks, num_batches);
    assert_eq!(
        expected_next_val,
        i64::try_from(num_batches * rows_per_batch).unwrap()
    );
}

#[tokio::test]
async fn rerun_produces_byte_identical_payloads_and_deduplication_tokens_across_budgets() {
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let schema = int64_schema();

    // Create 7 small batches (100 rows each -> ~815 bytes per block) with a 2 KiB flush target so
    // the stream splits deterministically across multiple flushes (2 + 2 + 2 + 1 = 4 flushes).
    let batches: Vec<RecordBatch> = (0..7)
        .map(|i| make_int64_batch(&schema, i64::from(i * 100), 100))
        .collect();

    let sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_target_insert_bytes(2048),
    )
    .unwrap();
    let (part, handle) = test_partition_and_handle();

    // Attempt 1: tight 3 KiB worker budget (where budget / 2 = 1.5 KiB < target_insert_bytes).
    // Flush boundaries must still follow target_insert_bytes (2 KiB), not budget / 2.
    let budget1 = Arc::new(ByteBudget::new(3 * 1024).unwrap());
    let ctx1 = Ctx::new(
        RunId::new("run-determinism"),
        Arc::clone(&budget1),
        CancellationToken::new(),
    );
    let pw1 = sink
        .write(
            &ctx1,
            &handle,
            &part,
            Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let mut reqs1 = server.recorded();
    server.clear();

    // Attempt 2: larger 1 MiB worker budget — must emit byte-identical payloads and dedup tokens.
    let budget2 = Arc::new(ByteBudget::new(1024 * 1024).unwrap());
    let ctx2 = Ctx::new(
        RunId::new("run-determinism"),
        Arc::clone(&budget2),
        CancellationToken::new(),
    );
    let pw2 = sink
        .write(
            &ctx2,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let mut reqs2 = server.recorded();
    reqs1.sort_by(|a, b| a.target.cmp(&b.target));
    reqs2.sort_by(|a, b| a.target.cmp(&b.target));

    assert_eq!(pw1.rows_written, pw2.rows_written);
    assert_eq!(pw1.bytes_written, pw2.bytes_written);
    assert_eq!(pw1.artifact_ids, pw2.artifact_ids);
    assert_eq!(reqs1.len(), 4);
    assert_eq!(reqs1.len(), reqs2.len());
    for (r1, r2) in reqs1.iter().zip(reqs2.iter()) {
        assert_eq!(r1.target, r2.target);
        assert_eq!(r1.body, r2.body);
    }
    assert_eq!(budget1.stats().in_use, 0);
    assert_eq!(budget2.stats().in_use, 0);
}

#[tokio::test]
async fn tight_budget_and_oversized_single_blocks_respect_capacity_without_overrun() {
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let schema = int64_schema();

    // Each batch has 128 Int64 rows -> 1024 + 14 = 1038 bytes encoded.
    let batch = make_int64_batch(&schema, 0, 128);
    let block_bytes = PreparedNativeBlock::prepare(&batch, WriteMode::Raw, &[])
        .unwrap()
        .encoded_bytes();

    let (part, handle) = test_partition_and_handle();

    // 1. Tight budget with explicit target_insert_bytes == block_bytes: single valid block per
    //    flush succeeds and peak_in_use never exceeds capacity.
    let tight_capacity = block_bytes + 64;
    let budget = Arc::new(ByteBudget::new(tight_capacity).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-tight"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let single_block_sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_target_insert_bytes(block_bytes),
    )
    .unwrap();
    let pw = single_block_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(vec![
                Ok(batch.clone()),
                Ok(batch.clone()),
                Ok(batch.clone()),
            ])),
        )
        .await
        .unwrap();
    assert_eq!(pw.rows_written, 384);
    assert_eq!(server.recorded().len(), 3);
    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak_in_use <= tight_capacity);

    // 2. When target_insert_bytes requires coalescing two blocks whose combined size exceeds
    //    budget.capacity(), write() fails fast with Error::BudgetExceeded rather than
    //    self-deadlocking or non-deterministically altering flush boundaries.
    let default_sink =
        ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "analytics")).unwrap();
    let err = default_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(vec![Ok(batch.clone()), Ok(batch.clone())])),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, Error::BudgetExceeded { .. }));
    assert_eq!(budget.stats().in_use, 0);

    // 3. Single block exceeding budget.capacity() returns Error::BudgetExceeded.
    let too_small_budget = Arc::new(ByteBudget::new(block_bytes - 1).unwrap());
    let small_ctx = Ctx::new(
        RunId::new("run-too-small"),
        too_small_budget,
        CancellationToken::new(),
    );
    let err = default_sink
        .write(
            &small_ctx,
            &handle,
            &part,
            Box::pin(stream::iter(vec![Ok(batch.clone())])),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, Error::BudgetExceeded { .. }));

    // 4. Single block exceeding batch_budget_bytes returns Error::BudgetExceeded.
    let capped_sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics")
            .with_batch_budget_bytes(block_bytes - 1),
    )
    .unwrap();
    let err = capped_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(vec![Ok(batch)])),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, Error::BudgetExceeded { .. }));
}

#[tokio::test]
async fn flush_threshold_equal_to_budget_capacity_fails_fast_instead_of_deadlocking() {
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let schema = int64_schema();
    let batch = make_int64_batch(&schema, 0, 128);
    let (part, handle) = test_partition_and_handle();

    // Mirror `WorkerRunner`: an upstream producer still holds a permit for a queued batch, which it
    // only releases once the sink reads more input. Reserving the whole budget up front would wait
    // on that permit forever, so `write` must reject the configuration before reserving anything.
    let capacity = 64 * 1024;
    let budget = Arc::new(ByteBudget::new(capacity).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-equal-threshold"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let producer_permit = budget.try_acquire(1024).unwrap().expect("producer permit");

    let sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_target_insert_bytes(capacity),
    )
    .unwrap();
    let err = tokio::time::timeout(
        Duration::from_secs(5),
        sink.write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(vec![Ok(batch.clone())])),
        ),
    )
    .await
    .expect("flush threshold == budget capacity must fail fast, not wait on the producer")
    .unwrap_err();
    assert!(matches!(err, Error::InvalidInput { .. }), "{err:?}");
    assert_eq!(err.kind(), ErrorKind::Data);
    assert!(server.recorded().is_empty());
    assert_eq!(budget.stats().in_use, 1024);
    drop(producer_permit);
    assert_eq!(budget.stats().in_use, 0);

    // `batch_budget_bytes` caps the effective threshold, so the same rule applies through it.
    let capped_sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_batch_budget_bytes(capacity),
    )
    .unwrap();
    let err = capped_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(vec![Ok(batch.clone())])),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, Error::InvalidInput { .. }), "{err:?}");

    // One byte either side keeps working: below capacity uses the up-front reservation and above
    // capacity uses incremental reservation.
    for target in [capacity - 1, capacity + 1] {
        let sink = ClickHouseSink::new(
            ClickHouseConfig::new(&server.endpoint, "analytics").with_target_insert_bytes(target),
        )
        .unwrap();
        let pw = sink
            .write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(vec![Ok(batch.clone()), Ok(batch.clone())])),
            )
            .await
            .unwrap();
        assert_eq!(pw.rows_written, 256, "target {target}");
        assert_eq!(budget.stats().in_use, 0, "target {target}");
    }
}

#[tokio::test]
async fn regression_coalescing_reduces_http_post_count_versus_uncoalesced() {
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let schema = int64_schema();
    let batches: Vec<RecordBatch> = (0..12)
        .map(|i| make_int64_batch(&schema, i64::from(i * 100), 100))
        .collect();
    let (part, handle) = test_partition_and_handle();
    let budget = Arc::new(ByteBudget::new(1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-reg"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    // Uncoalesced (target_insert_bytes = 1 forces 1 block per POST).
    let uncoalesced_sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_target_insert_bytes(1),
    )
    .unwrap();
    uncoalesced_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let uncoalesced_posts = server.recorded().len();
    assert_eq!(uncoalesced_posts, 12);
    server.clear();

    // Coalesced (default target_insert_bytes = 16 MiB packs all 12 small blocks into 1 POST).
    let coalesced_sink =
        ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "analytics")).unwrap();
    coalesced_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let coalesced_posts = server.recorded().len();
    assert_eq!(coalesced_posts, 1);
    assert!(coalesced_posts < uncoalesced_posts);
}

struct BudgetedChannelItem {
    batch: RecordBatch,
    _permit: BudgetPermit,
}

struct BudgetedChannelStream {
    rx: mpsc::Receiver<unbak_core::Result<BudgetedChannelItem>>,
}

impl Stream for BudgetedChannelStream {
    type Item = unbak_core::Result<RecordBatch>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Ok(item))) => {
                let BudgetedChannelItem { batch, _permit } = item;
                Poll::Ready(Some(Ok(batch)))
            }
            Poll::Ready(Some(Err(err))) => Poll::Ready(Some(Err(err))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

#[tokio::test]
async fn default_worker_runner_channel_and_sink_do_not_deadlock_on_twenty_4mib_batches() {
    // Mirrors WorkerRunner::execute_partition defaults: 64 MiB shared ByteBudget, bounded
    // channel capacity 8, producer acquiring a 4 MiB permit before `tx.send().await`, paired
    // with default ClickHouseSink (16 MiB target_insert_bytes) across 20 x 4 MiB batches
    // (exceeding the >= 17 x 4 MiB threshold that previously ABBA-deadlocked at 32 MiB).
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let sink = ClickHouseSink::new(ClickHouseConfig::new(&server.endpoint, "analytics")).unwrap();
    let schema = int64_schema();
    let rows_per_batch = 524_280usize;
    let num_batches = 20usize;
    let batches: Vec<RecordBatch> = (0..num_batches)
        .map(|i| {
            let start = i64::try_from(i * rows_per_batch).expect("start");
            make_int64_batch(&schema, start, rows_per_batch)
        })
        .collect();

    let budget = Arc::new(ByteBudget::new(64 * 1024 * 1024).unwrap());
    let cancel = CancellationToken::new();
    let ctx = Ctx::new(
        RunId::new("run-worker-abba"),
        Arc::clone(&budget),
        cancel.clone(),
    );
    let (part, handle) = test_partition_and_handle();

    let (tx, rx) = mpsc::channel::<unbak_core::Result<BudgetedChannelItem>>(8);
    let sink_stream: SendableBatchStream = Box::pin(BudgetedChannelStream { rx });

    let producer_budget = Arc::clone(&budget);
    let producer_cancel = cancel.clone();
    let producer_fut = async move {
        for batch in batches {
            let batch_bytes = batch.get_array_memory_size().max(1);
            let permit = producer_budget
                .acquire_cancellable(batch_bytes, &producer_cancel)
                .await
                .expect("producer acquire");
            tx.send(Ok(BudgetedChannelItem {
                batch,
                _permit: permit,
            }))
            .await
            .expect("producer send");
        }
        drop(tx);
    };

    let sink_fut = sink.write(&ctx, &handle, &part, sink_stream);

    let ((), pw_res) = tokio::time::timeout(Duration::from_secs(30), async {
        tokio::join!(producer_fut, sink_fut)
    })
    .await
    .expect("default WorkerRunner + ClickHouseSink must not ABBA-deadlock");

    let pw = pw_res.unwrap();
    assert_eq!(
        pw.rows_written,
        u64::try_from(num_batches * rows_per_batch).unwrap()
    );
    assert_eq!(server.recorded().len(), 5);
    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak_in_use <= 64 * 1024 * 1024);
}

#[tokio::test]
async fn concurrent_partitions_sharing_budget_do_not_hold_and_wait_deadlock() {
    // 4 concurrent partitions sharing a 24 KiB ByteBudget with target_insert_bytes = 16 KiB and
    // ~4 KiB blocks. With incremental per-block acquire while holding pending.permit, 2 tasks
    // could each hold 12 KiB (= 24 KiB) and deadlock forever waiting for the next 4 KiB.
    // Upfront atomic flush reservation eliminates hold-and-wait deadlock completely.
    let server = MockClickHouseServer::start(Duration::from_millis(2)).await;
    let sink = Arc::new(
        ClickHouseSink::new(
            ClickHouseConfig::new(&server.endpoint, "analytics")
                .with_target_insert_bytes(16 * 1024),
        )
        .unwrap(),
    );
    let schema = int64_schema();
    // 500 Int64 rows = 4000 bytes + 15-byte Native header = 4015 bytes (~4 KiB).
    let batches: Vec<RecordBatch> = (0..8)
        .map(|i| make_int64_batch(&schema, i64::from(i * 500), 500))
        .collect();

    let budget = Arc::new(ByteBudget::new(24 * 1024).unwrap());
    let ctx = Arc::new(Ctx::new(
        RunId::new("run-concurrent-shared"),
        Arc::clone(&budget),
        CancellationToken::new(),
    ));
    let (_, handle) = test_partition_and_handle();

    let mut handles = Vec::new();
    for ordinal in 0..4u64 {
        let sink = Arc::clone(&sink);
        let ctx = Arc::clone(&ctx);
        let handle = handle.clone();
        let part_batches = batches.clone();
        let table = TableId::new("analytics", "events");
        let sel = Selection::new(table, Projection::new(vec!["id".to_owned()]).unwrap());
        let part = Partition::new(
            "synthetic-src",
            sel,
            PartitionSpec::Range {
                ordinal,
                start_offset: ordinal * 10_000,
                end_offset: (ordinal + 1) * 10_000,
            },
            None,
        );
        handles.push(tokio::spawn(async move {
            sink.write(
                &ctx,
                &handle,
                &part,
                Box::pin(stream::iter(part_batches.into_iter().map(Ok))),
            )
            .await
        }));
    }

    tokio::time::timeout(Duration::from_secs(10), async {
        for h in handles {
            let pw = h.await.expect("join").expect("write");
            assert_eq!(pw.rows_written, 4000);
            assert_eq!(pw.artifact_ids.len(), 2);
        }
    })
    .await
    .expect("concurrent partitions sharing a ByteBudget must not deadlock");

    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak_in_use <= 24 * 1024);
}

#[tokio::test]
async fn vec_capacity_doubling_is_budgeted_and_clamped_to_budget_capacity() {
    // Reproduces the exact capacity overshoot scenario: flush_threshold = 32 KiB,
    // budget_capacity = 20 KiB, ~6 KiB blocks. At 3 blocks (18 KiB), doubling capacity from
    // 12 KiB -> 24 KiB must clamp to 20 KiB and account for all allocated bytes in ByteBudget.
    let server = MockClickHouseServer::start(Duration::ZERO).await;
    let sink = ClickHouseSink::new(
        ClickHouseConfig::new(&server.endpoint, "analytics").with_target_insert_bytes(32 * 1024),
    )
    .unwrap();
    let schema = int64_schema();
    // 750 Int64 rows = 6000 + 15 = 6015 bytes (~6 KiB).
    let batch = make_int64_batch(&schema, 0, 750);
    let budget_cap = 20 * 1024;
    let budget = Arc::new(ByteBudget::new(budget_cap).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-cap-clamp"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let (part, handle) = test_partition_and_handle();

    let pw = sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(vec![
                Ok(batch.clone()),
                Ok(batch.clone()),
                Ok(batch.clone()),
            ])),
        )
        .await
        .unwrap();
    assert_eq!(pw.rows_written, 2250);
    assert_eq!(server.recorded().len(), 1);
    assert_eq!(budget.stats().in_use, 0);
    assert!(budget.stats().peak_in_use <= budget_cap);

    // 4 blocks (~24 KiB > 20 KiB budget_capacity) still fails fast with BudgetExceeded.
    let err = sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(vec![
                Ok(batch.clone()),
                Ok(batch.clone()),
                Ok(batch.clone()),
                Ok(batch),
            ])),
        )
        .await
        .unwrap_err();
    assert!(matches!(err, Error::BudgetExceeded { .. }));
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
#[ignore = "before-and-after benchmark with simulated RTT; run with --ignored --nocapture"]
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
    let (part, handle) = test_partition_and_handle();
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
    let before_posts = server.recorded().len();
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
    let after_posts = server.recorded().len();

    println!(
        "Benchmark (16 x 4 MiB batches, simulated RTT = {rtt:?}):\n  Before (uncoalesced): {before_posts} HTTP POSTs in {before_elapsed:?}\n  After  (coalesced):   {after_posts} HTTP POSTs in {after_elapsed:?}"
    );
    assert_eq!(before_posts, 16);
    assert_eq!(after_posts, 4);
    assert!(after_elapsed < before_elapsed);
}

#[tokio::test]
async fn pipelined_flushes_overlap_up_to_max_in_flight_and_serialize_when_one() {
    let schema = int64_schema();
    let batches: Vec<RecordBatch> = (0..6)
        .map(|i| make_int64_batch(&schema, i64::from(i * 100), 100))
        .collect();
    let (part, handle) = test_partition_and_handle();
    let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-pipeline-barrier"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    // 1. max_in_flight_flushes = 3: first 3 HTTP POSTs must arrive concurrently at the barrier,
    //    and in-flight concurrency must never exceed 3.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let barrier = Arc::new(Barrier::new(3));
    let current_in_flight = Arc::new(AtomicUsize::new(0));
    let max_in_flight = Arc::new(AtomicUsize::new(0));
    let seen = Arc::new(AtomicUsize::new(0));
    let shutdown = CancellationToken::new();

    let s_barrier = Arc::clone(&barrier);
    let s_cur = Arc::clone(&current_in_flight);
    let s_max = Arc::clone(&max_in_flight);
    let s_seen = Arc::clone(&seen);
    let s_cancel = shutdown.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = s_cancel.cancelled() => break,
                accept = listener.accept() => {
                    let Ok((mut stream, _)) = accept else { break };
                    let b = Arc::clone(&s_barrier);
                    let cur = Arc::clone(&s_cur);
                    let max = Arc::clone(&s_max);
                    let seen = Arc::clone(&s_seen);
                    tokio::spawn(async move {
                        if read_http_request(&mut stream).await.is_some() {
                            let active = cur.fetch_add(1, Ordering::SeqCst) + 1;
                            max.fetch_max(active, Ordering::SeqCst);
                            let idx = seen.fetch_add(1, Ordering::SeqCst);
                            if idx < 3 {
                                b.wait().await;
                            } else {
                                tokio::time::sleep(Duration::from_millis(5)).await;
                            }
                            cur.fetch_sub(1, Ordering::SeqCst);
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

    let pipelined_sink = ClickHouseSink::new(
        ClickHouseConfig::new(format!("http://{addr}"), "analytics")
            .with_target_insert_bytes(1)
            .with_max_in_flight_flushes(3),
    )
    .unwrap();
    let pw = tokio::time::timeout(
        Duration::from_secs(5),
        pipelined_sink.write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
        ),
    )
    .await
    .expect("3 flushes must overlap at the server barrier when max_in_flight_flushes == 3")
    .unwrap();
    shutdown.cancel();

    assert_eq!(pw.artifact_ids.len(), 6);
    assert_eq!(max_in_flight.load(Ordering::SeqCst), 3);
    assert_eq!(budget.stats().in_use, 0);

    // 2. max_in_flight_flushes = 1: HTTP POSTs must strictly serialize (max_in_flight == 1).
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let serial_cur = Arc::new(AtomicUsize::new(0));
    let serial_max = Arc::new(AtomicUsize::new(0));
    let serial_shutdown = CancellationToken::new();

    let s_cur = Arc::clone(&serial_cur);
    let s_max = Arc::clone(&serial_max);
    let s_cancel = serial_shutdown.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = s_cancel.cancelled() => break,
                accept = listener.accept() => {
                    let Ok((mut stream, _)) = accept else { break };
                    let cur = Arc::clone(&s_cur);
                    let max = Arc::clone(&s_max);
                    tokio::spawn(async move {
                        if read_http_request(&mut stream).await.is_some() {
                            let active = cur.fetch_add(1, Ordering::SeqCst) + 1;
                            max.fetch_max(active, Ordering::SeqCst);
                            tokio::time::sleep(Duration::from_millis(10)).await;
                            cur.fetch_sub(1, Ordering::SeqCst);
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

    let serial_sink = ClickHouseSink::new(
        ClickHouseConfig::new(format!("http://{addr}"), "analytics")
            .with_target_insert_bytes(1)
            .with_max_in_flight_flushes(1),
    )
    .unwrap();
    let pw_serial = serial_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().take(4).map(Ok))),
        )
        .await
        .unwrap();
    serial_shutdown.cancel();

    assert_eq!(pw_serial.artifact_ids.len(), 4);
    assert_eq!(serial_max.load(Ordering::SeqCst), 1);
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn pipelined_and_sequential_flushes_produce_identical_outputs_and_payloads() {
    // Inverted per-flush delays force out-of-order HTTP completion when max_in_flight_flushes = 4,
    // verifying deterministic `flush_idx` ordering of `artifact_ids` and byte-identical payloads.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let recorded = Arc::new(Mutex::new(Vec::<RecordedRequest>::new()));
    let shutdown = CancellationToken::new();

    let s_rec = Arc::clone(&recorded);
    let s_cancel = shutdown.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = s_cancel.cancelled() => break,
                accept = listener.accept() => {
                    let Ok((mut stream, _)) = accept else { break };
                    let rec = Arc::clone(&s_rec);
                    tokio::spawn(async move {
                        if let Some(req) = read_http_request(&mut stream).await {
                            let delay_ms = if req.target.ends_with("-0") {
                                40
                            } else if req.target.ends_with("-1") {
                                5
                            } else if req.target.ends_with("-2") {
                                25
                            } else {
                                1
                            };
                            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                            rec.lock().expect("lock").push(req);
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

    let schema = int64_schema();
    let batches: Vec<RecordBatch> = (0..8)
        .map(|i| make_int64_batch(&schema, i64::from(i * 100), 100))
        .collect();
    let (part, handle) = test_partition_and_handle();
    let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).unwrap());
    let ctx = Ctx::new(
        RunId::new("run-det-pipeline"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );

    let seq_sink = ClickHouseSink::new(
        ClickHouseConfig::new(format!("http://{addr}"), "analytics")
            .with_target_insert_bytes(2048)
            .with_max_in_flight_flushes(1),
    )
    .unwrap();
    let pw1 = seq_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let mut reqs1: HashMap<String, Vec<u8>> = recorded
        .lock()
        .expect("lock")
        .drain(..)
        .map(|r| (r.target, r.body))
        .collect();
    assert_eq!(budget.stats().in_use, 0);

    let pipe_sink = ClickHouseSink::new(
        ClickHouseConfig::new(format!("http://{addr}"), "analytics")
            .with_target_insert_bytes(2048)
            .with_max_in_flight_flushes(4),
    )
    .unwrap();
    let pw4 = pipe_sink
        .write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        )
        .await
        .unwrap();
    let mut reqs4: HashMap<String, Vec<u8>> = recorded
        .lock()
        .expect("lock")
        .drain(..)
        .map(|r| (r.target, r.body))
        .collect();
    shutdown.cancel();

    assert_eq!(pw1.artifact_ids, pw4.artifact_ids);
    assert_eq!(pw1.rows_written, pw4.rows_written);
    assert_eq!(pw1.bytes_written, pw4.bytes_written);
    assert_eq!(reqs1.len(), 4);
    assert_eq!(reqs1.len(), reqs4.len());
    for (target, body1) in reqs1.drain() {
        let body4 = reqs4
            .remove(&target)
            .expect("matching target in pipelined run");
        assert_eq!(body1, body4);
    }
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
async fn pipelined_http_error_and_mid_flight_cancellation_fail_fast_and_release_all_budget() {
    let schema = int64_schema();
    let batches: Vec<RecordBatch> = (0..4)
        .map(|i| make_int64_batch(&schema, i64::from(i * 100), 100))
        .collect();
    let (part, handle) = test_partition_and_handle();
    let budget = Arc::new(ByteBudget::new(4 * 1024 * 1024).unwrap());

    // 1. Transient HTTP 500 on one flush while siblings hang -> fails fast with Transient and
    //    releases all ByteBudget permits.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let req_idx = Arc::new(AtomicUsize::new(0));
    let shutdown = CancellationToken::new();
    let s_idx = Arc::clone(&req_idx);
    let s_cancel = shutdown.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = s_cancel.cancelled() => break,
                accept = listener.accept() => {
                    let Ok((mut stream, _)) = accept else { break };
                    let idx = s_idx.fetch_add(1, Ordering::SeqCst);
                    let cancel = s_cancel.clone();
                    tokio::spawn(async move {
                        if read_http_request(&mut stream).await.is_some() {
                            if idx == 0 {
                                let _ = stream
                                    .write_all(
                                        b"HTTP/1.1 500 Internal Server Error\r\nX-ClickHouse-Exception-Code: 241\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                    )
                                    .await;
                                let _ = stream.shutdown().await;
                            } else {
                                cancel.cancelled().await;
                            }
                        }
                    });
                }
            }
        }
    });

    let sink = ClickHouseSink::new(
        ClickHouseConfig::new(format!("http://{addr}"), "analytics")
            .with_target_insert_bytes(1)
            .with_max_in_flight_flushes(4),
    )
    .unwrap();
    let ctx = Ctx::new(
        RunId::new("run-err-500"),
        Arc::clone(&budget),
        CancellationToken::new(),
    );
    let err = tokio::time::timeout(
        Duration::from_secs(5),
        sink.write(
            &ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.clone().into_iter().map(Ok))),
        ),
    )
    .await
    .expect("500 error must fail fast without waiting for hung sibling flushes")
    .unwrap_err();
    shutdown.cancel();
    assert_eq!(err.kind(), ErrorKind::Transient);
    assert_eq!(budget.stats().in_use, 0);

    // 2. Mid-flight cancellation while flushes are blocked at server -> returns Error::Cancelled
    //    promptly and releases all ByteBudget permits.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let two_in_flight = Arc::new(Notify::new());
    let arrived = Arc::new(AtomicUsize::new(0));
    let shutdown2 = CancellationToken::new();

    let s_notify = Arc::clone(&two_in_flight);
    let s_arrived = Arc::clone(&arrived);
    let s_cancel2 = shutdown2.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = s_cancel2.cancelled() => break,
                accept = listener.accept() => {
                    let Ok((mut stream, _)) = accept else { break };
                    let notify = Arc::clone(&s_notify);
                    let count = Arc::clone(&s_arrived);
                    let cancel = s_cancel2.clone();
                    tokio::spawn(async move {
                        if read_http_request(&mut stream).await.is_some() {
                            if count.fetch_add(1, Ordering::SeqCst) + 1 >= 2 {
                                notify.notify_one();
                            }
                            cancel.cancelled().await;
                        }
                    });
                }
            }
        }
    });

    let cancel = CancellationToken::new();
    let cancel_ctx = Ctx::new(
        RunId::new("run-cancel-mid"),
        Arc::clone(&budget),
        cancel.clone(),
    );
    let cancel_sink = ClickHouseSink::new(
        ClickHouseConfig::new(format!("http://{addr}"), "analytics")
            .with_target_insert_bytes(1)
            .with_max_in_flight_flushes(3),
    )
    .unwrap();
    let cancel_trigger = cancel.clone();
    let canceller = tokio::spawn(async move {
        two_in_flight.notified().await;
        cancel_trigger.cancel();
    });

    let err = tokio::time::timeout(
        Duration::from_secs(5),
        cancel_sink.write(
            &cancel_ctx,
            &handle,
            &part,
            Box::pin(stream::iter(batches.into_iter().map(Ok))),
        ),
    )
    .await
    .expect("mid-flight cancellation must return promptly")
    .unwrap_err();
    canceller.await.unwrap();
    shutdown2.cancel();

    assert!(matches!(err, Error::Cancelled));
    assert_eq!(budget.stats().in_use, 0);
}

#[tokio::test]
#[ignore = "before-and-after benchmark comparing sequential vs pipelined flushes with simulated RTT; run with --ignored --nocapture"]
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
    let (part, handle) = test_partition_and_handle();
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
    assert!(pipe_elapsed < seq_elapsed);
    assert_eq!(budget.stats().in_use, 0);
}
