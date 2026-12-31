//! End-to-end integration tests for pure-Rust SSH bastion tunneling in `unbak-worker` and
//! `sink-clickhouse` using an in-process `russh::server` bastion.

#![forbid(unsafe_code)]
#![expect(clippy::expect_used)]

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use arrow_schema::Schema;
use async_trait::async_trait;
use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use russh::keys::ssh_key::private::Ed25519Keypair;
use russh::keys::{HashAlg, PrivateKey, PublicKey};
use russh::server::{
    Auth, ChannelOpenHandle, Handler, Msg, Server as _, Session, VerifiedPublicKey,
};
use russh::{Channel, ChannelOpenFailure};
use serde_json::json;
use sink_clickhouse::{ClickHouseConfig, ClickHouseCredentials, ClickHouseSink};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use unbak_core::{
    ByteBudget, Ctx, RunId, SecretBytes, Sink as _, TableId, TargetSchema, WriteMode,
};
use unbak_keys::{EnvelopeCipher, KEK_LEN, KekMaterial, KekProvider, KeyError, WrappedSecret};
use unbak_server::models::{
    LeasedProbeJob, ProbeJob, ProbeJobStatus, ProbeJobTargetKind, ProbeJobTargetSpec,
    ProbeStepStatus,
};
use unbak_server::probes::ProbePolicy;
use unbak_server::store::parse_ssh_tunnel_config;
use unbak_types::LogicalType;
use unbak_worker::probes::{WorkerProbeRuntime, execute_probe_job};
use unbak_worker::ssh::{SshTunnelCredentials, SshTunnelSession};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Static KEK provider for tests
// ---------------------------------------------------------------------------

struct StaticKekProvider {
    kek_id: String,
    key: [u8; KEK_LEN],
}

impl StaticKekProvider {
    fn new(kek_id: &str, fill: u8) -> Self {
        Self {
            kek_id: kek_id.to_owned(),
            key: [fill; KEK_LEN],
        }
    }
}

#[async_trait]
impl KekProvider for StaticKekProvider {
    async fn active_kek_id(&self) -> unbak_keys::Result<String> {
        Ok(self.kek_id.clone())
    }

    async fn get_kek(&self, kek_id: &str) -> unbak_keys::Result<KekMaterial> {
        if kek_id == self.kek_id {
            KekMaterial::from_bytes(kek_id, self.key.to_vec())
        } else {
            Err(KeyError::KekNotFound {
                kek_id: kek_id.to_owned(),
            })
        }
    }
}

fn generate_ed25519_key() -> PrivateKey {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).expect("getrandom");
    PrivateKey::from(Ed25519Keypair::from_seed(&seed))
}

// ---------------------------------------------------------------------------
// In-process russh test bastion server
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct TestBastionServer {
    allowed_user: String,
    allowed_pubkey: Option<PublicKey>,
    allowed_password: Option<String>,
    target_map: Arc<HashMap<(String, u16), SocketAddr>>,
    direct_tcpip_opens: Arc<AtomicUsize>,
}

struct TestBastionHandler {
    cfg: TestBastionServer,
}

impl russh::server::Server for TestBastionServer {
    type Handler = TestBastionHandler;

    fn new_client(&mut self, _peer_addr: Option<SocketAddr>) -> Self::Handler {
        TestBastionHandler { cfg: self.clone() }
    }
}

impl Handler for TestBastionHandler {
    type Error = russh::Error;

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        if user == self.cfg.allowed_user
            && let Some(ref expected) = self.cfg.allowed_pubkey
            && key.public_key.key_data() == expected.key_data()
        {
            return Ok(Auth::Accept);
        }
        Ok(Auth::reject())
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == self.cfg.allowed_user && self.cfg.allowed_password.as_deref() == Some(password) {
            return Ok(Auth::Accept);
        }
        Ok(Auth::reject())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.cfg.direct_tcpip_opens.fetch_add(1, Ordering::SeqCst);
        let port = u16::try_from(port_to_connect).unwrap_or(0);
        let mapped = self
            .cfg
            .target_map
            .get(&(host_to_connect.to_owned(), port))
            .copied();
        let Some(actual_addr) = mapped else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        let Ok(mut upstream) = TcpStream::connect(actual_addr).await else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(async move {
            let mut ch_stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut ch_stream, &mut upstream).await;
        });
        Ok(())
    }
}

async fn spawn_test_bastion_with_metrics(
    allowed_user: &str,
    allowed_pubkey: Option<PublicKey>,
    allowed_password: Option<String>,
    target_map: HashMap<(String, u16), SocketAddr>,
) -> (SocketAddr, String, Arc<AtomicUsize>) {
    let host_key = generate_ed25519_key();
    let fingerprint = host_key
        .public_key()
        .fingerprint(HashAlg::Sha256)
        .to_string();

    let mut cfg = russh::server::Config::default();
    cfg.keys.push(host_key);
    cfg.auth_rejection_time = std::time::Duration::from_millis(10);
    let cfg = Arc::new(cfg);

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .expect("bind test bastion");
    let addr = listener.local_addr().expect("bastion local_addr");

    let direct_tcpip_opens = Arc::new(AtomicUsize::new(0));
    let mut server = TestBastionServer {
        allowed_user: allowed_user.to_owned(),
        allowed_pubkey,
        allowed_password,
        target_map: Arc::new(target_map),
        direct_tcpip_opens: Arc::clone(&direct_tcpip_opens),
    };

    tokio::spawn(async move {
        let _ = server.run_on_socket(cfg, &listener).await;
    });

    (addr, fingerprint, direct_tcpip_opens)
}

async fn spawn_test_bastion(
    allowed_user: &str,
    allowed_pubkey: Option<PublicKey>,
    allowed_password: Option<String>,
    target_map: HashMap<(String, u16), SocketAddr>,
) -> (SocketAddr, String) {
    let (addr, fingerprint, _opens) =
        spawn_test_bastion_with_metrics(allowed_user, allowed_pubkey, allowed_password, target_map)
            .await;
    (addr, fingerprint)
}

// ---------------------------------------------------------------------------
// Minimal Mock PostgreSQL Server (plaintext cleartext auth + SELECT 1)
// ---------------------------------------------------------------------------

async fn spawn_mock_postgres(expected_password: String) -> SocketAddr {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .expect("bind mock pg");
    let addr = listener.local_addr().expect("pg addr");

    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let expected_password = expected_password.clone();
            tokio::spawn(async move {
                let mut len_buf = [0u8; 4];
                if stream.read_exact(&mut len_buf).await.is_err() {
                    return;
                }
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len.saturating_sub(4)];
                if stream.read_exact(&mut body).await.is_err() {
                    return;
                }
                if len == 8 && body == [0x04, 0xd2, 0x16, 0x2f] {
                    let _ = stream.write_all(b"N").await;
                    if stream.read_exact(&mut len_buf).await.is_err() {
                        return;
                    }
                    let len = u32::from_be_bytes(len_buf) as usize;
                    body = vec![0u8; len.saturating_sub(4)];
                    if stream.read_exact(&mut body).await.is_err() {
                        return;
                    }
                }
                let _ = stream.write_all(&[b'R', 0, 0, 0, 8, 0, 0, 0, 3]).await;
                let mut hdr = [0u8; 5];
                if stream.read_exact(&mut hdr).await.is_err() {
                    return;
                }
                let plen = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
                let mut pbuf = vec![0u8; plen.saturating_sub(4)];
                if stream.read_exact(&mut pbuf).await.is_err() {
                    return;
                }
                let pass = std::str::from_utf8(&pbuf)
                    .unwrap_or("")
                    .trim_end_matches('\0');
                if pass != expected_password {
                    return;
                }
                let _ = stream
                    .write_all(&[b'R', 0, 0, 0, 8, 0, 0, 0, 0, b'Z', 0, 0, 0, 5, b'I'])
                    .await;

                while stream.read_exact(&mut hdr).await.is_ok() {
                    if hdr[0] == b'X' {
                        break;
                    }
                    if hdr[0] != b'Q' {
                        break;
                    }
                    let qlen = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
                    let mut qbuf = vec![0u8; qlen.saturating_sub(4)];
                    if stream.read_exact(&mut qbuf).await.is_err() {
                        break;
                    }
                    // DataRow ('D') with 1 column ("1") + CommandComplete ("SELECT 1\0") + ReadyForQuery ('Z')
                    let mut resp = Vec::new();
                    let dr = [0, 1, 0, 0, 0, 1, b'1'];
                    resp.push(b'D');
                    resp.extend_from_slice(&((dr.len() + 4) as u32).to_be_bytes());
                    resp.extend_from_slice(&dr);
                    let cmd = b"SELECT 1\0";
                    let clen = (cmd.len() + 4) as u32;
                    resp.push(b'C');
                    resp.extend_from_slice(&clen.to_be_bytes());
                    resp.extend_from_slice(cmd);
                    resp.extend_from_slice(&[b'Z', 0, 0, 0, 5, b'I']);
                    if stream.write_all(&resp).await.is_err() {
                        break;
                    }
                }
            });
        }
    });

    addr
}

// ---------------------------------------------------------------------------
// Minimal Mock ClickHouse HTTP Server
// ---------------------------------------------------------------------------

async fn spawn_mock_clickhouse(
    expected_user: &'static str,
    expected_password: String,
    recorded_hosts: Arc<Mutex<Vec<String>>>,
) -> SocketAddr {
    let app = Router::new()
        .route(
            "/",
            post(
                move |State(hosts): State<Arc<Mutex<Vec<String>>>>,
                      headers: HeaderMap,
                      body: String| async move {
                    if let Some(h) = headers.get("host").and_then(|v| v.to_str().ok()) {
                        hosts.lock().await.push(h.to_owned());
                    }
                    let u = headers
                        .get("x-clickhouse-user")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    let k = headers
                        .get("x-clickhouse-key")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if !expected_user.is_empty()
                        && (u != expected_user || k != expected_password.as_str())
                    {
                        return (StatusCode::UNAUTHORIZED, "unauthorized".to_owned());
                    }
                    if body.contains("SELECT 1") {
                        return (StatusCode::OK, "1\n".to_owned());
                    }
                    if body.contains("system.databases") {
                        return (StatusCode::OK, "analytics\n".to_owned());
                    }
                    if body.starts_with("CREATE TABLE ")
                        || body.starts_with("INSERT INTO ")
                        || body.starts_with("DROP TABLE IF EXISTS ")
                    {
                        return (StatusCode::OK, String::new());
                    }
                    (StatusCode::OK, String::new())
                },
            ),
        )
        .with_state(recorded_hosts);

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .expect("bind mock ch");
    let addr = listener.local_addr().expect("ch addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    addr
}

async fn wrap_test_secret(
    kek: &Arc<dyn KekProvider>,
    purpose: &str,
    plaintext: &str,
) -> WrappedSecret {
    let cipher = EnvelopeCipher::new(Arc::clone(kek));
    cipher
        .wrap_secret("test-secret", purpose, plaintext.as_bytes())
        .await
        .expect("wrap test secret")
}

fn make_probe_lease(
    target_kind: ProbeJobTargetKind,
    connector_kind: &str,
    config: serde_json::Value,
    wrapped_secret: Option<WrappedSecret>,
    wrapped_ssh_tunnel_secret: Option<WrappedSecret>,
) -> LeasedProbeJob {
    let now = jiff::Timestamp::now();
    let job_id = Uuid::new_v4();
    LeasedProbeJob {
        external_secret: None,
        external_ssh_tunnel_secret: None,
        external_tls_secret: None,
        job: ProbeJob {
            id: job_id,
            workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
            target_kind,
            target_id: None,
            connector_kind: connector_kind.to_owned(),
            status: ProbeJobStatus::Leased,
            requested_by: None,
            lease_owner: Some("worker-test".to_owned()),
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
            target_kind,
            target_id: None,
            connector_kind: connector_kind.to_owned(),
            config,
            object_store_url: None,
            secret_id: wrapped_secret.as_ref().map(|_| Uuid::new_v4()),
            ssh_tunnel_secret_id: wrapped_ssh_tunnel_secret.as_ref().map(|_| Uuid::new_v4()),
            worker_zone: None,
        },
        wrapped_secret,
        wrapped_ssh_tunnel_secret,
        wrapped_tls_secret: None,
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn postgres_probe_over_ssh_key_bastion_emits_ssh_step_before_tls() {
    let pg_password = format!("pg-{}", Uuid::new_v4());
    let pg_addr = spawn_mock_postgres(pg_password.clone()).await;

    let client_key = generate_ed25519_key();
    let client_pem = client_key
        .to_openssh(russh::keys::ssh_key::LineEnding::LF)
        .expect("encode openssh pem")
        .to_string();

    let mut target_map = HashMap::new();
    target_map.insert(("10.42.9.15".to_owned(), 5432), pg_addr);

    let (bastion_addr, bastion_fp) = spawn_test_bastion(
        "unbak-tunnel",
        Some(client_key.public_key().clone()),
        None,
        target_map,
    )
    .await;

    let kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("test-kek", 0x77));
    let wrapped_pg = wrap_test_secret(
        &kek,
        "connection_credential",
        &serde_json::json!({"username": "unbak_ro", "password": &pg_password}).to_string(),
    )
    .await;
    let wrapped_ssh = wrap_test_secret(&kek, "ssh_tunnel_credential", &client_pem).await;

    let lease = make_probe_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "10.42.9.15",
            "port": 5432,
            "database": "claims_prod",
            "sslmode": "prefer",
            "ssh_tunnel_method": "ssh_key",
            "ssh_tunnel_host": bastion_addr.ip().to_string(),
            "ssh_tunnel_port": bastion_addr.port(),
            "ssh_tunnel_user": "unbak-tunnel",
            "ssh_tunnel_host_key_fingerprint": bastion_fp
        }),
        Some(wrapped_pg),
        Some(wrapped_ssh),
    );

    let runtime =
        WorkerProbeRuntime::new(Some(kek), ProbePolicy::allow_loopback_for_tests(), None, 4);
    let resp = execute_probe_job("worker-test", &lease, &runtime).await;
    assert!(
        resp.ok,
        "expected tunneled postgres probe to pass: {:?}",
        resp.steps
    );

    let ssh_idx = resp
        .steps
        .iter()
        .position(|s| s.name == "SSH Tunnel")
        .expect("SSH Tunnel step");
    let tls_idx = resp
        .steps
        .iter()
        .position(|s| s.name == "TLS & Credentials")
        .expect("TLS & Credentials step");
    let read_idx = resp
        .steps
        .iter()
        .position(|s| s.name == "Read Access")
        .expect("Read Access step");

    assert!(ssh_idx < tls_idx && tls_idx < read_idx);
    assert_eq!(resp.steps[ssh_idx].status, ProbeStepStatus::Pass);
    assert!(resp.steps[ssh_idx].latency_ms.is_some());
    assert_eq!(resp.steps[tls_idx].status, ProbeStepStatus::Pass);
    assert_eq!(resp.steps[read_idx].status, ProbeStepStatus::Pass);
}

#[tokio::test]
async fn clickhouse_probe_and_sink_over_ssh_password_bastion() {
    let recorded_hosts = Arc::new(Mutex::new(Vec::new()));
    let ch_password = format!("ch-{}", Uuid::new_v4());
    let bastion_password = format!("bastion-{}", Uuid::new_v4());
    let ch_addr = spawn_mock_clickhouse(
        "ch_writer",
        ch_password.clone(),
        Arc::clone(&recorded_hosts),
    )
    .await;

    let mut target_map = HashMap::new();
    target_map.insert(("10.42.9.20".to_owned(), 8123), ch_addr);

    let (bastion_addr, bastion_fp) = spawn_test_bastion(
        "bastion-ops",
        None,
        Some(bastion_password.clone()),
        target_map,
    )
    .await;

    let kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("test-kek", 0x99));
    let wrapped_ch = wrap_test_secret(
        &kek,
        "sink_credential",
        &serde_json::json!({"username": "ch_writer", "password": &ch_password}).to_string(),
    )
    .await;
    let wrapped_ssh = wrap_test_secret(&kek, "ssh_tunnel_credential", &bastion_password).await;

    let cfg = json!({
        "endpoint": "http://10.42.9.20:8123",
        "database": "analytics",
        "ssh_tunnel_method": "password",
        "ssh_tunnel_host": bastion_addr.ip().to_string(),
        "ssh_tunnel_port": bastion_addr.port(),
        "ssh_tunnel_user": "bastion-ops",
        "ssh_tunnel_host_key_fingerprint": bastion_fp
    });

    let lease = make_probe_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        cfg.clone(),
        Some(wrapped_ch),
        Some(wrapped_ssh),
    );
    let runtime =
        WorkerProbeRuntime::new(Some(kek), ProbePolicy::allow_loopback_for_tests(), None, 4);
    let resp = execute_probe_job("worker-test", &lease, &runtime).await;
    assert!(
        resp.ok,
        "expected tunneled clickhouse probe to pass: {:?}",
        resp.steps
    );

    let ssh_idx = resp
        .steps
        .iter()
        .position(|s| s.name == "SSH Tunnel")
        .expect("SSH Tunnel step");
    let tls_idx = resp
        .steps
        .iter()
        .position(|s| s.name == "TLS & Credentials")
        .expect("TLS & Credentials step");
    let db_idx = resp
        .steps
        .iter()
        .position(|s| s.name == "Write Access")
        .expect("Write Access step");
    assert!(ssh_idx < tls_idx && tls_idx < db_idx);
    assert_eq!(resp.steps[ssh_idx].status, ProbeStepStatus::Pass);
    assert_eq!(resp.steps[tls_idx].status, ProbeStepStatus::Pass);
    assert_eq!(resp.steps[db_idx].status, ProbeStepStatus::Pass);

    // Also verify ClickHouseSink routes through SshLoopbackForwarder with Host header preserved!
    let parsed_ssh = parse_ssh_tunnel_config(&cfg)
        .expect("parse ssh cfg")
        .expect("ssh enabled");
    let creds = SshTunnelCredentials::from_secret_bytes(
        &SecretBytes::new(bastion_password.as_bytes().to_vec()),
        parsed_ssh.method,
    )
    .expect("creds");
    let session = SshTunnelSession::connect(&parsed_ssh, bastion_addr, &creds)
        .await
        .expect("connect ssh");
    let cancel = CancellationToken::new();
    let forwarder = session
        .start_loopback_forwarder("10.42.9.20".to_owned(), 8123, cancel.clone())
        .await
        .expect("start forwarder");

    let sink_cfg = ClickHouseConfig::new("http://10.42.9.20:8123", "analytics")
        .with_insert_credentials(ClickHouseCredentials::new("ch_writer", &ch_password))
        .with_tunnel_forward_addr(forwarder.local_addr());
    let sink = ClickHouseSink::new(sink_cfg).expect("construct tunneled ClickHouseSink");
    let budget = Arc::new(ByteBudget::new(1024 * 1024).expect("budget"));
    let ctx = Ctx::new(RunId::new("run-ssh"), budget, CancellationToken::new());
    let schema = TargetSchema {
        table: TableId::new("analytics", "events"),
        arrow_schema: Arc::new(Schema::new(vec![
            LogicalType::Int64
                .to_arrow_field("id", false)
                .expect("field"),
        ])),
        primary_key: vec!["id".to_owned()],
        destination_naming: None,
    };
    let stage = sink
        .prepare(&ctx, &schema, WriteMode::Raw)
        .await
        .expect("tunneled ClickHouseSink::prepare");
    assert!(!stage.stage_id.is_empty());

    let hosts = recorded_hosts.lock().await;
    assert!(
        hosts.iter().any(|h| h == "10.42.9.20:8123"),
        "expected Host header 10.42.9.20:8123, got {hosts:?}"
    );

    drop(forwarder);
    cancel.cancel();
    session.close().await;
}

#[tokio::test]
async fn ssh_tunnel_rejects_mismatched_host_key_fingerprint() {
    let bastion_password = format!("bastion-{}", Uuid::new_v4());
    let (bastion_addr, _real_fp) = spawn_test_bastion(
        "unbak-tunnel",
        None,
        Some(bastion_password.clone()),
        HashMap::new(),
    )
    .await;

    let kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("test-kek", 0x33));
    let wrapped_ssh = wrap_test_secret(&kek, "ssh_tunnel_credential", &bastion_password).await;

    let lease = make_probe_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "10.42.9.15",
            "port": 5432,
            "database": "claims_prod",
            "ssh_tunnel_method": "password",
            "ssh_tunnel_host": bastion_addr.ip().to_string(),
            "ssh_tunnel_port": bastion_addr.port(),
            "ssh_tunnel_user": "unbak-tunnel",
            "ssh_tunnel_host_key_fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        }),
        None,
        Some(wrapped_ssh),
    );
    let runtime =
        WorkerProbeRuntime::new(Some(kek), ProbePolicy::allow_loopback_for_tests(), None, 4);
    let resp = execute_probe_job("worker-test", &lease, &runtime).await;
    assert!(!resp.ok);
    assert_eq!(resp.steps[0].name, "SSH Tunnel");
    assert_eq!(resp.steps[0].status, ProbeStepStatus::Fatal);
    assert!(
        resp.steps[0].message.contains("fingerprint mismatch"),
        "unexpected message: {}",
        resp.steps[0].message
    );
    assert_eq!(resp.steps[1].name, "TLS & Credentials");
    assert_eq!(resp.steps[1].status, ProbeStepStatus::Skipped);
}

#[tokio::test]
async fn ssh_tunnel_enforces_strict_ssrf_policy_on_bastion_host() {
    let bastion_password = format!("bastion-{}", Uuid::new_v4());
    let kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("test-kek", 0x55));
    let wrapped_ssh = wrap_test_secret(&kek, "ssh_tunnel_credential", &bastion_password).await;

    let lease = make_probe_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "10.42.9.15",
            "port": 5432,
            "database": "claims_prod",
            "ssh_tunnel_method": "password",
            "ssh_tunnel_host": "127.0.0.1",
            "ssh_tunnel_port": 22,
            "ssh_tunnel_user": "unbak-tunnel",
            "ssh_tunnel_host_key_fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        }),
        None,
        Some(wrapped_ssh),
    );
    let runtime = WorkerProbeRuntime::new(Some(kek), ProbePolicy::strict(), None, 4);
    let resp = execute_probe_job("worker-test", &lease, &runtime).await;
    assert!(!resp.ok);
    assert_eq!(resp.steps[0].name, "SSH Tunnel");
    assert_eq!(resp.steps[0].status, ProbeStepStatus::Fatal);
    assert!(
        resp.steps[0].message.contains("SSRF"),
        "expected SSRF error, got {}",
        resp.steps[0].message
    );
}

#[tokio::test]
async fn ssh_tunnel_probes_reject_non_canonical_ipv4_and_dns_targets_for_postgres_and_clickhouse() {
    let bastion_password = format!("bastion-{}", Uuid::new_v4());
    let (bastion_addr, bastion_fp) = spawn_test_bastion(
        "unbak-tunnel",
        None,
        Some(bastion_password.clone()),
        HashMap::new(),
    )
    .await;

    let kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("test-kek", 0x66));
    let wrapped_ssh = wrap_test_secret(&kek, "ssh_tunnel_credential", &bastion_password).await;
    let runtime =
        WorkerProbeRuntime::new(Some(kek), ProbePolicy::allow_loopback_for_tests(), None, 4);

    let blocked_targets = [
        "127.1",
        "0x7f000001",
        "0177.0.0.1",
        "2130706433",
        "0xa9fea9fe",
        "2852039166",
        "169.254.169.254",
        "db.example.com",
    ];

    for target_host in blocked_targets {
        let pg_lease = make_probe_lease(
            ProbeJobTargetKind::Connection,
            "postgres",
            json!({
                "host": target_host,
                "port": 5432,
                "database": "claims_prod",
                "sslmode": "prefer",
                "ssh_tunnel_method": "password",
                "ssh_tunnel_host": bastion_addr.ip().to_string(),
                "ssh_tunnel_port": bastion_addr.port(),
                "ssh_tunnel_user": "unbak-tunnel",
                "ssh_tunnel_host_key_fingerprint": bastion_fp
            }),
            None,
            Some(wrapped_ssh.clone()),
        );
        let pg_resp = execute_probe_job("worker-test", &pg_lease, &runtime).await;
        assert!(
            !pg_resp.ok,
            "expected tunneled postgres probe for `{target_host}` to fail"
        );
        assert!(
            pg_resp.steps.iter().any(|s| {
                s.name == "TLS & Credentials"
                    && s.status == ProbeStepStatus::Fatal
                    && s.message.contains("Tunneled target")
                    && s.message.contains("SSRF policy")
            }),
            "expected fatal Tunneled target SSRF policy step for postgres `{target_host}`, got {:?}",
            pg_resp.steps
        );

        let ch_lease = make_probe_lease(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            json!({
                "endpoint": format!("http://{target_host}:8123"),
                "database": "analytics",
                "ssh_tunnel_method": "password",
                "ssh_tunnel_host": bastion_addr.ip().to_string(),
                "ssh_tunnel_port": bastion_addr.port(),
                "ssh_tunnel_user": "unbak-tunnel",
                "ssh_tunnel_host_key_fingerprint": bastion_fp
            }),
            None,
            Some(wrapped_ssh.clone()),
        );
        let ch_resp = execute_probe_job("worker-test", &ch_lease, &runtime).await;
        assert!(
            !ch_resp.ok,
            "expected tunneled clickhouse probe for `{target_host}` to fail"
        );
        assert!(
            ch_resp.steps.iter().any(|s| {
                s.name == "TLS & Credentials"
                    && s.status == ProbeStepStatus::Fatal
                    && s.message.contains("Tunneled target")
                    && s.message.contains("SSRF policy")
            }),
            "expected fatal Tunneled target SSRF policy step for clickhouse `{target_host}`, got {:?}",
            ch_resp.steps
        );
    }

    // Defense-in-depth: SshTunnelSession itself rejects non-canonical IPv4 and DNS targets.
    let cfg = json!({
        "ssh_tunnel_method": "password",
        "ssh_tunnel_host": bastion_addr.ip().to_string(),
        "ssh_tunnel_port": bastion_addr.port(),
        "ssh_tunnel_user": "unbak-tunnel",
        "ssh_tunnel_host_key_fingerprint": bastion_fp
    });
    let parsed_ssh = parse_ssh_tunnel_config(&cfg)
        .expect("parse ssh cfg")
        .expect("ssh enabled");
    let creds = SshTunnelCredentials::from_secret_bytes(
        &SecretBytes::new(bastion_password.as_bytes().to_vec()),
        parsed_ssh.method,
    )
    .expect("creds");
    let session = SshTunnelSession::connect(&parsed_ssh, bastion_addr, &creds)
        .await
        .expect("connect ssh");
    let cancel = CancellationToken::new();
    for bad_host in ["127.1", "0x7f000001", "0xa9fea9fe", "db.example.com"] {
        assert!(
            session.open_direct_tcpip(bad_host, 5432).await.is_err(),
            "open_direct_tcpip must reject `{bad_host}`"
        );
        assert!(
            session
                .start_loopback_forwarder(bad_host.to_owned(), 8123, cancel.clone())
                .await
                .is_err(),
            "start_loopback_forwarder must reject `{bad_host}`"
        );
    }
    session.close().await;
}

fn encrypt_ed25519_key_pem(key: &PrivateKey, passphrase: &str, rounds: u32) -> String {
    let mut salt = [0u8; 16];
    getrandom::fill(&mut salt).expect("getrandom salt");
    let mut checkint_bytes = [0u8; 4];
    getrandom::fill(&mut checkint_bytes).expect("getrandom checkint");
    let checkint = u32::from_be_bytes(checkint_bytes);
    let encrypted = key
        .encrypt_with(
            russh::keys::ssh_key::Cipher::Aes256Ctr,
            russh::keys::ssh_key::Kdf::Bcrypt {
                salt: salt.to_vec(),
                rounds,
            },
            checkint,
            passphrase,
        )
        .expect("encrypt openssh key");
    encrypted
        .to_openssh(russh::keys::ssh_key::LineEnding::LF)
        .expect("encode encrypted openssh pem")
        .to_string()
}

#[tokio::test(flavor = "current_thread")]
async fn ssh_tunnel_encrypted_key_decode_does_not_block_current_thread_runtime() {
    let client_key = generate_ed25519_key();
    let passphrase = format!("kdf-pass-{}", Uuid::new_v4());
    let wrong_passphrase = format!("wrong-pass-{}", Uuid::new_v4());
    // 16 bcrypt-pbkdf rounds is heavy enough to stall a single-threaded runtime if decoded inline,
    // while remaining fast in CI.
    let encrypted_pem = encrypt_ed25519_key_pem(&client_key, &passphrase, 16);

    let (bastion_addr, bastion_fp) = spawn_test_bastion(
        "unbak-tunnel",
        Some(client_key.public_key().clone()),
        None,
        HashMap::new(),
    )
    .await;

    let cfg = json!({
        "ssh_tunnel_method": "ssh_key",
        "ssh_tunnel_host": bastion_addr.ip().to_string(),
        "ssh_tunnel_port": bastion_addr.port(),
        "ssh_tunnel_user": "unbak-tunnel",
        "ssh_tunnel_host_key_fingerprint": bastion_fp
    });
    let parsed_ssh = parse_ssh_tunnel_config(&cfg)
        .expect("parse ssh cfg")
        .expect("ssh enabled");

    let valid_payload = json!({
        "private_key": &encrypted_pem,
        "passphrase": &passphrase,
    })
    .to_string();
    let valid_creds = SshTunnelCredentials::from_secret_bytes(
        &SecretBytes::new(valid_payload.into_bytes()),
        parsed_ssh.method,
    )
    .expect("parse valid encrypted key credentials");

    let stop = Arc::new(AtomicBool::new(false));
    let ticks = Arc::new(AtomicUsize::new(0));
    let stop_flag = Arc::clone(&stop);
    let tick_counter = Arc::clone(&ticks);
    let ticker = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(5));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        let mut last = Instant::now();
        let mut max_gap = Duration::ZERO;
        while !stop_flag.load(Ordering::Relaxed) {
            interval.tick().await;
            let now = Instant::now();
            max_gap = max_gap.max(now.saturating_duration_since(last));
            last = now;
            tick_counter.fetch_add(1, Ordering::Relaxed);
        }
        max_gap
    });

    // Yield once so the sibling timer task has registered its first interval before connect starts.
    tokio::task::yield_now().await;

    let connect_start = Instant::now();
    let session = tokio::time::timeout(
        Duration::from_secs(30),
        SshTunnelSession::connect(&parsed_ssh, bastion_addr, &valid_creds),
    )
    .await
    .expect("connect should not time out")
    .expect("encrypted SSH key authentication should succeed with valid passphrase");
    let connect_elapsed = connect_start.elapsed();

    stop.store(true, Ordering::Relaxed);
    let max_gap = ticker.await.expect("ticker task join");
    let observed_ticks = ticks.load(Ordering::Relaxed);

    assert!(
        observed_ticks >= 3,
        "expected sibling timer task to keep ticking during encrypted key decode (observed_ticks={observed_ticks}, connect_elapsed={connect_elapsed:?}, max_gap={max_gap:?})"
    );
    assert!(
        max_gap < connect_elapsed / 2,
        "sibling timer task stalled during encrypted key decode (max_gap={max_gap:?}, connect_elapsed={connect_elapsed:?}, observed_ticks={observed_ticks})"
    );

    session.close().await;

    // Verify wrong passphrase still returns the sanitized decode error.
    let invalid_payload = json!({
        "private_key": &encrypted_pem,
        "passphrase": &wrong_passphrase,
    })
    .to_string();
    let invalid_creds = SshTunnelCredentials::from_secret_bytes(
        &SecretBytes::new(invalid_payload.into_bytes()),
        parsed_ssh.method,
    )
    .expect("parse invalid passphrase credentials");
    let err = tokio::time::timeout(
        Duration::from_secs(30),
        SshTunnelSession::connect(&parsed_ssh, bastion_addr, &invalid_creds),
    )
    .await
    .expect("wrong-passphrase connect should not time out")
    .expect_err("wrong passphrase must fail SSH private key decoding");
    assert!(
        err.message.contains("Failed to decode SSH private key"),
        "unexpected error message: {}",
        err.message
    );
    assert!(
        !err.message.contains(&wrong_passphrase) && !err.hint.contains(&wrong_passphrase),
        "error must not leak passphrase"
    );
}

#[tokio::test]
async fn ssh_tunnel_clickhouse_probe_reuses_single_direct_tcpip_channel_across_stages() {
    let recorded_queries = Arc::new(Mutex::new(Vec::<String>::new()));
    let ch_password = format!("ch-reuse-{}", Uuid::new_v4());
    let bastion_password = format!("bastion-reuse-{}", Uuid::new_v4());

    let expected_pw = ch_password.clone();
    let queries_state = Arc::clone(&recorded_queries);
    let app = Router::new()
        .route(
            "/",
            post(
                move |State(queries): State<Arc<Mutex<Vec<String>>>>,
                      headers: HeaderMap,
                      body: String| {
                    let expected_pw = expected_pw.clone();
                    async move {
                        let u = headers
                            .get("x-clickhouse-user")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        let k = headers
                            .get("x-clickhouse-key")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("");
                        if u != "ch_writer" || k != expected_pw.as_str() {
                            return (StatusCode::UNAUTHORIZED, "unauthorized".to_owned());
                        }
                        queries.lock().await.push(body.clone());
                        if body.contains("SELECT 1") {
                            return (StatusCode::OK, "1\n".to_owned());
                        }
                        if body.contains("system.databases") {
                            return (StatusCode::OK, "analytics\n".to_owned());
                        }
                        (StatusCode::OK, String::new())
                    }
                },
            ),
        )
        .with_state(queries_state);

    let ch_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .expect("bind mock ch");
    let ch_addr = ch_listener.local_addr().expect("ch addr");
    tokio::spawn(async move {
        let _ = axum::serve(ch_listener, app).await;
    });

    let mut target_map = HashMap::new();
    target_map.insert(("10.42.9.25".to_owned(), 8123), ch_addr);

    let (bastion_addr, bastion_fp, direct_tcpip_opens) = spawn_test_bastion_with_metrics(
        "bastion-ops",
        None,
        Some(bastion_password.clone()),
        target_map,
    )
    .await;

    let kek: Arc<dyn KekProvider> = Arc::new(StaticKekProvider::new("test-kek", 0x9a));
    let wrapped_ch = wrap_test_secret(
        &kek,
        "sink_credential",
        &json!({"username": "ch_writer", "password": &ch_password}).to_string(),
    )
    .await;
    let wrapped_ssh = wrap_test_secret(&kek, "ssh_tunnel_credential", &bastion_password).await;

    let cfg = json!({
        "endpoint": "http://10.42.9.25:8123",
        "database": "analytics",
        "ssh_tunnel_method": "password",
        "ssh_tunnel_host": bastion_addr.ip().to_string(),
        "ssh_tunnel_port": bastion_addr.port(),
        "ssh_tunnel_user": "bastion-ops",
        "ssh_tunnel_host_key_fingerprint": bastion_fp
    });

    let lease = make_probe_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        cfg,
        Some(wrapped_ch),
        Some(wrapped_ssh),
    );
    let runtime =
        WorkerProbeRuntime::new(Some(kek), ProbePolicy::allow_loopback_for_tests(), None, 4);
    let resp = execute_probe_job("worker-test", &lease, &runtime).await;
    assert!(
        resp.ok,
        "expected tunneled clickhouse probe to pass: {:?}",
        resp.steps
    );
    assert_eq!(resp.steps.len(), 3);
    assert_eq!(resp.steps[0].name, "SSH Tunnel");
    assert_eq!(resp.steps[0].status, ProbeStepStatus::Pass);
    assert_eq!(resp.steps[1].name, "TLS & Credentials");
    assert_eq!(resp.steps[1].status, ProbeStepStatus::Pass);
    assert_eq!(resp.steps[2].name, "Write Access");
    assert_eq!(resp.steps[2].status, ProbeStepStatus::Pass);

    let queries = recorded_queries.lock().await;
    assert!(queries.iter().any(|q| q.contains("SELECT 1")));
    assert!(queries.iter().any(|q| q.contains("system.databases")));
    assert!(queries.iter().any(|q| q.starts_with("CREATE TABLE ")));
    assert!(queries.iter().any(|q| q.starts_with("INSERT INTO ")));
    assert!(
        queries
            .iter()
            .any(|q| q.starts_with("DROP TABLE IF EXISTS "))
    );

    assert_eq!(
        direct_tcpip_opens.load(Ordering::SeqCst),
        1,
        "tunneled ClickHouse probe must open exactly one direct-tcpip SSH channel across Stage 1 and Stage 2"
    );
}
