//! `GET /api/openapi.json` latency and throughput benchmark through `build_router`
//! (1,000 sequential requests and 64 concurrent requests).
//!
//! Run with:
//! `cargo bench -p unbak-server --bench openapi_latency`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderValue, Method, Request, StatusCode, header};
use tokio::sync::Barrier;
use tower::ServiceExt;
use unbak_server::{AppState, InMemoryStore, build_router};

const SEQUENTIAL_REQUESTS: usize = 1_000;
const CONCURRENT_REQUESTS: usize = 64;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

async fn fetch_openapi(app: &Router) -> usize {
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/openapi.json")
        .body(Body::empty())
        .expect("build request");
    let resp = app.clone().oneshot(req).await.expect("oneshot");
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(header::CONTENT_TYPE),
        Some(&HeaderValue::from_static("application/json"))
    );
    let body = axum::body::to_bytes(resp.into_body(), MAX_BODY_BYTES)
        .await
        .expect("read body");
    black_box(body.len())
}

fn print_latency_stats(label: &str, mut samples_ns: Vec<u64>, wall: Duration, body_bytes: usize) {
    samples_ns.sort_unstable();
    let total = samples_ns.len();
    let p50_us = samples_ns[(total * 50) / 100] as f64 / 1_000.0;
    let p95_us = samples_ns[(total * 95) / 100] as f64 / 1_000.0;
    let p99_us = samples_ns[(total * 99) / 100] as f64 / 1_000.0;
    let max_us = samples_ns[total - 1] as f64 / 1_000.0;
    let req_per_sec = total as f64 / wall.as_secs_f64();
    println!(
        "{label}: requests={total} wall={wall_ms:.2}ms throughput={req_per_sec:.1} req/s \
         p50={p50_us:.1}us p95={p95_us:.1}us p99={p99_us:.1}us max={max_us:.1}us \
         body_bytes={body_bytes}",
        wall_ms = wall.as_secs_f64() * 1_000.0,
    );
}

async fn run_benchmark() {
    let store = Arc::new(InMemoryStore::new());
    let app = build_router(AppState::new(store));

    // Warmup
    let body_bytes = fetch_openapi(&app).await;
    assert!(body_bytes > 0, "OpenAPI payload must be non-empty");

    // 1,000 sequential requests
    let mut seq_samples = Vec::with_capacity(SEQUENTIAL_REQUESTS);
    let seq_wall_start = Instant::now();
    for _ in 0..SEQUENTIAL_REQUESTS {
        let t0 = Instant::now();
        let len = fetch_openapi(&app).await;
        let elapsed_ns = u64::try_from(t0.elapsed().as_nanos()).unwrap_or(u64::MAX);
        assert_eq!(len, body_bytes);
        seq_samples.push(elapsed_ns);
    }
    let seq_wall = seq_wall_start.elapsed();
    print_latency_stats("openapi_sequential", seq_samples, seq_wall, body_bytes);

    // 64 concurrent requests
    let barrier = Arc::new(Barrier::new(CONCURRENT_REQUESTS));
    let mut handles = Vec::with_capacity(CONCURRENT_REQUESTS);
    let conc_wall_start = Instant::now();
    for _ in 0..CONCURRENT_REQUESTS {
        let router = app.clone();
        let b = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            b.wait().await;
            let t0 = Instant::now();
            let len = fetch_openapi(&router).await;
            let elapsed_ns = u64::try_from(t0.elapsed().as_nanos()).unwrap_or(u64::MAX);
            assert_eq!(len, body_bytes);
            elapsed_ns
        }));
    }
    let mut conc_samples = Vec::with_capacity(CONCURRENT_REQUESTS);
    for handle in handles {
        conc_samples.push(handle.await.expect("join concurrent task"));
    }
    let conc_wall = conc_wall_start.elapsed();
    print_latency_stats("openapi_concurrent_64", conc_samples, conc_wall, body_bytes);
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(run_benchmark());
}
