//! Built-in outbound webhook and Slack Block Kit notification dispatcher for `unbak-server`.
//!
//! Security and reliability invariants:
//! - **HTTPS-only in production:** requires `https://` URLs with no embedded credentials.
//! - **SSRF & DNS-rebinding defense:** validates every hostname and every DNS-resolved IP against
//!   [`ProbePolicy`] before opening a socket, and pins the validated [`SocketAddr`]s into the
//!   `reqwest::Client` resolver so DNS rebinding cannot redirect connections to loopback,
//!   link-local, cloud metadata, or private networks.
//! - **Redirects disabled:** configures `reqwest::redirect::Policy::none()` and treats any `3xx`
//!   redirect response as blocked without following it.
//! - **HMAC-SHA256 signing:** signs generic webhook requests with `X-Unbak-Timestamp` and
//!   `X-Unbak-Signature-256: sha256=<hex>` using envelope-encrypted secrets unwrapped on demand
//!   into zeroizing [`unbak_core::SecretBytes`] via [`MetadataStore::unwrap_secret_bytes`].
//! - **Zero PHI / zero secrets on the wire:** payloads include only event metadata, safe summaries,
//!   and Governance Console deep-link paths — never raw sample values, passwords, or key material.
//! - **Bounded attempts & timeouts:** each HTTP attempt is capped at [`NOTIFICATION_HTTP_TIMEOUT`]
//!   (5 seconds), background deliveries retry transient failures up to
//!   [`NOTIFICATION_MAX_RETRIES`] (3) times with exponential backoff, and shutdown cancels
//!   promptly via [`CancellationToken`].

#![forbid(unsafe_code)]

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use hmac::{Hmac, KeyInit as _, Mac as _};
use jiff::Timestamp;
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::net::lookup_host;
use tokio::sync::{Semaphore, mpsc};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::events::{EventSeverity, RealtimeEvent, RealtimeEventKind};
use crate::models::{
    NotificationChannel, NotificationChannelKind, NotificationDelivery, NotificationDeliveryStatus,
};
use crate::probes::{ProbePolicy, validate_probe_hostname, validate_probe_ip};
use crate::store::{MetadataStore, sanitize_error_detail};

type HmacSha256 = Hmac<Sha256>;

/// Maximum wall-clock duration allowed per outbound webhook HTTP attempt (5 seconds).
pub const NOTIFICATION_HTTP_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum duration allocated to DNS resolution + TCP/TLS handshake within a single attempt.
const NOTIFICATION_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// Maximum number of exponential-backoff retries after an initial transient failure (4 attempts total).
pub const NOTIFICATION_MAX_RETRIES: u32 = 3;

/// Default base delay for exponential-backoff retries (`250 ms` -> `500 ms` -> `1000 ms`).
pub const DEFAULT_NOTIFICATION_BASE_BACKOFF: Duration = Duration::from_millis(250);

/// Default maximum number of concurrent outbound webhook/Slack deliveries in flight.
pub const DEFAULT_NOTIFICATION_MAX_CONCURRENCY: usize = 8;

/// Configuration governing the background notification dispatcher and synchronous test deliveries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotificationDispatcherConfig {
    /// SSRF network policy shared with connection/sink test probes.
    pub probe_policy: ProbePolicy,
    /// Base backoff duration doubled on each retry (`base * 2^retry_index`).
    pub base_backoff: Duration,
    /// Maximum retries after the first attempt on transient errors.
    pub max_retries: u32,
    /// Maximum number of concurrent outbound deliveries in flight.
    pub max_concurrency: usize,
    /// Per-attempt HTTP timeout cap (never exceeds [`NOTIFICATION_HTTP_TIMEOUT`] in production).
    pub request_timeout: Duration,
    /// Test-only escape hatch allowing `http://` URLs against ephemeral localhost mock servers.
    /// Always `false` in production.
    pub allow_http_for_tests: bool,
}

impl Default for NotificationDispatcherConfig {
    fn default() -> Self {
        Self::production(ProbePolicy::strict())
    }
}

impl NotificationDispatcherConfig {
    /// Strict production configuration with `https://`-only URLs, 5 s per-attempt timeout, and up
    /// to 3 exponential-backoff retries.
    #[must_use]
    pub const fn production(probe_policy: ProbePolicy) -> Self {
        Self {
            probe_policy,
            base_backoff: DEFAULT_NOTIFICATION_BASE_BACKOFF,
            max_retries: NOTIFICATION_MAX_RETRIES,
            max_concurrency: DEFAULT_NOTIFICATION_MAX_CONCURRENCY,
            request_timeout: NOTIFICATION_HTTP_TIMEOUT,
            allow_http_for_tests: false,
        }
    }
}

/// Compute the `X-Unbak-Signature-256` header value (`sha256=<hex>`) over `"{timestamp}.{body}"`.
#[must_use]
pub fn compute_webhook_signature(secret: &[u8], timestamp: &str, body: &[u8]) -> Option<String> {
    let mut mac = HmacSha256::new_from_slice(secret).ok()?;
    mac.update(timestamp.as_bytes());
    mac.update(b".");
    mac.update(body);
    let digest = mac.finalize().into_bytes();
    Some(format!("sha256={}", hex::encode(digest)))
}

/// Map a [`RealtimeEvent`] to a safe Governance Console relative deep-link path.
#[must_use]
pub fn console_path_for_event(event: &RealtimeEvent) -> String {
    match event.kind {
        RealtimeEventKind::RunStarted
        | RealtimeEventKind::RunUpdated
        | RealtimeEventKind::RunCommitted
        | RealtimeEventKind::RunFailed
        | RealtimeEventKind::RunAborted => {
            format!("/pipelines?runId={}", event.resource_id)
        }
        RealtimeEventKind::SchemaDriftDetected => "/catalog?view=changes".to_owned(),
        RealtimeEventKind::PolicyVersionSubmitted
        | RealtimeEventKind::PolicyVersionApproved
        | RealtimeEventKind::PolicyVersionRejected => {
            if let Some(ref policy_id) = event.parent_id {
                format!("/approvals?policyId={policy_id}")
            } else {
                "/approvals".to_owned()
            }
        }
        _ => format!("/{}", event.screen),
    }
}

/// Build the metadata-only JSON payload for a `generic_webhook` target.
///
/// Never includes raw sample values, PHI, passwords, or key material.
#[must_use]
pub fn build_generic_webhook_payload(
    event: &RealtimeEvent,
    delivery_id: Uuid,
    is_test: bool,
) -> Value {
    json!({
        "delivery_id": delivery_id,
        "event_id": event.id,
        "event_kind": event.kind,
        "severity": event.severity,
        "occurred_at": event.occurred_at,
        "screen": event.screen,
        "console_path": console_path_for_event(event),
        "actor_username": event.actor_username,
        "actor_role": event.actor_role,
        "resource_kind": event.resource_kind,
        "resource_id": event.resource_id,
        "parent_id": event.parent_id,
        "summary": event.summary,
        "is_test": is_test,
    })
}

/// Build a native Slack Block Kit JSON payload for a `slack_webhook` target.
///
/// Never includes raw sample values, PHI, passwords, or key material.
#[must_use]
pub fn build_slack_webhook_payload(event: &RealtimeEvent, is_test: bool) -> Value {
    let severity_label = match event.severity {
        EventSeverity::Info => "Info",
        EventSeverity::Success => "Success",
        EventSeverity::Warning => "Warning",
    };
    let kind_label = serde_json::to_value(event.kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("{:?}", event.kind));
    let header_text = if is_test {
        format!("unbak Test Alert: {kind_label}")
    } else {
        format!("unbak Alert: {kind_label}")
    };
    let console_path = console_path_for_event(event);
    let fallback_text = format!("[{severity_label}] {} ({console_path})", event.summary);

    json!({
        "text": fallback_text,
        "blocks": [
            {
                "type": "header",
                "text": {
                    "type": "plain_text",
                    "text": header_text,
                    "emoji": false
                }
            },
            {
                "type": "section",
                "text": {
                    "type": "mrkdwn",
                    "text": event.summary
                }
            },
            {
                "type": "section",
                "fields": [
                    {
                        "type": "mrkdwn",
                        "text": format!("*Event:*\n`{kind_label}`")
                    },
                    {
                        "type": "mrkdwn",
                        "text": format!("*Severity:*\n{severity_label}")
                    },
                    {
                        "type": "mrkdwn",
                        "text": format!("*Resource:*\n`{}:{}`", event.resource_kind, event.resource_id)
                    },
                    {
                        "type": "mrkdwn",
                        "text": format!("*Actor:*\n`{}` ({})", event.actor_username, event.actor_role)
                    }
                ]
            },
            {
                "type": "context",
                "elements": [
                    {
                        "type": "mrkdwn",
                        "text": format!("Console path: `{console_path}` · Occurred at `{}`", event.occurred_at)
                    }
                ]
            }
        ]
    })
}

enum TargetValidationError {
    Blocked(String),
    Transient(String),
}

struct ValidatedTarget {
    url: reqwest::Url,
    host: String,
    addrs: Vec<SocketAddr>,
}

async fn validate_and_resolve_target(
    raw_url: &str,
    config: NotificationDispatcherConfig,
) -> std::result::Result<ValidatedTarget, TargetValidationError> {
    let parsed = reqwest::Url::parse(raw_url.trim())
        .map_err(|_| TargetValidationError::Blocked("malformed webhook URL".to_owned()))?;
    let scheme_ok =
        parsed.scheme() == "https" || (config.allow_http_for_tests && parsed.scheme() == "http");
    if !scheme_ok {
        return Err(TargetValidationError::Blocked(
            "webhook target must use https://".to_owned(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(TargetValidationError::Blocked(
            "webhook URL must not contain embedded credentials".to_owned(),
        ));
    }
    let raw_host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| TargetValidationError::Blocked("webhook URL missing host".to_owned()))?;
    let host = raw_host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(raw_host)
        .to_owned();
    let port = parsed.port_or_known_default().unwrap_or(443);

    if let Err(reason) = validate_probe_hostname(&host, config.probe_policy) {
        return Err(TargetValidationError::Blocked(format!(
            "target blocked by SSRF policy ({reason})"
        )));
    }

    let lookup_budget = config.request_timeout.min(NOTIFICATION_CONNECT_TIMEOUT);
    let resolved: Vec<SocketAddr> =
        match timeout(lookup_budget, lookup_host((host.as_str(), port))).await {
            Ok(Ok(addrs)) => addrs.collect(),
            Ok(Err(err)) => {
                return Err(TargetValidationError::Transient(format!(
                    "DNS resolution failed ({})",
                    err.kind()
                )));
            }
            Err(_) => {
                return Err(TargetValidationError::Transient(
                    "DNS resolution timed out".to_owned(),
                ));
            }
        };

    if resolved.is_empty() {
        return Err(TargetValidationError::Transient(
            "DNS resolution returned no addresses".to_owned(),
        ));
    }

    for addr in &resolved {
        if let Err(reason) = validate_probe_ip(addr.ip(), config.probe_policy) {
            return Err(TargetValidationError::Blocked(format!(
                "resolved address blocked by SSRF policy ({reason})"
            )));
        }
    }

    Ok(ValidatedTarget {
        url: parsed,
        host,
        addrs: resolved,
    })
}

enum AttemptOutcome {
    Delivered(u16),
    Blocked {
        http_status: Option<u16>,
        detail: String,
    },
    FailedPermanent {
        http_status: Option<u16>,
        detail: String,
    },
    Retryable {
        http_status: Option<u16>,
        detail: String,
    },
}

async fn send_single_attempt(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    event: &RealtimeEvent,
    delivery_id: Uuid,
    is_test: bool,
    config: NotificationDispatcherConfig,
) -> AttemptOutcome {
    let target = match validate_and_resolve_target(&channel.url, config).await {
        Ok(t) => t,
        Err(TargetValidationError::Blocked(detail)) => {
            return AttemptOutcome::Blocked {
                http_status: None,
                detail,
            };
        }
        Err(TargetValidationError::Transient(detail)) => {
            return AttemptOutcome::Retryable {
                http_status: None,
                detail,
            };
        }
    };

    let payload = match channel.kind {
        NotificationChannelKind::GenericWebhook => {
            build_generic_webhook_payload(event, delivery_id, is_test)
        }
        NotificationChannelKind::SlackWebhook => build_slack_webhook_payload(event, is_test),
    };
    let body_bytes = match serde_json::to_vec(&payload) {
        Ok(bytes) => bytes,
        Err(err) => {
            tracing::warn!(
                channel_id = %channel.id,
                error = %err,
                "failed to serialize outbound notification payload"
            );
            return AttemptOutcome::FailedPermanent {
                http_status: None,
                detail: "failed to serialize notification payload".to_owned(),
            };
        }
    };

    let timestamp = Timestamp::now().as_second().to_string();
    let signature_header = if channel.kind == NotificationChannelKind::GenericWebhook
        && let Some(secret_id) = channel.secret_id
    {
        match store.unwrap_secret_bytes(secret_id).await {
            Ok(secret_bytes) => {
                match compute_webhook_signature(
                    secret_bytes.expose_secret(),
                    &timestamp,
                    &body_bytes,
                ) {
                    Some(sig) => Some(sig),
                    None => {
                        return AttemptOutcome::FailedPermanent {
                            http_status: None,
                            detail: "failed to compute HMAC-SHA256 webhook signature".to_owned(),
                        };
                    }
                }
            }
            Err(err) => {
                tracing::warn!(
                    channel_id = %channel.id,
                    secret_id = %secret_id,
                    error = %err,
                    "failed to unwrap webhook signing secret"
                );
                let detail = match err {
                    crate::error::ServerError::NotFound { .. } => {
                        "bound webhook signing secret was not found".to_owned()
                    }
                    _ => "failed to unwrap webhook signing secret".to_owned(),
                };
                return AttemptOutcome::FailedPermanent {
                    http_status: None,
                    detail,
                };
            }
        }
    } else {
        None
    };

    let per_attempt_timeout = config.request_timeout.min(NOTIFICATION_HTTP_TIMEOUT);
    let client = match reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(per_attempt_timeout)
        .connect_timeout(per_attempt_timeout.min(NOTIFICATION_CONNECT_TIMEOUT))
        .resolve_to_addrs(&target.host, &target.addrs)
        .user_agent(concat!("unbak-server/", env!("CARGO_PKG_VERSION")))
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            tracing::warn!(
                channel_id = %channel.id,
                error = %err,
                "failed to build outbound notification HTTP client"
            );
            return AttemptOutcome::FailedPermanent {
                http_status: None,
                detail: "failed to build outbound HTTP client".to_owned(),
            };
        }
    };

    let event_kind_header = serde_json::to_value(event.kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "unknown".to_owned());

    let mut req_builder = client
        .post(target.url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header("X-Unbak-Timestamp", &timestamp)
        .header("X-Unbak-Event", &event_kind_header)
        .header("X-Unbak-Delivery", delivery_id.to_string())
        .body(body_bytes);

    if let Some(sig) = signature_header {
        req_builder = req_builder.header("X-Unbak-Signature-256", sig);
    }

    match req_builder.send().await {
        Ok(resp) => {
            let status = resp.status();
            let code = status.as_u16();
            if status.is_success() {
                AttemptOutcome::Delivered(code)
            } else if status.is_redirection() {
                AttemptOutcome::Blocked {
                    http_status: Some(code),
                    detail: format!(
                        "HTTP redirect ({code}) rejected; automatic redirects are disabled by webhook policy"
                    ),
                }
            } else if code == 429 || status.is_server_error() {
                AttemptOutcome::Retryable {
                    http_status: Some(code),
                    detail: format!("remote endpoint returned HTTP {code}"),
                }
            } else {
                AttemptOutcome::FailedPermanent {
                    http_status: Some(code),
                    detail: format!("remote endpoint rejected request with HTTP {code}"),
                }
            }
        }
        Err(err) => {
            let detail = if err.is_timeout() {
                format!(
                    "request timed out after {} s",
                    per_attempt_timeout.as_secs()
                )
            } else if err.is_connect() {
                "failed to connect to remote webhook endpoint".to_owned()
            } else {
                "outbound webhook HTTP transport error".to_owned()
            };
            AttemptOutcome::Retryable {
                http_status: None,
                detail,
            }
        }
    }
}

/// Deliver a [`RealtimeEvent`] to a single [`NotificationChannel`] with exponential-backoff
/// retries, recording the final [`NotificationDelivery`] in `store`.
pub async fn deliver_to_channel(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    event: &RealtimeEvent,
    is_test: bool,
    config: NotificationDispatcherConfig,
    shutdown: &CancellationToken,
) -> NotificationDelivery {
    let delivery_id = Uuid::new_v4();
    let max_attempts = if is_test {
        1
    } else {
        config.max_retries.saturating_add(1)
    };

    let mut attempts = 0u32;
    let mut final_status = NotificationDeliveryStatus::Failed;
    let mut final_http_status = None;
    let mut final_error: Option<String> = None;

    for attempt_idx in 0..max_attempts {
        if attempt_idx > 0 {
            let shift = attempt_idx.saturating_sub(1).min(6);
            let multiplier = 1u32.checked_shl(shift).unwrap_or(64);
            let delay = config.base_backoff.saturating_mul(multiplier);
            tokio::select! {
                biased;
                () = shutdown.cancelled() => {
                    final_error = Some("delivery cancelled during server shutdown".to_owned());
                    break;
                }
                () = tokio::time::sleep(delay) => {}
            }
        }

        attempts = attempt_idx + 1;
        match send_single_attempt(store, channel, event, delivery_id, is_test, config).await {
            AttemptOutcome::Delivered(code) => {
                final_status = NotificationDeliveryStatus::Delivered;
                final_http_status = Some(code);
                final_error = None;
                break;
            }
            AttemptOutcome::Blocked {
                http_status,
                detail,
            } => {
                final_status = NotificationDeliveryStatus::Blocked;
                final_http_status = http_status;
                final_error = Some(sanitize_error_detail(&detail));
                break;
            }
            AttemptOutcome::FailedPermanent {
                http_status,
                detail,
            } => {
                final_status = NotificationDeliveryStatus::Failed;
                final_http_status = http_status;
                final_error = Some(sanitize_error_detail(&detail));
                break;
            }
            AttemptOutcome::Retryable {
                http_status,
                detail,
            } => {
                final_status = NotificationDeliveryStatus::Failed;
                final_http_status = http_status;
                final_error = Some(sanitize_error_detail(&detail));
            }
        }
    }

    let delivery = NotificationDelivery {
        id: delivery_id,
        channel_id: channel.id,
        channel_name: channel.name.clone(),
        channel_kind: channel.kind,
        event_id: event.id,
        event_kind: event.kind,
        is_test,
        status: final_status,
        http_status: final_http_status,
        attempts: attempts.max(1),
        error_detail: final_error,
        attempted_at: Timestamp::now(),
    };

    if let Err(err) = store.record_notification_delivery(delivery.clone()).await {
        tracing::warn!(
            channel_id = %channel.id,
            delivery_id = %delivery.id,
            error = %err,
            "failed to record notification delivery log entry"
        );
    }

    delivery
}

/// Execute a synchronous single-attempt test delivery for `channel` (used by
/// `POST /api/notifications/channels/{id}/test`) and persist the resulting delivery record.
pub async fn send_test_notification(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    actor_id: Option<Uuid>,
    actor_username: String,
    actor_role: String,
    config: NotificationDispatcherConfig,
) -> NotificationDelivery {
    let event_kind = channel
        .events
        .first()
        .copied()
        .unwrap_or(RealtimeEventKind::RunFailed);
    let synthetic_event = RealtimeEvent {
        id: Uuid::new_v4(),
        seq: 0,
        occurred_at: Timestamp::now(),
        kind: event_kind,
        screen: event_kind.default_screen().to_owned(),
        actor_id,
        actor_username,
        actor_role,
        resource_kind: "notification_channel".to_owned(),
        resource_id: channel.id.to_string(),
        parent_id: None,
        summary: format!(
            "Test notification for channel \"{}\" from unbak Governance Console",
            channel.name
        ),
        affected_user_ids: None,
        severity: EventSeverity::Info,
    };
    let noop_shutdown = CancellationToken::new();
    deliver_to_channel(
        store,
        channel,
        &synthetic_event,
        true,
        config,
        &noop_shutdown,
    )
    .await
}

/// Spawn the background Tokio notification dispatcher loop.
///
/// Consumes every [`RealtimeEvent`] forwarded by [`crate::events::EventHub::publish`] (even when
/// zero WebSocket browser clients are connected), fans out to matching enabled
/// [`NotificationChannel`]s with bounded concurrency, and exits cleanly when `shutdown` cancels.
pub fn spawn_notification_dispatcher(
    store: Arc<dyn MetadataStore>,
    mut rx: mpsc::Receiver<RealtimeEvent>,
    shutdown: CancellationToken,
    config: NotificationDispatcherConfig,
) -> tokio::task::JoinHandle<()> {
    let max_concurrency = config.max_concurrency.max(1);
    let semaphore = Arc::new(Semaphore::new(max_concurrency));

    tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                () = shutdown.cancelled() => {
                    tracing::info!("notification dispatcher stopping on shutdown");
                    break;
                }
                maybe_event = rx.recv() => {
                    let Some(event) = maybe_event else {
                        tracing::info!("notification dispatch queue closed; stopping dispatcher");
                        break;
                    };

                    let channels = match store.list_notification_channels().await {
                        Ok(list) => list,
                        Err(err) => {
                            tracing::warn!(
                                event_id = %event.id,
                                error = %err,
                                "failed to load notification channels for event dispatch"
                            );
                            continue;
                        }
                    };

                    for channel in channels {
                        if !channel.enabled || !channel.events.contains(&event.kind) {
                            continue;
                        }
                        let permit = tokio::select! {
                            biased;
                            () = shutdown.cancelled() => break,
                            acquired = Arc::clone(&semaphore).acquire_owned() => {
                                match acquired {
                                    Ok(p) => p,
                                    Err(_) => break,
                                }
                            }
                        };
                        let store_clone = Arc::clone(&store);
                        let event_clone = event.clone();
                        let shutdown_clone = shutdown.clone();
                        tokio::spawn(async move {
                            let _permit = permit;
                            let delivery = deliver_to_channel(
                                store_clone.as_ref(),
                                &channel,
                                &event_clone,
                                false,
                                config,
                                &shutdown_clone,
                            )
                            .await;
                            if delivery.status != NotificationDeliveryStatus::Delivered {
                                tracing::warn!(
                                    channel_id = %channel.id,
                                    delivery_id = %delivery.id,
                                    status = ?delivery.status,
                                    http_status = ?delivery.http_status,
                                    attempts = delivery.attempts,
                                    "outbound notification delivery did not succeed"
                                );
                            }
                        });
                    }
                }
            }
        }
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::State as AxumState;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::post;
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    use super::*;
    use crate::auth::{AuthUser, hash_password, secret_string};
    use crate::events::{EventHub, RealtimeEventDraft};
    use crate::models::{CreateSecretRequest, Role};
    use crate::store::NewUser;
    use crate::store_memory::InMemoryStore;

    #[derive(Clone)]
    struct CapturedRequest {
        headers: HeaderMap,
        body: Bytes,
    }

    fn test_channel(
        kind: NotificationChannelKind,
        url: String,
        events: Vec<RealtimeEventKind>,
        secret_id: Option<Uuid>,
    ) -> NotificationChannel {
        let now = Timestamp::now();
        NotificationChannel {
            id: Uuid::new_v4(),
            name: "test-channel".to_owned(),
            kind,
            url,
            events,
            enabled: true,
            secret_id,
            created_at: now,
            updated_at: now,
        }
    }

    fn test_event(kind: RealtimeEventKind) -> RealtimeEvent {
        RealtimeEvent {
            id: Uuid::new_v4(),
            seq: 42,
            occurred_at: Timestamp::now(),
            kind,
            screen: kind.default_screen().to_owned(),
            actor_id: Some(Uuid::new_v4()),
            actor_username: "ops.user".to_owned(),
            actor_role: "operator".to_owned(),
            resource_kind: "run".to_owned(),
            resource_id: Uuid::new_v4().to_string(),
            parent_id: None,
            summary: format!("Synthetic event {kind:?} for testing"),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        }
    }

    fn fast_loopback_config() -> NotificationDispatcherConfig {
        NotificationDispatcherConfig {
            probe_policy: ProbePolicy::allow_loopback_for_tests(),
            base_backoff: Duration::from_millis(10),
            max_retries: NOTIFICATION_MAX_RETRIES,
            max_concurrency: 4,
            request_timeout: Duration::from_secs(2),
            allow_http_for_tests: true,
        }
    }

    async fn create_admin_and_secret(store: &InMemoryStore) -> (AuthUser, Uuid, Vec<u8>) {
        let admin_profile = store
            .create_user(NewUser {
                username: "notif.admin".to_owned(),
                display_name: "Notification Admin".to_owned(),
                password_hash: hash_password(&secret_string("admin-pass-123")).expect("hash"),
                roles: vec![Role::Admin],
            })
            .await
            .expect("create admin");
        let admin = AuthUser {
            profile: admin_profile,
        };
        let secret_ref = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    name: "webhook-hmac-signing".to_owned(),
                    purpose: "webhook_signing".to_owned(),
                    kek_id: Some("default-kek".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create secret");
        let raw_bytes = store
            .unwrap_secret_bytes(secret_ref.id)
            .await
            .expect("unwrap secret");
        (admin, secret_ref.id, raw_bytes.expose_secret().to_vec())
    }

    #[tokio::test]
    async fn generic_webhook_signs_hmac_sha256_and_slack_sends_block_kit() {
        let store = Arc::new(InMemoryStore::new());
        let (_admin, secret_id, secret_bytes) = create_admin_and_secret(&store).await;

        let captured: Arc<Mutex<Vec<CapturedRequest>>> = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route(
                "/hook",
                post({
                    let captured = Arc::clone(&captured);
                    move |headers: HeaderMap, body: Bytes| {
                        let captured = Arc::clone(&captured);
                        async move {
                            captured
                                .lock()
                                .await
                                .push(CapturedRequest { headers, body });
                            StatusCode::OK
                        }
                    }
                }),
            )
            .route(
                "/slack",
                post({
                    let captured = Arc::clone(&captured);
                    move |headers: HeaderMap, body: Bytes| {
                        let captured = Arc::clone(&captured);
                        async move {
                            captured
                                .lock()
                                .await
                                .push(CapturedRequest { headers, body });
                            StatusCode::OK
                        }
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let shutdown = CancellationToken::new();
        let cfg = fast_loopback_config();

        // 1. Generic signed webhook
        let generic_channel = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/hook"),
            vec![RealtimeEventKind::RunFailed],
            Some(secret_id),
        );
        let event = test_event(RealtimeEventKind::RunFailed);
        let delivery = deliver_to_channel(
            store.as_ref(),
            &generic_channel,
            &event,
            false,
            cfg,
            &shutdown,
        )
        .await;
        assert_eq!(delivery.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(delivery.http_status, Some(200));
        assert_eq!(delivery.attempts, 1);

        // 2. Slack Block Kit webhook
        let slack_channel = test_channel(
            NotificationChannelKind::SlackWebhook,
            format!("http://{addr}/slack"),
            vec![RealtimeEventKind::SchemaDriftDetected],
            None,
        );
        let drift_event = test_event(RealtimeEventKind::SchemaDriftDetected);
        let slack_delivery = deliver_to_channel(
            store.as_ref(),
            &slack_channel,
            &drift_event,
            false,
            cfg,
            &shutdown,
        )
        .await;
        assert_eq!(slack_delivery.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(slack_delivery.http_status, Some(200));

        let reqs = captured.lock().await;
        assert_eq!(reqs.len(), 2);

        // Verify HMAC-SHA256 signature on generic webhook
        let ts = reqs[0]
            .headers
            .get("x-unbak-timestamp")
            .expect("timestamp header")
            .to_str()
            .expect("str");
        let sig = reqs[0]
            .headers
            .get("x-unbak-signature-256")
            .expect("sig header")
            .to_str()
            .expect("str");
        let expected_sig =
            compute_webhook_signature(&secret_bytes, ts, &reqs[0].body).expect("sig");
        assert_eq!(sig, expected_sig);
        let generic_json: Value = serde_json::from_slice(&reqs[0].body).expect("json");
        assert_eq!(generic_json["event_kind"], "run_failed");
        assert!(
            generic_json["console_path"]
                .as_str()
                .expect("console_path")
                .starts_with("/pipelines")
        );

        // Verify Slack Block Kit payload
        let slack_json: Value = serde_json::from_slice(&reqs[1].body).expect("slack json");
        assert!(slack_json["text"].is_string());
        assert!(slack_json["blocks"].is_array());
        assert!(!slack_json["blocks"].as_array().unwrap().is_empty());

        server_handle.abort();
    }

    #[tokio::test]
    async fn retries_transient_502_up_to_three_times() {
        let store = Arc::new(InMemoryStore::new());
        let flaky_hits = Arc::new(AtomicUsize::new(0));
        let always_fail_hits = Arc::new(AtomicUsize::new(0));

        let app = Router::new()
            .route(
                "/flaky",
                post({
                    let hits = Arc::clone(&flaky_hits);
                    move || {
                        let hits = Arc::clone(&hits);
                        async move {
                            let n = hits.fetch_add(1, Ordering::SeqCst);
                            if n < 2 {
                                StatusCode::BAD_GATEWAY
                            } else {
                                StatusCode::OK
                            }
                        }
                    }
                }),
            )
            .route(
                "/down",
                post({
                    let hits = Arc::clone(&always_fail_hits);
                    move || {
                        let hits = Arc::clone(&hits);
                        async move {
                            hits.fetch_add(1, Ordering::SeqCst);
                            StatusCode::BAD_GATEWAY
                        }
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let shutdown = CancellationToken::new();
        let cfg = fast_loopback_config();
        let event = test_event(RealtimeEventKind::RunFailed);

        // Succeeds on attempt 3 after two 502 responses
        let flaky_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/flaky"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        let d1 = deliver_to_channel(store.as_ref(), &flaky_ch, &event, false, cfg, &shutdown).await;
        assert_eq!(d1.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(d1.http_status, Some(200));
        assert_eq!(d1.attempts, 3);
        assert_eq!(flaky_hits.load(Ordering::SeqCst), 3);

        // Fails after 4 total attempts (1 initial + 3 retries)
        let down_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/down"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        let d2 = deliver_to_channel(store.as_ref(), &down_ch, &event, false, cfg, &shutdown).await;
        assert_eq!(d2.status, NotificationDeliveryStatus::Failed);
        assert_eq!(d2.http_status, Some(502));
        assert_eq!(d2.attempts, 4);
        assert_eq!(always_fail_hits.load(Ordering::SeqCst), 4);

        server_handle.abort();
    }

    #[tokio::test]
    async fn blocks_ssrf_targets_and_never_follows_http_redirects() {
        let store = Arc::new(InMemoryStore::new());
        let shutdown = CancellationToken::new();
        let strict_cfg = NotificationDispatcherConfig::production(ProbePolicy::strict());
        let event = test_event(RealtimeEventKind::RunFailed);

        for blocked_url in [
            "https://127.0.0.1/hook",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.1/hook",
            "http://example.com/hook",
        ] {
            let ch = test_channel(
                NotificationChannelKind::GenericWebhook,
                blocked_url.to_owned(),
                vec![RealtimeEventKind::RunFailed],
                None,
            );
            let d =
                deliver_to_channel(store.as_ref(), &ch, &event, false, strict_cfg, &shutdown).await;
            assert_eq!(
                d.status,
                NotificationDeliveryStatus::Blocked,
                "expected {blocked_url} to be blocked"
            );
            assert_eq!(d.http_status, None);
            assert_eq!(d.attempts, 1);
        }

        // Redirect test: 302 pointing to another local endpoint must NOT be followed
        let redirect_target_hits = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let redirect_location = format!("http://{addr}/internal-secret");

        let app = Router::new()
            .route(
                "/redirect",
                post({
                    let loc = redirect_location.clone();
                    move || {
                        let loc = loc.clone();
                        async move {
                            (StatusCode::FOUND, [(axum::http::header::LOCATION, loc)])
                                .into_response()
                        }
                    }
                }),
            )
            .route(
                "/internal-secret",
                post(|AxumState(hits): AxumState<Arc<AtomicUsize>>| async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                })
                .get(|AxumState(hits): AxumState<Arc<AtomicUsize>>| async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }),
            )
            .with_state(Arc::clone(&redirect_target_hits));

        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let redirect_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/redirect"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        let d = deliver_to_channel(
            store.as_ref(),
            &redirect_ch,
            &event,
            false,
            fast_loopback_config(),
            &shutdown,
        )
        .await;
        assert_eq!(d.status, NotificationDeliveryStatus::Blocked);
        assert_eq!(d.http_status, Some(302));
        assert_eq!(d.attempts, 1);
        assert_eq!(redirect_target_hits.load(Ordering::SeqCst), 0);

        server_handle.abort();
    }

    #[tokio::test]
    async fn event_hub_forwards_to_notification_queue_with_zero_ws_subscribers() {
        let hub = EventHub::new();
        let mut rx = hub
            .take_notification_receiver()
            .expect("notification receiver available once");
        assert!(hub.take_notification_receiver().is_none());

        for kind in [
            RealtimeEventKind::RunFailed,
            RealtimeEventKind::SchemaDriftDetected,
            RealtimeEventKind::PolicyVersionSubmitted,
        ] {
            hub.publish(RealtimeEventDraft {
                kind,
                actor_id: None,
                actor_username: "system".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: Uuid::new_v4().to_string(),
                parent_id: None,
                summary: format!("Event {kind:?}"),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            });
        }

        let e1 = timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("e1 timeout")
            .expect("e1");
        let e2 = timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("e2 timeout")
            .expect("e2");
        let e3 = timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("e3 timeout")
            .expect("e3");
        assert_eq!(e1.kind, RealtimeEventKind::RunFailed);
        assert_eq!(e2.kind, RealtimeEventKind::SchemaDriftDetected);
        assert_eq!(e3.kind, RealtimeEventKind::PolicyVersionSubmitted);
    }

    #[tokio::test]
    async fn ipv6_brackets_are_stripped_and_secret_unwrap_errors_are_sanitized() {
        // Strict policy blocks bracketed IPv6 loopback before lookup_host.
        let strict_res = validate_and_resolve_target(
            "https://[::1]:8443/hooks/test",
            NotificationDispatcherConfig::default(),
        )
        .await;
        assert!(matches!(strict_res, Err(TargetValidationError::Blocked(_))));

        // Loopback test policy strips brackets cleanly so lookup_host / resolve_to_addrs get `::1`.
        let loopback_res =
            validate_and_resolve_target("http://[::1]:8443/hooks/test", fast_loopback_config())
                .await;
        if let Ok(target) = loopback_res {
            assert_eq!(target.host, "::1");
            assert!(target.addrs.iter().all(|a| a.ip().is_loopback()));
        }

        // Missing signing secret produces a sanitized error detail without leaking the secret UUID.
        let store = Arc::new(InMemoryStore::new());
        let missing_secret_id = Uuid::new_v4();
        let ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            "http://127.0.0.1:9/hook".to_owned(),
            vec![RealtimeEventKind::RunFailed],
            Some(missing_secret_id),
        );
        let delivery = deliver_to_channel(
            store.as_ref(),
            &ch,
            &test_event(RealtimeEventKind::RunFailed),
            true,
            fast_loopback_config(),
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(delivery.status, NotificationDeliveryStatus::Failed);
        let detail = delivery.error_detail.as_deref().unwrap_or("");
        assert_eq!(detail, "bound webhook signing secret was not found");
        assert!(!detail.contains(&missing_secret_id.to_string()));
    }
}
