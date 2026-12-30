//! Latency benchmark for opt-in diagnostic run log ingestion (200-entry batch),
//! cursor-paginated diagnostic queries (500-entry page over a 5,000-entry buffer),
//! and full 5,000-entry diagnostic log downloads.
//!
//! Run with:
//! `cargo bench -p unbak-server --bench diagnostic_run_logs_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

mod common;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use jiff::Timestamp;
use unbak_keys::{FileKekProvider, KekMaterial, KekProvider, Result as KeyResult};
use unbak_server::models::{
    LeasePartitionRequest, PushPartitionLogItem, PushPartitionLogsRequest, RunLogLevel, RunLogMode,
    StartRunRequest,
};
use unbak_server::store::{
    MAX_RUN_LOG_BATCH_ENTRIES, MAX_RUN_LOGS_PAGE_LIMIT, MAX_RUN_LOGS_PER_RUN, RunLogListParams,
};
use unbak_server::{InMemoryStore, MetadataStore};

struct CountingKekProvider {
    inner: FileKekProvider,
    delay_us: AtomicUsize,
    active_calls: AtomicUsize,
    get_calls: AtomicUsize,
}

impl CountingKekProvider {
    fn new(delay_us: usize) -> Self {
        let mut map = BTreeMap::new();
        map.insert(
            "kek-bench-1".to_owned(),
            (0..32_u8)
                .map(|i| i.wrapping_mul(7).wrapping_add(3))
                .collect(),
        );
        let inner = FileKekProvider::from_map("kek-bench-1", map).expect("valid kek map");
        Self {
            inner,
            delay_us: AtomicUsize::new(delay_us),
            active_calls: AtomicUsize::new(0),
            get_calls: AtomicUsize::new(0),
        }
    }

    fn set_delay_us(&self, delay_us: usize) {
        self.delay_us.store(delay_us, Ordering::SeqCst);
    }

    fn reset(&self) {
        self.active_calls.store(0, Ordering::SeqCst);
        self.get_calls.store(0, Ordering::SeqCst);
    }

    fn counts(&self) -> (usize, usize) {
        (
            self.active_calls.load(Ordering::SeqCst),
            self.get_calls.load(Ordering::SeqCst),
        )
    }
}

#[async_trait]
impl KekProvider for CountingKekProvider {
    async fn active_kek_id(&self) -> KeyResult<String> {
        self.active_calls.fetch_add(1, Ordering::SeqCst);
        let delay = self.delay_us.load(Ordering::Relaxed);
        if delay > 0 {
            tokio::time::sleep(Duration::from_micros(delay as u64)).await;
        }
        self.inner.active_kek_id().await
    }

    async fn get_kek(&self, kek_id: &str) -> KeyResult<KekMaterial> {
        self.get_calls.fetch_add(1, Ordering::SeqCst);
        let delay = self.delay_us.load(Ordering::Relaxed);
        if delay > 0 {
            tokio::time::sleep(Duration::from_micros(delay as u64)).await;
        }
        self.inner.get_kek(kek_id).await
    }
}

fn build_batch(batch_idx: usize, ts: Timestamp) -> Vec<PushPartitionLogItem> {
    (0..MAX_RUN_LOG_BATCH_ENTRIES)
        .map(|i| PushPartitionLogItem {
            timestamp: Some(ts),
            level: if i.is_multiple_of(10) {
                RunLogLevel::Warn
            } else {
                RunLogLevel::Info
            },
            stage: format!("s{}", batch_idx % 4),
            message: format!("diag b={batch_idx} i={i}"),
        })
        .collect()
}

fn print_stats(label: &str, mut samples_us: Vec<f64>, active_calls: usize, get_calls: usize) {
    samples_us.sort_by(f64::total_cmp);
    let n = samples_us.len();
    let p50 = samples_us[n / 2];
    let p95 = samples_us[(n * 95) / 100];
    let min = samples_us[0];
    let max = samples_us[n - 1];
    println!(
        "{label}: n={n} min={min:.1}us p50={p50:.1}us p95={p95:.1}us max={max:.1}us \
         active_kek_calls={active_calls} get_kek_calls={get_calls}"
    );
}

async fn run_suite(suite_label: &str, kek_delay_us: usize) {
    println!("=== {suite_label} (kek_delay={kek_delay_us}us) ===");
    let kek = Arc::new(CountingKekProvider::new(0));
    let store =
        Arc::new(InMemoryStore::new().with_kek_provider(Arc::clone(&kek) as Arc<dyn KekProvider>));
    let (op, pipeline) = common::setup_bench_pipeline(
        &store,
        "s3://bucket/diag-run-logs-bench",
        "diagnostic run logs latency benchmark",
    )
    .await;

    let run = store
        .start_run(
            &op,
            pipeline.id,
            StartRunRequest {
                snapshot_id: None,
                partition_count: Some(4),
                selected_tables: None,
                diagnostic_logging: true,
                diagnostic_reason: Some("benchmark diagnostic batch crypto".to_owned()),
            },
        )
        .await
        .expect("start diagnostic run");

    let t0 = Timestamp::now();
    let leased = store
        .lease_next_partition(
            LeasePartitionRequest {
                worker_id: "bench-worker-0".to_owned(),
                run_id: Some(run.id),
                lease_ttl_secs: Some(3600),
                default_memory_limit_bytes: None,
                effective_memory_ceiling_bytes: None,
                zone: None,
            },
            t0,
        )
        .await
        .expect("lease")
        .expect("partition");

    // Pre-fill the 5,000-entry ring buffer at zero delay so setup is fast.
    let batches_to_fill = MAX_RUN_LOGS_PER_RUN / MAX_RUN_LOG_BATCH_ENTRIES;
    for b in 0..batches_to_fill {
        let req = PushPartitionLogsRequest {
            worker_id: "bench-worker-0".to_owned(),
            entries: build_batch(b, t0),
        };
        store
            .push_partition_logs(leased.id, req, t0)
            .await
            .expect("seed push_partition_logs");
    }

    kek.set_delay_us(kek_delay_us);

    // 1. Measure 200-entry diagnostic ingest batches.
    let ingest_iters = if kek_delay_us == 0 { 20 } else { 3 };
    let mut ingest_samples = Vec::with_capacity(ingest_iters);
    let mut last_ingest_counts = (0, 0);
    for b in 0..ingest_iters {
        kek.reset();
        let req = PushPartitionLogsRequest {
            worker_id: "bench-worker-0".to_owned(),
            entries: build_batch(batches_to_fill + b, t0),
        };
        let start = Instant::now();
        store
            .push_partition_logs(leased.id, req, t0)
            .await
            .expect("push_partition_logs");
        ingest_samples.push(start.elapsed().as_secs_f64() * 1_000_000.0);
        last_ingest_counts = kek.counts();
    }
    print_stats(
        "ingest 200-entry diagnostic batch",
        ingest_samples,
        last_ingest_counts.0,
        last_ingest_counts.1,
    );

    // 2. Paginated diagnostic query (500-entry page over 5,000-entry buffer with cursor).
    let query_iters = if kek_delay_us == 0 { 20 } else { 3 };
    let mut query_samples = Vec::with_capacity(query_iters);
    let mut last_query_counts = (0, 0);
    let page_cursor = u64::try_from(ingest_iters * MAX_RUN_LOG_BATCH_ENTRIES + 4_000).expect("u64");
    for _ in 0..query_iters {
        kek.reset();
        let start = Instant::now();
        let resp = store
            .list_run_logs(
                run.id,
                RunLogListParams {
                    mode: RunLogMode::Diagnostic,
                    cursor: Some(page_cursor),
                    limit: Some(MAX_RUN_LOGS_PAGE_LIMIT),
                    ..Default::default()
                },
            )
            .await
            .expect("list_run_logs");
        query_samples.push(start.elapsed().as_secs_f64() * 1_000_000.0);
        assert_eq!(resp.entries.len(), MAX_RUN_LOGS_PAGE_LIMIT);
        assert_eq!(
            resp.total_retained,
            u32::try_from(MAX_RUN_LOGS_PER_RUN).expect("u32")
        );
        assert_eq!(
            resp.total_matching,
            u32::try_from(MAX_RUN_LOGS_PER_RUN).expect("u32")
        );
        last_query_counts = kek.counts();
    }
    print_stats(
        "list_run_logs 500-entry page (cursor / 5000)",
        query_samples,
        last_query_counts.0,
        last_query_counts.1,
    );

    // 3. Full 5,000-entry diagnostic download.
    let download_iters = if kek_delay_us == 0 { 10 } else { 1 };
    let mut download_samples = Vec::with_capacity(download_iters);
    let mut last_download_counts = (0, 0);
    for _ in 0..download_iters {
        kek.reset();
        let start = Instant::now();
        let resp = store
            .list_run_logs_for_download(run.id, RunLogMode::Diagnostic)
            .await
            .expect("list_run_logs_for_download");
        download_samples.push(start.elapsed().as_secs_f64() * 1_000_000.0);
        assert_eq!(resp.entries.len(), MAX_RUN_LOGS_PER_RUN);
        last_download_counts = kek.counts();
    }
    print_stats(
        "list_run_logs_for_download 5000 entries",
        download_samples,
        last_download_counts.0,
        last_download_counts.1,
    );
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(async {
        run_suite("local FileKekProvider", 0).await;
        run_suite("remote KMS simulation", 50).await;
    });
}
