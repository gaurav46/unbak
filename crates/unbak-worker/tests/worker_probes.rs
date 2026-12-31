//! Integration tests for worker-side authenticated connection and sink probes (ADR 0007, ADR 0008).

#![expect(clippy::expect_used)]

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use hmac::{Hmac, KeyInit, Mac};
use jiff::Timestamp;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use unbak_keys::{EnvelopeCipher, KEK_LEN, KekMaterial, KekProvider, WrappedSecret};
use unbak_server::models::{
    LeasedProbeJob, ProbeJob, ProbeJobStatus, ProbeJobTargetKind, ProbeJobTargetSpec,
    ProbeStepResult, ProbeStepStatus,
};
use unbak_server::probes::ProbePolicy;
use unbak_worker::{WorkerProbeRuntime, execute_probe_job};
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

struct MemoryKekProvider {
    kek_id: String,
    key: [u8; KEK_LEN],
}

impl MemoryKekProvider {
    fn new() -> Self {
        Self {
            kek_id: "kek-worker-test-1".to_owned(),
            key: [0x42u8; KEK_LEN],
        }
    }
}

#[async_trait::async_trait]
impl KekProvider for MemoryKekProvider {
    async fn active_kek_id(&self) -> unbak_keys::Result<String> {
        Ok(self.kek_id.clone())
    }

    async fn get_kek(&self, kek_id: &str) -> unbak_keys::Result<KekMaterial> {
        if kek_id == self.kek_id {
            KekMaterial::from_bytes(kek_id, self.key.to_vec())
        } else {
            Err(unbak_keys::KeyError::KekNotFound {
                kek_id: kek_id.to_owned(),
            })
        }
    }
}

async fn wrap_secret_json(kek: &Arc<dyn KekProvider>, payload: serde_json::Value) -> WrappedSecret {
    let cipher = EnvelopeCipher::new(Arc::clone(kek));
    cipher
        .wrap_secret(
            format!("sec-{}", Uuid::new_v4()),
            "connection_auth",
            payload.to_string().as_bytes(),
        )
        .await
        .expect("wrap secret")
}

fn make_lease(
    target_kind: ProbeJobTargetKind,
    connector_kind: &str,
    config: serde_json::Value,
    object_store_url: Option<String>,
    secret_id: Option<Uuid>,
    wrapped_secret: Option<WrappedSecret>,
) -> LeasedProbeJob {
    let now = Timestamp::now();
    LeasedProbeJob {
        external_secret: None,
        external_ssh_tunnel_secret: None,
        external_tls_secret: None,
        job: ProbeJob {
            id: Uuid::new_v4(),
            workspace_id: unbak_server::models::DEFAULT_WORKSPACE_ID,
            target_kind,
            target_id: None,
            connector_kind: connector_kind.to_owned(),
            status: ProbeJobStatus::Leased,
            requested_by: None,
            lease_owner: Some("worker-probe-test".to_owned()),
            lease_expires_at: None,
            steps: vec![
                ProbeStepResult {
                    name: "Configuration".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: "Valid configuration".to_owned(),
                    hint: None,
                    latency_ms: Some(1),
                },
                ProbeStepResult {
                    name: "Secret reference".to_owned(),
                    status: ProbeStepStatus::Pass,
                    message: "Secret reference verified".to_owned(),
                    hint: None,
                    latency_ms: Some(1),
                },
            ],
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
            object_store_url,
            secret_id,
            ssh_tunnel_secret_id: None,
            worker_zone: None,
        },
        wrapped_secret,
        wrapped_ssh_tunnel_secret: None,
        wrapped_tls_secret: None,
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(key).expect("hmac");
    mac.update(data);
    let out = mac.finalize().into_bytes();
    let mut buf = [0u8; 32];
    buf.copy_from_slice(&out);
    buf
}

fn pbkdf2_sha256(password: &[u8], salt: &[u8], iters: u32) -> [u8; 32] {
    let mut sb = Vec::with_capacity(salt.len() + 4);
    sb.extend_from_slice(salt);
    sb.extend_from_slice(&1u32.to_be_bytes());
    let mut u = hmac_sha256(password, &sb);
    let mut res = u;
    for _ in 1..iters {
        u = hmac_sha256(password, &u);
        for i in 0..32 {
            res[i] ^= u[i];
        }
    }
    res
}

async fn pg_send(sock: &mut tokio::net::TcpStream, tag: u8, payload: &[u8]) {
    let len = u32::try_from(payload.len() + 4).expect("len");
    let mut frame = Vec::with_capacity(5 + payload.len());
    frame.push(tag);
    frame.extend_from_slice(&len.to_be_bytes());
    frame.extend_from_slice(payload);
    sock.write_all(&frame).await.expect("pg write");
}

async fn spawn_mock_scram_postgres(expected_password: &'static str) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            tokio::spawn(async move {
                // Handle SSLRequest or StartupMessage
                let mut len_buf = [0u8; 4];
                if sock.read_exact(&mut len_buf).await.is_err() {
                    return;
                }
                let mut len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len - 4];
                if sock.read_exact(&mut body).await.is_err() {
                    return;
                }
                if len == 8 && body == [0x04, 0xd2, 0x16, 0x2f] {
                    // Reject TLS with 'N' so sslmode=prefer proceeds cleanly in test.
                    let _ = sock.write_all(b"N").await;
                    if sock.read_exact(&mut len_buf).await.is_err() {
                        return;
                    }
                    len = u32::from_be_bytes(len_buf) as usize;
                    body = vec![0u8; len - 4];
                    if sock.read_exact(&mut body).await.is_err() {
                        return;
                    }
                }

                // Send AuthenticationSASL ("SCRAM-SHA-256\0\0")
                let mut auth_sasl = Vec::new();
                auth_sasl.extend_from_slice(&10u32.to_be_bytes());
                auth_sasl.extend_from_slice(b"SCRAM-SHA-256\0\0");
                pg_send(&mut sock, b'R', &auth_sasl).await;

                // Read SASLInitialResponse ('p')
                let mut hdr = [0u8; 5];
                if sock.read_exact(&mut hdr).await.is_err() {
                    return;
                }
                let plen = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize - 4;
                let mut pbuf = vec![0u8; plen];
                if sock.read_exact(&mut pbuf).await.is_err() {
                    return;
                }
                let nul_pos = pbuf.iter().position(|&b| b == 0).expect("mech nul");
                let client_first = String::from_utf8_lossy(&pbuf[nul_pos + 5..]).into_owned();
                let client_first_bare = client_first.strip_prefix("n,,").expect("gs2");
                let client_nonce = client_first_bare
                    .split(',')
                    .find_map(|p| p.strip_prefix("r="))
                    .expect("r=");

                let salt = b"unbak_test_salt_16";
                let iters = 64u32;
                let combined_nonce = format!("{client_nonce}servernonce123");
                let server_first = format!("r={combined_nonce},s={},i={iters}", B64.encode(salt));

                let mut auth_cont = Vec::new();
                auth_cont.extend_from_slice(&11u32.to_be_bytes());
                auth_cont.extend_from_slice(server_first.as_bytes());
                pg_send(&mut sock, b'R', &auth_cont).await;

                // Read SASLResponse ('p')
                if sock.read_exact(&mut hdr).await.is_err() {
                    return;
                }
                let rlen = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize - 4;
                let mut rbuf = vec![0u8; rlen];
                if sock.read_exact(&mut rbuf).await.is_err() {
                    return;
                }
                let client_final = String::from_utf8_lossy(&rbuf).into_owned();
                let proof_b64 = client_final
                    .split(',')
                    .find_map(|p| p.strip_prefix("p="))
                    .expect("p=");
                let client_final_wo_proof = format!("c=biws,r={combined_nonce}");
                let auth_msg =
                    format!("{client_first_bare},{server_first},{client_final_wo_proof}");

                let salted = pbkdf2_sha256(expected_password.as_bytes(), salt, iters);
                let client_key = hmac_sha256(&salted, b"Client Key");
                let stored_key = Sha256::digest(client_key);
                let client_sig = hmac_sha256(&stored_key, auth_msg.as_bytes());
                let mut expected_proof = [0u8; 32];
                for i in 0..32 {
                    expected_proof[i] = client_key[i] ^ client_sig[i];
                }

                if B64.encode(expected_proof) != proof_b64 {
                    let mut err_body = Vec::new();
                    err_body.extend_from_slice(
                        b"SERROR\0C28P01\0Mpassword authentication failed for user\0\0",
                    );
                    pg_send(&mut sock, b'E', &err_body).await;
                    return;
                }

                let server_key = hmac_sha256(&salted, b"Server Key");
                let server_sig = hmac_sha256(&server_key, auth_msg.as_bytes());
                let server_final = format!("v={}", B64.encode(server_sig));
                let mut auth_fin = Vec::new();
                auth_fin.extend_from_slice(&12u32.to_be_bytes());
                auth_fin.extend_from_slice(server_final.as_bytes());
                pg_send(&mut sock, b'R', &auth_fin).await;

                pg_send(&mut sock, b'R', &0u32.to_be_bytes()).await;
                pg_send(&mut sock, b'Z', b"I").await;

                // Handle simple queries until Terminate ('X')
                while sock.read_exact(&mut hdr).await.is_ok() {
                    let qlen = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize - 4;
                    let mut qbuf = vec![0u8; qlen];
                    if qlen > 0 && sock.read_exact(&mut qbuf).await.is_err() {
                        break;
                    }
                    if hdr[0] == b'X' {
                        break;
                    }
                    if hdr[0] == b'Q' {
                        pg_send(&mut sock, b'C', b"SELECT 1\0").await;
                        pg_send(&mut sock, b'Z', b"I").await;
                    }
                }
            });
        }
    });
    port
}

#[tokio::test]
async fn postgres_scram_sha256_probe_passes_with_valid_secret_and_fails_with_wrong_password() {
    let port = spawn_mock_scram_postgres("synthetic-pg-secret-42").await;
    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );

    // 1. Valid KEK-wrapped credentials -> all 4 stages pass.
    let valid_wrapped = wrap_secret_json(
        &kek,
        json!({"username": "claims_reader", "password": "synthetic-pg-secret-42"}),
    )
    .await;
    let lease = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({"host": "127.0.0.1", "port": port, "database": "claims", "sslmode": "prefer"}),
        None,
        Some(Uuid::new_v4()),
        Some(valid_wrapped),
    );
    let resp = execute_probe_job("worker-probe-test", &lease, &runtime).await;
    assert!(resp.ok, "expected SCRAM-SHA-256 probe to pass: {resp:?}");
    assert_eq!(resp.status, ProbeStepStatus::Pass);
    assert_eq!(resp.worker_id.as_deref(), Some("worker-probe-test"));
    assert_eq!(resp.steps.len(), 4);
    assert!(resp.steps[2].message.contains("SCRAM-SHA-256"));
    assert_eq!(resp.steps[3].status, ProbeStepStatus::Pass);

    // 2. Wrong password -> TLS & Credentials Fatal with hint, Read Access Skipped!
    let bad_wrapped = wrap_secret_json(
        &kek,
        json!({"username": "claims_reader", "password": "wrong-password"}),
    )
    .await;
    let bad_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({"host": "127.0.0.1", "port": port, "database": "claims", "sslmode": "prefer"}),
        None,
        Some(Uuid::new_v4()),
        Some(bad_wrapped),
    );
    let bad_resp = execute_probe_job("worker-probe-test", &bad_lease, &runtime).await;
    assert!(!bad_resp.ok);
    assert_eq!(bad_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(bad_resp.steps[2].status, ProbeStepStatus::Fatal);
    assert!(bad_resp.steps[2].hint.is_some());
    assert_eq!(bad_resp.steps[3].status, ProbeStepStatus::Skipped);

    // 3. Strict SSRF policy blocks loopback even on worker.
    let strict_runtime = WorkerProbeRuntime::new(Some(kek), ProbePolicy::strict(), None, 4);
    let ssrf_resp = execute_probe_job("worker-probe-test", &lease, &strict_runtime).await;
    assert!(!ssrf_resp.ok);
    assert_eq!(ssrf_resp.status, ProbeStepStatus::Fatal);
    assert!(
        ssrf_resp.steps[2]
            .message
            .contains("blocked by SSRF policy")
    );
}

#[tokio::test]
async fn clickhouse_probe_verifies_auth_and_target_database_visibility() {
    #[derive(Clone, Copy)]
    enum WriteMode {
        AllowAll,
        FailCreate,
        FailInsert,
        FailDrop,
    }

    #[derive(Clone)]
    struct ChMock {
        expected_key: String,
        databases: Vec<String>,
        mode: WriteMode,
        queries: Arc<tokio::sync::Mutex<Vec<String>>>,
    }

    async fn ch_handler(
        State(state): State<ChMock>,
        headers: HeaderMap,
        body: String,
    ) -> (StatusCode, String) {
        let key = headers
            .get("X-ClickHouse-Key")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if key != state.expected_key {
            return (StatusCode::UNAUTHORIZED, "Authentication failed".to_owned());
        }
        state.queries.lock().await.push(body.clone());
        if body.starts_with("SELECT 1") {
            return (StatusCode::OK, "1\n".to_owned());
        }
        if body.contains("system.databases") {
            for db in &state.databases {
                if body.contains(&format!("'{db}'")) {
                    return (StatusCode::OK, format!("{db}\n"));
                }
            }
            return (StatusCode::OK, String::new());
        }
        if body.starts_with("CREATE TABLE ") {
            return match state.mode {
                WriteMode::FailCreate => (
                    StatusCode::FORBIDDEN,
                    "Not enough privileges: CREATE TABLE".to_owned(),
                ),
                _ => (StatusCode::OK, String::new()),
            };
        }
        if body.starts_with("INSERT INTO ") {
            return match state.mode {
                WriteMode::FailInsert => (
                    StatusCode::FORBIDDEN,
                    "Not enough privileges: INSERT".to_owned(),
                ),
                _ => (StatusCode::OK, String::new()),
            };
        }
        if body.starts_with("DROP TABLE IF EXISTS ") {
            return match state.mode {
                WriteMode::FailDrop => (
                    StatusCode::FORBIDDEN,
                    "Not enough privileges: DROP TABLE".to_owned(),
                ),
                _ => (StatusCode::OK, String::new()),
            };
        }
        (StatusCode::BAD_REQUEST, format!("unexpected query: {body}"))
    }

    async fn spawn_ch_mock(mode: WriteMode) -> (u16, Arc<tokio::sync::Mutex<Vec<String>>>) {
        let queries = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/", post(ch_handler))
            .with_state(ChMock {
                expected_key: "ch-secret-99".to_owned(),
                databases: vec!["clinical".to_owned()],
                mode,
                queries: Arc::clone(&queries),
            });
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        (port, queries)
    }

    let (port, queries) = spawn_ch_mock(WriteMode::AllowAll).await;

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );

    // 1. Valid auth + existing database + write privileges -> Pass
    let ok_secret = wrap_secret_json(
        &kek,
        json!({"username": "default", "password": "ch-secret-99"}),
    )
    .await;
    let ok_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{port}"), "database": "clinical"}),
        None,
        Some(Uuid::new_v4()),
        Some(ok_secret.clone()),
    );
    let ok_resp = execute_probe_job("worker-ch-1", &ok_lease, &runtime).await;
    assert!(ok_resp.ok, "{ok_resp:?}");
    assert_eq!(ok_resp.status, ProbeStepStatus::Pass);
    assert_eq!(ok_resp.steps[3].name, "Write Access");
    assert_eq!(ok_resp.steps[3].status, ProbeStepStatus::Pass);
    {
        let recorded = queries.lock().await;
        assert!(
            recorded.iter().any(|q| {
                q.starts_with("CREATE TABLE `clinical`.`_unbak_probe_")
                    && q.contains("ENGINE = MergeTree ORDER BY tuple()")
            }),
            "expected CREATE TABLE probe query, got: {recorded:?}"
        );
        assert!(
            recorded
                .iter()
                .any(|q| q.starts_with("INSERT INTO `clinical`.`_unbak_probe_")),
            "expected INSERT INTO probe query, got: {recorded:?}"
        );
        assert!(
            recorded
                .iter()
                .any(|q| q.starts_with("DROP TABLE IF EXISTS `clinical`.`_unbak_probe_")),
            "expected DROP TABLE IF EXISTS probe query, got: {recorded:?}"
        );
    }

    // 2. Valid auth + missing database -> Fatal on Write Access
    let missing_db_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{port}"), "database": "nonexistent"}),
        None,
        Some(Uuid::new_v4()),
        Some(ok_secret.clone()),
    );
    let missing_resp = execute_probe_job("worker-ch-1", &missing_db_lease, &runtime).await;
    assert!(!missing_resp.ok);
    assert_eq!(missing_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(missing_resp.steps[2].status, ProbeStepStatus::Pass);
    assert_eq!(missing_resp.steps[3].name, "Write Access");
    assert_eq!(missing_resp.steps[3].status, ProbeStepStatus::Fatal);

    // 3. Invalid credentials -> 401 Fatal on TLS & Credentials, Write Access Skipped
    let bad_secret =
        wrap_secret_json(&kek, json!({"username": "default", "password": "wrong"})).await;
    let bad_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{port}"), "database": "clinical"}),
        None,
        Some(Uuid::new_v4()),
        Some(bad_secret),
    );
    let bad_resp = execute_probe_job("worker-ch-1", &bad_lease, &runtime).await;
    assert!(!bad_resp.ok);
    assert_eq!(bad_resp.steps[2].status, ProbeStepStatus::Fatal);
    assert_eq!(bad_resp.steps[3].name, "Write Access");
    assert_eq!(bad_resp.steps[3].status, ProbeStepStatus::Skipped);

    // 4. Read-only account failing CREATE TABLE -> Fatal with grant hint, no INSERT or DROP
    let (create_fail_port, create_fail_queries) = spawn_ch_mock(WriteMode::FailCreate).await;
    let create_fail_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{create_fail_port}"), "database": "clinical"}),
        None,
        Some(Uuid::new_v4()),
        Some(ok_secret.clone()),
    );
    let create_fail_resp = execute_probe_job("worker-ch-1", &create_fail_lease, &runtime).await;
    assert!(!create_fail_resp.ok);
    assert_eq!(create_fail_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(create_fail_resp.steps[3].name, "Write Access");
    assert_eq!(create_fail_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        create_fail_resp.steps[3]
            .hint
            .as_deref()
            .is_some_and(|h| h.contains("CREATE TABLE") && h.contains("INSERT")),
        "expected grant hint on CREATE TABLE failure, got: {:?}",
        create_fail_resp.steps[3]
    );
    {
        let recorded = create_fail_queries.lock().await;
        assert!(recorded.iter().any(|q| q.starts_with("CREATE TABLE ")));
        assert!(!recorded.iter().any(|q| q.starts_with("INSERT INTO ")));
        assert!(
            !recorded
                .iter()
                .any(|q| q.starts_with("DROP TABLE IF EXISTS "))
        );
    }

    // 5. Failure on INSERT INTO -> Fatal with grant hint AND DROP TABLE IF EXISTS cleanup executed
    let (insert_fail_port, insert_fail_queries) = spawn_ch_mock(WriteMode::FailInsert).await;
    let insert_fail_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{insert_fail_port}"), "database": "clinical"}),
        None,
        Some(Uuid::new_v4()),
        Some(ok_secret.clone()),
    );
    let insert_fail_resp = execute_probe_job("worker-ch-1", &insert_fail_lease, &runtime).await;
    assert!(!insert_fail_resp.ok);
    assert_eq!(insert_fail_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(insert_fail_resp.steps[3].name, "Write Access");
    assert_eq!(insert_fail_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        insert_fail_resp.steps[3]
            .hint
            .as_deref()
            .is_some_and(|h| h.contains("INSERT") && h.contains("DROP TABLE")),
        "expected grant hint on INSERT failure, got: {:?}",
        insert_fail_resp.steps[3]
    );
    {
        let recorded = insert_fail_queries.lock().await;
        assert!(recorded.iter().any(|q| q.starts_with("CREATE TABLE ")));
        assert!(recorded.iter().any(|q| q.starts_with("INSERT INTO ")));
        assert!(
            recorded
                .iter()
                .any(|q| q.starts_with("DROP TABLE IF EXISTS `clinical`.`_unbak_probe_")),
            "expected DROP TABLE cleanup after INSERT failure, got: {recorded:?}"
        );
    }

    // 6. Failure on DROP TABLE IF EXISTS -> Fatal with DROP TABLE grant hint
    let (drop_fail_port, drop_fail_queries) = spawn_ch_mock(WriteMode::FailDrop).await;
    let drop_fail_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{drop_fail_port}"), "database": "clinical"}),
        None,
        Some(Uuid::new_v4()),
        Some(ok_secret),
    );
    let drop_fail_resp = execute_probe_job("worker-ch-1", &drop_fail_lease, &runtime).await;
    assert!(!drop_fail_resp.ok);
    assert_eq!(drop_fail_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(drop_fail_resp.steps[3].name, "Write Access");
    assert_eq!(drop_fail_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        drop_fail_resp.steps[3]
            .hint
            .as_deref()
            .is_some_and(|h| h.contains("DROP TABLE")),
        "expected DROP TABLE grant hint on cleanup failure, got: {:?}",
        drop_fail_resp.steps[3]
    );
    {
        let recorded = drop_fail_queries.lock().await;
        assert!(recorded.iter().any(|q| q.starts_with("CREATE TABLE ")));
        assert!(recorded.iter().any(|q| q.starts_with("INSERT INTO ")));
        assert!(
            recorded
                .iter()
                .any(|q| q.starts_with("DROP TABLE IF EXISTS "))
        );
    }
}

#[tokio::test]
async fn mssql_bak_and_iceberg_probes_verify_confinement_sigv4_and_nondestructive_write() {
    let tmp_dir = std::env::temp_dir().join(format!("unbak-probe-test-{}", Uuid::new_v4()));
    let warehouse_dir = tmp_dir.join("warehouse");
    std::fs::create_dir_all(&warehouse_dir).expect("mkdir");
    let bak_file = tmp_dir.join("claims.bak");
    std::fs::write(&bak_file, b"TAPE_SYNTHETIC_BAK_HEADER_BYTES").expect("write bak");

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        Some(tmp_dir.clone()),
        4,
    );

    // 1. Confined local mssql-bak -> Pass
    let local_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"backup_uri": format!("file://{}", bak_file.display())}),
        None,
        None,
        None,
    );
    let local_resp = execute_probe_job("worker-bak-1", &local_lease, &runtime).await;
    assert!(local_resp.ok, "{local_resp:?}");

    // 2. Escape attempt outside allowed_backup_dir -> Fatal
    let escape_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"backup_uri": "file:///etc/hosts"}),
        None,
        None,
        None,
    );
    let escape_resp = execute_probe_job("worker-bak-1", &escape_lease, &runtime).await;
    assert!(!escape_resp.ok);
    assert_eq!(escape_resp.status, ProbeStepStatus::Fatal);

    // 3. Mock S3 SigV4 LIST + Iceberg REST catalog /v1/config
    async fn s3_list(headers: HeaderMap) -> StatusCode {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth.starts_with("AWS4-HMAC-SHA256 Credential=AKIA_TEST/") {
            StatusCode::OK
        } else {
            StatusCode::FORBIDDEN
        }
    }
    async fn ice_config(headers: HeaderMap) -> StatusCode {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth == "Bearer ice-tok-123" {
            StatusCode::OK
        } else {
            StatusCode::UNAUTHORIZED
        }
    }

    let app = Router::new()
        .route("/synthetic-bucket", get(s3_list))
        .route("/v1/config", get(ice_config));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });

    let s3_secret = wrap_secret_json(
        &kek,
        json!({
            "access_key_id": "AKIA_TEST",
            "secret_access_key": "synthetic-secret-access-key",
            "region": "us-east-1"
        }),
    )
    .await;
    let s3_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({
            "backup_uri": "s3://synthetic-bucket/backups/claims.bak",
            "endpoint": format!("http://127.0.0.1:{port}")
        }),
        None,
        Some(Uuid::new_v4()),
        Some(s3_secret),
    );
    let s3_resp = execute_probe_job("worker-s3-1", &s3_lease, &runtime).await;
    assert!(s3_resp.ok, "{s3_resp:?}");

    // 4. Iceberg REST catalog + local warehouse non-destructive write/read/delete marker
    let ice_secret = wrap_secret_json(&kek, json!({"bearer_token": "ice-tok-123"})).await;
    let ice_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({"catalog_url": format!("http://127.0.0.1:{port}")}),
        Some(format!("file://{}", warehouse_dir.display())),
        Some(Uuid::new_v4()),
        Some(ice_secret),
    );
    let ice_resp = execute_probe_job("worker-ice-1", &ice_lease, &runtime).await;
    assert!(ice_resp.ok, "{ice_resp:?}");

    // Confirm no stray .unbak-probe-* marker file remains in the warehouse directory.
    let remaining: Vec<_> = std::fs::read_dir(&warehouse_dir)
        .expect("readdir")
        .collect::<std::io::Result<Vec<_>>>()
        .expect("entries");
    assert!(
        remaining.is_empty(),
        "expected non-destructive probe marker to be cleaned up, found: {remaining:?}"
    );

    // 5. Primary UI/discovery `uri` key (relative path inside --allowed-backup-dir) passes.
    let uri_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"uri": "claims.bak"}),
        None,
        None,
        None,
    );
    let uri_resp = execute_probe_job("worker-bak-uri", &uri_lease, &runtime).await;
    assert!(
        uri_resp.ok,
        "expected config.uri relative path to pass: {uri_resp:?}"
    );

    // 6. Anti-oracle parity: missing file, outside file, and percent-encoded traversal produce
    //    the exact same confinement error message.
    let missing_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"uri": "nonexistent-synth-file.bak"}),
        None,
        None,
        None,
    );
    let traversal_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"uri": "file:///%2e%2e/etc/hosts"}),
        None,
        None,
        None,
    );
    let missing_resp = execute_probe_job("worker-bak-oracle", &missing_lease, &runtime).await;
    let traversal_resp = execute_probe_job("worker-bak-oracle", &traversal_lease, &runtime).await;
    assert_eq!(escape_resp.steps[2].message, missing_resp.steps[2].message);
    assert_eq!(
        escape_resp.steps[2].message,
        traversal_resp.steps[2].message
    );

    // 7. ClickHouse database name with SQL-injection characters is rejected before sending query.
    let sqli_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{port}"), "database": "foo\\'; DROP TABLE x"}),
        None,
        None,
        None,
    );
    let sqli_resp = execute_probe_job("worker-ch-sqli", &sqli_lease, &runtime).await;
    assert!(!sqli_resp.ok);
    assert_eq!(sqli_resp.status, ProbeStepStatus::Fatal);

    let _ = HashMap::<String, String>::new();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn azure_blob_sas_probe_failure_never_leaks_sas_token_or_query_string() {
    const SAS_SENTINEL: &str = "SUPERSECRETSASTOKENVALUE";
    const SAS_TOKEN: &str = "sv=2024-01-01&sig=SUPERSECRETSASTOKENVALUE";

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );
    let wrapped_sas = wrap_secret_json(&kek, json!({"sas_token": SAS_TOKEN})).await;

    // 1. Deterministic transport failure: accept the TCP socket and immediately drop it without
    //    sending an HTTP response so `req.send().await` returns a `reqwest::Error` that would
    //    embed the full request URL (including `?restype=...&sv=...&sig=...`) unless stripped.
    let drop_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let drop_port = drop_listener.local_addr().expect("addr").port();
    let drop_task = tokio::spawn(async move {
        if let Ok((sock, _)) = drop_listener.accept().await {
            drop(sock);
        }
    });

    let fail_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({
            "backup_uri": "az://synthetic-container/backups/claims.bak",
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{drop_port}")
        }),
        None,
        Some(Uuid::new_v4()),
        Some(wrapped_sas.clone()),
    );
    let fail_resp = execute_probe_job("worker-az-sas-fail", &fail_lease, &runtime).await;
    let _ = drop_task.await;

    assert!(
        !fail_resp.ok,
        "expected failing Azure Blob SAS probe: {fail_resp:?}"
    );
    assert_eq!(fail_resp.status, ProbeStepStatus::Fatal);
    assert!(
        fail_resp
            .steps
            .iter()
            .any(|s| s.message.contains("Azure Blob LIST request failed")),
        "expected transport failure on Azure Blob LIST step, got: {:?}",
        fail_resp.steps
    );
    for step in &fail_resp.steps {
        for forbidden in [
            SAS_SENTINEL,
            SAS_TOKEN,
            "sv=2024-01-01",
            "sig=",
            "restype=container",
            "for url",
        ] {
            assert!(
                !step.message.contains(forbidden),
                "step `{}` message leaked `{forbidden}`: {}",
                step.name,
                step.message
            );
            if let Some(hint) = &step.hint {
                assert!(
                    !hint.contains(forbidden),
                    "step `{}` hint leaked `{forbidden}`: {hint}",
                    step.name
                );
            }
        }
    }

    // 2. Verify valid Azure Blob SAS probe succeeds against a mock server validating the SAS query,
    //    and HTTP 403 rejects an invalid SAS token without leaking credentials.
    async fn az_list(axum::extract::RawQuery(query): axum::extract::RawQuery) -> StatusCode {
        let q = query.unwrap_or_default();
        if q.contains("restype=container")
            && q.contains("comp=list")
            && q.contains("sig=SUPERSECRETSASTOKENVALUE")
        {
            StatusCode::OK
        } else {
            StatusCode::FORBIDDEN
        }
    }

    let ok_app = Router::new().route("/synthetic-container", get(az_list));
    let ok_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let ok_port = ok_listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        axum::serve(ok_listener, ok_app).await.expect("serve");
    });

    let ok_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({
            "backup_uri": "az://synthetic-container/backups/claims.bak",
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{ok_port}")
        }),
        None,
        Some(Uuid::new_v4()),
        Some(wrapped_sas),
    );
    let ok_resp = execute_probe_job("worker-az-sas-ok", &ok_lease, &runtime).await;
    assert!(
        ok_resp.ok,
        "expected Azure Blob SAS probe to pass: {ok_resp:?}"
    );
    for step in &ok_resp.steps {
        assert!(!step.message.contains(SAS_SENTINEL));
        if let Some(hint) = &step.hint {
            assert!(!hint.contains(SAS_SENTINEL));
        }
    }

    let bad_sas = wrap_secret_json(
        &kek,
        json!({"sas_token": "sv=2024-01-01&sig=WRONGSASTOKEN"}),
    )
    .await;
    let bad_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({
            "backup_uri": "az://synthetic-container/backups/claims.bak",
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{ok_port}")
        }),
        None,
        Some(Uuid::new_v4()),
        Some(bad_sas),
    );
    let bad_resp = execute_probe_job("worker-az-sas-403", &bad_lease, &runtime).await;
    assert!(!bad_resp.ok);
    assert_eq!(bad_resp.status, ProbeStepStatus::Fatal);
    for step in &bad_resp.steps {
        assert!(!step.message.contains("WRONGSASTOKEN"));
        assert!(!step.message.contains("sv=2024-01-01"));
        if let Some(hint) = &step.hint {
            assert!(!hint.contains("WRONGSASTOKEN"));
            assert!(!hint.contains("sv=2024-01-01"));
        }
    }
}

#[tokio::test]
async fn worker_refuses_to_unwrap_non_credential_wrapped_secret_purposes() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let cipher = EnvelopeCipher::new(Arc::clone(&kek));

    // Mock ClickHouse HTTP endpoint that records any outbound request attempt.
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_state = Arc::clone(&hits);
    let app = Router::new()
        .route(
            "/",
            post(move |State(counter): State<Arc<AtomicUsize>>| async move {
                counter.fetch_add(1, Ordering::SeqCst);
                StatusCode::OK
            }),
        )
        .with_state(hits_state);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );

    for purpose in [
        "tokenization",
        "date_shift",
        "fake_seed",
        "webhook_signing",
        "audit_signing",
    ] {
        let wrapped = cipher
            .wrap_secret(
                format!("sec-disallowed-{purpose}"),
                purpose,
                b"synthetic-deid-key-material-do-not-exfiltrate",
            )
            .await
            .expect("wrap disallowed secret");
        let lease = make_lease(
            ProbeJobTargetKind::Sink,
            "clickhouse",
            json!({
                "endpoint": format!("http://127.0.0.1:{port}"),
                "database": "clinical"
            }),
            None,
            Some(Uuid::new_v4()),
            Some(wrapped),
        );
        let resp = execute_probe_job("worker-purpose-check", &lease, &runtime).await;
        assert!(
            !resp.ok,
            "worker must refuse non-credential purpose `{purpose}`: {resp:?}"
        );
        assert_eq!(resp.status, ProbeStepStatus::Fatal, "purpose={purpose}");
        let cred_step = resp
            .steps
            .iter()
            .find(|s| s.name == "TLS & Credentials")
            .expect("TLS & Credentials step");
        assert_eq!(cred_step.status, ProbeStepStatus::Fatal);
        assert!(
            cred_step.message.contains("not permitted"),
            "expected purpose rejection message for `{purpose}`, got: {}",
            cred_step.message
        );
        assert!(
            !cred_step
                .message
                .contains("synthetic-deid-key-material-do-not-exfiltrate"),
            "secret plaintext must never appear in probe step output"
        );
    }

    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "worker must never make outbound requests when secret purpose is disallowed"
    );
}

#[tokio::test]
async fn worker_probes_enforce_default_deny_private_and_loopback_policies_with_classified_hints() {
    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let strict_runtime =
        WorkerProbeRuntime::new(Some(Arc::clone(&kek)), ProbePolicy::strict(), None, 4);

    // 1. Default-deny blocks RFC 1918 private networks with deployment-neutral private-network hint.
    let pg_private_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({"host": "10.20.4.15", "port": 5432, "database": "claims"}),
        None,
        None,
        None,
    );
    let pg_private_resp =
        execute_probe_job("worker-ssrf-test", &pg_private_lease, &strict_runtime).await;
    assert!(!pg_private_resp.ok);
    assert_eq!(pg_private_resp.status, ProbeStepStatus::Fatal);
    let pg_private_hint = pg_private_resp.steps[2]
        .hint
        .as_deref()
        .expect("private-network block must include hint");
    assert!(
        pg_private_hint.contains("--probe-allow-private-networks")
            && pg_private_hint.contains("--allow-private-probe-networks")
            && pg_private_hint.contains("probes.allowPrivateNetworks=true")
            && pg_private_hint.to_ascii_lowercase().contains("compose"),
        "unexpected worker private-network hint: {pg_private_hint}"
    );

    // 2. Default-deny blocks loopback on ClickHouse with deployment-neutral loopback hint.
    let ch_loopback_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": "http://127.0.0.1:8123", "database": "clinical"}),
        None,
        None,
        None,
    );
    let ch_loopback_resp =
        execute_probe_job("worker-ssrf-test", &ch_loopback_lease, &strict_runtime).await;
    assert!(!ch_loopback_resp.ok);
    assert_eq!(ch_loopback_resp.status, ProbeStepStatus::Fatal);
    let ch_loopback_hint = ch_loopback_resp.steps[2]
        .hint
        .as_deref()
        .expect("loopback block must include hint");
    assert!(
        ch_loopback_hint.contains("--probe-allow-loopback")
            && ch_loopback_hint.contains("--allow-loopback-probes")
            && ch_loopback_hint.to_ascii_lowercase().contains("compose")
            && ch_loopback_hint.to_ascii_lowercase().contains("helm")
            && !ch_loopback_hint.contains("--probe-allow-private-networks"),
        "unexpected worker loopback hint: {ch_loopback_hint}"
    );

    // 3. Private-network opt-in still blocks loopback and cloud metadata.
    let private_runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy {
            allow_private_networks: true,
            allow_loopback: false,
        },
        None,
        4,
    );
    let ch_loopback_under_private =
        execute_probe_job("worker-ssrf-test", &ch_loopback_lease, &private_runtime).await;
    assert!(!ch_loopback_under_private.ok);
    assert!(
        ch_loopback_under_private.steps[2]
            .message
            .contains("blocked by SSRF policy")
    );

    // 4. Loopback opt-in allows 127.0.0.1 while still unconditionally blocking 169.254.169.254.
    let loopback_runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy {
            allow_private_networks: false,
            allow_loopback: true,
        },
        None,
        4,
    );
    let ch_metadata_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": "http://169.254.169.254:80", "database": "clinical"}),
        None,
        None,
        None,
    );
    let ch_metadata_resp =
        execute_probe_job("worker-ssrf-test", &ch_metadata_lease, &loopback_runtime).await;
    assert!(!ch_metadata_resp.ok);
    assert_eq!(ch_metadata_resp.status, ProbeStepStatus::Fatal);
    assert!(
        ch_metadata_resp.steps[2]
            .message
            .contains("blocked by SSRF policy")
    );
    let metadata_hint = ch_metadata_resp.steps[2]
        .hint
        .as_deref()
        .expect("always-blocked rejection must include hint");
    assert!(
        !metadata_hint.contains("--"),
        "always-blocked hint must not suggest CLI flags: {metadata_hint}"
    );
}

#[tokio::test]
async fn object_store_list_probe_rejects_query_fragment_and_invalid_buckets_with_zero_outbound_requests()
 {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );

    let hits = Arc::new(AtomicUsize::new(0));
    let hits_state = Arc::clone(&hits);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let accept_task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            hits_state.fetch_add(1, Ordering::SeqCst);
            drop(stream);
        }
    });

    let endpoint = format!("http://127.0.0.1:{port}");
    let cases = [
        json!({"uri": "s3://backups.example.com?probe", "endpoint": endpoint}),
        json!({"uri": "s3://backups.example.com#frag", "endpoint": endpoint}),
        json!({"uri": format!("s3://127.0.0.1:{port}?probe")}),
        json!({"uri": "s3://backups.example.com%3Fprobe/a.bak", "endpoint": endpoint}),
        json!({"uri": "s3://backups.example.com%23frag/a.bak", "endpoint": endpoint}),
        json!({"uri": "s3://user@backups.example.com/a.bak", "endpoint": endpoint}),
        json!({"uri": "s3://backups.example.com/a.bak", "region": "us-east-1?evil=1"}),
        json!({"uri": "az://prod-container?restype=service&comp=properties&", "endpoint": endpoint}),
        json!({"uri": "az://prod-container#frag", "endpoint": endpoint}),
        json!({"uri": "gs://bucket?alt=media", "endpoint": endpoint}),
        json!({"uri": "gs://bucket#frag", "endpoint": endpoint}),
    ];

    for config in cases {
        let lease = make_lease(
            ProbeJobTargetKind::Connection,
            "mssql-bak",
            config.clone(),
            None,
            None,
            None,
        );
        let resp = execute_probe_job("worker-uri-validation", &lease, &runtime).await;
        assert!(
            !resp.ok,
            "expected worker probe to reject {config}, got: {resp:?}"
        );
        assert_eq!(
            resp.status,
            ProbeStepStatus::Fatal,
            "expected Fatal status for {config}, got: {resp:?}"
        );
    }

    accept_task.abort();
    assert_eq!(
        hits.load(Ordering::SeqCst),
        0,
        "expected zero TCP connections to local listener for rejected object-store URIs"
    );

    // Legitimate dotted S3 bucket name still works against a custom endpoint.
    let ok_app = Router::new().route("/backups.example.com", get(|| async { StatusCode::OK }));
    let ok_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let ok_port = ok_listener.local_addr().expect("addr").port();
    let ok_task = tokio::spawn(async move {
        let _ = axum::serve(ok_listener, ok_app).await;
    });

    let ok_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({
            "uri": "s3://backups.example.com/nightly/clinic.bak",
            "endpoint": format!("http://127.0.0.1:{ok_port}")
        }),
        None,
        None,
        None,
    );
    let ok_resp = execute_probe_job("worker-uri-valid", &ok_lease, &runtime).await;
    ok_task.abort();
    assert!(
        ok_resp.ok,
        "expected dotted S3 bucket name to succeed: {ok_resp:?}"
    );
}

struct TempDirGuard(std::path::PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct TestPki {
    root_ca_pem: String,
    inter_ca_pem: String,
    bundle_ca_pem: String,
    other_ca_pem: String,
    server_loopback_cert_pem: String,
    server_loopback_key_pem: String,
    server_wrong_san_cert_pem: String,
    server_wrong_san_key_pem: String,
    client_cert_pem: String,
    client_key_pem: String,
    untrusted_client_cert_pem: String,
    untrusted_client_key_pem: String,
}

fn run_openssl(dir: &std::path::Path, args: &[&str]) {
    let output = std::process::Command::new("openssl")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("run openssl");
    assert!(
        output.status.success(),
        "openssl {:?} failed:\nstdout: {}\nstderr: {}",
        args,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn generate_test_pki() -> TestPki {
    let dir = std::env::temp_dir().join(format!("unbak-pg-tls-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("create temp pki dir");
    let _guard = TempDirGuard(dir.clone());

    std::fs::write(
        dir.join("ca.ext"),
        "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
    )
    .expect("write ca.ext");
    std::fs::write(
        dir.join("server_loopback.ext"),
        "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n",
    )
    .expect("write server_loopback.ext");
    std::fs::write(
        dir.join("server_wrong.ext"),
        "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:wrong-host.example\n",
    )
    .expect("write server_wrong.ext");
    std::fs::write(
        dir.join("client.ext"),
        "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n",
    )
    .expect("write client.ext");

    // 1. Root CA
    run_openssl(
        &dir,
        &[
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            "root.key",
            "-out",
            "root.crt",
            "-days",
            "2",
            "-subj",
            "/CN=Unbak Test Root CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
        ],
    );

    // 2. Intermediate CA signed by Root CA
    run_openssl(
        &dir,
        &[
            "req",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            "inter.key",
            "-out",
            "inter.csr",
            "-subj",
            "/CN=Unbak Test Intermediate CA",
        ],
    );
    run_openssl(
        &dir,
        &[
            "x509",
            "-req",
            "-in",
            "inter.csr",
            "-CA",
            "root.crt",
            "-CAkey",
            "root.key",
            "-CAcreateserial",
            "-out",
            "inter.crt",
            "-days",
            "2",
            "-extfile",
            "ca.ext",
        ],
    );

    // 3. Unrelated CA (for negative verification tests)
    run_openssl(
        &dir,
        &[
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            "other.key",
            "-out",
            "other.crt",
            "-days",
            "2",
            "-subj",
            "/CN=Unrelated Test CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
        ],
    );

    // 4. Server leaf with IP:127.0.0.1 SAN signed by Intermediate CA
    run_openssl(
        &dir,
        &[
            "req",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            "srv_loopback.key",
            "-out",
            "srv_loopback.csr",
            "-subj",
            "/CN=127.0.0.1",
        ],
    );
    run_openssl(
        &dir,
        &[
            "x509",
            "-req",
            "-in",
            "srv_loopback.csr",
            "-CA",
            "inter.crt",
            "-CAkey",
            "inter.key",
            "-CAcreateserial",
            "-out",
            "srv_loopback.crt",
            "-days",
            "2",
            "-extfile",
            "server_loopback.ext",
        ],
    );

    // 5. Server leaf with mismatched SAN signed by Root CA
    run_openssl(
        &dir,
        &[
            "req",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            "srv_wrong.key",
            "-out",
            "srv_wrong.csr",
            "-subj",
            "/CN=wrong-host.example",
        ],
    );
    run_openssl(
        &dir,
        &[
            "x509",
            "-req",
            "-in",
            "srv_wrong.csr",
            "-CA",
            "root.crt",
            "-CAkey",
            "root.key",
            "-CAcreateserial",
            "-out",
            "srv_wrong.crt",
            "-days",
            "2",
            "-extfile",
            "server_wrong.ext",
        ],
    );

    // 6. Trusted mTLS client cert signed by Root CA
    run_openssl(
        &dir,
        &[
            "req",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            "client.key",
            "-out",
            "client.csr",
            "-subj",
            "/CN=unbak-pg-client",
        ],
    );
    run_openssl(
        &dir,
        &[
            "x509",
            "-req",
            "-in",
            "client.csr",
            "-CA",
            "root.crt",
            "-CAkey",
            "root.key",
            "-CAcreateserial",
            "-out",
            "client.crt",
            "-days",
            "2",
            "-extfile",
            "client.ext",
        ],
    );

    // 7. Untrusted mTLS client cert signed by Other CA
    run_openssl(
        &dir,
        &[
            "req",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            "untrusted_client.key",
            "-out",
            "untrusted_client.csr",
            "-subj",
            "/CN=untrusted-client",
        ],
    );
    run_openssl(
        &dir,
        &[
            "x509",
            "-req",
            "-in",
            "untrusted_client.csr",
            "-CA",
            "other.crt",
            "-CAkey",
            "other.key",
            "-CAcreateserial",
            "-out",
            "untrusted_client.crt",
            "-days",
            "2",
            "-extfile",
            "client.ext",
        ],
    );

    let root_ca_pem = std::fs::read_to_string(dir.join("root.crt")).expect("read root.crt");
    let inter_ca_pem = std::fs::read_to_string(dir.join("inter.crt")).expect("read inter.crt");
    let bundle_ca_pem = format!("{root_ca_pem}\n{inter_ca_pem}");
    let other_ca_pem = std::fs::read_to_string(dir.join("other.crt")).expect("read other.crt");
    let server_loopback_cert_pem =
        std::fs::read_to_string(dir.join("srv_loopback.crt")).expect("read srv_loopback.crt");
    let server_loopback_key_pem =
        std::fs::read_to_string(dir.join("srv_loopback.key")).expect("read srv_loopback.key");
    let server_wrong_san_cert_pem =
        std::fs::read_to_string(dir.join("srv_wrong.crt")).expect("read srv_wrong.crt");
    let server_wrong_san_key_pem =
        std::fs::read_to_string(dir.join("srv_wrong.key")).expect("read srv_wrong.key");
    let client_cert_pem = std::fs::read_to_string(dir.join("client.crt")).expect("read client.crt");
    let client_key_pem = std::fs::read_to_string(dir.join("client.key")).expect("read client.key");
    let untrusted_client_cert_pem = std::fs::read_to_string(dir.join("untrusted_client.crt"))
        .expect("read untrusted_client.crt");
    let untrusted_client_key_pem = std::fs::read_to_string(dir.join("untrusted_client.key"))
        .expect("read untrusted_client.key");

    TestPki {
        root_ca_pem,
        inter_ca_pem,
        bundle_ca_pem,
        other_ca_pem,
        server_loopback_cert_pem,
        server_loopback_key_pem,
        server_wrong_san_cert_pem,
        server_wrong_san_key_pem,
        client_cert_pem,
        client_key_pem,
        untrusted_client_cert_pem,
        untrusted_client_key_pem,
    }
}

async fn pg_send_generic<S: tokio::io::AsyncWrite + Unpin>(sock: &mut S, tag: u8, payload: &[u8]) {
    let len = u32::try_from(payload.len() + 4).expect("len");
    let mut frame = Vec::with_capacity(5 + payload.len());
    frame.push(tag);
    frame.extend_from_slice(&len.to_be_bytes());
    frame.extend_from_slice(payload);
    let _ = sock.write_all(&frame).await;
}

async fn spawn_mock_tls_postgres(
    server_chain_pem: &str,
    server_key_pem: &str,
    client_ca_pem: Option<&str>,
) -> u16 {
    use rustls::pki_types::pem::PemObject as _;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer};
    use rustls::server::WebPkiClientVerifier;

    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let certs: Vec<CertificateDer<'static>> =
        CertificateDer::pem_slice_iter(server_chain_pem.as_bytes())
            .collect::<Result<Vec<_>, _>>()
            .expect("parse server certs");
    let key = PrivateKeyDer::from_pem_slice(server_key_pem.as_bytes()).expect("parse server key");

    let builder = rustls::ServerConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .expect("tls versions");

    let server_cfg = if let Some(ca_pem) = client_ca_pem {
        let mut roots = rustls::RootCertStore::empty();
        for cert in CertificateDer::pem_slice_iter(ca_pem.as_bytes()) {
            roots.add(cert.expect("client ca")).expect("add client ca");
        }
        let verifier = WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider)
            .build()
            .expect("build client verifier");
        builder
            .with_client_cert_verifier(verifier)
            .with_single_cert(certs, key)
            .expect("mtls server config")
    } else {
        builder
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .expect("tls server config")
    };

    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_cfg));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tls pg");
    let port = listener.local_addr().expect("addr").port();

    tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                // Expect PostgreSQL SSLRequest (8 bytes: length=8, code=80877103).
                let mut req = [0u8; 8];
                if sock.read_exact(&mut req).await.is_err() {
                    return;
                }
                if req != [0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f] {
                    return;
                }
                if sock.write_all(b"S").await.is_err() {
                    return;
                }
                let Ok(mut tls) = acceptor.accept(sock).await else {
                    return;
                };
                // Read StartupMessage
                let mut len_buf = [0u8; 4];
                if tls.read_exact(&mut len_buf).await.is_err() {
                    return;
                }
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len.saturating_sub(4)];
                if tls.read_exact(&mut body).await.is_err() {
                    return;
                }
                // AuthenticationOk + ReadyForQuery('I')
                pg_send_generic(&mut tls, b'R', &0u32.to_be_bytes()).await;
                pg_send_generic(&mut tls, b'Z', b"I").await;

                // Answer simple queries until client sends Terminate ('X').
                let mut hdr = [0u8; 5];
                while tls.read_exact(&mut hdr).await.is_ok() {
                    let tag = hdr[0];
                    let qlen = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize - 4;
                    let mut qbuf = vec![0u8; qlen];
                    if tls.read_exact(&mut qbuf).await.is_err() {
                        break;
                    }
                    if tag == b'X' {
                        break;
                    }
                    if tag == b'Q' {
                        // DataRow with 1 column ("1")
                        let mut dr = Vec::new();
                        dr.extend_from_slice(&1u16.to_be_bytes());
                        dr.extend_from_slice(&1u32.to_be_bytes());
                        dr.push(b'1');
                        pg_send_generic(&mut tls, b'D', &dr).await;
                        pg_send_generic(&mut tls, b'C', b"SELECT 1\0").await;
                        pg_send_generic(&mut tls, b'Z', b"I").await;
                        let _ = tls.flush().await;
                    }
                }
                let _ = tls.shutdown().await;
            });
        }
    });

    port
}

async fn wrap_tls_secret(kek: &Arc<dyn KekProvider>, pem_bundle: &str) -> WrappedSecret {
    let cipher = EnvelopeCipher::new(Arc::clone(kek));
    cipher
        .wrap_secret(
            format!("tls-sec-{}", Uuid::new_v4()),
            "tls_client_cert",
            pem_bundle.as_bytes(),
        )
        .await
        .expect("wrap tls client cert secret")
}

#[tokio::test]
async fn postgres_tls_verify_ca_verify_full_bundle_and_mtls() {
    let pki = generate_test_pki();
    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );
    let auth_secret = wrap_secret_json(&kek, json!({"username": "pguser", "password": ""})).await;
    let auth_secret_id = Uuid::new_v4();

    // Server 1: Leaf signed by Intermediate CA with IP:127.0.0.1 SAN (server sends leaf only,
    // so client must trust the multi-cert Root+Intermediate CA bundle).
    let chain_port = spawn_mock_tls_postgres(
        &pki.server_loopback_cert_pem,
        &pki.server_loopback_key_pem,
        None,
    )
    .await;

    // 1. verify-full with multi-cert CA bundle (root + intermediate) succeeds.
    let lease_ok = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "127.0.0.1",
            "port": chain_port,
            "database": "claims",
            "sslmode": "verify-full",
            "ca_certificate": pki.bundle_ca_pem,
        }),
        None,
        Some(auth_secret_id),
        Some(auth_secret.clone()),
    );
    let resp_ok = execute_probe_job("worker-pg-tls", &lease_ok, &runtime).await;
    assert!(
        resp_ok.ok,
        "verify-full with multi-cert CA bundle should succeed: {resp_ok:?}"
    );

    // 2. verify-full with wrong CA fails TLS verification.
    let lease_wrong_ca = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "127.0.0.1",
            "port": chain_port,
            "database": "claims",
            "sslmode": "verify-full",
            "ca_certificate": pki.other_ca_pem,
        }),
        None,
        Some(auth_secret_id),
        Some(auth_secret.clone()),
    );
    let resp_wrong_ca = execute_probe_job("worker-pg-tls", &lease_wrong_ca, &runtime).await;
    assert!(
        !resp_wrong_ca.ok,
        "verify-full with wrong CA must fail: {resp_wrong_ca:?}"
    );

    // Server 2: Leaf signed by Root CA with mismatched SAN (wrong-host.example).
    let wrong_san_port = spawn_mock_tls_postgres(
        &pki.server_wrong_san_cert_pem,
        &pki.server_wrong_san_key_pem,
        None,
    )
    .await;

    // 3. verify-full against mismatched SAN fails hostname verification.
    let lease_san_fail = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "127.0.0.1",
            "port": wrong_san_port,
            "database": "claims",
            "sslmode": "verify-full",
            "ca_certificate": pki.root_ca_pem,
        }),
        None,
        Some(auth_secret_id),
        Some(auth_secret.clone()),
    );
    let resp_san_fail = execute_probe_job("worker-pg-tls", &lease_san_fail, &runtime).await;
    assert!(
        !resp_san_fail.ok,
        "verify-full must fail when server SAN mismatches host: {resp_san_fail:?}"
    );

    // 4. verify-ca against mismatched SAN succeeds when CA chain matches.
    let lease_verify_ca_ok = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "127.0.0.1",
            "port": wrong_san_port,
            "database": "claims",
            "sslmode": "verify-ca",
            "ca_certificate": pki.root_ca_pem,
        }),
        None,
        Some(auth_secret_id),
        Some(auth_secret.clone()),
    );
    let resp_verify_ca_ok = execute_probe_job("worker-pg-tls", &lease_verify_ca_ok, &runtime).await;
    assert!(
        resp_verify_ca_ok.ok,
        "verify-ca must pass when CA chain matches even with mismatched SAN: {resp_verify_ca_ok:?}"
    );

    // 5. verify-ca against wrong CA still fails.
    let lease_verify_ca_bad = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "127.0.0.1",
            "port": wrong_san_port,
            "database": "claims",
            "sslmode": "verify-ca",
            "ca_certificate": pki.other_ca_pem,
        }),
        None,
        Some(auth_secret_id),
        Some(auth_secret.clone()),
    );
    let resp_verify_ca_bad =
        execute_probe_job("worker-pg-tls", &lease_verify_ca_bad, &runtime).await;
    assert!(
        !resp_verify_ca_bad.ok,
        "verify-ca must fail when server certificate is signed by an untrusted CA: {resp_verify_ca_bad:?}"
    );

    // Server 3: mTLS-required PostgreSQL server trusting Root CA for client certs.
    let full_server_chain = format!("{}\n{}", pki.server_loopback_cert_pem, pki.inter_ca_pem);
    let mtls_port = spawn_mock_tls_postgres(
        &full_server_chain,
        &pki.server_loopback_key_pem,
        Some(&pki.root_ca_pem),
    )
    .await;

    // 6. mTLS succeeds when a trusted wrapped_tls_secret is provided.
    let client_pem_bundle = format!("{}\n{}", pki.client_cert_pem, pki.client_key_pem);
    let tls_secret = wrap_tls_secret(&kek, &client_pem_bundle).await;
    let tls_secret_id = Uuid::new_v4();
    let mut lease_mtls_ok = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "127.0.0.1",
            "port": mtls_port,
            "database": "claims",
            "sslmode": "verify-full",
            "ca_certificate": pki.root_ca_pem,
            "tls_client_secret_id": tls_secret_id,
        }),
        None,
        Some(auth_secret_id),
        Some(auth_secret.clone()),
    );
    lease_mtls_ok.wrapped_tls_secret = Some(tls_secret);
    let resp_mtls_ok = execute_probe_job("worker-pg-mtls", &lease_mtls_ok, &runtime).await;
    assert!(
        resp_mtls_ok.ok,
        "mTLS with trusted client cert should succeed: {resp_mtls_ok:?}"
    );

    // 7. mTLS fails when no client certificate is provided.
    let lease_mtls_missing = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "127.0.0.1",
            "port": mtls_port,
            "database": "claims",
            "sslmode": "verify-full",
            "ca_certificate": pki.root_ca_pem,
        }),
        None,
        Some(auth_secret_id),
        Some(auth_secret.clone()),
    );
    let resp_mtls_missing =
        execute_probe_job("worker-pg-mtls", &lease_mtls_missing, &runtime).await;
    assert!(
        !resp_mtls_missing.ok,
        "mTLS server must reject connection without client cert: {resp_mtls_missing:?}"
    );

    // 8. mTLS fails when client cert is signed by an untrusted CA.
    let untrusted_bundle = format!(
        "{}\n{}",
        pki.untrusted_client_cert_pem, pki.untrusted_client_key_pem
    );
    let untrusted_tls_secret = wrap_tls_secret(&kek, &untrusted_bundle).await;
    let untrusted_tls_secret_id = Uuid::new_v4();
    let mut lease_mtls_untrusted = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({
            "host": "127.0.0.1",
            "port": mtls_port,
            "database": "claims",
            "sslmode": "verify-full",
            "ca_certificate": pki.root_ca_pem,
            "tls_client_secret_id": untrusted_tls_secret_id,
        }),
        None,
        Some(auth_secret_id),
        Some(auth_secret),
    );
    lease_mtls_untrusted.wrapped_tls_secret = Some(untrusted_tls_secret);
    let resp_mtls_untrusted =
        execute_probe_job("worker-pg-mtls", &lease_mtls_untrusted, &runtime).await;
    assert!(
        !resp_mtls_untrusted.ok,
        "mTLS server must reject untrusted client cert: {resp_mtls_untrusted:?}"
    );
}

#[tokio::test]
async fn gcs_iceberg_warehouse_probe_verifies_upload_delete_and_error_hints() {
    use axum::body::Bytes;
    use axum::extract::OriginalUri;
    use axum::routing::delete;

    #[derive(Clone, Copy)]
    enum GcsMode {
        AllowAll,
        DeleteReturns404,
        FailUpload403,
        FailDelete403,
    }

    #[derive(Clone)]
    struct GcsMock {
        expected_auth: String,
        mode: GcsMode,
        requests: Arc<tokio::sync::Mutex<Vec<(String, String)>>>,
    }

    async fn gcs_upload(
        State(state): State<GcsMock>,
        OriginalUri(uri): OriginalUri,
        headers: HeaderMap,
        body: Bytes,
    ) -> StatusCode {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth != state.expected_auth {
            return StatusCode::UNAUTHORIZED;
        }
        let content_type = headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if content_type != "application/octet-stream" || body.as_ref() != b"unbak-probe" {
            return StatusCode::BAD_REQUEST;
        }
        state
            .requests
            .lock()
            .await
            .push(("POST".to_owned(), uri.to_string()));
        match state.mode {
            GcsMode::FailUpload403 => StatusCode::FORBIDDEN,
            _ => StatusCode::OK,
        }
    }

    async fn gcs_delete(
        State(state): State<GcsMock>,
        OriginalUri(uri): OriginalUri,
        headers: HeaderMap,
    ) -> StatusCode {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if auth != state.expected_auth {
            return StatusCode::UNAUTHORIZED;
        }
        state
            .requests
            .lock()
            .await
            .push(("DELETE".to_owned(), uri.to_string()));
        match state.mode {
            GcsMode::DeleteReturns404 => StatusCode::NOT_FOUND,
            GcsMode::FailDelete403 => StatusCode::FORBIDDEN,
            _ => StatusCode::NO_CONTENT,
        }
    }

    async fn spawn_gcs_mock(
        expected_auth: String,
        mode: GcsMode,
    ) -> (u16, Arc<tokio::sync::Mutex<Vec<(String, String)>>>) {
        let requests = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/upload/storage/v1/b/{bucket}/o", post(gcs_upload))
            .route("/storage/v1/b/{bucket}/o/{object}", delete(gcs_delete))
            .with_state(GcsMock {
                expected_auth,
                mode,
                requests: Arc::clone(&requests),
            });
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        (port, requests)
    }

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );
    let bearer_val = format!("gcs-tok-{}", Uuid::new_v4());
    let expected_auth = format!("Bearer {bearer_val}");
    let wrapped_cred = wrap_secret_json(&kek, json!({"bearer_token": bearer_val})).await;

    // 1. Upload + delete success with nested prefix containing special chars (percent-encoded).
    let (ok_port, ok_requests) = spawn_gcs_mock(expected_auth.clone(), GcsMode::AllowAll).await;
    let ok_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({"endpoint": format!("http://127.0.0.1:{ok_port}")}),
        Some("gs://synth-gcs-bucket/warehouse/nested+dir".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_cred.clone()),
    );
    let ok_resp = execute_probe_job("worker-gcs-ok", &ok_lease, &runtime).await;
    assert!(
        ok_resp.ok,
        "expected GCS write+delete probe to pass: {ok_resp:?}"
    );
    assert_eq!(ok_resp.steps[3].name, "Warehouse Write Access");
    assert_eq!(ok_resp.steps[3].status, ProbeStepStatus::Pass);
    {
        let recorded = ok_requests.lock().await;
        assert_eq!(
            recorded.len(),
            2,
            "expected POST + DELETE, got: {recorded:?}"
        );
        assert_eq!(recorded[0].0, "POST");
        assert!(
            recorded[0].1.starts_with(
                "/upload/storage/v1/b/synth-gcs-bucket/o?uploadType=media&name=warehouse%2Fnested%2Bdir%2F.unbak-probe-"
            ),
            "unexpected GCS upload URI: {}",
            recorded[0].1
        );
        assert_eq!(recorded[1].0, "DELETE");
        assert!(
            recorded[1].1.starts_with(
                "/storage/v1/b/synth-gcs-bucket/o/warehouse%2Fnested%2Bdir%2F.unbak-probe-"
            ),
            "unexpected GCS delete URI: {}",
            recorded[1].1
        );
    }

    // 2. gcs:// scheme and HTTP 404 on DELETE treated as clean.
    let (not_found_port, _) =
        spawn_gcs_mock(expected_auth.clone(), GcsMode::DeleteReturns404).await;
    let gcs_404_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({"endpoint": format!("http://127.0.0.1:{not_found_port}")}),
        Some("gcs://synth-gcs-bucket/warehouse".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_cred.clone()),
    );
    let gcs_404_resp = execute_probe_job("worker-gcs-404", &gcs_404_lease, &runtime).await;
    assert!(
        gcs_404_resp.ok,
        "expected GCS 404 on DELETE to be clean: {gcs_404_resp:?}"
    );

    // 3. Read-only HTTP 403 upload failure -> Fatal with GCS permission hint and no DELETE.
    let (upload_fail_port, upload_fail_reqs) =
        spawn_gcs_mock(expected_auth.clone(), GcsMode::FailUpload403).await;
    let upload_fail_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({"endpoint": format!("http://127.0.0.1:{upload_fail_port}")}),
        Some("gs://synth-gcs-bucket/warehouse".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_cred.clone()),
    );
    let upload_fail_resp = execute_probe_job("worker-gcs-ro", &upload_fail_lease, &runtime).await;
    assert!(!upload_fail_resp.ok);
    assert_eq!(upload_fail_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(upload_fail_resp.steps[3].name, "Warehouse Write Access");
    assert_eq!(upload_fail_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        upload_fail_resp.steps[3].message.contains("HTTP 403"),
        "expected HTTP 403 in message: {:?}",
        upload_fail_resp.steps[3]
    );
    assert!(
        upload_fail_resp.steps[3].hint.as_deref().is_some_and(|h| h
            .contains("storage.objects.create")
            && h.contains("storage.objects.delete")),
        "expected GCS create/delete hint: {:?}",
        upload_fail_resp.steps[3]
    );
    {
        let recorded = upload_fail_reqs.lock().await;
        assert_eq!(
            recorded.len(),
            1,
            "expected only POST on 403 upload: {recorded:?}"
        );
        assert_eq!(recorded[0].0, "POST");
    }

    // 4. HTTP 403 delete cleanup failure -> Fatal with storage.objects.delete hint.
    let (del_fail_port, del_fail_reqs) =
        spawn_gcs_mock(expected_auth, GcsMode::FailDelete403).await;
    let del_fail_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({"endpoint": format!("http://127.0.0.1:{del_fail_port}")}),
        Some("gs://synth-gcs-bucket/warehouse".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_cred),
    );
    let del_fail_resp = execute_probe_job("worker-gcs-del403", &del_fail_lease, &runtime).await;
    assert!(!del_fail_resp.ok);
    assert_eq!(del_fail_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(del_fail_resp.steps[3].name, "Warehouse Write Access");
    assert_eq!(del_fail_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        del_fail_resp.steps[3].message.contains("HTTP 403"),
        "expected HTTP 403 in message: {:?}",
        del_fail_resp.steps[3]
    );
    assert!(
        del_fail_resp.steps[3]
            .hint
            .as_deref()
            .is_some_and(|h| h.contains("storage.objects.delete")),
        "expected GCS delete hint: {:?}",
        del_fail_resp.steps[3]
    );
    {
        let recorded = del_fail_reqs.lock().await;
        assert_eq!(recorded.len(), 2, "expected POST + DELETE: {recorded:?}");
        assert_eq!(recorded[0].0, "POST");
        assert_eq!(recorded[1].0, "DELETE");
    }
}

#[tokio::test]
async fn azure_iceberg_warehouse_probe_verifies_upload_delete_sas_and_unknown_scheme() {
    use axum::body::Bytes;
    use axum::extract::OriginalUri;
    use axum::routing::put;

    #[derive(Clone, Copy)]
    enum AzMode {
        AllowAll,
        DeleteReturns404,
        FailUpload403,
        FailDelete403,
    }

    #[derive(Clone)]
    enum AzAuth {
        Bearer(String),
        SasQuery(String),
    }

    #[derive(Clone)]
    struct AzMock {
        auth: AzAuth,
        mode: AzMode,
        requests: Arc<tokio::sync::Mutex<Vec<(String, String)>>>,
    }

    fn check_az_auth(auth: &AzAuth, headers: &HeaderMap, uri: &axum::http::Uri) -> bool {
        let auth_hdr = headers.get("authorization").and_then(|v| v.to_str().ok());
        match auth {
            AzAuth::Bearer(expected) => auth_hdr == Some(expected.as_str()),
            AzAuth::SasQuery(expected_query) => {
                auth_hdr.is_none() && uri.query() == Some(expected_query.as_str())
            }
        }
    }

    async fn az_put(
        State(state): State<AzMock>,
        OriginalUri(uri): OriginalUri,
        headers: HeaderMap,
        body: Bytes,
    ) -> StatusCode {
        if !check_az_auth(&state.auth, &headers, &uri) {
            return StatusCode::UNAUTHORIZED;
        }
        let blob_type = headers
            .get("x-ms-blob-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let version = headers
            .get("x-ms-version")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if blob_type != "BlockBlob" || version != "2020-10-02" || body.as_ref() != b"unbak-probe" {
            return StatusCode::BAD_REQUEST;
        }
        state
            .requests
            .lock()
            .await
            .push(("PUT".to_owned(), uri.to_string()));
        match state.mode {
            AzMode::FailUpload403 => StatusCode::FORBIDDEN,
            _ => StatusCode::CREATED,
        }
    }

    async fn az_delete(
        State(state): State<AzMock>,
        OriginalUri(uri): OriginalUri,
        headers: HeaderMap,
    ) -> StatusCode {
        if !check_az_auth(&state.auth, &headers, &uri) {
            return StatusCode::UNAUTHORIZED;
        }
        let version = headers
            .get("x-ms-version")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if version != "2020-10-02" {
            return StatusCode::BAD_REQUEST;
        }
        state
            .requests
            .lock()
            .await
            .push(("DELETE".to_owned(), uri.to_string()));
        match state.mode {
            AzMode::DeleteReturns404 => StatusCode::NOT_FOUND,
            AzMode::FailDelete403 => StatusCode::FORBIDDEN,
            _ => StatusCode::ACCEPTED,
        }
    }

    async fn spawn_az_mock(
        auth: AzAuth,
        mode: AzMode,
    ) -> (u16, Arc<tokio::sync::Mutex<Vec<(String, String)>>>) {
        let requests = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/{container}/{*blob}", put(az_put).delete(az_delete))
            .with_state(AzMock {
                auth,
                mode,
                requests: Arc::clone(&requests),
            });
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        (port, requests)
    }

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );
    let bearer_val = format!("az-tok-{}", Uuid::new_v4());
    let expected_bearer = format!("Bearer {bearer_val}");
    let wrapped_bearer = wrap_secret_json(&kek, json!({"bearer_token": bearer_val})).await;

    // 1. Azure Blob bearer upload + delete success with nested prefix containing special chars.
    let (ok_port, ok_requests) =
        spawn_az_mock(AzAuth::Bearer(expected_bearer.clone()), AzMode::AllowAll).await;
    let ok_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{ok_port}")
        }),
        Some("az://synth-container/warehouse/nested+dir".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_bearer.clone()),
    );
    let ok_resp = execute_probe_job("worker-az-ok", &ok_lease, &runtime).await;
    assert!(
        ok_resp.ok,
        "expected Azure write+delete probe to pass: {ok_resp:?}"
    );
    assert_eq!(ok_resp.steps[3].name, "Warehouse Write Access");
    assert_eq!(ok_resp.steps[3].status, ProbeStepStatus::Pass);
    {
        let recorded = ok_requests.lock().await;
        assert_eq!(
            recorded.len(),
            2,
            "expected PUT + DELETE, got: {recorded:?}"
        );
        assert_eq!(recorded[0].0, "PUT");
        assert!(
            recorded[0]
                .1
                .starts_with("/synth-container/warehouse/nested%2Bdir/.unbak-probe-"),
            "unexpected Azure PUT URI: {}",
            recorded[0].1
        );
        assert_eq!(recorded[1].0, "DELETE");
        assert_eq!(recorded[0].1, recorded[1].1);
    }

    // 2. abfss:// scheme and HTTP 404 on DELETE treated as clean.
    let (not_found_port, _) = spawn_az_mock(
        AzAuth::Bearer(expected_bearer.clone()),
        AzMode::DeleteReturns404,
    )
    .await;
    let abfss_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{not_found_port}")
        }),
        Some("abfss://synth-container/warehouse".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_bearer.clone()),
    );
    let abfss_resp = execute_probe_job("worker-az-abfss", &abfss_lease, &runtime).await;
    assert!(
        abfss_resp.ok,
        "expected abfss:// 404 on DELETE to be clean: {abfss_resp:?}"
    );

    // 3. Read-only HTTP 403 upload failure -> Fatal with Azure write/delete hint and no DELETE.
    let (upload_fail_port, upload_fail_reqs) = spawn_az_mock(
        AzAuth::Bearer(expected_bearer.clone()),
        AzMode::FailUpload403,
    )
    .await;
    let upload_fail_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{upload_fail_port}")
        }),
        Some("az://synth-container/warehouse".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_bearer.clone()),
    );
    let upload_fail_resp = execute_probe_job("worker-az-ro", &upload_fail_lease, &runtime).await;
    assert!(!upload_fail_resp.ok);
    assert_eq!(upload_fail_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(upload_fail_resp.steps[3].name, "Warehouse Write Access");
    assert_eq!(upload_fail_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        upload_fail_resp.steps[3].message.contains("HTTP 403"),
        "expected HTTP 403 in message: {:?}",
        upload_fail_resp.steps[3]
    );
    assert!(
        upload_fail_resp.steps[3]
            .hint
            .as_deref()
            .is_some_and(|h| h.contains("Azure Blob")
                && h.contains("write")
                && h.contains("delete")),
        "expected Azure Blob write/delete hint: {:?}",
        upload_fail_resp.steps[3]
    );
    {
        let recorded = upload_fail_reqs.lock().await;
        assert_eq!(
            recorded.len(),
            1,
            "expected only PUT on 403 upload: {recorded:?}"
        );
        assert_eq!(recorded[0].0, "PUT");
    }

    // 4. HTTP 403 delete cleanup failure -> Fatal with Azure delete hint.
    let (del_fail_port, del_fail_reqs) =
        spawn_az_mock(AzAuth::Bearer(expected_bearer), AzMode::FailDelete403).await;
    let del_fail_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{del_fail_port}")
        }),
        Some("az://synth-container/warehouse".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_bearer),
    );
    let del_fail_resp = execute_probe_job("worker-az-del403", &del_fail_lease, &runtime).await;
    assert!(!del_fail_resp.ok);
    assert_eq!(del_fail_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(del_fail_resp.steps[3].name, "Warehouse Write Access");
    assert_eq!(del_fail_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        del_fail_resp.steps[3]
            .hint
            .as_deref()
            .is_some_and(|h| h.contains("Azure Blob") && h.contains("delete")),
        "expected Azure Blob delete hint: {:?}",
        del_fail_resp.steps[3]
    );
    {
        let recorded = del_fail_reqs.lock().await;
        assert_eq!(recorded.len(), 2, "expected PUT + DELETE: {recorded:?}");
        assert_eq!(recorded[0].0, "PUT");
        assert_eq!(recorded[1].0, "DELETE");
    }

    // 5. Azure SAS query authentication: attaches SAS query, omits Authorization header,
    //    and does not leak SAS query parameters on transport failure.
    let sas_sig = Uuid::new_v4().simple().to_string();
    let sas_query = format!("sv=2024-01-01&sp=cwd&sig={sas_sig}");
    let wrapped_sas = wrap_secret_json(
        &kek,
        json!({
            "sas_token": format!("?{sas_query}"),
            "bearer_token": format!("ignored-when-sas-{}", Uuid::new_v4())
        }),
    )
    .await;
    let (sas_port, sas_reqs) =
        spawn_az_mock(AzAuth::SasQuery(sas_query.clone()), AzMode::AllowAll).await;
    let sas_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{sas_port}")
        }),
        Some("abfs://synth-container/warehouse".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_sas.clone()),
    );
    let sas_resp = execute_probe_job("worker-az-sas", &sas_lease, &runtime).await;
    assert!(
        sas_resp.ok,
        "expected Azure SAS write+delete probe to pass: {sas_resp:?}"
    );
    {
        let recorded = sas_reqs.lock().await;
        assert_eq!(
            recorded.len(),
            2,
            "expected PUT + DELETE with SAS: {recorded:?}"
        );
        assert_eq!(recorded[0].0, "PUT");
        assert_eq!(recorded[1].0, "DELETE");
    }

    // Deterministic transport failure must strip SAS query string from error messages.
    let drop_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let drop_port = drop_listener.local_addr().expect("addr").port();
    let drop_task = tokio::spawn(async move {
        if let Ok((sock, _)) = drop_listener.accept().await {
            drop(sock);
        }
    });
    let sas_drop_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({
            "account_name": "synthacct",
            "endpoint": format!("http://127.0.0.1:{drop_port}")
        }),
        Some("az://synth-container/warehouse".to_owned()),
        Some(Uuid::new_v4()),
        Some(wrapped_sas),
    );
    let sas_drop_resp = execute_probe_job("worker-az-sas-drop", &sas_drop_lease, &runtime).await;
    let _ = drop_task.await;
    assert!(!sas_drop_resp.ok);
    assert_eq!(sas_drop_resp.status, ProbeStepStatus::Fatal);
    for step in &sas_drop_resp.steps {
        assert!(!step.message.contains(&sas_sig), "SAS leaked in message");
        assert!(
            !step.message.contains("sig="),
            "SAS query leaked in message"
        );
        if let Some(hint) = &step.hint {
            assert!(!hint.contains(&sas_sig), "SAS leaked in hint");
            assert!(!hint.contains("sig="), "SAS query leaked in hint");
        }
    }

    // 6. Unknown URI scheme fails closed instead of falling back to LIST.
    let unknown_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({}),
        Some("ftp://synth-bucket/warehouse".to_owned()),
        None,
        None,
    );
    let unknown_resp = execute_probe_job("worker-ice-unknown", &unknown_lease, &runtime).await;
    assert!(!unknown_resp.ok);
    assert_eq!(unknown_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(unknown_resp.steps[3].name, "Warehouse Write Access");
    assert_eq!(unknown_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        unknown_resp.steps[3]
            .message
            .contains("Unsupported Iceberg warehouse URI scheme"),
        "expected unsupported scheme error, got: {:?}",
        unknown_resp.steps[3]
    );
}

#[tokio::test]
async fn iceberg_warehouse_probe_rejects_invalid_azure_account_and_dot_segments() {
    let runtime = WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 4);

    for (idx, invalid_name) in ["attacker.com#", "user@evil.com", "foo.bar", "ab"]
        .into_iter()
        .enumerate()
    {
        let lease = make_lease(
            ProbeJobTargetKind::Sink,
            "iceberg",
            json!({"account_name": invalid_name}),
            Some("az://synth-container/warehouse".to_owned()),
            None,
            None,
        );
        let resp = execute_probe_job("worker-az-bad-acct", &lease, &runtime).await;
        assert!(!resp.ok, "expected rejection for case {idx}");
        assert_eq!(resp.status, ProbeStepStatus::Fatal);
        assert_eq!(resp.steps[3].name, "Warehouse Write Access");
        assert_eq!(resp.steps[3].status, ProbeStepStatus::Fatal);
        assert!(
            resp.steps[3]
                .message
                .contains("Invalid Azure storage account name"),
            "unexpected message for case {idx}: {:?}",
            resp.steps[3]
        );
    }

    for bad_uri in [
        "gs://synth-gcs-bucket/warehouse/../escape",
        "az://synth-container/warehouse/../escape",
        "az://synth-container/./nested",
    ] {
        let lease = make_lease(
            ProbeJobTargetKind::Sink,
            "iceberg",
            json!({"account_name": "synthacct", "endpoint": "http://127.0.0.1:1"}),
            Some(bad_uri.to_owned()),
            None,
            None,
        );
        let resp = execute_probe_job("worker-ice-dot-seg", &lease, &runtime).await;
        assert!(!resp.ok, "expected rejection for URI `{bad_uri}`");
        assert_eq!(resp.status, ProbeStepStatus::Fatal);
        assert_eq!(resp.steps[3].name, "Warehouse Write Access");
        assert_eq!(resp.steps[3].status, ProbeStepStatus::Fatal);
        assert!(
            resp.steps[3]
                .message
                .contains("must not contain `.` or `..` path segments"),
            "unexpected message for `{bad_uri}`: {:?}",
            resp.steps[3]
        );
    }
}

#[tokio::test]
async fn azure_worker_probes_fail_closed_on_missing_or_conflicting_account_and_parse_at_authority()
{
    let runtime = WorkerProbeRuntime::new(None, ProbePolicy::allow_loopback_for_tests(), None, 4);

    // 1. Omitted account_name without custom endpoint fails closed on mssql-bak and iceberg.
    let mssql_missing = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"uri": "az://backups/sql/"}),
        None,
        None,
        None,
    );
    let mssql_missing_resp =
        execute_probe_job("worker-az-missing-bak", &mssql_missing, &runtime).await;
    assert!(!mssql_missing_resp.ok);
    assert_eq!(mssql_missing_resp.status, ProbeStepStatus::Fatal);
    assert!(
        mssql_missing_resp
            .steps
            .iter()
            .any(|s| s.status == ProbeStepStatus::Fatal && s.message.contains("account_name")),
        "expected missing account_name error, got: {:?}",
        mssql_missing_resp.steps
    );

    let iceberg_missing = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({"namespace": "clinical"}),
        Some("az://warehouse/iceberg/".to_owned()),
        None,
        None,
    );
    let iceberg_missing_resp =
        execute_probe_job("worker-az-missing-ice", &iceberg_missing, &runtime).await;
    assert!(!iceberg_missing_resp.ok);
    assert_eq!(iceberg_missing_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(iceberg_missing_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        iceberg_missing_resp.steps[3]
            .message
            .contains("account_name"),
        "expected missing account_name error, got: {:?}",
        iceberg_missing_resp.steps[3]
    );

    // 2. Conflicting @-authority account and explicit account_name fail closed (even with endpoint).
    let conflict_bak = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({
            "uri": "abfss://backups@prodacct01.dfs.core.windows.net/sql/",
            "account_name": "otheracct02",
            "endpoint": "http://127.0.0.1:1"
        }),
        None,
        None,
        None,
    );
    let conflict_bak_resp =
        execute_probe_job("worker-az-conflict-bak", &conflict_bak, &runtime).await;
    assert!(!conflict_bak_resp.ok);
    assert_eq!(conflict_bak_resp.status, ProbeStepStatus::Fatal);
    assert!(
        conflict_bak_resp
            .steps
            .iter()
            .any(|s| s.status == ProbeStepStatus::Fatal && s.message.contains("mismatch")),
        "expected account mismatch error, got: {:?}",
        conflict_bak_resp.steps
    );

    let conflict_ice = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({
            "namespace": "clinical",
            "account_name": "otheracct02",
            "endpoint": "http://127.0.0.1:1"
        }),
        Some("abfss://warehouse@prodacct01.blob.core.windows.net/iceberg/".to_owned()),
        None,
        None,
    );
    let conflict_ice_resp =
        execute_probe_job("worker-az-conflict-ice", &conflict_ice, &runtime).await;
    assert!(!conflict_ice_resp.ok);
    assert_eq!(conflict_ice_resp.status, ProbeStepStatus::Fatal);
    assert!(
        conflict_ice_resp.steps[3].message.contains("mismatch"),
        "expected account mismatch error, got: {:?}",
        conflict_ice_resp.steps[3]
    );

    // 3. Standard @-authority Azure URIs (.dfs.core.windows.net and .blob.core.windows.net)
    //    parse container and prefix cleanly and complete live probes against a local mock endpoint.
    async fn ok_list(axum::extract::RawQuery(query): axum::extract::RawQuery) -> StatusCode {
        let q = query.unwrap_or_default();
        if q.contains("restype=container") && q.contains("comp=list") && q.contains("prefix=sql") {
            StatusCode::OK
        } else {
            StatusCode::BAD_REQUEST
        }
    }
    async fn ok_blob() -> StatusCode {
        StatusCode::CREATED
    }
    async fn ok_delete() -> StatusCode {
        StatusCode::ACCEPTED
    }

    let app = Router::new().route("/backups", get(ok_list)).route(
        "/warehouse/iceberg/{*marker}",
        axum::routing::put(ok_blob).delete(ok_delete),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });

    let dfs_bak_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({
            "uri": "abfss://backups@prodacct01.dfs.core.windows.net/sql/",
            "endpoint": format!("http://127.0.0.1:{port}")
        }),
        None,
        None,
        None,
    );
    let dfs_bak_resp = execute_probe_job("worker-az-dfs-bak", &dfs_bak_lease, &runtime).await;
    assert!(
        dfs_bak_resp.ok,
        "expected abfss @-authority mssql-bak probe to pass: {dfs_bak_resp:?}"
    );

    let blob_ice_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "iceberg",
        json!({
            "namespace": "clinical",
            "endpoint": format!("http://127.0.0.1:{port}")
        }),
        Some("abfss://warehouse@prodacct01.blob.core.windows.net/iceberg/".to_owned()),
        None,
        None,
    );
    let blob_ice_resp = execute_probe_job("worker-az-blob-ice", &blob_ice_lease, &runtime).await;
    assert!(
        blob_ice_resp.ok,
        "expected abfss @-authority iceberg probe to pass: {blob_ice_resp:?}"
    );
}
