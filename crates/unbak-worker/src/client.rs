//! Control-plane partition lease client ([`PartitionLeaseClient`] and [`HttpLeaseClient`]).

use std::time::Duration;

use async_trait::async_trait;
use unbak_core::{Sensitive, Zeroizing};
use unbak_server::models::{
    CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse, CompletePartitionRequest,
    DiscoveryJob, FailDiscoveryJobRequest, FailPartitionRequest, HeartbeatDiscoveryJobRequest,
    HeartbeatRequest, LeaseDiscoveryJobRequest, LeaseDiscoveryJobResponse, LeasePartitionRequest,
    LeasePartitionResponse, LeasedDiscoveryJob, PartitionWriteManifest, ReportedLineageEdge,
    RunPartition,
};
use uuid::Uuid;

use crate::error::{Result, WorkerError};

/// Control-plane lease API client contract (ADR 0010).
#[async_trait]
pub trait PartitionLeaseClient: Send + Sync {
    /// Lease the next available partition for `worker_id` (optionally scoped to `run_id`).
    async fn lease_next(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
    ) -> Result<Option<RunPartition>>;

    /// Renew an active lease and optionally store a value-free checkpoint JSON.
    async fn heartbeat(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        lease_ttl_secs: i64,
        checkpoint: Option<serde_json::Value>,
    ) -> Result<RunPartition>;

    /// Idempotently report partition completion with its write manifest and lineage edges.
    async fn complete(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        write_manifest: PartitionWriteManifest,
        lineage_edges: Vec<ReportedLineageEdge>,
    ) -> Result<RunPartition>;

    /// Report a partition failure (retryable or terminal).
    async fn fail(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
    ) -> Result<RunPartition>;
}

/// Control-plane asynchronous snapshot discovery lease API client contract.
#[async_trait]
pub trait DiscoveryLeaseClient: Send + Sync {
    /// Lease the next pending or expired discovery job for `worker_id`.
    async fn lease_next_discovery(
        &self,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> Result<Option<LeasedDiscoveryJob>>;

    /// Renew an active discovery job lease owned by `worker_id`.
    async fn heartbeat_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> Result<DiscoveryJob>;

    /// Report successful discovery completion with catalog metadata and masked suggestions.
    async fn complete_discovery(
        &self,
        job_id: Uuid,
        req: CompleteDiscoveryJobRequest,
    ) -> Result<CompleteDiscoveryJobResponse>;

    /// Report a sanitized discovery failure for `job_id`.
    async fn fail_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        error_detail: &str,
    ) -> Result<DiscoveryJob>;
}

/// HTTP client implementing [`PartitionLeaseClient`] against `unbak-server` over `rustls`.
pub struct HttpLeaseClient {
    base_url: String,
    bearer_token: Sensitive<Zeroizing<String>>,
    http: reqwest::Client,
}

impl HttpLeaseClient {
    /// Create a new [`HttpLeaseClient`] targeting `base_url` with a redacted, zeroizing bearer
    /// token.
    ///
    /// Enforces `http`/`https` schemes only, rejects userinfo/query/fragment URL components, and
    /// disables automatic HTTP redirects so bearer credentials can never be forwarded off-origin.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `base_url` fails validation or client
    /// construction fails.
    pub fn new(
        base_url: impl Into<String>,
        bearer_token: Sensitive<Zeroizing<String>>,
    ) -> Result<Self> {
        let raw_url = base_url.into();
        let parsed = reqwest::Url::parse(raw_url.trim()).map_err(|_| {
            WorkerError::InvalidConfig("server base_url is not a valid URL".to_owned())
        })?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(WorkerError::InvalidConfig(
                "server base_url must use `http` or `https` scheme".to_owned(),
            ));
        }
        if parsed.host_str().is_none() {
            return Err(WorkerError::InvalidConfig(
                "server base_url must include a host".to_owned(),
            ));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(WorkerError::InvalidConfig(
                "server base_url must not contain embedded userinfo credentials".to_owned(),
            ));
        }
        if parsed.query().is_some() || parsed.fragment().is_some() {
            return Err(WorkerError::InvalidConfig(
                "server base_url must not contain query parameters or fragments".to_owned(),
            ));
        }

        let normalized = parsed.as_str().trim_end_matches('/').to_owned();
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| {
                WorkerError::InvalidConfig("failed to initialize rustls HTTP client".to_owned())
            })?;

        Ok(Self {
            base_url: normalized,
            bearer_token,
            http,
        })
    }

    async fn post_json<Req: serde::Serialize, Resp: serde::de::DeserializeOwned>(
        &self,
        context: &'static str,
        path: &str,
        body: &Req,
    ) -> Result<Resp> {
        let url = format!("{}{path}", self.base_url);
        let resp = self
            .http
            .post(&url)
            .bearer_auth(self.bearer_token.expose_secret().as_str())
            .json(body)
            .send()
            .await
            .map_err(|e| WorkerError::ControlPlaneHttp {
                context,
                detail: classify_transport_error(&e).to_owned(),
            })?;

        let status = resp.status();
        if !status.is_success() {
            return Err(WorkerError::ControlPlaneHttp {
                context,
                detail: format!("unexpected HTTP status {}", status.as_u16()),
            });
        }

        resp.json::<Resp>()
            .await
            .map_err(|_| WorkerError::ControlPlaneHttp {
                context,
                detail: "failed to decode JSON response body".to_owned(),
            })
    }
}

/// Scrub `reqwest::Error` into a static, value-free transport reason so URLs, headers, or tokens
/// can never leak into worker logs or error envelopes.
fn classify_transport_error(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "request timed out"
    } else if err.is_connect() {
        "connection failed"
    } else if err.is_redirect() {
        "redirect rejected"
    } else if err.is_body() {
        "request body error"
    } else if err.is_decode() {
        "response decode error"
    } else {
        "transport request failed"
    }
}

#[async_trait]
impl PartitionLeaseClient for HttpLeaseClient {
    async fn lease_next(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
    ) -> Result<Option<RunPartition>> {
        let req = LeasePartitionRequest {
            worker_id: worker_id.to_owned(),
            run_id,
            lease_ttl_secs: Some(lease_ttl_secs),
        };
        let resp: LeasePartitionResponse = self
            .post_json("lease_next", "/api/worker/lease", &req)
            .await?;
        Ok(resp.partition)
    }

    async fn heartbeat(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        lease_ttl_secs: i64,
        checkpoint: Option<serde_json::Value>,
    ) -> Result<RunPartition> {
        let req = HeartbeatRequest {
            worker_id: worker_id.to_owned(),
            lease_ttl_secs: Some(lease_ttl_secs),
            checkpoint,
        };
        self.post_json(
            "heartbeat",
            &format!("/api/worker/partitions/{partition_row_id}/heartbeat"),
            &req,
        )
        .await
    }

    async fn complete(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        write_manifest: PartitionWriteManifest,
        lineage_edges: Vec<ReportedLineageEdge>,
    ) -> Result<RunPartition> {
        let req = CompletePartitionRequest {
            worker_id: worker_id.to_owned(),
            write_manifest,
            lineage_edges,
        };
        self.post_json(
            "complete",
            &format!("/api/worker/partitions/{partition_row_id}/complete"),
            &req,
        )
        .await
    }

    async fn fail(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
    ) -> Result<RunPartition> {
        let req = FailPartitionRequest {
            worker_id: worker_id.to_owned(),
            error_kind: error_kind.to_owned(),
            error_detail: error_detail.to_owned(),
            retryable,
        };
        self.post_json(
            "fail",
            &format!("/api/worker/partitions/{partition_row_id}/fail"),
            &req,
        )
        .await
    }
}

#[async_trait]
impl DiscoveryLeaseClient for HttpLeaseClient {
    async fn lease_next_discovery(
        &self,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> Result<Option<LeasedDiscoveryJob>> {
        let req = LeaseDiscoveryJobRequest {
            worker_id: worker_id.to_owned(),
            lease_ttl_secs: Some(lease_ttl_secs),
        };
        let resp: LeaseDiscoveryJobResponse = self
            .post_json("lease_next_discovery", "/api/worker/discovery/lease", &req)
            .await?;
        Ok(resp.lease)
    }

    async fn heartbeat_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> Result<DiscoveryJob> {
        let req = HeartbeatDiscoveryJobRequest {
            worker_id: worker_id.to_owned(),
            lease_ttl_secs: Some(lease_ttl_secs),
        };
        self.post_json(
            "heartbeat_discovery",
            &format!("/api/worker/discovery/{job_id}/heartbeat"),
            &req,
        )
        .await
    }

    async fn complete_discovery(
        &self,
        job_id: Uuid,
        req: CompleteDiscoveryJobRequest,
    ) -> Result<CompleteDiscoveryJobResponse> {
        self.post_json(
            "complete_discovery",
            &format!("/api/worker/discovery/{job_id}/complete"),
            &req,
        )
        .await
    }

    async fn fail_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        error_detail: &str,
    ) -> Result<DiscoveryJob> {
        let req = FailDiscoveryJobRequest {
            worker_id: worker_id.to_owned(),
            error_detail: error_detail.to_owned(),
        };
        self.post_json(
            "fail_discovery",
            &format!("/api/worker/discovery/{job_id}/fail"),
            &req,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use unbak_server::models::PartitionStatus;

    use super::*;

    fn dummy_token() -> Sensitive<Zeroizing<String>> {
        Sensitive::new(Zeroizing::new("synthetic_worker_test_token".to_owned()))
    }

    fn sample_partition(row_id: Uuid) -> RunPartition {
        RunPartition {
            id: row_id,
            run_id: Uuid::new_v4(),
            partition_id: "part-hex-0001".to_owned(),
            table_schema: "dbo".to_owned(),
            table_name: "patients".to_owned(),
            spec: serde_json::json!({"kind": "range", "ordinal": 0}),
            status: PartitionStatus::Leased,
            lease_owner: Some("worker-1".to_owned()),
            lease_expires_at: None,
            attempts: 1,
            max_attempts: 3,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
        }
    }

    async fn spawn_mock_http_server(
        responses: Vec<String>,
    ) -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock listener");
        let addr = listener.local_addr().expect("local addr");
        let queue = Arc::new(Mutex::new(VecDeque::from(responses)));
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let recorded_clone = Arc::clone(&recorded);

        let handle = tokio::spawn(async move {
            loop {
                let next_resp = {
                    let mut guard = queue.lock().expect("lock");
                    guard.pop_front()
                };
                let Some(resp_bytes) = next_resp else {
                    break;
                };
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]).into_owned();
                recorded_clone.lock().expect("lock").push(req_str);
                let _ = socket.write_all(resp_bytes.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        (format!("http://{addr}"), recorded, handle)
    }

    fn http_response(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[test]
    fn validates_base_url_scheme_and_rejects_userinfo_query_and_fragment() {
        assert!(
            HttpLeaseClient::new("https://control-plane.internal:8443/", dummy_token()).is_ok()
        );
        assert!(HttpLeaseClient::new("http://127.0.0.1:8080", dummy_token()).is_ok());

        for bad in [
            "",
            "file:///etc/passwd",
            "ftp://example.invalid",
            "https://user:pass@example.invalid",
            "https://example.invalid?token=abc",
            "https://example.invalid#frag",
        ] {
            assert!(
                matches!(
                    HttpLeaseClient::new(bad, dummy_token()),
                    Err(WorkerError::InvalidConfig(_))
                ),
                "expected invalid config for `{bad}`"
            );
        }
    }

    #[tokio::test]
    async fn http_lease_client_exercises_full_lifecycle_against_local_server() {
        let row_id = Uuid::new_v4();
        let part = sample_partition(row_id);
        let mut completed_part = part.clone();
        completed_part.status = PartitionStatus::Completed;
        let mut failed_part = part.clone();
        failed_part.status = PartitionStatus::Pending;

        let lease_some_body = serde_json::to_string(&LeasePartitionResponse {
            partition: Some(part.clone()),
        })
        .expect("json");
        let lease_none_body =
            serde_json::to_string(&LeasePartitionResponse { partition: None }).expect("json");
        let hb_body = serde_json::to_string(&part).expect("json");
        let complete_body = serde_json::to_string(&completed_part).expect("json");
        let fail_body = serde_json::to_string(&failed_part).expect("json");

        let (base_url, recorded, server_handle) = spawn_mock_http_server(vec![
            http_response("200 OK", &lease_some_body),
            http_response("200 OK", &lease_none_body),
            http_response("200 OK", &hb_body),
            http_response("200 OK", &complete_body),
            http_response("200 OK", &fail_body),
        ])
        .await;

        let client = HttpLeaseClient::new(&base_url, dummy_token()).expect("client");

        let leased = client
            .lease_next("worker-1", Some(part.run_id), 60)
            .await
            .expect("lease_next some")
            .expect("partition");
        assert_eq!(leased.id, row_id);

        let none = client
            .lease_next("worker-1", None, 60)
            .await
            .expect("lease_next none");
        assert!(none.is_none());

        let hb = client
            .heartbeat(
                row_id,
                "worker-1",
                60,
                Some(serde_json::json!({"batch": 2})),
            )
            .await
            .expect("heartbeat");
        assert_eq!(hb.id, row_id);

        let manifest = PartitionWriteManifest {
            partition_id: part.partition_id.clone(),
            rows_in: 10,
            rows_out: 10,
            bytes_written: 128,
            artifact_ids: vec!["art-1".to_owned()],
        };
        let done = client
            .complete(
                row_id,
                "worker-1",
                manifest,
                vec![ReportedLineageEdge {
                    source_table: "dbo.patients".to_owned(),
                    source_column: "patient_id".to_owned(),
                    rule: "keep".to_owned(),
                    dest_table: "dbo.patients".to_owned(),
                    dest_column: "patient_id".to_owned(),
                }],
            )
            .await
            .expect("complete");
        assert_eq!(done.status, PartitionStatus::Completed);

        let failed = client
            .fail(row_id, "worker-1", "transient", "disk hiccup", true)
            .await
            .expect("fail");
        assert_eq!(failed.status, PartitionStatus::Pending);

        server_handle.await.expect("server join");

        let reqs = recorded.lock().expect("lock");
        assert_eq!(reqs.len(), 5);
        assert!(reqs[0].contains("POST /api/worker/lease "));
        assert!(reqs[0].contains("synthetic_worker_test_token"));
        assert!(reqs[2].contains(&format!("/api/worker/partitions/{row_id}/heartbeat")));
        assert!(reqs[3].contains(&format!("/api/worker/partitions/{row_id}/complete")));
        assert!(reqs[4].contains(&format!("/api/worker/partitions/{row_id}/fail")));
    }

    #[tokio::test]
    async fn http_lease_client_handles_error_status_redirects_bad_json_and_transport_errors() {
        let (base_url, _recorded, server_handle) = spawn_mock_http_server(vec![
            // 1. Non-2xx status (401 Unauthorized)
            http_response("401 Unauthorized", r#"{"error":{"code":"unauthorized","message":"denied"}}"#),
            // 2. Redirect (302) must NOT be followed and fails with non-success status
            "HTTP/1.1 302 Found\r\nLocation: http://evil.invalid/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned(),
            // 3. 200 OK with malformed JSON body
            http_response("200 OK", "not-valid-json"),
        ])
        .await;

        let client = HttpLeaseClient::new(&base_url, dummy_token()).expect("client");

        let err_401 = client
            .lease_next("worker-1", None, 60)
            .await
            .expect_err("401 must fail");
        assert!(matches!(
            err_401,
            WorkerError::ControlPlaneHttp {
                context: "lease_next",
                ref detail,
            } if detail == "unexpected HTTP status 401"
        ));

        let err_302 = client
            .lease_next("worker-1", None, 60)
            .await
            .expect_err("302 redirect must not be followed");
        assert!(matches!(
            err_302,
            WorkerError::ControlPlaneHttp {
                context: "lease_next",
                ref detail,
            } if detail == "unexpected HTTP status 302"
        ));

        let err_json = client
            .lease_next("worker-1", None, 60)
            .await
            .expect_err("invalid JSON must fail");
        assert!(matches!(
            err_json,
            WorkerError::ControlPlaneHttp {
                context: "lease_next",
                ref detail,
            } if detail == "failed to decode JSON response body"
        ));

        server_handle.await.expect("server join");

        // 4. Connection refused -> scrubbed transport reason ("connection failed"), never leaks token.
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let closed_addr = closed_listener.local_addr().expect("addr");
        drop(closed_listener);
        let dead_client =
            HttpLeaseClient::new(format!("http://{closed_addr}"), dummy_token()).expect("client");
        let conn_err = dead_client
            .lease_next("worker-1", None, 60)
            .await
            .expect_err("closed port must fail");
        assert!(matches!(
            conn_err,
            WorkerError::ControlPlaneHttp {
                context: "lease_next",
                ref detail,
            } if detail == "connection failed"
        ));
        assert!(!conn_err.to_string().contains("synthetic_worker_test_token"));
    }

    #[tokio::test]
    async fn classify_transport_error_covers_timeout_redirect_and_connect() {
        // Hanging server to trigger timeout error classification.
        let hang_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let hang_addr = hang_listener.local_addr().expect("addr");
        let hang_task = tokio::spawn(async move {
            let Ok((_sock, _)) = hang_listener.accept().await else {
                return;
            };
            tokio::time::sleep(Duration::from_secs(2)).await;
        });

        let short_client = reqwest::Client::builder()
            .timeout(Duration::from_millis(50))
            .build()
            .expect("client");
        let timeout_err = short_client
            .get(format!("http://{hang_addr}/slow"))
            .send()
            .await
            .expect_err("timeout expected");
        assert_eq!(classify_transport_error(&timeout_err), "request timed out");
        hang_task.abort();

        // Redirect policy limited(0) triggers is_redirect().
        let (redir_url, _, redir_handle) = spawn_mock_http_server(vec![
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned(),
        ])
        .await;
        let redir_client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(0))
            .build()
            .expect("client");
        let redir_err = redir_client
            .get(format!("{redir_url}/start"))
            .send()
            .await
            .expect_err("redirect error expected");
        assert_eq!(classify_transport_error(&redir_err), "redirect rejected");
        redir_handle.await.expect("join");
    }
}
