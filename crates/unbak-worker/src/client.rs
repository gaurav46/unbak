//! Control-plane partition lease client ([`PartitionLeaseClient`] and [`HttpLeaseClient`]).

use std::time::Duration;

use async_trait::async_trait;
use unbak_core::{Sensitive, Zeroizing};
use unbak_server::models::{
    CompletePartitionRequest, FailPartitionRequest, HeartbeatRequest, LeasePartitionRequest,
    LeasePartitionResponse, PartitionWriteManifest, ReportedLineageEdge, RunPartition,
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

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_token() -> Sensitive<Zeroizing<String>> {
        Sensitive::new(Zeroizing::new("unbak_tok_synthetic_test".to_owned()))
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
}
