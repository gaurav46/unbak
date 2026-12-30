//! Release benchmark comparing uncached vs singleflight-cached external auth token resolution
//! under a burst of concurrent `resolve_secret` lookups against a local mock HTTP server.
//!
//! Run with:
//! `cargo bench -p unbak-keys --bench external_token_cache`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::hint::black_box;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use unbak_keys::{ExternalSecretStore, GcpSecretManagerConfig, GcpSecretManagerStore};

async fn spawn_mock_gcp_server(
    auth_delay: Duration,
    secret_delay: Duration,
    auth_calls: Arc<AtomicUsize>,
    secret_calls: Arc<AtomicUsize>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
    let addr = listener.local_addr().expect("local addr");
    let payload_b64 = B64.encode(b"synthetic-bench-secret-payload");
    let token_body = serde_json::json!({
        "access_token": "synthetic-bench-bearer-token",
        "expires_in": 3600
    })
    .to_string();
    let secret_body = serde_json::json!({
        "payload": { "data": payload_b64 }
    })
    .to_string();

    let handle = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let auth_calls = Arc::clone(&auth_calls);
            let secret_calls = Arc::clone(&secret_calls);
            let token_body = token_body.clone();
            let secret_body = secret_body.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.starts_with("GET /token ") {
                    auth_calls.fetch_add(1, Ordering::SeqCst);
                    if !auth_delay.is_zero() {
                        tokio::time::sleep(auth_delay).await;
                    }
                    token_body
                } else {
                    secret_calls.fetch_add(1, Ordering::SeqCst);
                    if !secret_delay.is_zero() {
                        tokio::time::sleep(secret_delay).await;
                    }
                    secret_body
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });

    (format!("http://{addr}"), handle)
}

fn percentile_ms(sorted_ms: &[f64], pct: usize) -> f64 {
    if sorted_ms.is_empty() {
        return 0.0;
    }
    let idx = (sorted_ms.len().saturating_sub(1) * pct) / 100;
    sorted_ms[idx]
}

async fn run_benchmark() {
    const BURST_SIZE: usize = 32;
    let auth_delay = Duration::from_millis(15);
    let secret_delay = Duration::from_millis(10);

    let auth_calls = Arc::new(AtomicUsize::new(0));
    let secret_calls = Arc::new(AtomicUsize::new(0));
    let (base_url, server_handle) = spawn_mock_gcp_server(
        auth_delay,
        secret_delay,
        Arc::clone(&auth_calls),
        Arc::clone(&secret_calls),
    )
    .await;

    // 1. Baseline (uncached): pre-build cold stores before timing so we measure HTTP roundtrips
    //    only (2N requests) rather than reqwest::Client / rustls initialization.
    let cold_stores: Vec<GcpSecretManagerStore> = (0..BURST_SIZE)
        .map(|_| {
            GcpSecretManagerStore::new(GcpSecretManagerConfig {
                endpoint: base_url.clone(),
                token_file: None,
                access_token: None,
                metadata_token_url: Some(format!("{base_url}/token")),
            })
            .expect("gcp store")
        })
        .collect();
    let uncached_start = Instant::now();
    let uncached_futs = cold_stores.iter().map(|store| async move {
        let t0 = Instant::now();
        let secret = store
            .resolve_secret("projects/bench-proj/secrets/db-cred")
            .await
            .expect("resolve uncached");
        let _ = black_box(secret.expose_secret().len());
        t0.elapsed().as_secs_f64() * 1_000.0
    });
    let mut uncached_latencies = futures::future::join_all(uncached_futs).await;
    let uncached_wall_ms = uncached_start.elapsed().as_secs_f64() * 1_000.0;
    uncached_latencies.sort_by(f64::total_cmp);
    println!(
        "external_token_cache[uncached_burst_{BURST_SIZE}]: auth_calls={} secret_calls={} p50_ms={:.2} p95_ms={:.2} wall_ms={:.2}",
        auth_calls.load(Ordering::SeqCst),
        secret_calls.load(Ordering::SeqCst),
        percentile_ms(&uncached_latencies, 50),
        percentile_ms(&uncached_latencies, 95),
        uncached_wall_ms,
    );

    // 2. Shared singleflight cached store (N + 1 HTTP requests).
    auth_calls.store(0, Ordering::SeqCst);
    secret_calls.store(0, Ordering::SeqCst);
    let shared_store = Arc::new(
        GcpSecretManagerStore::new(GcpSecretManagerConfig {
            endpoint: base_url.clone(),
            token_file: None,
            access_token: None,
            metadata_token_url: Some(format!("{base_url}/token")),
        })
        .expect("gcp store"),
    );

    let cached_start = Instant::now();
    let cached_futs = (0..BURST_SIZE).map(|_| {
        let store = Arc::clone(&shared_store);
        async move {
            let t0 = Instant::now();
            let secret = store
                .resolve_secret("projects/bench-proj/secrets/db-cred")
                .await
                .expect("resolve cached");
            let _ = black_box(secret.expose_secret().len());
            t0.elapsed().as_secs_f64() * 1_000.0
        }
    });
    let mut cached_latencies = futures::future::join_all(cached_futs).await;
    let cached_wall_ms = cached_start.elapsed().as_secs_f64() * 1_000.0;
    cached_latencies.sort_by(f64::total_cmp);
    println!(
        "external_token_cache[cached_burst_{BURST_SIZE}]: auth_calls={} secret_calls={} p50_ms={:.2} p95_ms={:.2} wall_ms={:.2}",
        auth_calls.load(Ordering::SeqCst),
        secret_calls.load(Ordering::SeqCst),
        percentile_ms(&cached_latencies, 50),
        percentile_ms(&cached_latencies, 95),
        cached_wall_ms,
    );

    // 3. Warm-cache sequential/concurrent burst (0 auth calls).
    auth_calls.store(0, Ordering::SeqCst);
    secret_calls.store(0, Ordering::SeqCst);
    let warm_start = Instant::now();
    let warm_futs = (0..BURST_SIZE).map(|_| {
        let store = Arc::clone(&shared_store);
        async move {
            let t0 = Instant::now();
            let secret = store
                .resolve_secret("projects/bench-proj/secrets/db-cred")
                .await
                .expect("resolve warm");
            let _ = black_box(secret.expose_secret().len());
            t0.elapsed().as_secs_f64() * 1_000.0
        }
    });
    let mut warm_latencies = futures::future::join_all(warm_futs).await;
    let warm_wall_ms = warm_start.elapsed().as_secs_f64() * 1_000.0;
    warm_latencies.sort_by(f64::total_cmp);
    println!(
        "external_token_cache[warm_burst_{BURST_SIZE}]: auth_calls={} secret_calls={} p50_ms={:.2} p95_ms={:.2} wall_ms={:.2}",
        auth_calls.load(Ordering::SeqCst),
        secret_calls.load(Ordering::SeqCst),
        percentile_ms(&warm_latencies, 50),
        percentile_ms(&warm_latencies, 95),
        warm_wall_ms,
    );

    server_handle.abort();
}

fn main() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    rt.block_on(run_benchmark());
}
