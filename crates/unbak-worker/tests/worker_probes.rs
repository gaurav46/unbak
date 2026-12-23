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
            ssh_tunnel_secret_id: None,
        },
        wrapped_secret,
        wrapped_ssh_tunnel_secret: None,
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
