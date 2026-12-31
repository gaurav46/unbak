//! Control-plane partition lease client ([`PartitionLeaseClient`] and [`HttpLeaseClient`]).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;
use unbak_core::{Sensitive, Zeroizing};
use unbak_server::ErrorEnvelope;
use unbak_server::models::{
    CompleteDiscoveryJobRequest, CompleteDiscoveryJobResponse, CompletePartitionRequest,
    CompleteProbeJobRequest, DeadLetterArtifact, DiscoveryJob, FailDiscoveryJobRequest,
    FailPartitionRequest, FailProbeJobRequest, HeartbeatDiscoveryJobRequest, HeartbeatRequest,
    LeaseDiscoveryJobRequest, LeaseDiscoveryJobResponse, LeasePartitionRequest,
    LeasePartitionResponse, LeaseProbeJobRequest, LeaseProbeJobResponse, LeaseWorkRequest,
    LeasedDiscoveryJob, LeasedProbeJob, LeasedWork, PartitionWriteManifest, ProbeJob,
    ProbeStepResult, PushPartitionLogItem, PushPartitionLogsRequest, PushPartitionLogsResponse,
    ReportProbeProgressRequest, ReportedLineageEdge, RunPartition, normalize_optional_worker_zone,
};
use uuid::Uuid;

use crate::error::{Result, WorkerError};

/// Maximum exponential backoff exponent (`2^10`) matching `deploy/dev/stage_worker_secrets.py`.
const MAX_BACKOFF_EXPONENT: u32 = 10;

/// Maximum number of response body bytes read when extracting a structured [`ErrorEnvelope`]
/// message from a 4xx login failure. Larger responses fall back to `status.canonical_reason()`.
const MAX_AUTH_ERROR_BODY_BYTES: usize = 4 * 1024;

/// Retry and backoff policy for worker `POST /api/auth/login` calls (startup and 401 refresh).
///
/// Defaults match `deploy/dev/stage_worker_secrets.py`: up to 30 attempts, 1 s base backoff,
/// 250 ms minimum delay, 30 s maximum delay, and up to 250 ms jitter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoginRetryPolicy {
    /// Total login attempts before failing (minimum 1).
    pub max_attempts: usize,
    /// Base delay for exponential backoff when HTTP 429 omits a valid `Retry-After` header.
    pub base_backoff: Duration,
    /// Lower bound applied to computed retry delays (including `Retry-After`).
    pub min_retry_delay: Duration,
    /// Upper bound applied to computed retry delays (including `Retry-After`).
    pub max_retry_delay: Duration,
    /// Maximum uniform random jitter added to HTTP 429 retry delays.
    pub max_jitter: Duration,
    /// Fixed delay between retries on HTTP 5xx or transient transport errors.
    pub default_retry_delay: Duration,
}

impl Default for LoginRetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 30,
            base_backoff: Duration::from_secs(1),
            min_retry_delay: Duration::from_millis(250),
            max_retry_delay: Duration::from_secs(30),
            max_jitter: Duration::from_millis(250),
            default_retry_delay: Duration::from_secs(1),
        }
    }
}

struct TokenSlot {
    token: Sensitive<Zeroizing<String>>,
    generation: u64,
}

struct CredentialAuth {
    username: String,
    password: Sensitive<Zeroizing<String>>,
    token: RwLock<TokenSlot>,
    /// Serializes concurrent re-login attempts when multiple in-flight requests observe HTTP 401.
    refresh_lock: Mutex<()>,
    retry_policy: LoginRetryPolicy,
}

enum AuthMode {
    StaticToken(Sensitive<Zeroizing<String>>),
    Credentials(Box<CredentialAuth>),
}

#[derive(Serialize)]
struct LoginPayload<'a> {
    username: &'a str,
    password: &'a str,
}

#[derive(Deserialize)]
struct LoginTokenResponse {
    access_token: String,
}

/// Control-plane lease API client contract (ADR 0010).
pub trait PartitionLeaseClient: Send + Sync {
    /// Lease the next available partition for `worker_id` (optionally scoped to `run_id`).
    fn lease_next(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
    ) -> impl Future<Output = Result<Option<RunPartition>>> + Send;

    /// Lease the next available partition while reporting optional worker memory telemetry.
    ///
    /// Defaults to delegating to [`Self::lease_next`] for test doubles that do not inspect
    /// worker memory telemetry.
    fn lease_next_with_telemetry(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
        _default_memory_limit_bytes: Option<u64>,
        _effective_memory_ceiling_bytes: Option<u64>,
    ) -> impl Future<Output = Result<Option<RunPartition>>> + Send {
        self.lease_next(worker_id, run_id, lease_ttl_secs)
    }

    /// Renew an active lease and optionally store a value-free checkpoint JSON.
    fn heartbeat(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        lease_ttl_secs: i64,
        checkpoint: Option<serde_json::Value>,
    ) -> impl Future<Output = Result<RunPartition>> + Send;

    /// Idempotently report partition completion with its write manifest, lineage edges, and
    /// optional inline execution logs.
    fn complete_with_logs(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        write_manifest: PartitionWriteManifest,
        lineage_edges: Vec<ReportedLineageEdge>,
        log_entries: Vec<PushPartitionLogItem>,
    ) -> impl Future<Output = Result<RunPartition>> + Send;

    /// Report a partition failure (retryable or terminal) with optional inline execution logs.
    fn fail_with_logs(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
        log_entries: Vec<PushPartitionLogItem>,
    ) -> impl Future<Output = Result<RunPartition>> + Send;

    /// Report a partition failure with structured [`crate::FailureOrigin`] and error category
    /// metadata alongside optional inline execution logs.
    ///
    /// Defaults to delegating to [`Self::fail_with_logs`] for test doubles that do not inspect
    /// origin metadata.
    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors fail_with_logs with structured origin and category fields"
    )]
    fn fail_with_classification(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
        _failure_origin: Option<&str>,
        _error_category: Option<&str>,
        log_entries: Vec<PushPartitionLogItem>,
    ) -> impl Future<Output = Result<RunPartition>> + Send {
        self.fail_with_logs(
            partition_row_id,
            worker_id,
            error_kind,
            error_detail,
            retryable,
            log_entries,
        )
    }

    /// Report a partition failure with structured classification and partial dead-letter metadata
    /// (for example when `max_rejected_rows_per_partition` is exceeded).
    ///
    /// Defaults to delegating to [`Self::fail_with_classification`] for test doubles that do not
    /// inspect dead-letter failure payloads.
    #[expect(
        clippy::too_many_arguments,
        reason = "mirrors fail_with_classification with value-free dead-letter triage metadata"
    )]
    fn fail_with_classification_and_dead_letter(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
        failure_origin: Option<&str>,
        error_category: Option<&str>,
        log_entries: Vec<PushPartitionLogItem>,
        _rows_rejected: u64,
        _rejection_reasons: BTreeMap<String, u64>,
        _dead_letter_artifacts: Vec<DeadLetterArtifact>,
    ) -> impl Future<Output = Result<RunPartition>> + Send {
        self.fail_with_classification(
            partition_row_id,
            worker_id,
            error_kind,
            error_detail,
            retryable,
            failure_origin,
            error_category,
            log_entries,
        )
    }

    /// Push a bounded batch of structured, redacted execution logs for an actively leased partition.
    fn push_partition_logs(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        entries: Vec<PushPartitionLogItem>,
    ) -> impl Future<Output = Result<PushPartitionLogsResponse>> + Send;

    /// Atomically lease the next available unit of work across probe, discovery, and partition
    /// queues in strict priority order via `POST /api/worker/work/lease`.
    ///
    /// Returns `Ok(None)` when the client or server does not support the unified endpoint
    /// (allowing the caller to fall back to the legacy three-endpoint polling path), or
    /// `Ok(Some(work))` when the unified endpoint responded.
    fn lease_work(
        &self,
        _worker_id: &str,
        _run_id: Option<Uuid>,
        _lease_ttl_secs: i64,
    ) -> impl Future<Output = Result<Option<LeasedWork>>> + Send {
        async move { Ok(None) }
    }

    /// Atomically lease the next available unit of work while reporting optional worker memory
    /// telemetry.
    ///
    /// Defaults to delegating to [`Self::lease_work`] for test doubles that do not inspect
    /// worker memory telemetry.
    fn lease_work_with_telemetry(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
        _default_memory_limit_bytes: Option<u64>,
        _effective_memory_ceiling_bytes: Option<u64>,
    ) -> impl Future<Output = Result<Option<LeasedWork>>> + Send {
        self.lease_work(worker_id, run_id, lease_ttl_secs)
    }
}

/// Control-plane asynchronous snapshot discovery lease API client contract.
pub trait DiscoveryLeaseClient: Send + Sync {
    /// Lease the next pending or expired discovery job for `worker_id`.
    fn lease_next_discovery(
        &self,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> impl Future<Output = Result<Option<LeasedDiscoveryJob>>> + Send;

    /// Renew an active discovery job lease owned by `worker_id`.
    fn heartbeat_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> impl Future<Output = Result<DiscoveryJob>> + Send;

    /// Report successful discovery completion with catalog metadata and masked suggestions.
    fn complete_discovery(
        &self,
        job_id: Uuid,
        req: CompleteDiscoveryJobRequest,
    ) -> impl Future<Output = Result<CompleteDiscoveryJobResponse>> + Send;

    /// Report a sanitized discovery failure for `job_id`.
    fn fail_discovery(
        &self,
        job_id: Uuid,
        worker_id: &str,
        error_detail: &str,
    ) -> impl Future<Output = Result<DiscoveryJob>> + Send;
}

/// Control-plane worker-dispatched connection/sink probe lease API client contract.
pub trait ProbeLeaseClient: Send + Sync {
    /// Lease the next pending or expired probe job for `worker_id`.
    fn lease_next_probe(
        &self,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> impl Future<Output = Result<Option<LeasedProbeJob>>> + Send;

    /// Report intermediate probe stage results for an active leased probe job.
    fn report_probe_progress(
        &self,
        job_id: Uuid,
        worker_id: &str,
        steps: Vec<ProbeStepResult>,
    ) -> impl Future<Output = Result<ProbeJob>> + Send;

    /// Complete a leased probe job with the worker's verified stage results.
    fn complete_probe(
        &self,
        job_id: Uuid,
        req: CompleteProbeJobRequest,
    ) -> impl Future<Output = Result<ProbeJob>> + Send;

    /// Report a sanitized probe failure for `job_id`.
    fn fail_probe(
        &self,
        job_id: Uuid,
        req: FailProbeJobRequest,
    ) -> impl Future<Output = Result<ProbeJob>> + Send;
}

/// HTTP client implementing [`PartitionLeaseClient`] against `unbak-server` over `rustls`.
pub struct HttpLeaseClient {
    base_url: String,
    auth: AuthMode,
    http: reqwest::Client,
    unified_work_lease_supported: AtomicBool,
    zone: Option<String>,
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
        let normalized = validate_base_url(&base_url.into())?;
        let http = build_http_client()?;

        Ok(Self {
            base_url: normalized,
            auth: AuthMode::StaticToken(bearer_token),
            http,
            unified_work_lease_supported: AtomicBool::new(true),
            zone: None,
        })
    }

    /// Configure an optional worker zone tag attached to all work/partition/discovery/probe lease
    /// requests.
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `zone` is non-empty and violates the worker zone
    /// naming rules (lowercase ASCII letters, digits, hyphens, max 63 chars).
    pub fn with_zone(mut self, zone: Option<String>) -> Result<Self> {
        self.zone =
            normalize_optional_worker_zone(zone.as_deref()).map_err(WorkerError::InvalidConfig)?;
        Ok(self)
    }

    /// Return the normalized worker zone tag configured on this client, if any.
    #[must_use]
    pub fn zone(&self) -> Option<&str> {
        self.zone.as_deref()
    }

    /// Create a new credential-backed [`HttpLeaseClient`] with an explicit [`LoginRetryPolicy`]
    /// and startup [`CancellationToken`].
    ///
    /// # Errors
    /// Returns [`WorkerError::InvalidConfig`] if `base_url`, `username`, or `password` is invalid,
    /// [`WorkerError::Core`] with [`unbak_core::Error::Cancelled`] if cancelled during startup
    /// retry backoff, [`WorkerError::ControlPlaneAuth`] if login fails with a 4xx status, or
    /// [`WorkerError::ControlPlaneHttp`] if startup login fails transiently.
    pub async fn with_credentials_and_policy(
        base_url: impl Into<String>,
        username: impl Into<String>,
        password: Sensitive<Zeroizing<String>>,
        retry_policy: LoginRetryPolicy,
        cancel: CancellationToken,
    ) -> Result<Self> {
        let normalized = validate_base_url(&base_url.into())?;
        let username = username.into();
        if username.trim().is_empty() {
            return Err(WorkerError::InvalidConfig(
                "worker username must be non-empty".to_owned(),
            ));
        }
        if password.expose_secret().is_empty() {
            return Err(WorkerError::InvalidConfig(
                "worker password must be non-empty".to_owned(),
            ));
        }

        let http = build_http_client()?;
        let initial_token = login_with_retry(
            &http,
            &normalized,
            &username,
            &password,
            &retry_policy,
            Some(&cancel),
        )
        .await?;

        Ok(Self {
            base_url: normalized,
            auth: AuthMode::Credentials(Box::new(CredentialAuth {
                username,
                password,
                token: RwLock::new(TokenSlot {
                    token: initial_token,
                    generation: 1,
                }),
                refresh_lock: Mutex::new(()),
                retry_policy,
            })),
            http,
            unified_work_lease_supported: AtomicBool::new(true),
            zone: None,
        })
    }

    async fn send_authed_post<Req: serde::Serialize>(
        &self,
        context: &'static str,
        url: &str,
        body: &Req,
    ) -> Result<(reqwest::Response, u64)> {
        let (request_builder, generation) = match &self.auth {
            AuthMode::StaticToken(token) => (
                self.http
                    .post(url)
                    .bearer_auth(token.expose_secret().as_str())
                    .json(body),
                0,
            ),
            AuthMode::Credentials(creds) => {
                // Drop the read guard before awaiting network I/O.
                let slot = creds.token.read().await;
                let builder = self
                    .http
                    .post(url)
                    .bearer_auth(slot.token.expose_secret().as_str())
                    .json(body);
                let generation = slot.generation;
                drop(slot);
                (builder, generation)
            }
        };

        let resp = request_builder
            .send()
            .await
            .map_err(|e| WorkerError::ControlPlaneHttp {
                context,
                detail: classify_transport_error(&e).to_owned(),
            })?;
        Ok((resp, generation))
    }

    async fn refresh_token_after_unauthorized(
        &self,
        creds: &CredentialAuth,
        failed_generation: u64,
    ) -> Result<()> {
        let _refresh_guard = creds.refresh_lock.lock().await;

        let current_generation = creds.token.read().await.generation;
        if current_generation != failed_generation {
            return Ok(());
        }

        tracing::info!(
            username = %creds.username,
            "control-plane bearer token rejected with HTTP 401; re-authenticating"
        );
        let fresh_token = login_with_retry(
            &self.http,
            &self.base_url,
            &creds.username,
            &creds.password,
            &creds.retry_policy,
            None,
        )
        .await?;

        let mut slot = creds.token.write().await;
        slot.token = fresh_token;
        slot.generation = slot.generation.wrapping_add(1);
        Ok(())
    }

    async fn post_json<Req: serde::Serialize, Resp: serde::de::DeserializeOwned>(
        &self,
        context: &'static str,
        path: &str,
        body: &Req,
    ) -> Result<Resp> {
        let url = format!("{}{path}", self.base_url);
        let (mut resp, generation) = self.send_authed_post(context, &url, body).await?;

        if resp.status() == StatusCode::UNAUTHORIZED
            && let AuthMode::Credentials(creds) = &self.auth
        {
            self.refresh_token_after_unauthorized(creds, generation)
                .await?;
            let (retry_resp, _) = self.send_authed_post(context, &url, body).await?;
            resp = retry_resp;
        }

        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(WorkerError::ControlPlaneAuth {
                context,
                status: status.as_u16(),
                detail: status
                    .canonical_reason()
                    .unwrap_or("client error")
                    .to_owned(),
            });
        }
        if status == StatusCode::CONFLICT || status == StatusCode::NOT_FOUND {
            return Err(WorkerError::ControlPlaneLeaseLost {
                context,
                status: status.as_u16(),
                detail: status.canonical_reason().unwrap_or("lease lost").to_owned(),
            });
        }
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

fn validate_base_url(raw_url: &str) -> Result<String> {
    let parsed = reqwest::Url::parse(raw_url.trim())
        .map_err(|_| WorkerError::InvalidConfig("server base_url is not a valid URL".to_owned()))?;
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

    Ok(parsed.as_str().trim_end_matches('/').to_owned())
}

fn build_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| {
            WorkerError::InvalidConfig("failed to initialize rustls HTTP client".to_owned())
        })
}

fn normalize_bounds(min_delay: Duration, max_delay: Duration) -> (Duration, Duration) {
    if min_delay <= max_delay {
        (min_delay, max_delay)
    } else {
        (max_delay, min_delay)
    }
}

/// Parse an HTTP `Retry-After` header (delta-seconds or IMF-fixdate/RFC 2822 HTTP-date) into a
/// bounded retry delay. Returns `None` if missing, negative, non-finite, or malformed so the
/// caller falls back to exponential backoff.
fn parse_retry_after(
    header_value: Option<&str>,
    now: Timestamp,
    min_delay: Duration,
    max_delay: Duration,
) -> Option<Duration> {
    let raw = header_value?.trim();
    if raw.is_empty() {
        return None;
    }
    let (min_d, max_d) = normalize_bounds(min_delay, max_delay);

    if let Ok(seconds) = raw.parse::<f64>() {
        if !seconds.is_finite() || seconds < 0.0 {
            return None;
        }
        let bounded_secs = seconds.min(max_d.as_secs_f64());
        return Some(Duration::from_secs_f64(bounded_secs).clamp(min_d, max_d));
    }

    let retry_at = jiff::fmt::rfc2822::parse(raw).ok()?.timestamp();
    let delta = now.duration_until(retry_at);
    if delta <= SignedDuration::ZERO {
        return Some(min_d);
    }
    Some(delta.unsigned_abs().clamp(min_d, max_d))
}

/// Compute a bounded retry delay with jitter for HTTP 429 responses, matching
/// `deploy/dev/stage_worker_secrets.py`.
fn compute_retry_delay(
    attempt: usize,
    retry_after: Option<&str>,
    policy: &LoginRetryPolicy,
    now: Timestamp,
    jitter: Duration,
) -> Duration {
    let (min_d, max_d) = normalize_bounds(policy.min_retry_delay, policy.max_retry_delay);
    let base_delay = parse_retry_after(retry_after, now, min_d, max_d).unwrap_or_else(|| {
        let exponent = u32::try_from(attempt)
            .unwrap_or(MAX_BACKOFF_EXPONENT)
            .min(MAX_BACKOFF_EXPONENT);
        let factor = 1u32 << exponent;
        policy.base_backoff.saturating_mul(factor).min(max_d)
    });

    base_delay.saturating_add(jitter).clamp(min_d, max_d)
}

fn random_jitter(max_jitter: Duration) -> Duration {
    if max_jitter.is_zero() {
        return Duration::ZERO;
    }
    let max_nanos = max_jitter.as_nanos();
    let sample = u128::from_le_bytes(*Uuid::new_v4().as_bytes());
    let jitter_nanos = sample % (max_nanos.saturating_add(1));
    Duration::from_nanos(u64::try_from(jitter_nanos).unwrap_or(u64::MAX)).min(max_jitter)
}

async fn login_with_retry(
    http: &reqwest::Client,
    base_url: &str,
    username: &str,
    password: &Sensitive<Zeroizing<String>>,
    policy: &LoginRetryPolicy,
    cancel: Option<&CancellationToken>,
) -> Result<Sensitive<Zeroizing<String>>> {
    let url = format!("{base_url}/api/auth/login");
    let total_attempts = policy.max_attempts.max(1);
    let mut last_error = "no attempt made".to_owned();

    for attempt in 0..total_attempts {
        if let Some(token) = cancel
            && token.is_cancelled()
        {
            return Err(WorkerError::Core(unbak_core::Error::Cancelled));
        }

        let payload = LoginPayload {
            username,
            password: password.expose_secret().as_str(),
        };

        let mut delay = policy.default_retry_delay;
        match http.post(&url).json(&payload).send().await {
            Ok(resp) => {
                let status = resp.status();
                if status.is_success() {
                    let body = resp.json::<LoginTokenResponse>().await.map_err(|_| {
                        WorkerError::ControlPlaneHttp {
                            context: "login",
                            detail: "failed to decode JSON response body".to_owned(),
                        }
                    })?;
                    let token = Sensitive::new(Zeroizing::new(body.access_token));
                    if token.expose_secret().is_empty() {
                        return Err(WorkerError::ControlPlaneHttp {
                            context: "login",
                            detail: "login response carried empty access_token".to_owned(),
                        });
                    }
                    return Ok(token);
                }

                // 4xx (except 429 Too Many Requests) indicates invalid credentials or a bad
                // request: retrying will not help.
                if status.is_client_error() && status != StatusCode::TOO_MANY_REQUESTS {
                    let detail = extract_auth_error_detail(resp, status).await;
                    return Err(WorkerError::ControlPlaneAuth {
                        context: "login",
                        status: status.as_u16(),
                        detail,
                    });
                }

                last_error = format!("unexpected HTTP status {}", status.as_u16());
                if status == StatusCode::TOO_MANY_REQUESTS {
                    let retry_after = resp
                        .headers()
                        .get(reqwest::header::RETRY_AFTER)
                        .and_then(|v| v.to_str().ok());
                    delay = compute_retry_delay(
                        attempt,
                        retry_after,
                        policy,
                        Timestamp::now(),
                        random_jitter(policy.max_jitter),
                    );
                }
            }
            Err(err) => {
                last_error = classify_transport_error(&err).to_owned();
            }
        }

        if attempt + 1 < total_attempts {
            tracing::warn!(
                attempt = attempt + 1,
                total_attempts,
                delay_ms = delay.as_millis(),
                reason = %last_error,
                "worker login attempt failed; retrying"
            );
            if let Some(token) = cancel {
                tokio::select! {
                    () = token.cancelled() => {
                        return Err(WorkerError::Core(unbak_core::Error::Cancelled));
                    }
                    () = tokio::time::sleep(delay) => {}
                }
            } else {
                tokio::time::sleep(delay).await;
            }
        }
    }

    Err(WorkerError::ControlPlaneHttp {
        context: "login",
        detail: last_error,
    })
}

/// Read up to `max_bytes` from an HTTP response body, returning `None` if the declared or actual
/// body exceeds the cap or fails to stream.
async fn read_bounded_body(mut resp: reqwest::Response, max_bytes: usize) -> Option<Vec<u8>> {
    if let Some(len) = resp.content_length()
        && len > u64::try_from(max_bytes).unwrap_or(u64::MAX)
    {
        return None;
    }

    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.ok()? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    Some(buf)
}

/// Strip control characters and trim whitespace from an [`ErrorEnvelope`] field so worker logs
/// remain single-line and free of control-character injection.
fn sanitize_error_field(raw: &str) -> Option<String> {
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

/// Extract a sanitized, value-free `error.message` from a bounded [`ErrorEnvelope`] JSON response
/// on 4xx login failures, falling back to `status.canonical_reason()` if the body is empty,
/// oversized, malformed, or not a structured `ErrorEnvelope`.
async fn extract_auth_error_detail(resp: reqwest::Response, status: StatusCode) -> String {
    let fallback = || {
        status
            .canonical_reason()
            .unwrap_or("client error")
            .to_owned()
    };

    let Some(bytes) = read_bounded_body(resp, MAX_AUTH_ERROR_BODY_BYTES).await else {
        return fallback();
    };
    if bytes.is_empty() {
        return fallback();
    }

    let Ok(envelope) = serde_json::from_slice::<ErrorEnvelope>(&bytes) else {
        return fallback();
    };
    if sanitize_error_field(&envelope.error.code).is_none() {
        return fallback();
    }
    sanitize_error_field(&envelope.error.message).unwrap_or_else(fallback)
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

impl PartitionLeaseClient for HttpLeaseClient {
    async fn lease_next(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
    ) -> Result<Option<RunPartition>> {
        self.lease_next_with_telemetry(worker_id, run_id, lease_ttl_secs, None, None)
            .await
    }

    async fn lease_next_with_telemetry(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
        default_memory_limit_bytes: Option<u64>,
        effective_memory_ceiling_bytes: Option<u64>,
    ) -> Result<Option<RunPartition>> {
        let req = LeasePartitionRequest {
            worker_id: worker_id.to_owned(),
            run_id,
            lease_ttl_secs: Some(lease_ttl_secs),
            default_memory_limit_bytes,
            effective_memory_ceiling_bytes,
            zone: self.zone.clone(),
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

    async fn complete_with_logs(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        write_manifest: PartitionWriteManifest,
        lineage_edges: Vec<ReportedLineageEdge>,
        log_entries: Vec<PushPartitionLogItem>,
    ) -> Result<RunPartition> {
        let req = CompletePartitionRequest {
            worker_id: worker_id.to_owned(),
            write_manifest,
            lineage_edges,
            log_entries,
        };
        self.post_json(
            "complete",
            &format!("/api/worker/partitions/{partition_row_id}/complete"),
            &req,
        )
        .await
    }

    async fn fail_with_logs(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
        log_entries: Vec<PushPartitionLogItem>,
    ) -> Result<RunPartition> {
        self.fail_with_classification(
            partition_row_id,
            worker_id,
            error_kind,
            error_detail,
            retryable,
            None,
            None,
            log_entries,
        )
        .await
    }

    async fn fail_with_classification(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
        failure_origin: Option<&str>,
        error_category: Option<&str>,
        log_entries: Vec<PushPartitionLogItem>,
    ) -> Result<RunPartition> {
        self.fail_with_classification_and_dead_letter(
            partition_row_id,
            worker_id,
            error_kind,
            error_detail,
            retryable,
            failure_origin,
            error_category,
            log_entries,
            0,
            BTreeMap::new(),
            Vec::new(),
        )
        .await
    }

    async fn fail_with_classification_and_dead_letter(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        error_kind: &str,
        error_detail: &str,
        retryable: bool,
        failure_origin: Option<&str>,
        error_category: Option<&str>,
        log_entries: Vec<PushPartitionLogItem>,
        rows_rejected: u64,
        rejection_reasons: BTreeMap<String, u64>,
        dead_letter_artifacts: Vec<DeadLetterArtifact>,
    ) -> Result<RunPartition> {
        let req = FailPartitionRequest {
            worker_id: worker_id.to_owned(),
            error_kind: error_kind.to_owned(),
            error_detail: error_detail.to_owned(),
            retryable,
            failure_origin: failure_origin.map(str::to_owned),
            error_category: error_category.map(str::to_owned),
            log_entries,
            rows_rejected,
            rejection_reasons,
            dead_letter_artifacts,
        };
        self.post_json(
            "fail",
            &format!("/api/worker/partitions/{partition_row_id}/fail"),
            &req,
        )
        .await
    }

    async fn push_partition_logs(
        &self,
        partition_row_id: Uuid,
        worker_id: &str,
        entries: Vec<PushPartitionLogItem>,
    ) -> Result<PushPartitionLogsResponse> {
        let req = PushPartitionLogsRequest {
            worker_id: worker_id.to_owned(),
            entries,
        };
        self.post_json(
            "push_partition_logs",
            &format!("/api/worker/partitions/{partition_row_id}/logs"),
            &req,
        )
        .await
    }

    async fn lease_work(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
    ) -> Result<Option<LeasedWork>> {
        self.lease_work_with_telemetry(worker_id, run_id, lease_ttl_secs, None, None)
            .await
    }

    async fn lease_work_with_telemetry(
        &self,
        worker_id: &str,
        run_id: Option<Uuid>,
        lease_ttl_secs: i64,
        default_memory_limit_bytes: Option<u64>,
        effective_memory_ceiling_bytes: Option<u64>,
    ) -> Result<Option<LeasedWork>> {
        if !self.unified_work_lease_supported.load(Ordering::Relaxed) {
            return Ok(None);
        }
        let req = LeaseWorkRequest {
            worker_id: worker_id.to_owned(),
            run_id,
            lease_ttl_secs: Some(lease_ttl_secs),
            default_memory_limit_bytes,
            effective_memory_ceiling_bytes,
            zone: self.zone.clone(),
        };
        match self
            .post_json::<_, LeasedWork>("lease_work", "/api/worker/work/lease", &req)
            .await
        {
            Ok(work) => Ok(Some(work)),
            Err(err) if matches!(err.http_status(), Some(404 | 405)) => {
                if self
                    .unified_work_lease_supported
                    .swap(false, Ordering::Relaxed)
                {
                    tracing::info!(
                        status = err.http_status(),
                        "server does not support POST /api/worker/work/lease; falling back to legacy worker polling endpoints"
                    );
                }
                Ok(None)
            }
            Err(err) => Err(err),
        }
    }
}

impl DiscoveryLeaseClient for HttpLeaseClient {
    async fn lease_next_discovery(
        &self,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> Result<Option<LeasedDiscoveryJob>> {
        let req = LeaseDiscoveryJobRequest {
            worker_id: worker_id.to_owned(),
            lease_ttl_secs: Some(lease_ttl_secs),
            zone: self.zone.clone(),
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

impl ProbeLeaseClient for HttpLeaseClient {
    async fn lease_next_probe(
        &self,
        worker_id: &str,
        lease_ttl_secs: i64,
    ) -> Result<Option<LeasedProbeJob>> {
        let req = LeaseProbeJobRequest {
            worker_id: worker_id.to_owned(),
            lease_ttl_secs: Some(lease_ttl_secs),
            zone: self.zone.clone(),
        };
        let resp: LeaseProbeJobResponse = self
            .post_json("lease_next_probe", "/api/worker/probes/lease", &req)
            .await?;
        Ok(resp.lease)
    }

    async fn report_probe_progress(
        &self,
        job_id: Uuid,
        worker_id: &str,
        steps: Vec<ProbeStepResult>,
    ) -> Result<ProbeJob> {
        let req = ReportProbeProgressRequest {
            worker_id: worker_id.to_owned(),
            steps,
        };
        self.post_json(
            "report_probe_progress",
            &format!("/api/worker/probes/{job_id}/progress"),
            &req,
        )
        .await
    }

    async fn complete_probe(&self, job_id: Uuid, req: CompleteProbeJobRequest) -> Result<ProbeJob> {
        self.post_json(
            "complete_probe",
            &format!("/api/worker/probes/{job_id}/complete"),
            &req,
        )
        .await
    }

    async fn fail_probe(&self, job_id: Uuid, req: FailProbeJobRequest) -> Result<ProbeJob> {
        self.post_json(
            "fail_probe",
            &format!("/api/worker/probes/{job_id}/fail"),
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
            next_attempt_at: None,
            attempts: 1,
            max_attempts: 3,
            checkpoint: None,
            write_manifest: None,
            error_kind: None,
            error_detail: None,
            failure_origin: None,
            error_category: None,
            started_at: None,
            finished_at: None,
            wave_index: None,
            attempt_history: Vec::new(),
            memory_limit_bytes: None,
            stall_timeout_secs: None,
            rows_rejected: 0,
            rejection_reasons: std::collections::BTreeMap::new(),
            dead_letter_artifacts: Vec::new(),
            dead_letter_policy: None,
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
            rows_rejected: 0,
            rejection_reasons: Default::default(),
            dead_letter_artifacts: Vec::new(),
        };
        let done = client
            .complete_with_logs(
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
                Vec::new(),
            )
            .await
            .expect("complete_with_logs");
        assert_eq!(done.status, PartitionStatus::Completed);

        let failed = client
            .fail_with_logs(
                row_id,
                "worker-1",
                "transient",
                "disk hiccup",
                true,
                Vec::new(),
            )
            .await
            .expect("fail_with_logs");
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
            WorkerError::ControlPlaneAuth {
                context: "lease_next",
                status: 401,
                ..
            }
        ));
        assert!(!err_401.is_retryable());
        assert_eq!(err_401.kind_label(), "auth");
        assert!(!err_401.to_string().contains("synthetic_worker_test_token"));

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

    fn fast_retry_policy() -> LoginRetryPolicy {
        LoginRetryPolicy {
            max_attempts: 5,
            base_backoff: Duration::from_millis(2),
            min_retry_delay: Duration::from_millis(1),
            max_retry_delay: Duration::from_millis(20),
            max_jitter: Duration::from_millis(2),
            default_retry_delay: Duration::from_millis(2),
        }
    }

    #[test]
    fn parse_retry_after_and_compute_retry_delay_match_bounded_policy() {
        let now: Timestamp = "2026-05-01T12:00:00Z".parse().expect("ts");
        let min_d = Duration::from_millis(250);
        let max_d = Duration::from_secs(30);

        assert_eq!(
            parse_retry_after(Some("2"), now, min_d, max_d),
            Some(Duration::from_secs(2))
        );
        assert_eq!(
            parse_retry_after(Some("0.05"), now, min_d, max_d),
            Some(min_d)
        );
        assert_eq!(
            parse_retry_after(Some("120"), now, min_d, max_d),
            Some(max_d)
        );
        assert_eq!(parse_retry_after(Some("-5"), now, min_d, max_d), None);
        assert_eq!(parse_retry_after(Some("NaN"), now, min_d, max_d), None);
        assert_eq!(parse_retry_after(Some("inf"), now, min_d, max_d), None);
        assert_eq!(parse_retry_after(Some("   "), now, min_d, max_d), None);
        assert_eq!(parse_retry_after(None, now, min_d, max_d), None);

        // RFC 2822 / IMF-fixdate HTTP-date
        assert_eq!(
            parse_retry_after(Some("Fri, 01 May 2026 12:00:10 GMT"), now, min_d, max_d),
            Some(Duration::from_secs(10))
        );
        assert_eq!(
            parse_retry_after(Some("Fri, 01 May 2026 11:59:50 GMT"), now, min_d, max_d),
            Some(min_d)
        );
        assert_eq!(
            parse_retry_after(Some("Fri, 01 May 2026 12:05:00 GMT"), now, min_d, max_d),
            Some(max_d)
        );
        assert_eq!(
            parse_retry_after(Some("not-a-date"), now, min_d, max_d),
            None
        );

        let policy = LoginRetryPolicy::default();
        assert_eq!(
            compute_retry_delay(0, None, &policy, now, Duration::ZERO),
            Duration::from_secs(1)
        );
        assert_eq!(
            compute_retry_delay(1, None, &policy, now, Duration::ZERO),
            Duration::from_secs(2)
        );
        assert_eq!(
            compute_retry_delay(2, None, &policy, now, Duration::from_millis(100)),
            Duration::from_millis(4100)
        );
        assert_eq!(
            compute_retry_delay(12, None, &policy, now, Duration::from_millis(250)),
            Duration::from_secs(30)
        );
        assert_eq!(
            compute_retry_delay(0, Some("5"), &policy, now, Duration::from_millis(100)),
            Duration::from_millis(5100)
        );
    }

    #[tokio::test]
    async fn with_credentials_handles_429_backoff_and_reauthenticates_after_401() {
        let row_id = Uuid::new_v4();
        let part = sample_partition(row_id);
        let lease_body = serde_json::to_string(&LeasePartitionResponse {
            partition: Some(part.clone()),
        })
        .expect("json");
        let hb_body = serde_json::to_string(&part).expect("json");

        let (base_url, recorded, server_handle) = spawn_mock_http_server(vec![
            // 1. Startup login #1: 429 with Retry-After
            "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0.002\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_owned(),
            // 2. Startup login #2: 429 without Retry-After (exponential backoff)
            http_response("429 Too Many Requests", r#"{"error":{"code":"too_many_requests"}}"#),
            // 3. Startup login #3: 200 OK with initial PQC token
            http_response("200 OK", r#"{"access_token":"unbak_pqt_initial_token"}"#),
            // 4. lease_next with initial token -> 401 (expired/restarted server)
            http_response("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
            // 5. Automatic re-login -> 200 OK with refreshed token
            http_response("200 OK", r#"{"access_token":"unbak_pqt_refreshed_token"}"#),
            // 6. Retried lease_next with refreshed token -> 200 OK
            http_response("200 OK", &lease_body),
            // 7. heartbeat with refreshed token -> 401
            http_response("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
            // 8. Automatic re-login -> 200 OK with heartbeat token
            http_response("200 OK", r#"{"access_token":"unbak_pqt_heartbeat_token"}"#),
            // 9. Retried heartbeat -> 200 OK
            http_response("200 OK", &hb_body),
        ])
        .await;

        let password = Sensitive::new(Zeroizing::new("synthetic-worker-pass-1".to_owned()));
        let client = HttpLeaseClient::with_credentials_and_policy(
            &base_url,
            "worker-svc",
            password,
            fast_retry_policy(),
            CancellationToken::new(),
        )
        .await
        .expect("credential login should succeed after 429 backoff");

        let leased = client
            .lease_next("worker-1", Some(part.run_id), 60)
            .await
            .expect("lease_next should recover after 401")
            .expect("partition");
        assert_eq!(leased.id, row_id);

        let hb = client
            .heartbeat(row_id, "worker-1", 60, None)
            .await
            .expect("heartbeat should recover after 401");
        assert_eq!(hb.id, row_id);

        server_handle.await.expect("server join");

        let reqs = recorded.lock().expect("lock");
        assert_eq!(reqs.len(), 9);
        assert!(reqs[0].contains("POST /api/auth/login "));
        assert!(reqs[1].contains("POST /api/auth/login "));
        assert!(reqs[2].contains("POST /api/auth/login "));
        assert!(reqs[3].contains("POST /api/worker/lease "));
        assert!(reqs[3].contains("Bearer unbak_pqt_initial_token"));
        assert!(reqs[4].contains("POST /api/auth/login "));
        assert!(reqs[5].contains("POST /api/worker/lease "));
        assert!(reqs[5].contains("Bearer unbak_pqt_refreshed_token"));
        assert!(reqs[6].contains(&format!("/api/worker/partitions/{row_id}/heartbeat")));
        assert!(reqs[6].contains("Bearer unbak_pqt_refreshed_token"));
        assert!(reqs[7].contains("POST /api/auth/login "));
        assert!(reqs[8].contains(&format!("/api/worker/partitions/{row_id}/heartbeat")));
        assert!(reqs[8].contains("Bearer unbak_pqt_heartbeat_token"));
    }

    #[tokio::test]
    async fn with_credentials_fails_fast_on_401_and_validates_inputs() {
        let bad_user = HttpLeaseClient::with_credentials_and_policy(
            "http://127.0.0.1:8080",
            "   ",
            Sensitive::new(Zeroizing::new("synthetic-pass".to_owned())),
            fast_retry_policy(),
            CancellationToken::new(),
        )
        .await;
        assert!(matches!(bad_user, Err(WorkerError::InvalidConfig(_))));

        let bad_pass = HttpLeaseClient::with_credentials_and_policy(
            "http://127.0.0.1:8080",
            "worker-svc",
            Sensitive::new(Zeroizing::new(String::new())),
            fast_retry_policy(),
            CancellationToken::new(),
        )
        .await;
        assert!(matches!(bad_pass, Err(WorkerError::InvalidConfig(_))));

        let (base_url, recorded, server_handle) = spawn_mock_http_server(vec![http_response(
            "401 Unauthorized",
            r#"{"error":{"code":"unauthorized"}}"#,
        )])
        .await;

        let err = HttpLeaseClient::with_credentials_and_policy(
            &base_url,
            "worker-svc",
            Sensitive::new(Zeroizing::new("synthetic-wrong-pass-xyz".to_owned())),
            fast_retry_policy(),
            CancellationToken::new(),
        )
        .await
        .err()
        .expect("401 login must fail fast");
        assert!(matches!(
            err,
            WorkerError::ControlPlaneAuth {
                context: "login",
                status: 401,
                ..
            }
        ));
        assert!(!err.is_retryable());
        assert_eq!(err.kind_label(), "auth");
        assert!(!err.to_string().contains("synthetic-wrong-pass-xyz"));
        server_handle.await.expect("server join");
        assert_eq!(recorded.lock().expect("lock").len(), 1);
    }

    #[tokio::test]
    async fn static_token_403_and_credential_auth_failures_emit_fatal_auth_errors() {
        // 1. Static-token 403 emits ControlPlaneAuth immediately.
        let (base_url, recorded, server_handle) = spawn_mock_http_server(vec![http_response(
            "403 Forbidden",
            r#"{"error":{"code":"forbidden"}}"#,
        )])
        .await;
        let static_client = HttpLeaseClient::new(&base_url, dummy_token()).expect("client");
        let err_403 = static_client
            .lease_next("worker-1", None, 60)
            .await
            .expect_err("403 must fail");
        assert!(matches!(
            err_403,
            WorkerError::ControlPlaneAuth {
                context: "lease_next",
                status: 403,
                ..
            }
        ));
        assert!(!err_403.is_retryable());
        assert!(!err_403.to_string().contains("synthetic_worker_test_token"));
        server_handle.await.expect("server join");
        assert_eq!(recorded.lock().expect("lock").len(), 1);

        // 2. Credential mode: 403 does not refresh; 401 with failed re-login (401/403) fails fast;
        //    401 with repeated 401 after refresh fails fast.
        let (cred_url, cred_recorded, cred_handle) = spawn_mock_http_server(vec![
            // Startup login
            http_response("200 OK", r#"{"access_token":"unbak_pqt_tok_1"}"#),
            // lease_next -> 403 (must NOT re-login)
            http_response("403 Forbidden", r#"{"error":{"code":"forbidden"}}"#),
            // lease_next -> 401, re-login -> 403 (must fail fast)
            http_response("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
            http_response("403 Forbidden", r#"{"error":{"code":"forbidden"}}"#),
            // lease_next -> 401, re-login -> 200, retried lease_next -> 401 (must fail fast)
            http_response("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
            http_response("200 OK", r#"{"access_token":"unbak_pqt_tok_2"}"#),
            http_response("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
        ])
        .await;

        let secret_pass = "synthetic-cred-pass-never-log";
        let cred_client = HttpLeaseClient::with_credentials_and_policy(
            &cred_url,
            "worker-svc",
            Sensitive::new(Zeroizing::new(secret_pass.to_owned())),
            fast_retry_policy(),
            CancellationToken::new(),
        )
        .await
        .expect("startup login");

        let err_cred_403 = cred_client
            .lease_next("worker-1", None, 60)
            .await
            .expect_err("credential 403 must fail");
        assert!(matches!(
            err_cred_403,
            WorkerError::ControlPlaneAuth {
                context: "lease_next",
                status: 403,
                ..
            }
        ));
        assert!(!err_cred_403.to_string().contains(secret_pass));

        let err_refresh_403 = cred_client
            .lease_next("worker-1", None, 60)
            .await
            .expect_err("failed refresh must fail");
        assert!(matches!(
            err_refresh_403,
            WorkerError::ControlPlaneAuth {
                context: "login",
                status: 403,
                ..
            }
        ));
        assert!(!err_refresh_403.to_string().contains(secret_pass));

        let err_repeat_401 = cred_client
            .lease_next("worker-1", None, 60)
            .await
            .expect_err("repeated 401 after refresh must fail");
        assert!(matches!(
            err_repeat_401,
            WorkerError::ControlPlaneAuth {
                context: "lease_next",
                status: 401,
                ..
            }
        ));
        assert!(!err_repeat_401.to_string().contains(secret_pass));

        cred_handle.await.expect("cred server join");
        assert_eq!(cred_recorded.lock().expect("lock").len(), 7);
    }

    #[tokio::test]
    async fn with_credentials_mints_pqc_token_and_leases_against_real_unbak_server() {
        use unbak_server::models::Role;
        use unbak_server::{
            AppState, InMemoryStore, MetadataStore, NewUser, build_router, secret_string,
        };

        let store = Arc::new(InMemoryStore::new());
        let password_hash = store
            .argon2_limiter()
            .hash_password_async(secret_string("synthetic-helm-worker-pass-123!"))
            .await
            .expect("hash password");
        store
            .create_user(NewUser {
                username: "worker-admin".to_owned(),
                display_name: "Bootstrap Administrator".to_owned(),
                password_hash,
                roles: vec![Role::Admin, Role::Operator],
            })
            .await
            .expect("create user");

        let app = build_router(AppState::new(store));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = HttpLeaseClient::with_credentials_and_policy(
            format!("http://{addr}"),
            "worker-admin",
            Sensitive::new(Zeroizing::new("synthetic-helm-worker-pass-123!".to_owned())),
            LoginRetryPolicy::default(),
            CancellationToken::new(),
        )
        .await
        .expect("real server login should mint ML-DSA-65 token");

        if let AuthMode::Credentials(ref creds) = client.auth {
            let slot = creds.token.read().await;
            assert!(
                slot.token
                    .expose_secret()
                    .starts_with(unbak_server::auth::PQC_TOKEN_PREFIX),
                "expected minted ML-DSA-65 bearer token with `unbak_pqt_` prefix"
            );
        } else {
            panic!("expected credential auth mode");
        }

        let leased = client
            .lease_next("worker-e2e-1", None, 60)
            .await
            .expect("POST /api/worker/lease with minted ML-DSA-65 token must return 200");
        assert!(leased.is_none());

        server_task.abort();
    }

    #[tokio::test]
    async fn heartbeat_classifies_409_and_404_as_lease_lost_separately_from_transient_and_auth() {
        let (base_url, _recorded, server_handle) = spawn_mock_http_server(vec![
            http_response("409 Conflict", r#"{"error":{"code":"conflict"}}"#),
            http_response("404 Not Found", r#"{"error":{"code":"not_found"}}"#),
            http_response(
                "503 Service Unavailable",
                r#"{"error":{"code":"unavailable"}}"#,
            ),
            http_response(
                "429 Too Many Requests",
                r#"{"error":{"code":"rate_limited"}}"#,
            ),
            http_response("401 Unauthorized", r#"{"error":{"code":"unauthorized"}}"#),
            http_response("403 Forbidden", r#"{"error":{"code":"forbidden"}}"#),
        ])
        .await;

        let client = HttpLeaseClient::new(&base_url, dummy_token()).expect("client");
        let row_id = Uuid::new_v4();

        let err_409 = client
            .heartbeat(row_id, "worker-1", 60, None)
            .await
            .expect_err("409 must fail as lease lost");
        assert!(matches!(
            err_409,
            WorkerError::ControlPlaneLeaseLost {
                context: "heartbeat",
                status: 409,
                ..
            }
        ));
        assert!(err_409.is_lease_lost());
        assert!(!err_409.is_retryable());
        assert!(!err_409.is_fatal_auth());

        let err_404 = client
            .heartbeat(row_id, "worker-1", 60, None)
            .await
            .expect_err("404 must fail as lease lost");
        assert!(matches!(
            err_404,
            WorkerError::ControlPlaneLeaseLost {
                context: "heartbeat",
                status: 404,
                ..
            }
        ));
        assert!(err_404.is_lease_lost());
        assert!(!err_404.is_retryable());
        assert!(!err_404.is_fatal_auth());

        let err_503 = client
            .heartbeat(row_id, "worker-1", 60, None)
            .await
            .expect_err("503 must fail as transient HTTP error");
        assert!(matches!(
            err_503,
            WorkerError::ControlPlaneHttp {
                context: "heartbeat",
                ..
            }
        ));
        assert!(!err_503.is_lease_lost());
        assert!(err_503.is_retryable());
        assert_eq!(err_503.http_status(), Some(503));

        let err_429 = client
            .heartbeat(row_id, "worker-1", 60, None)
            .await
            .expect_err("429 must fail as transient HTTP error");
        assert!(matches!(
            err_429,
            WorkerError::ControlPlaneHttp {
                context: "heartbeat",
                ..
            }
        ));
        assert!(!err_429.is_lease_lost());
        assert!(err_429.is_retryable());
        assert_eq!(err_429.http_status(), Some(429));

        let err_401 = client
            .heartbeat(row_id, "worker-1", 60, None)
            .await
            .expect_err("401 must fail as fatal auth");
        assert!(err_401.is_fatal_auth());
        assert!(!err_401.is_lease_lost());
        assert_eq!(err_401.http_status(), Some(401));

        let err_403 = client
            .heartbeat(row_id, "worker-1", 60, None)
            .await
            .expect_err("403 must fail as fatal auth");
        assert!(err_403.is_fatal_auth());
        assert!(!err_403.is_lease_lost());
        assert_eq!(err_403.http_status(), Some(403));

        server_handle.await.expect("server join");
    }

    #[tokio::test]
    async fn login_403_surfaces_sanitized_error_envelope_message_and_falls_back_on_invalid_bodies()
    {
        let oversized_message = "x".repeat(MAX_AUTH_ERROR_BODY_BYTES + 128);
        let oversized_body =
            format!(r#"{{"error":{{"code":"forbidden","message":"{oversized_message}"}}}}"#);

        let (base_url, recorded, server_handle) = spawn_mock_http_server(vec![
            // 1. Structured ErrorEnvelope from unbak-server when require_sso_auth is enabled
            http_response(
                "403 Forbidden",
                r#"{"error":{"code":"forbidden","message":"local password sign-in is disabled; sign in with corporate SSO"}}"#,
            ),
            // 2. Control characters in error.message are stripped
            http_response(
                "403 Forbidden",
                "{\"error\":{\"code\":\"forbidden\",\"message\":\"  line1\\r\\nline2\\t\\u0007  \"}}",
            ),
            // 3. Malformed / non-JSON body falls back to Forbidden without leaking raw text
            http_response("403 Forbidden", "<html>raw-proxy-body-must-not-leak</html>"),
            // 4. Oversized (> 4 KiB) body falls back to Forbidden
            http_response("403 Forbidden", &oversized_body),
            // 5. Empty body falls back to Forbidden
            http_response("403 Forbidden", ""),
        ])
        .await;

        let secret_pass = "synthetic-sso-test-pass-never-log";
        let attempt_login = || {
            HttpLeaseClient::with_credentials_and_policy(
                &base_url,
                "admin",
                Sensitive::new(Zeroizing::new(secret_pass.to_owned())),
                fast_retry_policy(),
                CancellationToken::new(),
            )
        };

        // 1. Structured ErrorEnvelope
        let err_sso = attempt_login()
            .await
            .err()
            .expect("403 login with ErrorEnvelope must fail");
        match &err_sso {
            WorkerError::ControlPlaneAuth {
                context,
                status,
                detail,
            } => {
                assert_eq!(*context, "login");
                assert_eq!(*status, 403);
                assert_eq!(
                    detail,
                    "local password sign-in is disabled; sign in with corporate SSO"
                );
            }
            other => panic!("expected ControlPlaneAuth, got {other:?}"),
        }
        assert!(!err_sso.to_string().contains(secret_pass));

        // 2. Control characters stripped
        let err_sanitized = attempt_login()
            .await
            .err()
            .expect("403 login with control chars must fail");
        match &err_sanitized {
            WorkerError::ControlPlaneAuth { detail, .. } => {
                assert_eq!(detail, "line1line2");
                assert!(!detail.chars().any(char::is_control));
            }
            other => panic!("expected ControlPlaneAuth, got {other:?}"),
        }

        // 3. Non-JSON body falls back to Forbidden
        let err_malformed = attempt_login()
            .await
            .err()
            .expect("403 login with non-JSON body must fail");
        match &err_malformed {
            WorkerError::ControlPlaneAuth { detail, .. } => {
                assert_eq!(detail, "Forbidden");
            }
            other => panic!("expected ControlPlaneAuth, got {other:?}"),
        }
        assert!(
            !err_malformed
                .to_string()
                .contains("raw-proxy-body-must-not-leak")
        );

        // 4. Oversized body falls back to Forbidden
        let err_oversized = attempt_login()
            .await
            .err()
            .expect("403 login with oversized body must fail");
        match &err_oversized {
            WorkerError::ControlPlaneAuth { detail, .. } => {
                assert_eq!(detail, "Forbidden");
            }
            other => panic!("expected ControlPlaneAuth, got {other:?}"),
        }

        // 5. Empty body falls back to Forbidden
        let err_empty = attempt_login()
            .await
            .err()
            .expect("403 login with empty body must fail");
        match &err_empty {
            WorkerError::ControlPlaneAuth { detail, .. } => {
                assert_eq!(detail, "Forbidden");
            }
            other => panic!("expected ControlPlaneAuth, got {other:?}"),
        }

        server_handle.await.expect("server join");
        assert_eq!(recorded.lock().expect("lock").len(), 5);
    }
}
