//! Integration tests for worker-side authenticated connection and sink probes (ADR 0007, ADR 0008).

#![allow(clippy::expect_used, clippy::unwrap_used)]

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
        let a = *Uuid::new_v4().as_bytes();
        let b = *Uuid::new_v4().as_bytes();
        let key: [u8; KEK_LEN] = std::array::from_fn(|i| if i < 16 { a[i] } else { b[i - 16] });
        Self {
            kek_id: "kek-worker-test-1".to_owned(),
            key,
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
        job: ProbeJob {
            id: Uuid::new_v4(),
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
        },
        target: ProbeJobTargetSpec {
            target_kind,
            target_id: None,
            connector_kind: connector_kind.to_owned(),
            config,
            object_store_url,
            secret_id,
        },
        wrapped_secret,
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(key).expect("hmac");
    mac.update(data);
    mac.finalize().into_bytes().into()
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

                let salt = *Uuid::new_v4().as_bytes();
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

                let salted = pbkdf2_sha256(expected_password.as_bytes(), &salt, iters);
                let client_key = hmac_sha256(&salted, b"Client Key");
                let stored_key = Sha256::digest(client_key);
                let client_sig = hmac_sha256(&stored_key, auth_msg.as_bytes());
                let expected_proof: [u8; 32] =
                    std::array::from_fn(|i| client_key[i] ^ client_sig[i]);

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
    #[derive(Clone)]
    struct ChMock {
        expected_key: String,
        databases: Vec<String>,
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
        if body.starts_with("SELECT 1") {
            return (StatusCode::OK, "1\n".to_owned());
        }
        for db in &state.databases {
            if body.contains(&format!("'{db}'")) {
                return (StatusCode::OK, format!("{db}\n"));
            }
        }
        (StatusCode::OK, String::new())
    }

    let app = Router::new()
        .route("/", post(ch_handler))
        .with_state(ChMock {
            expected_key: "ch-secret-99".to_owned(),
            databases: vec!["clinical".to_owned()],
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        None,
        4,
    );

    // 1. Valid auth + existing database -> Pass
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

    // 2. Valid auth + missing database -> Fatal on Target Database
    let missing_db_lease = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{port}"), "database": "nonexistent"}),
        None,
        Some(Uuid::new_v4()),
        Some(ok_secret),
    );
    let missing_resp = execute_probe_job("worker-ch-1", &missing_db_lease, &runtime).await;
    assert!(!missing_resp.ok);
    assert_eq!(missing_resp.status, ProbeStepStatus::Fatal);
    assert_eq!(missing_resp.steps[2].status, ProbeStepStatus::Pass);
    assert_eq!(missing_resp.steps[3].status, ProbeStepStatus::Fatal);

    // 3. Invalid credentials -> 401 Fatal on TLS & Credentials, Target Database Skipped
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
    assert_eq!(bad_resp.steps[3].status, ProbeStepStatus::Skipped);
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

    let _ = HashMap::<String, String>::new();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn worker_probes_enforce_uri_priority_anti_oracle_confinement_and_injection_guards() {
    let tmp_dir = std::env::temp_dir().join(format!("unbak-probe-hardening-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).expect("mkdir");
    let bak_file = tmp_dir.join("clinical claims.bak");
    std::fs::write(&bak_file, b"TAPE_SYNTHETIC_BAK_HEADER_BYTES").expect("write bak");

    let kek: Arc<dyn KekProvider> = Arc::new(MemoryKekProvider::new());
    let runtime = WorkerProbeRuntime::new(
        Some(Arc::clone(&kek)),
        ProbePolicy::allow_loopback_for_tests(),
        Some(tmp_dir.clone()),
        4,
    );

    // 1. `config["uri"]` takes priority and supports case-insensitive FILE:// + percent-decoding.
    let encoded_uri = format!(
        "FILE://{}",
        bak_file.display().to_string().replace(' ', "%20")
    );
    let uri_lease = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({
            "uri": encoded_uri,
            "backup_uri": "file:///etc/hosts"
        }),
        None,
        None,
        None,
    );
    let uri_resp = execute_probe_job("worker-hard-1", &uri_lease, &runtime).await;
    assert!(
        uri_resp.ok,
        "expected config.uri FILE:// with %20 to pass: {uri_resp:?}"
    );

    // 2. Anti-oracle confinement: out-of-root existing path, nonexistent path, and control-byte
    //    percent escape all produce the exact same uniform error message.
    let out_of_root = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"uri": "file:///etc/hosts"}),
        None,
        None,
        None,
    );
    let missing_in_root = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"uri": format!("file://{}/does-not-exist.bak", tmp_dir.display())}),
        None,
        None,
        None,
    );
    let nul_escape = make_lease(
        ProbeJobTargetKind::Connection,
        "mssql-bak",
        json!({"uri": format!("file://{}/claims%00.bak", tmp_dir.display())}),
        None,
        None,
        None,
    );
    let r1 = execute_probe_job("worker-hard-1", &out_of_root, &runtime).await;
    let r2 = execute_probe_job("worker-hard-1", &missing_in_root, &runtime).await;
    let r3 = execute_probe_job("worker-hard-1", &nul_escape, &runtime).await;
    assert!(!r1.ok && !r2.ok && !r3.ok);
    assert_eq!(r1.steps[2].message, r2.steps[2].message);
    assert_eq!(r2.steps[2].message, r3.steps[2].message);

    // 3. Postgres rejects NUL bytes in startup parameters before opening any socket.
    let pg_nul = make_lease(
        ProbeJobTargetKind::Connection,
        "postgres",
        json!({"host": "127.0.0.1", "port": 5432, "database": "claims\0evil", "sslmode": "disable"}),
        None,
        None,
        None,
    );
    let pg_nul_resp = execute_probe_job("worker-hard-1", &pg_nul, &runtime).await;
    assert!(!pg_nul_resp.ok);
    assert_eq!(pg_nul_resp.steps[2].status, ProbeStepStatus::Fatal);
    assert!(pg_nul_resp.steps[2].message.contains("NUL"));

    // 4. ClickHouse rejects unsafe database names before issuing SQL.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let app = Router::new().route("/", post(|| async { (StatusCode::OK, "1\n") }));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let ch_sqli = make_lease(
        ProbeJobTargetKind::Sink,
        "clickhouse",
        json!({"endpoint": format!("http://127.0.0.1:{port}"), "database": "default' OR '1'='1"}),
        None,
        None,
        None,
    );
    let ch_sqli_resp = execute_probe_job("worker-hard-1", &ch_sqli, &runtime).await;
    assert!(!ch_sqli_resp.ok);
    assert_eq!(ch_sqli_resp.steps[2].status, ProbeStepStatus::Pass);
    assert_eq!(ch_sqli_resp.steps[3].status, ProbeStepStatus::Fatal);
    assert!(
        ch_sqli_resp.steps[3]
            .message
            .contains("unsupported characters")
    );

    let _ = std::fs::remove_dir_all(&tmp_dir);
}
