//! Repeatable benchmark comparing baseline per-probe TLS and HTTP client setup
//! against cached [`WorkerProbeRuntime`] setup over repeated probe executions.
//!
//! Run with:
//! `cargo bench -p unbak-worker --bench probe_runtime_setup`

#![forbid(unsafe_code)]
#![expect(clippy::expect_used, clippy::cast_precision_loss)]

use std::hint::black_box;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::Router;
use axum::routing::post;
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsConnector;
use unbak_server::models::{
    LeasedProbeJob, ProbeJob, ProbeJobStatus, ProbeJobTargetKind, ProbeJobTargetSpec,
};
use unbak_server::probes::ProbePolicy;
use unbak_worker::{WorkerProbeRuntime, execute_probe_job};
use uuid::Uuid;

const ITERATIONS: usize = 100;

fn baseline_build_tls_config() -> Arc<ClientConfig> {
    let mut roots = RootCertStore::empty();
    let _ =
        roots.add_parsable_certificates(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().cloned());
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let cfg = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("configure TLS protocol versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
    Arc::new(cfg)
}

async fn baseline_pg_tls_probe(addr: SocketAddr) {
    let mut tcp = TcpStream::connect(addr)
        .await
        .expect("connect mock postgres");
    let ssl_req: [u8; 8] = [0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f];
    tcp.write_all(&ssl_req).await.expect("write SSLRequest");
    let mut resp = [0u8; 1];
    tcp.read_exact(&mut resp).await.expect("read SSL response");
    assert_eq!(resp[0], b'S');
    let tls_cfg = baseline_build_tls_config();
    let connector = TlsConnector::from(tls_cfg);
    let server_name = ServerName::try_from("127.0.0.1".to_owned()).expect("server name");
    let _ = black_box(connector.connect(server_name, tcp).await);
}

fn baseline_build_http_client(addr: SocketAddr) -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .resolve("127.0.0.1", addr)
        .build()
        .expect("build baseline HTTP client")
}

async fn baseline_clickhouse_probe(addr: SocketAddr, url: &str) {
    let client_stage1 = baseline_build_http_client(addr);
    let resp1 = client_stage1
        .post(url)
        .body("SELECT 1")
        .send()
        .await
        .expect("stage1 clickhouse request");
    assert!(resp1.status().is_success());
    let _ = black_box(resp1.text().await.expect("stage1 body"));

    let client_stage2 = baseline_build_http_client(addr);
    let resp2 = client_stage2
        .post(url)
        .body("SELECT name FROM system.databases WHERE name = 'default' FORMAT TabSeparated")
        .send()
        .await
        .expect("stage2 clickhouse request");
    assert!(resp2.status().is_success());
    let _ = black_box(resp2.text().await.expect("stage2 body"));
}

async fn tunneled_clickhouse_reused_probe(addr: SocketAddr, url: &str) {
    let client_stage1 = baseline_build_http_client(addr);
    let resp1 = client_stage1
        .post(url)
        .body("SELECT 1 FORMAT TabSeparated")
        .send()
        .await
        .expect("stage1 clickhouse request");
    assert!(resp1.status().is_success());
    let _ = black_box(resp1.text().await.expect("stage1 body"));

    let resp2 = client_stage1
        .post(url)
        .body("SELECT name FROM system.databases WHERE name = 'default' FORMAT TabSeparated")
        .send()
        .await
        .expect("stage2 clickhouse request");
    assert!(resp2.status().is_success());
    let _ = black_box(resp2.text().await.expect("stage2 body"));
}

async fn spawn_counting_tcp_forwarder(
    upstream: SocketAddr,
) -> (SocketAddr, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind counting forwarder");
    let addr = listener.local_addr().expect("forwarder local addr");
    let accepted = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&accepted);
    let handle = tokio::spawn(async move {
        while let Ok((mut inbound, _)) = listener.accept().await {
            counter.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                if let Ok(mut outbound) = TcpStream::connect(upstream).await {
                    let _ = tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await;
                }
            });
        }
    });
    (addr, accepted, handle)
}

fn make_postgres_tls_lease(port: u16) -> LeasedProbeJob {
    let now = jiff::Timestamp::now();
    LeasedProbeJob {
        external_secret: None,
        external_ssh_tunnel_secret: None,
        external_tls_secret: None,
        job: ProbeJob {
            id: Uuid::new_v4(),
            workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
            target_kind: ProbeJobTargetKind::Connection,
            target_id: None,
            connector_kind: "postgres".to_owned(),
            status: ProbeJobStatus::Leased,
            requested_by: None,
            lease_owner: Some("bench-worker".to_owned()),
            lease_expires_at: None,
            steps: Vec::new(),
            result: None,
            error_detail: None,
            created_at: now,
            started_at: Some(now),
            finished_at: None,
            worker_zone: None,
        },
        target: ProbeJobTargetSpec {
            target_kind: ProbeJobTargetKind::Connection,
            target_id: None,
            connector_kind: "postgres".to_owned(),
            config: json!({
                "host": "127.0.0.1",
                "port": port,
                "database": "bench",
                "sslmode": "require",
            }),
            object_store_url: None,
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        },
        wrapped_secret: None,
        wrapped_ssh_tunnel_secret: None,
        wrapped_tls_secret: None,
    }
}

fn make_clickhouse_lease(url: &str) -> LeasedProbeJob {
    let now = jiff::Timestamp::now();
    LeasedProbeJob {
        external_secret: None,
        external_ssh_tunnel_secret: None,
        external_tls_secret: None,
        job: ProbeJob {
            id: Uuid::new_v4(),
            workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
            target_kind: ProbeJobTargetKind::Sink,
            target_id: None,
            connector_kind: "clickhouse".to_owned(),
            status: ProbeJobStatus::Leased,
            requested_by: None,
            lease_owner: Some("bench-worker".to_owned()),
            lease_expires_at: None,
            steps: Vec::new(),
            result: None,
            error_detail: None,
            created_at: now,
            started_at: Some(now),
            finished_at: None,
            worker_zone: None,
        },
        target: ProbeJobTargetSpec {
            target_kind: ProbeJobTargetKind::Sink,
            target_id: None,
            connector_kind: "clickhouse".to_owned(),
            config: json!({
                "url": url,
                "database": "default",
            }),
            object_store_url: None,
            secret_id: None,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        },
        wrapped_secret: None,
        wrapped_ssh_tunnel_secret: None,
        wrapped_tls_secret: None,
    }
}

async fn spawn_pg_ssl_accept_server() -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock postgres listener");
    let addr = listener.local_addr().expect("local addr");
    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut req = [0u8; 8];
                if stream.read_exact(&mut req).await.is_ok() {
                    let _ = stream.write_all(b"S").await;
                    let _ = stream.shutdown().await;
                }
            });
        }
    });
    (addr, handle)
}

async fn spawn_clickhouse_mock_server() -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let app = Router::new().route(
        "/",
        post(|body: String| async move {
            if body.contains("system.databases") {
                "default\n"
            } else {
                "1\n"
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock clickhouse listener");
    let addr = listener.local_addr().expect("local addr");
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, handle)
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    let (pg_addr, pg_handle) = spawn_pg_ssl_accept_server().await;
    let (ch_addr, ch_handle) = spawn_clickhouse_mock_server().await;
    let ch_url = format!("http://{ch_addr}");

    let pg_lease = make_postgres_tls_lease(pg_addr.port());
    let ch_lease = make_clickhouse_lease(&ch_url);

    // 1. Baseline per-probe PostgreSQL TLS probe (re-parsing WebPKI roots + rebuilding ClientConfig).
    baseline_pg_tls_probe(pg_addr).await;
    let tls_baseline_start = Instant::now();
    for _ in 0..ITERATIONS {
        baseline_pg_tls_probe(pg_addr).await;
    }
    let tls_baseline_elapsed = tls_baseline_start.elapsed();

    // 2. Cached WorkerProbeRuntime PostgreSQL TLS probe (warmed once, reused across iterations).
    let tls_runtime =
        WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 4);
    let _warmup = execute_probe_job("bench-worker", &pg_lease, &tls_runtime).await;
    let tls_cached_start = Instant::now();
    for _ in 0..ITERATIONS {
        let resp = execute_probe_job("bench-worker", &pg_lease, &tls_runtime).await;
        black_box(resp);
    }
    let tls_cached_elapsed = tls_cached_start.elapsed();

    // 3. Baseline per-probe ClickHouse HTTP probe (rebuilding reqwest::Client + pool per stage).
    baseline_clickhouse_probe(ch_addr, &ch_url).await;
    let http_baseline_start = Instant::now();
    for _ in 0..ITERATIONS {
        baseline_clickhouse_probe(ch_addr, &ch_url).await;
    }
    let http_baseline_elapsed = http_baseline_start.elapsed();

    // 4. Cached WorkerProbeRuntime ClickHouse HTTP probe (warmed once, reused across iterations).
    let http_runtime =
        WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 4);
    let warmup_ch = execute_probe_job("bench-worker", &ch_lease, &http_runtime).await;
    assert!(
        warmup_ch.ok,
        "mock ClickHouse probe should pass warmup: {warmup_ch:?}"
    );
    let http_cached_start = Instant::now();
    for _ in 0..ITERATIONS {
        let resp = execute_probe_job("bench-worker", &ch_lease, &http_runtime).await;
        assert!(resp.ok, "mock ClickHouse probe should pass");
        black_box(resp);
    }
    let http_cached_elapsed = http_cached_start.elapsed();

    // 5. Tunneled ClickHouse two-stage probe: rebuilding client per stage vs. reusing Stage 1 session.
    let (fwd_addr, fwd_conns, fwd_handle) = spawn_counting_tcp_forwarder(ch_addr).await;
    let fwd_url = format!("http://{fwd_addr}");
    baseline_clickhouse_probe(fwd_addr, &fwd_url).await;
    fwd_conns.store(0, Ordering::SeqCst);
    let tunnel_baseline_start = Instant::now();
    for _ in 0..ITERATIONS {
        baseline_clickhouse_probe(fwd_addr, &fwd_url).await;
    }
    let tunnel_baseline_elapsed = tunnel_baseline_start.elapsed();
    let tunnel_baseline_conns = fwd_conns.load(Ordering::SeqCst);

    tunneled_clickhouse_reused_probe(fwd_addr, &fwd_url).await;
    fwd_conns.store(0, Ordering::SeqCst);
    let tunnel_reused_start = Instant::now();
    for _ in 0..ITERATIONS {
        tunneled_clickhouse_reused_probe(fwd_addr, &fwd_url).await;
    }
    let tunnel_reused_elapsed = tunnel_reused_start.elapsed();
    let tunnel_reused_conns = fwd_conns.load(Ordering::SeqCst);

    pg_handle.abort();
    ch_handle.abort();
    fwd_handle.abort();

    let tls_base_us = tls_baseline_elapsed.as_secs_f64() * 1e6 / ITERATIONS as f64;
    let tls_cached_us = tls_cached_elapsed.as_secs_f64() * 1e6 / ITERATIONS as f64;
    let http_base_us = http_baseline_elapsed.as_secs_f64() * 1e6 / ITERATIONS as f64;
    let http_cached_us = http_cached_elapsed.as_secs_f64() * 1e6 / ITERATIONS as f64;
    let tunnel_base_us = tunnel_baseline_elapsed.as_secs_f64() * 1e6 / ITERATIONS as f64;
    let tunnel_reused_us = tunnel_reused_elapsed.as_secs_f64() * 1e6 / ITERATIONS as f64;

    println!("=== WorkerProbeRuntime TLS & HTTP Setup Benchmark ({ITERATIONS} iterations) ===");
    println!(
        "TLS  baseline (per-probe WebPKI + ClientConfig e2e): {:>8.1} us/iter ({:?} total)",
        tls_base_us, tls_baseline_elapsed
    );
    println!(
        "TLS  cached   (reused WorkerProbeRuntime e2e):       {:>8.1} us/iter ({:?} total) [{:.2}x speedup]",
        tls_cached_us,
        tls_cached_elapsed,
        tls_base_us / tls_cached_us
    );
    println!(
        "HTTP baseline (per-probe reqwest::Client e2e):       {:>8.1} us/iter ({:?} total)",
        http_base_us, http_baseline_elapsed
    );
    println!(
        "HTTP cached   (reused WorkerProbeRuntime e2e):       {:>8.1} us/iter ({:?} total) [{:.2}x speedup]",
        http_cached_us,
        http_cached_elapsed,
        http_base_us / http_cached_us
    );
    println!(
        "Tunneled CH baseline (2 clients, {tunnel_baseline_conns} fwd conns): {:>8.1} us/iter ({:?} total)",
        tunnel_base_us, tunnel_baseline_elapsed
    );
    println!(
        "Tunneled CH reused   (1 client,  {tunnel_reused_conns} fwd conns): {:>8.1} us/iter ({:?} total) [{:.2}x speedup]",
        tunnel_reused_us,
        tunnel_reused_elapsed,
        tunnel_base_us / tunnel_reused_us
    );
}
