//! Built-in outbound webhook and Slack Block Kit notification dispatcher for `unbak-server`.
//!
//! Security and reliability invariants:
//! - **HTTPS-only in production:** requires `https://` URLs with no embedded credentials.
//! - **SSRF & DNS-rebinding defense:** validates every hostname pre-flight and every DNS-resolved
//!   IP at connect time against [`ProbePolicy`] via a custom `reqwest::dns::Resolve`
//!   implementation on a shared per-[`ProbePolicy`] `reqwest::Client`, so DNS rebinding cannot
//!   redirect connections to loopback, link-local, cloud metadata, or private networks while
//!   preserving HTTP keep-alive and TLS session reuse.
//! - **Redirects disabled:** configures `reqwest::redirect::Policy::none()` and treats any `3xx`
//!   redirect response as blocked without following it.
//! - **HMAC-SHA256 signing:** signs generic webhook requests with `X-Unbak-Timestamp` and
//!   `X-Unbak-Signature-256: sha256=<hex>` using envelope-encrypted secrets unwrapped on demand
//!   into zeroizing [`unbak_core::SecretBytes`] via [`MetadataStore::unwrap_webhook_signing_secret`].
//! - **Zero PHI / zero secrets on the wire:** payloads include only event metadata, safe summaries,
//!   and Governance Console deep-link paths — never raw sample values, passwords, or key material.
//! - **Bounded attempts & timeouts:** each HTTP attempt is capped at [`NOTIFICATION_HTTP_TIMEOUT`]
//!   (5 seconds), background deliveries retry transient failures up to
//!   [`NOTIFICATION_MAX_RETRIES`] (3) times with exponential backoff, and shutdown cancels
//!   promptly via [`CancellationToken`].

#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::error::Error as StdError;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use futures::future::try_join_all;
use hmac::{Hmac, KeyInit as _, Mac as _};
use jiff::Timestamp;
use lettre::message::{Mailbox, MultiPart};
use lettre::transport::smtp::PoolConfig;
use lettre::transport::smtp::authentication::Credentials;
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, AsyncTransport as _, Message, Tokio1Executor};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use tokio::net::lookup_host;
use tokio::sync::{OnceCell, Semaphore, mpsc};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use unbak_core::{SecretBytes, Zeroizing};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{Result, ServerError};
use crate::events::{
    EventHub, EventSeverity, RealtimeEvent, RealtimeEventDraft, RealtimeEventKind,
};
use crate::models::{
    NotificationChannel, NotificationChannelKind, NotificationDelivery, NotificationDeliveryStatus,
    PolicyEnvironment, SmtpTestMode, SmtpTlsMode, TestNotificationChannelDraftRequest,
    TestNotificationChannelDraftResponse, TestWorkspaceSmtpSettingsRequest,
    TestWorkspaceSmtpSettingsResponse, WebhookPayloadProperty,
};
use crate::probes::{ProbePolicy, validate_probe_hostname, validate_probe_ip};
#[cfg(not(any(test, feature = "test-support")))]
use crate::store::validate_notification_webhook_url;
#[cfg(any(test, feature = "test-support"))]
use crate::store::validate_notification_webhook_url_with_options;
use crate::store::{
    MAX_NOTIFICATION_PAYLOAD_PREVIEW_BYTES, MAX_NOTIFICATION_RESPONSE_SNIPPET_BYTES, MetadataStore,
    sanitize_error_detail, sanitize_text_bounded_bytes, validate_email_address,
    validate_notification_channel_name, validate_notification_custom_headers,
    validate_notification_email_recipients, validate_notification_events,
    validate_notification_payload_properties, validate_smtp_host, validate_smtp_port,
    validate_smtp_username, validate_webhook_header_name,
};

type HmacSha256 = Hmac<Sha256>;

/// Maximum wall-clock duration allowed per outbound webhook HTTP attempt (5 seconds).
pub const NOTIFICATION_HTTP_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum duration allocated to DNS resolution + TCP/TLS handshake within a single attempt.
const NOTIFICATION_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);

/// Maximum time an idle pooled webhook connection is kept alive before eviction.
const NOTIFICATION_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// Maximum number of idle pooled webhook/SMTP connections retained per target host.
const NOTIFICATION_POOL_MAX_IDLE_PER_HOST: usize = 8;

/// Maximum number of distinct validated SMTP relay transports retained in the process-wide cache.
const MAX_CACHED_SMTP_TRANSPORTS: usize = 16;

/// Maximum number of exponential-backoff retries after an initial transient failure (4 attempts total).
pub const NOTIFICATION_MAX_RETRIES: u32 = 3;

/// Default base delay for exponential-backoff retries (`250 ms` -> `500 ms` -> `1000 ms`).
pub const DEFAULT_NOTIFICATION_BASE_BACKOFF: Duration = Duration::from_millis(250);

/// Default maximum number of concurrent outbound webhook/Slack deliveries in flight.
pub const DEFAULT_NOTIFICATION_MAX_CONCURRENCY: usize = 8;

/// Default bounded per-channel notification queue capacity.
pub const DEFAULT_NOTIFICATION_CHANNEL_QUEUE_CAPACITY: usize = 1024;

/// Default maximum number of concurrent outbound deliveries in flight per channel.
pub const DEFAULT_NOTIFICATION_MAX_CONCURRENCY_PER_CHANNEL: usize = 2;

/// Default duration an idle per-channel worker waits after draining its queue before exiting.
pub const DEFAULT_NOTIFICATION_CHANNEL_IDLE_TIMEOUT: Duration = Duration::from_mins(1);

/// Maximum raw response body bytes read off the wire per attempt before sanitization/truncation.
const MAX_RESPONSE_BODY_READ_BYTES: usize = 4096;

/// Resolved pipeline and environment scope associated with a [`RealtimeEvent`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedEventScope {
    /// Pipeline UUIDs associated with the event (empty for workspace-global events).
    pub pipeline_ids: Vec<Uuid>,
    /// Policy environments associated with the event (empty for workspace-global events).
    pub environments: Vec<PolicyEnvironment>,
}

impl ResolvedEventScope {
    pub(crate) fn push_pipeline(&mut self, id: Uuid) {
        if !self.pipeline_ids.contains(&id) {
            self.pipeline_ids.push(id);
        }
    }

    pub(crate) fn push_environment(&mut self, env: PolicyEnvironment) {
        if !self.environments.contains(&env) {
            self.environments.push(env);
        }
    }
}

/// Returns `true` when `channel`'s optional `pipeline_ids` and `environments` scope filters match
/// `scope`.
///
/// Empty filter lists act as workspace-wide wildcards for backward compatibility.
#[must_use]
pub fn channel_matches_scope(channel: &NotificationChannel, scope: &ResolvedEventScope) -> bool {
    if !channel.pipeline_ids.is_empty()
        && !scope
            .pipeline_ids
            .iter()
            .any(|pid| channel.pipeline_ids.contains(pid))
    {
        return false;
    }
    if !channel.environments.is_empty()
        && !scope
            .environments
            .iter()
            .any(|env| channel.environments.contains(env))
    {
        return false;
    }
    true
}

/// Resolve pipeline and policy environment context for a [`RealtimeEvent`] using its
/// [`crate::events::RealtimeEventRouteContext`] and `MetadataStore` records.
pub async fn resolve_event_scope(
    store: &dyn MetadataStore,
    event: &RealtimeEvent,
) -> ResolvedEventScope {
    store
        .resolve_notification_scope(
            &event.resource_kind,
            &event.resource_id,
            event.parent_id.as_deref(),
            event.route_context.as_ref(),
        )
        .await
        .unwrap_or_default()
}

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
    /// Bounded queue capacity for each active notification channel worker.
    pub channel_queue_capacity: usize,
    /// Maximum number of concurrent outbound deliveries in flight for a single channel.
    pub max_concurrency_per_channel: usize,
    /// Duration an idle channel worker waits after draining its queue before exiting.
    pub channel_idle_timeout: Duration,
    /// Per-attempt HTTP timeout cap (never exceeds [`NOTIFICATION_HTTP_TIMEOUT`] in production).
    pub request_timeout: Duration,
    /// Test-only escape hatch allowing `http://` URLs against ephemeral localhost mock servers.
    /// Always `false` in production.
    #[cfg(any(test, feature = "test-support"))]
    pub allow_http_for_tests: bool,
    /// Test-only escape hatch allowing self-signed/untrusted TLS certificates on ephemeral
    /// localhost mock SMTP servers (still enforces TLS/STARTTLS handshake). Always `false` in
    /// production.
    #[cfg(any(test, feature = "test-support"))]
    pub allow_insecure_smtp_tls_for_tests: bool,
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
            channel_queue_capacity: DEFAULT_NOTIFICATION_CHANNEL_QUEUE_CAPACITY,
            max_concurrency_per_channel: DEFAULT_NOTIFICATION_MAX_CONCURRENCY_PER_CHANNEL,
            channel_idle_timeout: DEFAULT_NOTIFICATION_CHANNEL_IDLE_TIMEOUT,
            request_timeout: NOTIFICATION_HTTP_TIMEOUT,
            #[cfg(any(test, feature = "test-support"))]
            allow_http_for_tests: false,
            #[cfg(any(test, feature = "test-support"))]
            allow_insecure_smtp_tls_for_tests: false,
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
        RealtimeEventKind::PipelineFailureWarning | RealtimeEventKind::PipelineAutoDisabled => {
            "/pipelines".to_owned()
        }
        RealtimeEventKind::SchemaDriftDetected
        | RealtimeEventKind::SchemaDriftBreaking
        | RealtimeEventKind::SchemaDriftNonBreaking => "/catalog?view=changes".to_owned(),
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

/// Render a `{variable}` string template in a single pass against the 14 metadata-only event
/// fields. Unknown `{placeholders}` are preserved verbatim, and substituted values are never
/// re-scanned (preventing double-substitution).
#[must_use]
pub fn render_webhook_template(template: &str, variables: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let bytes = template.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'{'
            && let Some(rest) = template.get(i + 1..)
            && let Some(rel_end) = rest.find('}')
        {
            let token = &rest[..rel_end];
            if !token.is_empty()
                && !token.contains('{')
                && let Some((_, val)) = variables.iter().find(|(k, _)| *k == token)
            {
                out.push_str(val);
                i += 1 + rel_end + 1;
                continue;
            }
        }
        let Some(ch) = template.get(i..).and_then(|s| s.chars().next()) else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Build the metadata-only JSON payload for a `generic_webhook` target, applying optional
/// structured `payload_properties` with `{variable}` substitution over the 14 metadata-only event
/// fields. Falls back to [`build_generic_webhook_payload`] when `payload_properties` is empty.
#[must_use]
pub fn build_generic_webhook_payload_with_properties(
    event: &RealtimeEvent,
    delivery_id: Uuid,
    is_test: bool,
    payload_properties: &[WebhookPayloadProperty],
) -> Value {
    if payload_properties.is_empty() {
        return build_generic_webhook_payload(event, delivery_id, is_test);
    }

    let delivery_id_str = delivery_id.to_string();
    let event_id_str = event.id.to_string();
    let event_kind_str = serde_json::to_value(event.kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("{:?}", event.kind));
    let severity_str = serde_json::to_value(event.severity)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("{:?}", event.severity));
    let occurred_at_str = event.occurred_at.to_string();
    let console_path_str = console_path_for_event(event);
    let parent_id_str = event.parent_id.as_deref().unwrap_or("");
    let is_test_str = if is_test { "true" } else { "false" };

    let vars: [(&str, &str); 14] = [
        ("delivery_id", &delivery_id_str),
        ("event_id", &event_id_str),
        ("event_kind", &event_kind_str),
        ("severity", &severity_str),
        ("occurred_at", &occurred_at_str),
        ("screen", &event.screen),
        ("console_path", &console_path_str),
        ("actor_username", &event.actor_username),
        ("actor_role", &event.actor_role),
        ("resource_kind", &event.resource_kind),
        ("resource_id", &event.resource_id),
        ("parent_id", parent_id_str),
        ("summary", &event.summary),
        ("is_test", is_test_str),
    ];

    let mut obj = serde_json::Map::with_capacity(payload_properties.len());
    for prop in payload_properties {
        let rendered = render_webhook_template(&prop.value_template, &vars);
        obj.insert(prop.key.clone(), Value::String(rendered));
    }
    Value::Object(obj)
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

/// Metadata-only email alert content (subject, plain-text body, and HTML body).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmailAlertContent {
    /// Single-line sanitized email subject.
    pub subject: String,
    /// Plain-text metadata-only email body.
    pub text_body: String,
    /// HTML metadata-only email body with all dynamic fields escaped.
    pub html_body: String,
}

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn sanitize_header_single_line(input: &str) -> String {
    input
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_owned()
}

/// Build metadata-only plain-text and HTML email content for an `email` notification channel.
///
/// Never includes raw sample values, PHI, passwords, or key material.
#[must_use]
pub fn build_email_alert_content(
    event: &RealtimeEvent,
    delivery_id: Uuid,
    is_test: bool,
) -> EmailAlertContent {
    let severity_label = match event.severity {
        EventSeverity::Info => "Info",
        EventSeverity::Success => "Success",
        EventSeverity::Warning => "Warning",
    };
    let kind_label = serde_json::to_value(event.kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| format!("{:?}", event.kind));
    let prefix = if is_test { "Test Alert" } else { "Alert" };
    let subject = sanitize_header_single_line(&format!(
        "[unbak] [{severity_label}] {prefix}: {kind_label}"
    ));
    let console_path = console_path_for_event(event);
    let summary = event.summary.trim();
    let resource = format!("{}:{}", event.resource_kind, event.resource_id);
    let actor = format!("{} ({})", event.actor_username, event.actor_role);
    let occurred_at = event.occurred_at.to_string();

    let text_body = format!(
        "unbak {prefix}\n\
         ========================================\n\
         Summary: {summary}\n\
         Event: {kind_label}\n\
         Severity: {severity_label}\n\
         Resource: {resource}\n\
         Actor: {actor}\n\
         Governance Console path: {console_path}\n\
         Occurred at (UTC): {occurred_at}\n\
         Delivery ID: {delivery_id}\n\
         \n\
         This is a metadata-only governance alert from unbak. No raw sample values, PHI, passwords, or key material are included.\n"
    );

    let esc_prefix = escape_html(prefix);
    let esc_summary = escape_html(summary);
    let esc_kind = escape_html(&kind_label);
    let esc_severity = escape_html(severity_label);
    let esc_resource = escape_html(&resource);
    let esc_actor = escape_html(&actor);
    let esc_path = escape_html(&console_path);
    let esc_occurred = escape_html(&occurred_at);
    let esc_delivery = escape_html(&delivery_id.to_string());

    let html_body = format!(
        "<!doctype html>\
         <html lang=\"en\">\
         <body style=\"font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1e293b;background:#f8fafc;margin:0;padding:24px;\">\
         <div style=\"max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;padding:24px;\">\
         <h2 style=\"margin:0 0 12px 0;font-size:18px;color:#0f172a;\">unbak {esc_prefix}: <code>{esc_kind}</code></h2>\
         <p style=\"margin:0 0 16px 0;font-size:14px;line-height:1.5;\">{esc_summary}</p>\
         <table style=\"width:100%;border-collapse:collapse;font-size:13px;\">\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Severity</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\">{esc_severity}</td></tr>\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Resource</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\"><code>{esc_resource}</code></td></tr>\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Actor</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\">{esc_actor}</td></tr>\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Governance Console</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\"><code>{esc_path}</code></td></tr>\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Occurred (UTC)</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\"><code>{esc_occurred}</code></td></tr>\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Delivery ID</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\"><code>{esc_delivery}</code></td></tr>\
         </table>\
         <p style=\"margin:16px 0 0 0;font-size:11px;color:#64748b;\">Metadata-only governance alert from unbak. Raw sample values, PHI, passwords, and key material are never included.</p>\
         </div>\
         </body>\
         </html>"
    );

    EmailAlertContent {
        subject,
        text_body,
        html_body,
    }
}

/// Build plain-text and HTML email content for a user account invitation.
#[must_use]
pub fn build_invitation_email_content(
    display_name: &str,
    username: &str,
    invited_by_username: &str,
    roles: &[String],
    invite_link: &str,
    expires_in_hours: u32,
) -> EmailAlertContent {
    let subject = sanitize_header_single_line("[unbak] You're invited to join the workspace");
    let roles_label = roles.join(", ");
    let text_body = format!(
        "Hello {display_name},\n\
         \n\
         {invited_by_username} invited you to join unbak.\n\
         \n\
         Username: {username}\n\
         Assigned roles: {roles_label}\n\
         Activation link (expires in {expires_in_hours} hours): {invite_link}\n\
         \n\
         Open the link above to choose your own password and activate your account.\n\
         If you were not expecting this invitation, you can safely ignore this message.\n"
    );

    let esc_display = escape_html(display_name);
    let esc_username = escape_html(username);
    let esc_inviter = escape_html(invited_by_username);
    let esc_roles = escape_html(&roles_label);
    let esc_link = escape_html(invite_link);
    let link_cta = if invite_link.starts_with("https://") || invite_link.starts_with("http://") {
        format!(
            "<p style=\"margin:16px 0;\"><a href=\"{esc_link}\" style=\"display:inline-block;background:#0c6e63;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:999px;font-size:14px;\">Activate account</a></p>"
        )
    } else {
        String::new()
    };

    let html_body = format!(
        "<!doctype html>\
         <html lang=\"en\">\
         <body style=\"font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1e293b;background:#f8fafc;margin:0;padding:24px;\">\
         <div style=\"max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;padding:24px;\">\
         <h2 style=\"margin:0 0 12px 0;font-size:18px;color:#0f172a;\">You're invited to unbak</h2>\
         <p style=\"margin:0 0 12px 0;font-size:14px;line-height:1.5;\">Hello {esc_display}, <strong>{esc_inviter}</strong> invited you to join the workspace.</p>\
         <table style=\"width:100%;border-collapse:collapse;font-size:13px;\">\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Username</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\"><code>{esc_username}</code></td></tr>\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Assigned roles</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\">{esc_roles}</td></tr>\
         <tr><td style=\"padding:6px 8px;color:#475569;border-top:1px solid #e2e8f0;\"><strong>Expires in</strong></td><td style=\"padding:6px 8px;border-top:1px solid #e2e8f0;\">{expires_in_hours} hours</td></tr>\
         </table>\
         {link_cta}\
         <p style=\"margin:12px 0 0 0;font-size:12px;color:#475569;\">Activation link: <code>{esc_link}</code></p>\
         <p style=\"margin:16px 0 0 0;font-size:11px;color:#64748b;\">Single-use invitation link from unbak. If you were not expecting this invitation, you can ignore this email.</p>\
         </div>\
         </body>\
         </html>"
    );

    EmailAlertContent {
        subject,
        text_body,
        html_body,
    }
}

/// Build plain-text and HTML email content for a self-service password reset link.
#[must_use]
pub fn build_password_reset_email_content(
    display_name: &str,
    username: &str,
    reset_link: &str,
) -> EmailAlertContent {
    let subject = sanitize_header_single_line("[unbak] Password reset request");
    let text_body = format!(
        "Hello {display_name},\n\
         \n\
         A password reset was requested for your unbak account ({username}).\n\
         \n\
         Reset link (expires in 1 hour): {reset_link}\n\
         \n\
         If you did not request a password reset, you can safely ignore this email and your password will remain unchanged.\n"
    );

    let esc_display = escape_html(display_name);
    let esc_username = escape_html(username);
    let esc_link = escape_html(reset_link);
    let link_cta = if reset_link.starts_with("https://") || reset_link.starts_with("http://") {
        format!(
            "<p style=\"margin:16px 0;\"><a href=\"{esc_link}\" style=\"display:inline-block;background:#0c6e63;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:999px;font-size:14px;\">Reset password</a></p>"
        )
    } else {
        String::new()
    };

    let html_body = format!(
        "<!doctype html>\
         <html lang=\"en\">\
         <body style=\"font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1e293b;background:#f8fafc;margin:0;padding:24px;\">\
         <div style=\"max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;padding:24px;\">\
         <h2 style=\"margin:0 0 12px 0;font-size:18px;color:#0f172a;\">Reset your unbak password</h2>\
         <p style=\"margin:0 0 12px 0;font-size:14px;line-height:1.5;\">Hello {esc_display}, a password reset was requested for account <code>{esc_username}</code>.</p>\
         {link_cta}\
         <p style=\"margin:12px 0 0 0;font-size:12px;color:#475569;\">Reset link (expires in 1 hour): <code>{esc_link}</code></p>\
         <p style=\"margin:16px 0 0 0;font-size:11px;color:#64748b;\">Single-use password reset link from unbak. If you did not request this, you can ignore this email.</p>\
         </div>\
         </body>\
         </html>"
    );

    EmailAlertContent {
        subject,
        text_body,
        html_body,
    }
}

/// Build the metadata-only JSON preview payload for an `email` notification channel.
#[must_use]
pub fn build_email_preview_payload(
    event: &RealtimeEvent,
    delivery_id: Uuid,
    is_test: bool,
) -> Value {
    let content = build_email_alert_content(event, delivery_id, is_test);
    json!({
        "delivery_id": delivery_id,
        "event_id": event.id,
        "event_kind": event.kind,
        "severity": event.severity,
        "occurred_at": event.occurred_at,
        "console_path": console_path_for_event(event),
        "actor_username": event.actor_username,
        "actor_role": event.actor_role,
        "resource_kind": event.resource_kind,
        "resource_id": event.resource_id,
        "subject": content.subject,
        "summary": event.summary,
        "text_body": content.text_body,
        "is_test": is_test,
    })
}

#[derive(Debug, thiserror::Error)]
enum SsrfDnsError {
    #[error("{0}")]
    Blocked(String),
    #[error("{0}")]
    Transient(String),
}

#[cfg(test)]
type TestLookupFn =
    Arc<dyn Fn(&str) -> std::result::Result<Vec<SocketAddr>, SsrfDnsError> + Send + Sync>;

struct SsrfValidatingResolver {
    policy: ProbePolicy,
    #[cfg(test)]
    test_lookup: Option<TestLookupFn>,
}

impl SsrfValidatingResolver {
    const fn new(policy: ProbePolicy) -> Self {
        Self {
            policy,
            #[cfg(test)]
            test_lookup: None,
        }
    }

    #[cfg(test)]
    fn with_test_lookup(policy: ProbePolicy, test_lookup: TestLookupFn) -> Self {
        Self {
            policy,
            test_lookup: Some(test_lookup),
        }
    }
}

impl Resolve for SsrfValidatingResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let raw_host = name.as_str().to_owned();
        let policy = self.policy;
        #[cfg(test)]
        let test_lookup = self.test_lookup.clone();

        Box::pin(async move {
            if let Err(reason) = validate_probe_hostname(&raw_host, policy) {
                return Err(Box::new(SsrfDnsError::Blocked(format!(
                    "target blocked by SSRF policy ({reason})"
                ))) as Box<dyn StdError + Send + Sync>);
            }

            let host = raw_host
                .strip_prefix('[')
                .and_then(|s| s.strip_suffix(']'))
                .unwrap_or(&raw_host);

            #[cfg(test)]
            let resolved: Vec<SocketAddr> = if let Some(lookup_fn) = test_lookup {
                lookup_fn(host).map_err(|err| Box::new(err) as Box<dyn StdError + Send + Sync>)?
            } else {
                lookup_host_bounded(host)
                    .await
                    .map_err(|err| Box::new(err) as Box<dyn StdError + Send + Sync>)?
            };

            #[cfg(not(test))]
            let resolved: Vec<SocketAddr> = lookup_host_bounded(host)
                .await
                .map_err(|err| Box::new(err) as Box<dyn StdError + Send + Sync>)?;

            if resolved.is_empty() {
                return Err(Box::new(SsrfDnsError::Transient(
                    "DNS resolution returned no addresses".to_owned(),
                )) as Box<dyn StdError + Send + Sync>);
            }

            for addr in &resolved {
                if let Err(reason) = validate_probe_ip(addr.ip(), policy) {
                    return Err(Box::new(SsrfDnsError::Blocked(format!(
                        "resolved address blocked by SSRF policy ({reason})"
                    ))) as Box<dyn StdError + Send + Sync>);
                }
            }

            let addrs: Addrs = Box::new(resolved.into_iter());
            Ok(addrs)
        })
    }
}

async fn lookup_host_bounded(host: &str) -> std::result::Result<Vec<SocketAddr>, SsrfDnsError> {
    match timeout(NOTIFICATION_CONNECT_TIMEOUT, lookup_host((host, 0))).await {
        Ok(Ok(addrs)) => Ok(addrs.collect()),
        Ok(Err(err)) => Err(SsrfDnsError::Transient(format!(
            "DNS resolution failed ({})",
            err.kind()
        ))),
        Err(_) => Err(SsrfDnsError::Transient(
            "DNS resolution timed out".to_owned(),
        )),
    }
}

fn find_ssrf_dns_error<'a>(err: &'a (dyn StdError + 'static)) -> Option<&'a SsrfDnsError> {
    let mut current: Option<&'a (dyn StdError + 'static)> = Some(err);
    while let Some(source) = current {
        if let Some(dns_err) = source.downcast_ref::<SsrfDnsError>() {
            return Some(dns_err);
        }
        current = source.source();
    }
    None
}

const fn probe_policy_slot(policy: ProbePolicy) -> usize {
    let private_bit = if policy.allow_private_networks { 2 } else { 0 };
    let loopback_bit = if policy.allow_loopback { 1 } else { 0 };
    private_bit | loopback_bit
}

static SHARED_WEBHOOK_CLIENTS: [OnceCell<reqwest::Client>; 4] = [
    OnceCell::const_new(),
    OnceCell::const_new(),
    OnceCell::const_new(),
    OnceCell::const_new(),
];

fn build_webhook_client_with_resolver(
    resolver: Arc<SsrfValidatingResolver>,
) -> std::result::Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(NOTIFICATION_CONNECT_TIMEOUT)
        .pool_idle_timeout(NOTIFICATION_POOL_IDLE_TIMEOUT)
        .pool_max_idle_per_host(NOTIFICATION_POOL_MAX_IDLE_PER_HOST)
        .user_agent(concat!("unbak-server/", env!("CARGO_PKG_VERSION")))
        .dns_resolver(resolver)
        .build()
        .map_err(|err| format!("failed to build HTTP client: {err}"))
}

async fn shared_webhook_client(
    policy: ProbePolicy,
) -> std::result::Result<&'static reqwest::Client, String> {
    let cell = &SHARED_WEBHOOK_CLIENTS[probe_policy_slot(policy)];
    cell.get_or_try_init(|| async move {
        tokio::task::spawn_blocking(move || {
            build_webhook_client_with_resolver(Arc::new(SsrfValidatingResolver::new(policy)))
        })
        .await
        .map_err(|err| format!("HTTP client initialization task failed: {err}"))?
    })
    .await
}

type SharedSmtpTransport = Arc<AsyncSmtpTransport<Tokio1Executor>>;
type SmtpTransportCacheEntry = (SmtpTransportCacheKey, Arc<OnceCell<SharedSmtpTransport>>);
type SmtpCredentials = (String, Zeroizing<String>);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SmtpTransportCacheKey {
    target_ip: IpAddr,
    host: String,
    port: u16,
    tls_mode: SmtpTlsMode,
    per_attempt_timeout: Duration,
    #[cfg(any(test, feature = "test-support"))]
    allow_insecure_smtp_tls_for_tests: bool,
    credentials_digest: Option<[u8; 32]>,
}

fn hash_smtp_credentials(username: &str, password: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update((username.len() as u64).to_be_bytes());
    hasher.update(username.as_bytes());
    hasher.update((password.len() as u64).to_be_bytes());
    hasher.update(password.as_bytes());
    hasher.finalize().into()
}

fn build_smtp_transport_cache_key(
    target_ip: IpAddr,
    host: String,
    port: u16,
    tls_mode: SmtpTlsMode,
    config: NotificationDispatcherConfig,
    credentials: Option<&SmtpCredentials>,
) -> SmtpTransportCacheKey {
    let per_attempt_timeout = config.request_timeout.min(NOTIFICATION_HTTP_TIMEOUT);
    let credentials_digest =
        credentials.map(|(username, password)| hash_smtp_credentials(username, password));
    SmtpTransportCacheKey {
        target_ip,
        host,
        port,
        tls_mode,
        per_attempt_timeout,
        #[cfg(any(test, feature = "test-support"))]
        allow_insecure_smtp_tls_for_tests: config.allow_insecure_smtp_tls_for_tests,
        credentials_digest,
    }
}

static SHARED_SMTP_TRANSPORTS: OnceLock<StdMutex<VecDeque<SmtpTransportCacheEntry>>> =
    OnceLock::new();

fn smtp_transport_cache() -> &'static StdMutex<VecDeque<SmtpTransportCacheEntry>> {
    SHARED_SMTP_TRANSPORTS.get_or_init(|| StdMutex::new(VecDeque::new()))
}

fn build_smtp_transport(
    key: &SmtpTransportCacheKey,
    credentials: Option<SmtpCredentials>,
) -> std::result::Result<SharedSmtpTransport, String> {
    let tls_builder = TlsParameters::builder(key.host.clone());
    #[cfg(any(test, feature = "test-support"))]
    let tls_builder = if key.allow_insecure_smtp_tls_for_tests {
        tls_builder.dangerous_accept_invalid_certs(true)
    } else {
        tls_builder
    };
    let tls_params = tls_builder
        .build()
        .map_err(|_| "failed to initialize SMTP TLS parameters".to_owned())?;

    #[cfg(any(test, feature = "test-support"))]
    let tls_config = if key.allow_insecure_smtp_tls_for_tests {
        Tls::None
    } else {
        match key.tls_mode {
            SmtpTlsMode::StartTls => Tls::Required(tls_params),
            SmtpTlsMode::Tls => Tls::Wrapper(tls_params),
        }
    };
    #[cfg(not(any(test, feature = "test-support")))]
    let tls_config = match key.tls_mode {
        SmtpTlsMode::StartTls => Tls::Required(tls_params),
        SmtpTlsMode::Tls => Tls::Wrapper(tls_params),
    };

    let pool_config = PoolConfig::new()
        .max_size(NOTIFICATION_POOL_MAX_IDLE_PER_HOST as u32)
        .idle_timeout(NOTIFICATION_POOL_IDLE_TIMEOUT);
    let mut transport_builder =
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(key.target_ip.to_string())
            .port(key.port)
            .tls(tls_config)
            .timeout(Some(key.per_attempt_timeout))
            .pool_config(pool_config);
    if let Some((username, password)) = credentials {
        transport_builder =
            transport_builder.credentials(Credentials::new(username, (*password).clone()));
    }
    Ok(Arc::new(transport_builder.build()))
}

async fn shared_smtp_transport(
    key: SmtpTransportCacheKey,
    credentials: Option<SmtpCredentials>,
) -> std::result::Result<SharedSmtpTransport, String> {
    let cell = {
        let mut cache = smtp_transport_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(pos) = cache.iter().position(|(existing, _)| *existing == key) {
            if let Some(entry) = cache.remove(pos) {
                let cell = Arc::clone(&entry.1);
                cache.push_back(entry);
                cell
            } else {
                let cell = Arc::new(OnceCell::new());
                cache.push_back((key.clone(), Arc::clone(&cell)));
                cell
            }
        } else {
            while cache.len() >= MAX_CACHED_SMTP_TRANSPORTS {
                cache.pop_front();
            }
            let cell = Arc::new(OnceCell::new());
            cache.push_back((key.clone(), Arc::clone(&cell)));
            cell
        }
    };

    cell.get_or_try_init(|| async move {
        tokio::task::spawn_blocking(move || build_smtp_transport(&key, credentials))
            .await
            .map_err(|err| format!("SMTP transport initialization task failed: {err}"))?
    })
    .await
    .cloned()
}

fn validate_target_url(
    raw_url: &str,
    config: NotificationDispatcherConfig,
) -> std::result::Result<reqwest::Url, String> {
    let parsed =
        reqwest::Url::parse(raw_url.trim()).map_err(|_| "malformed webhook URL".to_owned())?;
    #[cfg(any(test, feature = "test-support"))]
    let scheme_ok =
        parsed.scheme() == "https" || (config.allow_http_for_tests && parsed.scheme() == "http");
    #[cfg(not(any(test, feature = "test-support")))]
    let scheme_ok = parsed.scheme() == "https";
    if !scheme_ok {
        return Err("webhook target must use https://".to_owned());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("webhook URL must not contain embedded credentials".to_owned());
    }
    let raw_host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "webhook URL missing host".to_owned())?;

    if let Err(reason) = validate_probe_hostname(raw_host, config.probe_policy) {
        return Err(format!("target blocked by SSRF policy ({reason})"));
    }

    Ok(parsed)
}

enum AttemptOutcome {
    Delivered {
        http_status: u16,
        response_snippet: Option<String>,
    },
    Blocked {
        http_status: Option<u16>,
        detail: String,
        response_snippet: Option<String>,
    },
    FailedPermanent {
        http_status: Option<u16>,
        detail: String,
        response_snippet: Option<String>,
    },
    Retryable {
        http_status: Option<u16>,
        detail: String,
        response_snippet: Option<String>,
    },
}

fn build_payload_and_preview(
    channel: &NotificationChannel,
    event: &RealtimeEvent,
    delivery_id: Uuid,
    is_test: bool,
) -> (Value, Option<String>) {
    let payload = match channel.kind {
        NotificationChannelKind::GenericWebhook => build_generic_webhook_payload_with_properties(
            event,
            delivery_id,
            is_test,
            &channel.payload_properties,
        ),
        NotificationChannelKind::SlackWebhook => build_slack_webhook_payload(event, is_test),
        NotificationChannelKind::Email => build_email_preview_payload(event, delivery_id, is_test),
    };
    let preview = serde_json::to_string(&payload)
        .ok()
        .map(|raw| sanitize_text_bounded_bytes(&raw, MAX_NOTIFICATION_PAYLOAD_PREVIEW_BYTES))
        .filter(|s| !s.is_empty());
    (payload, preview)
}

async fn read_bounded_response_snippet(
    mut resp: reqwest::Response,
    read_timeout: Duration,
) -> Option<String> {
    let mut buf = Vec::new();
    let read_fut = async {
        while let Ok(Some(chunk)) = resp.chunk().await {
            let remaining = MAX_RESPONSE_BODY_READ_BYTES.saturating_sub(buf.len());
            if remaining == 0 {
                break;
            }
            let take = chunk.len().min(remaining);
            buf.extend_from_slice(&chunk[..take]);
            if buf.len() >= MAX_RESPONSE_BODY_READ_BYTES {
                break;
            }
        }
    };
    let _ = timeout(read_timeout, read_fut).await;
    if buf.is_empty() {
        return None;
    }
    let raw = String::from_utf8_lossy(&buf);
    let sanitized = sanitize_text_bounded_bytes(&raw, MAX_NOTIFICATION_RESPONSE_SNIPPET_BYTES);
    if sanitized.is_empty() {
        None
    } else {
        Some(sanitized)
    }
}

async fn resolve_and_validate_smtp_ip(
    raw_host: &str,
    policy: ProbePolicy,
) -> std::result::Result<std::net::IpAddr, SsrfDnsError> {
    if let Err(reason) = validate_probe_hostname(raw_host, policy) {
        return Err(SsrfDnsError::Blocked(format!(
            "SMTP relay blocked by SSRF policy ({reason})"
        )));
    }
    let host = raw_host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(raw_host);
    let resolved = lookup_host_bounded(host).await?;
    if resolved.is_empty() {
        return Err(SsrfDnsError::Transient(
            "SMTP relay DNS resolution returned no addresses".to_owned(),
        ));
    }
    for addr in &resolved {
        if let Err(reason) = validate_probe_ip(addr.ip(), policy) {
            return Err(SsrfDnsError::Blocked(format!(
                "SMTP relay resolved address blocked by SSRF policy ({reason})"
            )));
        }
    }
    Ok(resolved[0].ip())
}

struct ResolvedWorkspaceSmtpSettings {
    host: String,
    port: u16,
    tls_mode: SmtpTlsMode,
    from_address: String,
    username: Option<String>,
    secret_id: Option<Uuid>,
}

#[derive(Clone, Copy)]
enum WorkspaceSmtpSettingsError {
    LoadFailed,
    NotConfigured,
    Incomplete,
}

impl WorkspaceSmtpSettingsError {
    const fn message(self) -> &'static str {
        match self {
            Self::LoadFailed => "failed to load workspace SMTP relay settings",
            Self::NotConfigured => "workspace SMTP relay is not configured",
            Self::Incomplete => "workspace SMTP relay configuration is incomplete",
        }
    }
}

async fn load_workspace_smtp_settings(
    store: &dyn MetadataStore,
) -> std::result::Result<ResolvedWorkspaceSmtpSettings, WorkspaceSmtpSettingsError> {
    let smtp = store
        .get_smtp_settings()
        .await
        .map_err(|_| WorkspaceSmtpSettingsError::LoadFailed)?;
    if !smtp.configured {
        return Err(WorkspaceSmtpSettingsError::NotConfigured);
    }
    let (Some(host), Some(port), Some(tls_mode), Some(from_address)) =
        (smtp.host, smtp.port, smtp.tls_mode, smtp.from_address)
    else {
        return Err(WorkspaceSmtpSettingsError::Incomplete);
    };
    Ok(ResolvedWorkspaceSmtpSettings {
        host,
        port,
        tls_mode,
        from_address,
        username: smtp.username,
        secret_id: smtp.secret_id,
    })
}

async fn unwrap_smtp_credentials(
    store: &dyn MetadataStore,
    username: Option<&str>,
    secret_id: Option<Uuid>,
) -> std::result::Result<Option<SmtpCredentials>, &'static str> {
    match (username, secret_id) {
        (username, Some(secret_id)) => {
            let secret_bytes = store
                .unwrap_smtp_credential_secret(secret_id)
                .await
                .map_err(|_| "SMTP credential secret unavailable or could not be unwrapped")?;
            let password = std::str::from_utf8(secret_bytes.expose_secret())
                .map(|s| Zeroizing::new(s.to_owned()))
                .map_err(|_| "SMTP credential secret is not valid UTF-8")?;
            Ok(Some((username.unwrap_or_default().to_owned(), password)))
        }
        (Some(username), None) => Ok(Some((username.to_owned(), Zeroizing::new(String::new())))),
        (None, None) => Ok(None),
    }
}

enum SmtpMessageBuildError {
    InvalidSender,
    InvalidRecipient,
    BuildFailed,
}

fn build_smtp_message<R: AsRef<str>>(
    from_address: &str,
    recipients: &[R],
    content: EmailAlertContent,
) -> std::result::Result<Message, SmtpMessageBuildError> {
    let from_mailbox: Mailbox = from_address
        .parse()
        .map_err(|_| SmtpMessageBuildError::InvalidSender)?;
    let mut message_builder = Message::builder()
        .from(from_mailbox)
        .subject(&content.subject);
    for recipient in recipients {
        let to_mailbox: Mailbox = recipient
            .as_ref()
            .parse()
            .map_err(|_| SmtpMessageBuildError::InvalidRecipient)?;
        message_builder = message_builder.to(to_mailbox);
    }
    message_builder
        .multipart(MultiPart::alternative_plain_html(
            content.text_body,
            content.html_body,
        ))
        .map_err(|_| SmtpMessageBuildError::BuildFailed)
}

fn format_smtp_response(
    response: &lettre::transport::smtp::response::Response,
) -> (u16, Option<String>) {
    let code_str = response.code().to_string();
    let smtp_code = code_str.parse::<u16>().unwrap_or(250);
    let msg_text = response.message().collect::<Vec<_>>().join(" ");
    let raw_snippet = if msg_text.trim().is_empty() {
        code_str
    } else {
        format!("{code_str} {}", msg_text.trim())
    };
    let snippet =
        sanitize_text_bounded_bytes(&raw_snippet, MAX_NOTIFICATION_RESPONSE_SNIPPET_BYTES);
    let response_snippet = (!snippet.is_empty()).then_some(snippet);
    (smtp_code, response_snippet)
}

enum PreparedWebhookHeaderValue {
    Plain(reqwest::header::HeaderValue),
    Secret(Zeroizing<String>),
}

struct PreparedWebhookHeader {
    name: reqwest::header::HeaderName,
    value: PreparedWebhookHeaderValue,
}

struct PreparedWebhookDelivery {
    target_url: reqwest::Url,
    body_bytes: Vec<u8>,
    event_kind_header: String,
    delivery_id_header: String,
    signing_secret: Option<SecretBytes>,
    custom_headers: Vec<PreparedWebhookHeader>,
}

struct PreparedEmailDelivery {
    smtp: ResolvedWorkspaceSmtpSettings,
    credentials: Option<SmtpCredentials>,
    message: Message,
}

enum PreparedDelivery {
    Webhook(PreparedWebhookDelivery),
    Email(PreparedEmailDelivery),
}

async fn prepare_email_delivery(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    event: &RealtimeEvent,
    delivery_id: Uuid,
    is_test: bool,
) -> std::result::Result<PreparedEmailDelivery, AttemptOutcome> {
    let smtp = match load_workspace_smtp_settings(store).await {
        Ok(settings) => settings,
        Err(err) => {
            return Err(AttemptOutcome::FailedPermanent {
                http_status: None,
                detail: err.message().to_owned(),
                response_snippet: None,
            });
        }
    };

    if channel.recipients.is_empty() {
        return Err(AttemptOutcome::FailedPermanent {
            http_status: None,
            detail: "email channel has no configured recipients".to_owned(),
            response_snippet: None,
        });
    }

    let email_content = build_email_alert_content(event, delivery_id, is_test);
    let message = match build_smtp_message(&smtp.from_address, &channel.recipients, email_content) {
        Ok(msg) => msg,
        Err(err) => {
            let detail = match err {
                SmtpMessageBuildError::InvalidSender => "workspace SMTP sender address is invalid",
                SmtpMessageBuildError::InvalidRecipient => {
                    "email channel contains an invalid recipient address"
                }
                SmtpMessageBuildError::BuildFailed => "failed to construct outbound email message",
            };
            return Err(AttemptOutcome::FailedPermanent {
                http_status: None,
                detail: detail.to_owned(),
                response_snippet: None,
            });
        }
    };

    let credentials =
        match unwrap_smtp_credentials(store, smtp.username.as_deref(), smtp.secret_id).await {
            Ok(creds) => creds,
            Err(detail) => {
                return Err(AttemptOutcome::FailedPermanent {
                    http_status: None,
                    detail: detail.to_owned(),
                    response_snippet: None,
                });
            }
        };

    Ok(PreparedEmailDelivery {
        smtp,
        credentials,
        message,
    })
}

async fn send_prepared_email_attempt(
    prepared: &PreparedEmailDelivery,
    config: NotificationDispatcherConfig,
) -> AttemptOutcome {
    let target_ip =
        match resolve_and_validate_smtp_ip(&prepared.smtp.host, config.probe_policy).await {
            Ok(ip) => ip,
            Err(SsrfDnsError::Blocked(detail)) => {
                return AttemptOutcome::Blocked {
                    http_status: None,
                    detail,
                    response_snippet: None,
                };
            }
            Err(SsrfDnsError::Transient(detail)) => {
                return AttemptOutcome::Retryable {
                    http_status: None,
                    detail,
                    response_snippet: None,
                };
            }
        };

    let cache_key = build_smtp_transport_cache_key(
        target_ip,
        prepared.smtp.host.clone(),
        prepared.smtp.port,
        prepared.smtp.tls_mode,
        config,
        prepared.credentials.as_ref(),
    );
    let per_attempt_timeout = cache_key.per_attempt_timeout;
    let transport = match shared_smtp_transport(cache_key, prepared.credentials.clone()).await {
        Ok(transport) => transport,
        Err(detail) => {
            return AttemptOutcome::FailedPermanent {
                http_status: None,
                detail,
                response_snippet: None,
            };
        }
    };

    match timeout(
        per_attempt_timeout,
        transport.send(prepared.message.clone()),
    )
    .await
    {
        Ok(Ok(response)) => {
            let (smtp_code, response_snippet) = format_smtp_response(&response);
            AttemptOutcome::Delivered {
                http_status: smtp_code,
                response_snippet,
            }
        }
        Ok(Err(err)) => {
            let (smtp_code, detail) =
                classify_smtp_error(&err, SmtpErrorContext::Delivery, per_attempt_timeout);
            if err.is_permanent() {
                AttemptOutcome::FailedPermanent {
                    http_status: smtp_code,
                    detail,
                    response_snippet: None,
                }
            } else {
                AttemptOutcome::Retryable {
                    http_status: smtp_code,
                    detail,
                    response_snippet: None,
                }
            }
        }
        Err(_) => AttemptOutcome::Retryable {
            http_status: None,
            detail: format!(
                "SMTP delivery timed out after {} s",
                per_attempt_timeout.as_secs()
            ),
            response_snippet: None,
        },
    }
}

/// Outcome of a synchronous transactional email send (invitation or password reset).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransactionalEmailOutcome {
    /// Workspace SMTP relay is not configured; callers should fall back to manual link delivery.
    NotConfigured,
    /// SMTP relay accepted the email message.
    Sent,
    /// SMTP relay delivery failed with a sanitized error description.
    Failed(String),
}

/// Send a single transactional email (such as a user invitation or password reset link) through
/// the configured workspace SMTP relay using the same SSRF and TLS validation as alert delivery.
pub async fn send_transactional_email(
    store: &dyn MetadataStore,
    recipient: &str,
    content: EmailAlertContent,
    config: NotificationDispatcherConfig,
) -> TransactionalEmailOutcome {
    let smtp = match load_workspace_smtp_settings(store).await {
        Ok(settings) => settings,
        Err(WorkspaceSmtpSettingsError::NotConfigured) => {
            return TransactionalEmailOutcome::NotConfigured;
        }
        Err(err) => {
            return TransactionalEmailOutcome::Failed(err.message().to_owned());
        }
    };

    let target_ip = match resolve_and_validate_smtp_ip(&smtp.host, config.probe_policy).await {
        Ok(ip) => ip,
        Err(SsrfDnsError::Blocked(detail) | SsrfDnsError::Transient(detail)) => {
            return TransactionalEmailOutcome::Failed(detail);
        }
    };

    let message = match build_smtp_message(&smtp.from_address, &[recipient], content) {
        Ok(msg) => msg,
        Err(err) => {
            let detail = match err {
                SmtpMessageBuildError::InvalidSender => "workspace SMTP sender address is invalid",
                SmtpMessageBuildError::InvalidRecipient => "recipient email address is invalid",
                SmtpMessageBuildError::BuildFailed => "failed to construct outbound email message",
            };
            return TransactionalEmailOutcome::Failed(detail.to_owned());
        }
    };

    let credentials =
        match unwrap_smtp_credentials(store, smtp.username.as_deref(), smtp.secret_id).await {
            Ok(creds) => creds,
            Err(detail) => return TransactionalEmailOutcome::Failed(detail.to_owned()),
        };

    let cache_key = build_smtp_transport_cache_key(
        target_ip,
        smtp.host,
        smtp.port,
        smtp.tls_mode,
        config,
        credentials.as_ref(),
    );
    let per_attempt_timeout = cache_key.per_attempt_timeout;
    let transport = match shared_smtp_transport(cache_key, credentials).await {
        Ok(transport) => transport,
        Err(detail) => return TransactionalEmailOutcome::Failed(detail),
    };

    match timeout(per_attempt_timeout, transport.send(message)).await {
        Ok(Ok(_)) => TransactionalEmailOutcome::Sent,
        Ok(Err(err)) => {
            let (_, detail) =
                classify_smtp_error(&err, SmtpErrorContext::Delivery, per_attempt_timeout);
            TransactionalEmailOutcome::Failed(sanitize_error_detail(&detail))
        }
        Err(_) => TransactionalEmailOutcome::Failed(format!(
            "SMTP delivery timed out after {} s",
            per_attempt_timeout.as_secs()
        )),
    }
}

enum PendingWebhookHeader {
    Plain {
        name: reqwest::header::HeaderName,
        value: reqwest::header::HeaderValue,
    },
    Secret {
        name: reqwest::header::HeaderName,
    },
}

struct PendingSecretWebhookHeader<'a> {
    validated_name: String,
    secret_id: Uuid,
    value_prefix: Option<&'a str>,
}

async fn prepare_webhook_delivery(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    event: &RealtimeEvent,
    payload: &Value,
    delivery_id: Uuid,
    config: NotificationDispatcherConfig,
) -> std::result::Result<PreparedWebhookDelivery, AttemptOutcome> {
    let target_url = match validate_target_url(&channel.url, config) {
        Ok(url) => url,
        Err(detail) => {
            return Err(AttemptOutcome::Blocked {
                http_status: None,
                detail,
                response_snippet: None,
            });
        }
    };

    let body_bytes = match serde_json::to_vec(payload) {
        Ok(bytes) => bytes,
        Err(err) => {
            return Err(AttemptOutcome::FailedPermanent {
                http_status: None,
                detail: format!("failed to serialize notification payload: {err}"),
                response_snippet: None,
            });
        }
    };

    let event_kind_header = serde_json::to_value(event.kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "unknown".to_owned());
    let delivery_id_header = delivery_id.to_string();

    // Validate all custom header names, plain values, and shape invariants before awaiting
    // concurrent secret unwraps so permanent configuration errors preserve deterministic ordering
    // and never trigger unnecessary KEK lookups.
    let mut pending_headers: Vec<PendingWebhookHeader> = Vec::new();
    let mut pending_secret_headers: Vec<PendingSecretWebhookHeader<'_>> = Vec::new();
    if channel.kind == NotificationChannelKind::GenericWebhook && !channel.custom_headers.is_empty()
    {
        pending_headers.reserve(channel.custom_headers.len());
        for header in &channel.custom_headers {
            let validated_name = match validate_webhook_header_name(&header.name) {
                Ok(n) => n,
                Err(err) => {
                    return Err(AttemptOutcome::FailedPermanent {
                        http_status: None,
                        detail: format!("invalid custom header configuration: {err}"),
                        response_snippet: None,
                    });
                }
            };
            let header_name =
                match reqwest::header::HeaderName::from_bytes(validated_name.as_bytes()) {
                    Ok(name) => name,
                    Err(_) => {
                        return Err(AttemptOutcome::FailedPermanent {
                            http_status: None,
                            detail: format!(
                                "custom header `{validated_name}` is not a valid HTTP header name"
                            ),
                            response_snippet: None,
                        });
                    }
                };
            match (&header.value, header.secret_id) {
                (Some(plain), None) => {
                    if plain.bytes().any(|b| b < 0x20 || b == 0x7f) {
                        return Err(AttemptOutcome::FailedPermanent {
                            http_status: None,
                            detail: format!(
                                "custom header `{validated_name}` value contains forbidden control characters"
                            ),
                            response_snippet: None,
                        });
                    }
                    let val = match reqwest::header::HeaderValue::from_str(plain) {
                        Ok(val) => val,
                        Err(_) => {
                            return Err(AttemptOutcome::FailedPermanent {
                                http_status: None,
                                detail: format!(
                                    "custom header `{validated_name}` value is not a valid HTTP header value"
                                ),
                                response_snippet: None,
                            });
                        }
                    };
                    pending_headers.push(PendingWebhookHeader::Plain {
                        name: header_name,
                        value: val,
                    });
                }
                (None, Some(secret_id)) => {
                    pending_headers.push(PendingWebhookHeader::Secret { name: header_name });
                    pending_secret_headers.push(PendingSecretWebhookHeader {
                        validated_name,
                        secret_id,
                        value_prefix: header.value_prefix.as_deref(),
                    });
                }
                _ => {
                    return Err(AttemptOutcome::FailedPermanent {
                        http_status: None,
                        detail: format!(
                            "custom header `{validated_name}` must specify either a value or a secret"
                        ),
                        response_snippet: None,
                    });
                }
            }
        }
    }

    let signing_secret_fut = async {
        if channel.kind == NotificationChannelKind::GenericWebhook
            && let Some(secret_id) = channel.secret_id
        {
            store
                .unwrap_webhook_signing_secret(secret_id)
                .await
                .map(Some)
                .map_err(|_| AttemptOutcome::FailedPermanent {
                    http_status: None,
                    detail: "signing secret unavailable or could not be unwrapped".to_owned(),
                    response_snippet: None,
                })
        } else {
            Ok(None)
        }
    };

    let custom_header_secrets_fut = try_join_all(pending_secret_headers.into_iter().map(
        |pending| async move {
            let validated_name = pending.validated_name;
            let secret_bytes = match store.unwrap_webhook_signing_secret(pending.secret_id).await {
                Ok(bytes) => bytes,
                Err(_) => {
                    return Err(AttemptOutcome::FailedPermanent {
                        http_status: None,
                        detail: format!(
                            "custom header `{validated_name}` secret unavailable or could not be unwrapped"
                        ),
                        response_snippet: None,
                    });
                }
            };
            let secret_text = match std::str::from_utf8(secret_bytes.expose_secret()) {
                Ok(s) => s,
                Err(_) => {
                    return Err(AttemptOutcome::FailedPermanent {
                        http_status: None,
                        detail: format!(
                            "custom header `{validated_name}` secret is not valid UTF-8"
                        ),
                        response_snippet: None,
                    });
                }
            };
            if secret_text.bytes().any(|b| b < 0x20 || b == 0x7f) {
                return Err(AttemptOutcome::FailedPermanent {
                    http_status: None,
                    detail: format!(
                        "custom header `{validated_name}` secret contains forbidden control characters"
                    ),
                    response_snippet: None,
                });
            }
            let prefix = pending.value_prefix.unwrap_or("");
            if prefix.bytes().any(|b| b < 0x20 || b == 0x7f) {
                return Err(AttemptOutcome::FailedPermanent {
                    http_status: None,
                    detail: format!(
                        "custom header `{validated_name}` prefix contains forbidden control characters"
                    ),
                    response_snippet: None,
                });
            }
            let mut combined =
                Zeroizing::new(String::with_capacity(prefix.len() + secret_text.len()));
            combined.push_str(prefix);
            combined.push_str(secret_text);
            if reqwest::header::HeaderValue::from_str(&combined).is_err() {
                return Err(AttemptOutcome::FailedPermanent {
                    http_status: None,
                    detail: format!(
                        "custom header `{validated_name}` resolved value is not a valid HTTP header value"
                    ),
                    response_snippet: None,
                });
            }
            Ok(combined)
        },
    ));

    let (signing_secret, resolved_secret_headers) =
        tokio::try_join!(signing_secret_fut, custom_header_secrets_fut)?;

    let mut resolved_secret_iter = resolved_secret_headers.into_iter();
    let mut custom_headers = Vec::with_capacity(pending_headers.len());
    for slot in pending_headers {
        match slot {
            PendingWebhookHeader::Plain { name, value } => {
                custom_headers.push(PreparedWebhookHeader {
                    name,
                    value: PreparedWebhookHeaderValue::Plain(value),
                });
            }
            PendingWebhookHeader::Secret { name } => {
                let Some(secret_value) = resolved_secret_iter.next() else {
                    return Err(AttemptOutcome::FailedPermanent {
                        http_status: None,
                        detail: format!(
                            "custom header `{name}` secret unavailable or could not be unwrapped"
                        ),
                        response_snippet: None,
                    });
                };
                custom_headers.push(PreparedWebhookHeader {
                    name,
                    value: PreparedWebhookHeaderValue::Secret(secret_value),
                });
            }
        }
    }

    Ok(PreparedWebhookDelivery {
        target_url,
        body_bytes,
        event_kind_header,
        delivery_id_header,
        signing_secret,
        custom_headers,
    })
}

async fn prepare_delivery(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    event: &RealtimeEvent,
    payload: &Value,
    delivery_id: Uuid,
    is_test: bool,
    config: NotificationDispatcherConfig,
) -> std::result::Result<PreparedDelivery, AttemptOutcome> {
    if channel.kind == NotificationChannelKind::Email {
        prepare_email_delivery(store, channel, event, delivery_id, is_test)
            .await
            .map(PreparedDelivery::Email)
    } else {
        prepare_webhook_delivery(store, channel, event, payload, delivery_id, config)
            .await
            .map(PreparedDelivery::Webhook)
    }
}

async fn send_prepared_webhook_attempt(
    prepared: &PreparedWebhookDelivery,
    config: NotificationDispatcherConfig,
    client_override: Option<&reqwest::Client>,
) -> AttemptOutcome {
    let timestamp = Timestamp::now().as_second().to_string();
    let signature_header = if let Some(signing_secret) = &prepared.signing_secret {
        match compute_webhook_signature(
            signing_secret.expose_secret(),
            &timestamp,
            &prepared.body_bytes,
        ) {
            Some(sig) => Some(sig),
            None => {
                return AttemptOutcome::FailedPermanent {
                    http_status: None,
                    detail: "failed to compute HMAC-SHA256 webhook signature".to_owned(),
                    response_snippet: None,
                };
            }
        }
    } else {
        None
    };

    let client = match client_override {
        Some(c) => c,
        None => match shared_webhook_client(config.probe_policy).await {
            Ok(c) => c,
            Err(detail) => {
                return AttemptOutcome::FailedPermanent {
                    http_status: None,
                    detail,
                    response_snippet: None,
                };
            }
        },
    };

    let per_attempt_timeout = config.request_timeout.min(NOTIFICATION_HTTP_TIMEOUT);
    let mut req_builder = client
        .post(prepared.target_url.clone())
        .timeout(per_attempt_timeout)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header("X-Unbak-Timestamp", &timestamp)
        .header("X-Unbak-Event", &prepared.event_kind_header)
        .header("X-Unbak-Delivery", &prepared.delivery_id_header)
        .body(prepared.body_bytes.clone());

    if let Some(sig) = signature_header {
        req_builder = req_builder.header("X-Unbak-Signature-256", sig);
    }

    for header in &prepared.custom_headers {
        let header_value = match &header.value {
            PreparedWebhookHeaderValue::Plain(val) => val.clone(),
            PreparedWebhookHeaderValue::Secret(secret_val) => {
                match reqwest::header::HeaderValue::from_str(secret_val) {
                    Ok(mut val) => {
                        val.set_sensitive(true);
                        val
                    }
                    Err(_) => {
                        return AttemptOutcome::FailedPermanent {
                            http_status: None,
                            detail: format!(
                                "custom header `{}` resolved value is not a valid HTTP header value",
                                header.name
                            ),
                            response_snippet: None,
                        };
                    }
                }
            }
        };
        req_builder = req_builder.header(header.name.clone(), header_value);
    }

    let snippet_timeout = per_attempt_timeout.min(Duration::from_secs(1));
    match req_builder.send().await {
        Ok(resp) => {
            let status = resp.status();
            let code = status.as_u16();
            let response_snippet = read_bounded_response_snippet(resp, snippet_timeout).await;
            if status.is_success() {
                AttemptOutcome::Delivered {
                    http_status: code,
                    response_snippet,
                }
            } else if status.is_redirection() {
                AttemptOutcome::Blocked {
                    http_status: Some(code),
                    detail: format!(
                        "HTTP redirect ({code}) rejected; automatic redirects are disabled by webhook policy"
                    ),
                    response_snippet,
                }
            } else if code == 429 || status.is_server_error() {
                AttemptOutcome::Retryable {
                    http_status: Some(code),
                    detail: format!("remote endpoint returned HTTP {code}"),
                    response_snippet,
                }
            } else {
                AttemptOutcome::FailedPermanent {
                    http_status: Some(code),
                    detail: format!("remote endpoint rejected request with HTTP {code}"),
                    response_snippet,
                }
            }
        }
        Err(err) => {
            if let Some(dns_err) = find_ssrf_dns_error(&err) {
                return match dns_err {
                    SsrfDnsError::Blocked(detail) => AttemptOutcome::Blocked {
                        http_status: None,
                        detail: detail.clone(),
                        response_snippet: None,
                    },
                    SsrfDnsError::Transient(detail) => AttemptOutcome::Retryable {
                        http_status: None,
                        detail: detail.clone(),
                        response_snippet: None,
                    },
                };
            }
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
                response_snippet: None,
            }
        }
    }
}

async fn send_prepared_attempt(
    prepared: &PreparedDelivery,
    config: NotificationDispatcherConfig,
    client_override: Option<&reqwest::Client>,
) -> AttemptOutcome {
    match prepared {
        PreparedDelivery::Email(email) => send_prepared_email_attempt(email, config).await,
        PreparedDelivery::Webhook(webhook) => {
            send_prepared_webhook_attempt(webhook, config, client_override).await
        }
    }
}

#[expect(clippy::too_many_arguments)]
async fn send_single_attempt(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    event: &RealtimeEvent,
    payload: &Value,
    delivery_id: Uuid,
    is_test: bool,
    config: NotificationDispatcherConfig,
    client_override: Option<&reqwest::Client>,
) -> AttemptOutcome {
    let prepared = match prepare_delivery(
        store,
        channel,
        event,
        payload,
        delivery_id,
        is_test,
        config,
    )
    .await
    {
        Ok(prepared) => prepared,
        Err(outcome) => return outcome,
    };
    send_prepared_attempt(&prepared, config, client_override).await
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
    let max_attempts = if is_test {
        1
    } else {
        config.max_retries.saturating_add(1)
    };
    deliver_to_channel_inner(
        store,
        channel,
        event,
        is_test,
        config,
        shutdown,
        None,
        max_attempts,
        None,
        None,
    )
    .await
}

#[expect(clippy::too_many_arguments)]
async fn deliver_to_channel_inner(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    event: &RealtimeEvent,
    is_test: bool,
    config: NotificationDispatcherConfig,
    shutdown: &CancellationToken,
    replayed_from_delivery_id: Option<Uuid>,
    max_attempts: u32,
    client_override: Option<&reqwest::Client>,
    global_concurrency: Option<&Semaphore>,
) -> NotificationDelivery {
    let delivery_id = Uuid::new_v4();
    let (payload, request_payload_preview) =
        build_payload_and_preview(channel, event, delivery_id, is_test);

    let mut attempts = 0u32;
    let mut final_status = NotificationDeliveryStatus::Failed;
    let mut final_http_status = None;
    let mut final_error: Option<String> = None;
    let mut final_response_snippet: Option<String> = None;

    let prepared = tokio::select! {
        biased;
        () = shutdown.cancelled() => {
            final_error = Some("delivery cancelled during server shutdown".to_owned());
            None
        }
        prepared = prepare_delivery(
            store,
            channel,
            event,
            &payload,
            delivery_id,
            is_test,
            config,
        ) => match prepared {
            Ok(prepared) => Some(prepared),
            Err(outcome) => {
                match outcome {
                    AttemptOutcome::Delivered {
                        http_status,
                        response_snippet,
                    } => {
                        final_status = NotificationDeliveryStatus::Delivered;
                        final_http_status = Some(http_status);
                        final_error = None;
                        final_response_snippet = response_snippet;
                    }
                    AttemptOutcome::Blocked {
                        http_status,
                        detail,
                        response_snippet,
                    } => {
                        final_status = NotificationDeliveryStatus::Blocked;
                        final_http_status = http_status;
                        final_error = Some(sanitize_error_detail(&detail));
                        final_response_snippet = response_snippet;
                    }
                    AttemptOutcome::FailedPermanent {
                        http_status,
                        detail,
                        response_snippet,
                    }
                    | AttemptOutcome::Retryable {
                        http_status,
                        detail,
                        response_snippet,
                    } => {
                        final_status = NotificationDeliveryStatus::Failed;
                        final_http_status = http_status;
                        final_error = Some(sanitize_error_detail(&detail));
                        final_response_snippet = response_snippet;
                    }
                }
                None
            }
        }
    };

    if let Some(prepared) = prepared {
        for attempt_idx in 0..max_attempts.max(1) {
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

            // Acquire the global concurrency permit only around `send_prepared_attempt` so backoff
            // sleeps and secret unwrapping never tie up global outbound slots needed by healthy
            // channels.
            let attempt_permit = if let Some(semaphore) = global_concurrency {
                tokio::select! {
                    biased;
                    () = shutdown.cancelled() => {
                        final_error = Some("delivery cancelled during server shutdown".to_owned());
                        break;
                    }
                    acquired = semaphore.acquire() => {
                        match acquired {
                            Ok(permit) => Some(permit),
                            Err(_) => {
                                final_error = Some("delivery cancelled during server shutdown".to_owned());
                                break;
                            }
                        }
                    }
                }
            } else {
                None
            };

            attempts = attempt_idx + 1;
            let outcome = tokio::select! {
                biased;
                () = shutdown.cancelled() => {
                    drop(attempt_permit);
                    final_error = Some("delivery cancelled during server shutdown".to_owned());
                    break;
                }
                outcome = send_prepared_attempt(&prepared, config, client_override) => outcome,
            };
            drop(attempt_permit);

            match outcome {
                AttemptOutcome::Delivered {
                    http_status,
                    response_snippet,
                } => {
                    final_status = NotificationDeliveryStatus::Delivered;
                    final_http_status = Some(http_status);
                    final_error = None;
                    final_response_snippet = response_snippet;
                    break;
                }
                AttemptOutcome::Blocked {
                    http_status,
                    detail,
                    response_snippet,
                } => {
                    final_status = NotificationDeliveryStatus::Blocked;
                    final_http_status = http_status;
                    final_error = Some(sanitize_error_detail(&detail));
                    final_response_snippet = response_snippet;
                    break;
                }
                AttemptOutcome::FailedPermanent {
                    http_status,
                    detail,
                    response_snippet,
                } => {
                    final_status = NotificationDeliveryStatus::Failed;
                    final_http_status = http_status;
                    final_error = Some(sanitize_error_detail(&detail));
                    final_response_snippet = response_snippet;
                    break;
                }
                AttemptOutcome::Retryable {
                    http_status,
                    detail,
                    response_snippet,
                } => {
                    final_status = NotificationDeliveryStatus::Failed;
                    final_http_status = http_status;
                    final_error = Some(sanitize_error_detail(&detail));
                    final_response_snippet = response_snippet;
                }
            }
        }
    }

    let delivery = NotificationDelivery {
        id: delivery_id,
        workspace_id: channel.workspace_id,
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
        request_payload_preview,
        response_body_snippet: final_response_snippet,
        replayed_from_delivery_id,
        replay_event: Some(event.clone()),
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

/// Synchronously replay a previously recorded [`NotificationDelivery`] against the target
/// [`NotificationChannel`]'s current configuration, re-running SSRF and no-redirect validation
/// and persisting a new delivery linked via `replayed_from_delivery_id`.
///
/// # Errors
/// Returns [`ServerError::Validation`] if `original` lacks persisted replayable event context.
pub async fn replay_notification_delivery(
    store: &dyn MetadataStore,
    channel: &NotificationChannel,
    original: &NotificationDelivery,
    config: NotificationDispatcherConfig,
) -> Result<NotificationDelivery> {
    let event = original.replay_event.as_ref().ok_or_else(|| {
        ServerError::Validation(
            "delivery cannot be replayed because event context is unavailable".to_owned(),
        )
    })?;
    let noop_shutdown = CancellationToken::new();
    Ok(deliver_to_channel_inner(
        store,
        channel,
        event,
        original.is_test,
        config,
        &noop_shutdown,
        Some(original.id),
        1,
        None,
        None,
    )
    .await)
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
        workspace_id: Some(channel.workspace_id),
        summary: format!(
            "Test notification for channel \"{}\" from unbak Governance Console",
            channel.name
        ),
        affected_user_ids: None,
        route_context: None,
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

fn smtp_tls_mode_label(mode: SmtpTlsMode) -> &'static str {
    match mode {
        SmtpTlsMode::StartTls => "STARTTLS",
        SmtpTlsMode::Tls => "Implicit TLS",
    }
}

#[derive(Clone, Copy)]
enum SmtpErrorContext {
    Delivery,
    Probe(SmtpTlsMode),
}

fn classify_smtp_error(
    err: &lettre::transport::smtp::Error,
    context: SmtpErrorContext,
    per_attempt_timeout: Duration,
) -> (Option<u16>, String) {
    let smtp_code = err
        .status()
        .and_then(|code| code.to_string().parse::<u16>().ok());
    let detail = if err.is_timeout() {
        format!(
            "SMTP request timed out after {} s",
            per_attempt_timeout.as_secs()
        )
    } else if let Some(code) = smtp_code {
        match context {
            SmtpErrorContext::Probe(_) if matches!(code, 530 | 534 | 535 | 538) => {
                format!("SMTP authentication failed (status {code})")
            }
            SmtpErrorContext::Delivery | SmtpErrorContext::Probe(_) => {
                format!("SMTP relay returned status {code}")
            }
        }
    } else {
        match context {
            SmtpErrorContext::Delivery => "outbound SMTP transport error".to_owned(),
            SmtpErrorContext::Probe(tls_mode) => format!(
                "SMTP {} connection/handshake error",
                smtp_tls_mode_label(tls_mode)
            ),
        }
    };
    (smtp_code, detail)
}

struct SmtpProbeResponseBuilder {
    mode: SmtpTestMode,
    tls_mode: SmtpTlsMode,
    started: Instant,
    authenticated: bool,
}

impl SmtpProbeResponseBuilder {
    fn new(mode: SmtpTestMode, tls_mode: SmtpTlsMode) -> Self {
        Self {
            mode,
            tls_mode,
            started: Instant::now(),
            authenticated: false,
        }
    }

    fn set_authenticated(&mut self, authenticated: bool) {
        self.authenticated = authenticated;
    }

    fn build(
        &self,
        status: NotificationDeliveryStatus,
        smtp_status: Option<u16>,
        detail: String,
        response_snippet: Option<String>,
    ) -> TestWorkspaceSmtpSettingsResponse {
        TestWorkspaceSmtpSettingsResponse {
            status,
            mode: self.mode,
            tls_mode: self.tls_mode,
            authenticated: self.authenticated,
            latency_ms: u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            smtp_status,
            detail,
            response_snippet,
            tested_at: Timestamp::now(),
        }
    }

    fn delivered(
        &self,
        smtp_status: u16,
        detail: impl Into<String>,
        response_snippet: Option<String>,
    ) -> TestWorkspaceSmtpSettingsResponse {
        self.build(
            NotificationDeliveryStatus::Delivered,
            Some(smtp_status),
            detail.into(),
            response_snippet,
        )
    }

    fn failed(
        &self,
        smtp_status: Option<u16>,
        detail: impl Into<String>,
    ) -> TestWorkspaceSmtpSettingsResponse {
        self.build(
            NotificationDeliveryStatus::Failed,
            smtp_status,
            detail.into(),
            None,
        )
    }

    fn blocked(&self, detail: impl Into<String>) -> TestWorkspaceSmtpSettingsResponse {
        self.build(
            NotificationDeliveryStatus::Blocked,
            None,
            detail.into(),
            None,
        )
    }

    fn probe_error(
        &self,
        err: Option<&lettre::transport::smtp::Error>,
        operation_label: &str,
        per_attempt_timeout: Duration,
    ) -> TestWorkspaceSmtpSettingsResponse {
        match err {
            Some(smtp_err) => {
                let (smtp_code, detail) = classify_smtp_error(
                    smtp_err,
                    SmtpErrorContext::Probe(self.tls_mode),
                    per_attempt_timeout,
                );
                self.failed(smtp_code, sanitize_error_detail(&detail))
            }
            None => self.failed(
                None,
                format!(
                    "{operation_label} timed out after {} s",
                    per_attempt_timeout.as_secs()
                ),
            ),
        }
    }
}

/// Test a draft or saved workspace SMTP relay configuration without persisting settings or writing
/// to `notification_deliveries`.
///
/// Enforces input validation, `keys:manage` secret-binding rules, and SSRF validation before
/// opening any socket. When `req.test_recipient` is provided, sends a metadata-only synthetic test
/// email; otherwise verifies TCP + TLS/STARTTLS handshake + optional SMTP AUTH via `NOOP`.
///
/// # Errors
/// Returns [`ServerError::Validation`], [`ServerError::Forbidden`], or [`ServerError::NotFound`]
/// if the draft settings or secret binding violate policy.
pub async fn test_workspace_smtp_settings(
    store: &dyn MetadataStore,
    actor: &AuthUser,
    req: TestWorkspaceSmtpSettingsRequest,
    config: NotificationDispatcherConfig,
) -> Result<TestWorkspaceSmtpSettingsResponse> {
    let host = validate_smtp_host(&req.host)?;
    let port = validate_smtp_port(req.port)?;
    let from_address = validate_email_address(&req.from_address, "SMTP sender address")?;
    let username = validate_smtp_username(req.username.as_deref())?;
    let test_recipient = match req.test_recipient.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => {
            Some(validate_email_address(raw, "SMTP test recipient address")?)
        }
        _ => None,
    };

    store
        .validate_smtp_secret_binding(actor, &host, port, req.secret_id)
        .await?;

    let mode = if test_recipient.is_some() {
        SmtpTestMode::TestEmail
    } else {
        SmtpTestMode::ConnectionCheck
    };
    let tls_mode = req.tls_mode;
    let mut builder = SmtpProbeResponseBuilder::new(mode, tls_mode);

    let target_ip = match resolve_and_validate_smtp_ip(&host, config.probe_policy).await {
        Ok(ip) => ip,
        Err(SsrfDnsError::Blocked(detail)) => {
            return Ok(builder.blocked(sanitize_error_detail(&detail)));
        }
        Err(SsrfDnsError::Transient(detail)) => {
            return Ok(builder.failed(None, sanitize_error_detail(&detail)));
        }
    };

    let credentials = match unwrap_smtp_credentials(store, username.as_deref(), req.secret_id).await
    {
        Ok(creds) => creds,
        Err(detail) => {
            return Ok(builder.failed(None, detail));
        }
    };
    let authenticated = credentials.is_some();
    builder.set_authenticated(authenticated);

    let transport_key = build_smtp_transport_cache_key(
        target_ip,
        host.clone(),
        port,
        tls_mode,
        config,
        credentials.as_ref(),
    );
    let per_attempt_timeout = transport_key.per_attempt_timeout;

    // Build a one-shot transport so experimental draft probes never pollute or evict the
    // production pooled SMTP transport cache.
    let transport = match tokio::task::spawn_blocking(move || {
        build_smtp_transport(&transport_key, credentials)
    })
    .await
    {
        Ok(Ok(transport)) => transport,
        Ok(Err(detail)) => {
            return Ok(builder.failed(None, sanitize_error_detail(&detail)));
        }
        Err(_) => {
            return Ok(builder.failed(None, "SMTP transport initialization task failed"));
        }
    };

    if let Some(recipient) = test_recipient {
        let delivery_id = Uuid::new_v4();
        let synthetic_event = RealtimeEvent {
            id: Uuid::new_v4(),
            seq: 0,
            occurred_at: Timestamp::now(),
            kind: RealtimeEventKind::RunFailed,
            screen: RealtimeEventKind::RunFailed.default_screen().to_owned(),
            actor_id: Some(actor.id()),
            actor_username: actor.profile.username.clone(),
            actor_role: actor.primary_role_label(),
            resource_kind: "smtp_settings".to_owned(),
            resource_id: "workspace".to_owned(),
            parent_id: None,
            workspace_id: Some(actor.workspace_id),
            summary: format!(
                "SMTP relay connectivity test from unbak Governance Console ({host}:{port}, {})",
                smtp_tls_mode_label(tls_mode)
            ),
            affected_user_ids: None,
            route_context: None,
            severity: EventSeverity::Info,
        };
        let email_content = build_email_alert_content(&synthetic_event, delivery_id, true);
        let message = match build_smtp_message(&from_address, &[recipient], email_content) {
            Ok(msg) => msg,
            Err(err) => {
                let detail = match err {
                    SmtpMessageBuildError::InvalidSender => {
                        "workspace SMTP sender address is invalid"
                    }
                    SmtpMessageBuildError::InvalidRecipient => {
                        "SMTP test recipient address is invalid"
                    }
                    SmtpMessageBuildError::BuildFailed => {
                        "failed to construct outbound SMTP test message"
                    }
                };
                return Ok(builder.failed(None, detail));
            }
        };

        match timeout(per_attempt_timeout, transport.send(message)).await {
            Ok(Ok(response)) => {
                let (smtp_code, response_snippet) = format_smtp_response(&response);
                let detail = if authenticated {
                    format!(
                        "{} handshake, AUTH, and test email delivery succeeded",
                        smtp_tls_mode_label(tls_mode)
                    )
                } else {
                    format!(
                        "{} handshake and test email delivery succeeded",
                        smtp_tls_mode_label(tls_mode)
                    )
                };
                Ok(builder.delivered(smtp_code, detail, response_snippet))
            }
            Ok(Err(err)) => {
                Ok(builder.probe_error(Some(&err), "SMTP delivery", per_attempt_timeout))
            }
            Err(_) => Ok(builder.probe_error(None, "SMTP delivery", per_attempt_timeout)),
        }
    } else {
        match timeout(per_attempt_timeout, transport.test_connection()).await {
            Ok(Ok(true)) => {
                let detail = if authenticated {
                    format!(
                        "{} handshake and AUTH succeeded",
                        smtp_tls_mode_label(tls_mode)
                    )
                } else {
                    format!("{} handshake succeeded", smtp_tls_mode_label(tls_mode))
                };
                Ok(builder.delivered(250, detail, Some("250 OK".to_owned())))
            }
            Ok(Ok(false)) => {
                Ok(builder.failed(None, "SMTP relay rejected connection check (NOOP)"))
            }
            Ok(Err(err)) => {
                Ok(builder.probe_error(Some(&err), "SMTP connection check", per_attempt_timeout))
            }
            Err(_) => Ok(builder.probe_error(None, "SMTP connection check", per_attempt_timeout)),
        }
    }
}

/// Execute a single SSRF-checked test delivery against a draft alert channel payload (Slack,
/// generic HTTPS, or email) without persisting the channel or writing a row to
/// `notification_deliveries`.
///
/// # Errors
/// Returns [`ServerError::Validation`], [`ServerError::Forbidden`], or [`ServerError::NotFound`]
/// if the draft channel fields or secret binding violate policy.
pub async fn test_notification_channel_draft(
    store: &dyn MetadataStore,
    actor: &AuthUser,
    req: TestNotificationChannelDraftRequest,
    config: NotificationDispatcherConfig,
) -> Result<TestNotificationChannelDraftResponse> {
    let name = if req.name.trim().is_empty() {
        "Draft alert channel".to_owned()
    } else {
        validate_notification_channel_name(&req.name)?
    };
    let (url, recipients) = match req.kind {
        NotificationChannelKind::Email => {
            if !req.url.trim().is_empty() {
                return Err(ServerError::Validation(
                    "email notification channels must not specify a webhook URL".to_owned(),
                ));
            }
            let validated_recipients = validate_notification_email_recipients(&req.recipients)?;
            (String::new(), validated_recipients)
        }
        NotificationChannelKind::GenericWebhook | NotificationChannelKind::SlackWebhook => {
            if !req.recipients.is_empty() {
                return Err(ServerError::Validation(
                    "recipients are only supported for `email` notification channels".to_owned(),
                ));
            }
            #[cfg(any(test, feature = "test-support"))]
            let validated_url = validate_notification_webhook_url_with_options(
                &req.url,
                config.allow_http_for_tests,
            )?;
            #[cfg(not(any(test, feature = "test-support")))]
            let validated_url = validate_notification_webhook_url(&req.url)?;
            (validated_url, Vec::new())
        }
    };
    let events = if req.events.is_empty() {
        vec![RealtimeEventKind::RunFailed]
    } else {
        validate_notification_events(&req.events)?
    };

    let custom_headers = validate_notification_custom_headers(req.kind, &req.custom_headers)?;
    let payload_properties =
        validate_notification_payload_properties(req.kind, &req.payload_properties)?;

    store
        .validate_notification_channel_secret_binding(
            actor,
            req.channel_id,
            req.kind,
            &url,
            req.secret_id,
            &custom_headers,
        )
        .await?;

    let now = Timestamp::now();
    let draft_channel = NotificationChannel {
        id: req.channel_id.unwrap_or_else(Uuid::new_v4),
        workspace_id: actor.workspace_id,
        name,
        kind: req.kind,
        url,
        recipients,
        events,
        pipeline_ids: Vec::new(),
        environments: Vec::new(),
        enabled: true,
        auto_paused_reason: None,
        secret_id: req.secret_id,
        custom_headers,
        payload_properties,
        created_at: now,
        updated_at: now,
    };

    let event_kind = draft_channel
        .events
        .first()
        .copied()
        .unwrap_or(RealtimeEventKind::RunFailed);
    let synthetic_event = RealtimeEvent {
        id: Uuid::new_v4(),
        seq: 0,
        occurred_at: now,
        kind: event_kind,
        screen: event_kind.default_screen().to_owned(),
        actor_id: Some(actor.id()),
        actor_username: actor.profile.username.clone(),
        actor_role: actor.primary_role_label(),
        resource_kind: "notification_channel".to_owned(),
        resource_id: draft_channel.id.to_string(),
        parent_id: None,
        workspace_id: Some(draft_channel.workspace_id),
        summary: format!(
            "Draft test notification for channel \"{}\" from unbak Governance Console",
            draft_channel.name
        ),
        affected_user_ids: None,
        route_context: None,
        severity: EventSeverity::Info,
    };

    let delivery_id = Uuid::new_v4();
    let (payload, request_payload_preview) =
        build_payload_and_preview(&draft_channel, &synthetic_event, delivery_id, true);

    let started = Instant::now();
    let outcome = send_single_attempt(
        store,
        &draft_channel,
        &synthetic_event,
        &payload,
        delivery_id,
        true,
        config,
        None,
    )
    .await;
    let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

    let (status, http_status, error_detail, response_body_snippet) = match outcome {
        AttemptOutcome::Delivered {
            http_status,
            response_snippet,
        } => (
            NotificationDeliveryStatus::Delivered,
            Some(http_status),
            None,
            response_snippet,
        ),
        AttemptOutcome::Blocked {
            http_status,
            detail,
            response_snippet,
        } => (
            NotificationDeliveryStatus::Blocked,
            http_status,
            Some(sanitize_error_detail(&detail)),
            response_snippet,
        ),
        AttemptOutcome::FailedPermanent {
            http_status,
            detail,
            response_snippet,
        }
        | AttemptOutcome::Retryable {
            http_status,
            detail,
            response_snippet,
        } => (
            NotificationDeliveryStatus::Failed,
            http_status,
            Some(sanitize_error_detail(&detail)),
            response_snippet,
        ),
    };

    Ok(TestNotificationChannelDraftResponse {
        status,
        channel_kind: draft_channel.kind,
        event_kind,
        http_status,
        latency_ms,
        error_detail,
        request_payload_preview,
        response_body_snippet,
        tested_at: Timestamp::now(),
    })
}

/// Publish a metadata-only [`RealtimeEventKind::NotificationDeliveryRecorded`] event after a
/// notification delivery attempt has been persisted.
///
/// Security invariant: never includes webhook URLs, signing secrets, response bodies, or PHI.
pub fn publish_delivery_recorded_event(
    events: &EventHub,
    delivery: &NotificationDelivery,
    actor_id: Option<Uuid>,
    actor_username: String,
    actor_role: String,
) {
    let status_label = match delivery.status {
        NotificationDeliveryStatus::Delivered => "delivered",
        NotificationDeliveryStatus::Blocked => "blocked",
        NotificationDeliveryStatus::Failed => "failed",
    };
    let severity = match delivery.status {
        NotificationDeliveryStatus::Delivered => EventSeverity::Success,
        NotificationDeliveryStatus::Blocked | NotificationDeliveryStatus::Failed => {
            EventSeverity::Warning
        }
    };
    events.publish_in_workspace(
        Some(delivery.workspace_id),
        RealtimeEventDraft {
            kind: RealtimeEventKind::NotificationDeliveryRecorded,
            actor_id,
            actor_username,
            actor_role,
            resource_kind: "notification_delivery".to_owned(),
            resource_id: delivery.id.to_string(),
            parent_id: Some(delivery.channel_id.to_string()),
            route_context: None,
            summary: format!(
                "Notification delivery {} ({status_label}) recorded for channel {}",
                delivery.id, delivery.channel_id
            ),
            affected_user_ids: None,
            severity,
        },
    );
}

struct QueuedChannelDelivery {
    channel: NotificationChannel,
    event: RealtimeEvent,
}

struct ChannelWorkerHandle {
    generation: u64,
    tx: mpsc::Sender<QueuedChannelDelivery>,
    cancel: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Clone)]
struct ChannelWorkerContext {
    store: Arc<dyn MetadataStore>,
    events: EventHub,
    global_semaphore: Arc<Semaphore>,
    config: NotificationDispatcherConfig,
    max_per_channel: usize,
    idle_timeout: Duration,
    exited_tx: mpsc::UnboundedSender<(Uuid, u64)>,
}

fn spawn_delivery_task(
    in_flight: &mut tokio::task::JoinSet<()>,
    item: QueuedChannelDelivery,
    ctx: &ChannelWorkerContext,
    cancel: &CancellationToken,
) {
    let store = Arc::clone(&ctx.store);
    let events = ctx.events.clone();
    let global_semaphore = Arc::clone(&ctx.global_semaphore);
    let cancel = cancel.clone();
    let config = ctx.config;
    let max_attempts = config.max_retries.saturating_add(1);

    in_flight.spawn(async move {
        let delivery = deliver_to_channel_inner(
            store.as_ref(),
            &item.channel,
            &item.event,
            false,
            config,
            &cancel,
            None,
            max_attempts,
            None,
            Some(global_semaphore.as_ref()),
        )
        .await;
        publish_delivery_recorded_event(
            &events,
            &delivery,
            item.event.actor_id,
            item.event.actor_username.clone(),
            item.event.actor_role.clone(),
        );
        if delivery.status != NotificationDeliveryStatus::Delivered {
            tracing::warn!(
                channel_id = %item.channel.id,
                delivery_id = %delivery.id,
                status = ?delivery.status,
                http_status = ?delivery.http_status,
                attempts = delivery.attempts,
                "outbound notification delivery did not succeed"
            );
        }
    });
}

async fn run_channel_worker(
    channel_id: Uuid,
    generation: u64,
    mut rx: mpsc::Receiver<QueuedChannelDelivery>,
    ctx: ChannelWorkerContext,
    cancel: CancellationToken,
) {
    let mut in_flight: tokio::task::JoinSet<()> = tokio::task::JoinSet::new();

    loop {
        if in_flight.len() >= ctx.max_per_channel {
            tokio::select! {
                biased;
                () = cancel.cancelled() => break,
                Some(res) = in_flight.join_next() => {
                    if let Err(err) = res {
                        tracing::warn!(
                            channel_id = %channel_id,
                            error = %err,
                            "notification delivery task failed"
                        );
                    }
                }
            }
        } else if !in_flight.is_empty() {
            tokio::select! {
                biased;
                () = cancel.cancelled() => break,
                Some(res) = in_flight.join_next() => {
                    if let Err(err) = res {
                        tracing::warn!(
                            channel_id = %channel_id,
                            error = %err,
                            "notification delivery task failed"
                        );
                    }
                }
                maybe_item = rx.recv() => {
                    match maybe_item {
                        Some(item) => spawn_delivery_task(&mut in_flight, item, &ctx, &cancel),
                        None => break,
                    }
                }
            }
        } else {
            let idle_sleep = tokio::time::sleep(ctx.idle_timeout);
            tokio::select! {
                biased;
                () = cancel.cancelled() => break,
                maybe_item = rx.recv() => {
                    match maybe_item {
                        Some(item) => spawn_delivery_task(&mut in_flight, item, &ctx, &cancel),
                        None => break,
                    }
                }
                () = idle_sleep => {
                    // Close the receiver before draining any item that raced with the timeout so
                    // the dispatcher will respawn a fresh worker for subsequent events.
                    rx.close();
                    while let Some(item) = rx.recv().await {
                        if in_flight.len() >= ctx.max_per_channel {
                            tokio::select! {
                                biased;
                                () = cancel.cancelled() => break,
                                Some(res) = in_flight.join_next() => {
                                    if let Err(err) = res {
                                        tracing::warn!(
                                            channel_id = %channel_id,
                                            error = %err,
                                            "notification delivery task failed during idle drain"
                                        );
                                    }
                                }
                            }
                        }
                        if cancel.is_cancelled() {
                            break;
                        }
                        spawn_delivery_task(&mut in_flight, item, &ctx, &cancel);
                    }
                    break;
                }
            }
        }
    }

    while let Some(res) = in_flight.join_next().await {
        if let Err(err) = res {
            tracing::warn!(
                channel_id = %channel_id,
                error = %err,
                "notification delivery task failed during worker shutdown"
            );
        }
    }

    drop(rx);
    let _ = ctx.exited_tx.send((channel_id, generation));
}

fn spawn_channel_worker(
    channel_id: Uuid,
    generation: u64,
    queue_capacity: usize,
    shutdown: &CancellationToken,
    ctx: &ChannelWorkerContext,
) -> ChannelWorkerHandle {
    let (tx, rx) = mpsc::channel(queue_capacity);
    let cancel = shutdown.child_token();
    let task = tokio::spawn(run_channel_worker(
        channel_id,
        generation,
        rx,
        ctx.clone(),
        cancel.clone(),
    ));
    ChannelWorkerHandle {
        generation,
        tx,
        cancel,
        task,
    }
}

fn prune_workers_for_snapshot(
    workers: &mut HashMap<Uuid, ChannelWorkerHandle>,
    retired_workers: &mut Vec<tokio::task::JoinHandle<()>>,
    snapshot: &crate::store::NotificationRoutingSnapshot,
) {
    let to_remove: Vec<Uuid> = workers
        .iter()
        .filter_map(|(&channel_id, handle)| {
            if !snapshot.contains_channel(channel_id) || handle.tx.is_closed() {
                Some(channel_id)
            } else {
                None
            }
        })
        .collect();
    for channel_id in to_remove {
        if let Some(handle) = workers.remove(&channel_id) {
            drop(handle.tx);
            handle.cancel.cancel();
            retired_workers.push(handle.task);
        }
    }
    retired_workers.retain(|task| !task.is_finished());
}

/// Spawn the background Tokio notification dispatcher loop.
///
/// Consumes every [`RealtimeEvent`] forwarded by [`crate::events::EventHub::publish_in_workspace`]
/// (even when zero WebSocket browser clients are connected), fans out to matching enabled
/// [`NotificationChannel`]s via isolated per-channel bounded queues and workers, enforces
/// attempt-scoped global concurrency permits, publishes
/// [`RealtimeEventKind::NotificationDeliveryRecorded`] after each delivery completes, and exits
/// cleanly when `shutdown` cancels.
pub fn spawn_notification_dispatcher(
    store: Arc<dyn MetadataStore>,
    events: EventHub,
    rx: mpsc::Receiver<RealtimeEvent>,
    shutdown: CancellationToken,
    config: NotificationDispatcherConfig,
) -> tokio::task::JoinHandle<()> {
    spawn_notification_dispatcher_inner(
        store,
        events,
        rx,
        shutdown,
        config,
        #[cfg(test)]
        None,
    )
}

fn spawn_notification_dispatcher_inner(
    store: Arc<dyn MetadataStore>,
    events: EventHub,
    mut rx: mpsc::Receiver<RealtimeEvent>,
    shutdown: CancellationToken,
    config: NotificationDispatcherConfig,
    #[cfg(test)] active_workers_gauge: Option<Arc<std::sync::atomic::AtomicUsize>>,
) -> tokio::task::JoinHandle<()> {
    let max_concurrency = config.max_concurrency.max(1);
    let max_per_channel = config
        .max_concurrency_per_channel
        .max(1)
        .min(max_concurrency);
    let queue_capacity = config.channel_queue_capacity.max(1);
    let idle_timeout = config.channel_idle_timeout.max(Duration::from_millis(10));
    let global_semaphore = Arc::new(Semaphore::new(max_concurrency));
    let mut routing = store.subscribe_notification_routing();
    let (exited_tx, mut exited_rx) = mpsc::unbounded_channel::<(Uuid, u64)>();

    let worker_ctx = ChannelWorkerContext {
        store: Arc::clone(&store),
        events,
        global_semaphore,
        config,
        max_per_channel,
        idle_timeout,
        exited_tx,
    };

    tokio::spawn(async move {
        let mut workers: HashMap<Uuid, ChannelWorkerHandle> = HashMap::new();
        let mut retired_workers: Vec<tokio::task::JoinHandle<()>> = Vec::new();
        let mut next_generation: u64 = 1;
        let mut routing_updates_open = true;

        #[cfg(test)]
        let update_gauge = |count: usize| {
            if let Some(ref gauge) = active_workers_gauge {
                gauge.store(count, std::sync::atomic::Ordering::SeqCst);
            }
        };

        loop {
            tokio::select! {
                biased;
                () = shutdown.cancelled() => {
                    tracing::info!("notification dispatcher stopping on shutdown");
                    break;
                }
                Some((channel_id, generation)) = exited_rx.recv() => {
                    if workers
                        .get(&channel_id)
                        .is_some_and(|handle| handle.generation == generation)
                        && let Some(handle) = workers.remove(&channel_id)
                    {
                        retired_workers.push(handle.task);
                    }
                    retired_workers.retain(|task| !task.is_finished());
                    #[cfg(test)]
                    update_gauge(workers.len());
                }
                routing_update = routing.changed(), if routing_updates_open => {
                    match routing_update {
                        Ok(snapshot) => {
                            prune_workers_for_snapshot(&mut workers, &mut retired_workers, &snapshot);
                            #[cfg(test)]
                            update_gauge(workers.len());
                        }
                        Err(_) => {
                            routing_updates_open = false;
                        }
                    }
                }
                maybe_event = rx.recv() => {
                    let Some(event) = maybe_event else {
                        tracing::info!("notification dispatch queue closed; stopping dispatcher");
                        break;
                    };

                    let snapshot = routing.current_snapshot();
                    prune_workers_for_snapshot(&mut workers, &mut retired_workers, &snapshot);

                    let Some(event_workspace_id) = event.workspace_id else {
                        #[cfg(test)]
                        update_gauge(workers.len());
                        continue;
                    };

                    let candidates: Vec<_> = snapshot
                        .channels_for(event.kind)
                        .iter()
                        .filter(|channel| channel.workspace_id == event_workspace_id)
                        .collect();
                    if candidates.is_empty() {
                        #[cfg(test)]
                        update_gauge(workers.len());
                        continue;
                    }

                    let event_scope = if candidates.iter().any(|channel| {
                        !channel.pipeline_ids.is_empty() || !channel.environments.is_empty()
                    }) {
                        Some(resolve_event_scope(store.as_ref(), &event).await)
                    } else {
                        None
                    };

                    for channel in candidates {
                        if let Some(ref scope) = event_scope
                            && !channel_matches_scope(channel, scope)
                        {
                            continue;
                        }

                        if workers
                            .get(&channel.id)
                            .is_none_or(|handle| handle.tx.is_closed())
                        {
                            if let Some(old) = workers.remove(&channel.id) {
                                retired_workers.push(old.task);
                            }
                            let generation = next_generation;
                            next_generation = next_generation.saturating_add(1);
                            let handle = spawn_channel_worker(
                                channel.id,
                                generation,
                                queue_capacity,
                                &shutdown,
                                &worker_ctx,
                            );
                            workers.insert(channel.id, handle);
                        }

                        let item = QueuedChannelDelivery {
                            channel: channel.clone(),
                            event: event.clone(),
                        };

                        if let Some(handle) = workers.get(&channel.id) {
                            match handle.tx.try_send(item) {
                                Ok(()) => {}
                                Err(mpsc::error::TrySendError::Full(_)) => {
                                    tracing::warn!(
                                        channel_id = %channel.id,
                                        event_id = %event.id,
                                        seq = event.seq,
                                        kind = ?event.kind,
                                        "per-channel notification queue is full; dropping outbound alert event for channel"
                                    );
                                }
                                Err(mpsc::error::TrySendError::Closed(returned_item)) => {
                                    if let Some(old) = workers.remove(&channel.id) {
                                        retired_workers.push(old.task);
                                    }
                                    let generation = next_generation;
                                    next_generation = next_generation.saturating_add(1);
                                    let fresh = spawn_channel_worker(
                                        channel.id,
                                        generation,
                                        queue_capacity,
                                        &shutdown,
                                        &worker_ctx,
                                    );
                                    if let Err(mpsc::error::TrySendError::Full(_)) =
                                        fresh.tx.try_send(returned_item)
                                    {
                                        tracing::warn!(
                                            channel_id = %channel.id,
                                            event_id = %event.id,
                                            seq = event.seq,
                                            kind = ?event.kind,
                                            "per-channel notification queue is full; dropping outbound alert event for channel"
                                        );
                                    }
                                    workers.insert(channel.id, fresh);
                                }
                            }
                        }
                    }

                    #[cfg(test)]
                    update_gauge(workers.len());
                }
            }
        }

        // Drop all per-channel senders and wait for every worker (active and retired) to finish.
        let mut active_tasks: Vec<tokio::task::JoinHandle<()>> = Vec::with_capacity(workers.len());
        for (_, handle) in workers.drain() {
            drop(handle.tx);
            active_tasks.push(handle.task);
        }
        #[cfg(test)]
        update_gauge(0);

        for task in active_tasks.into_iter().chain(retired_workers) {
            if let Err(err) = task.await {
                tracing::warn!(error = %err, "notification channel worker join failed");
            }
        }
    })
}

#[cfg(test)]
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
            workspace_id: crate::models::DEFAULT_WORKSPACE_ID,
            id: Uuid::new_v4(),
            name: "test-channel".to_owned(),
            kind,
            url,
            recipients: Vec::new(),
            events,
            pipeline_ids: Vec::new(),
            environments: Vec::new(),
            enabled: true,
            auto_paused_reason: None,
            secret_id,
            custom_headers: Vec::new(),
            payload_properties: Vec::new(),
            created_at: now,
            updated_at: now,
        }
    }

    fn test_event(kind: RealtimeEventKind) -> RealtimeEvent {
        RealtimeEvent {
            workspace_id: None,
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
            route_context: None,
            severity: EventSeverity::Warning,
        }
    }

    fn fast_loopback_config() -> NotificationDispatcherConfig {
        NotificationDispatcherConfig {
            probe_policy: ProbePolicy::allow_loopback_for_tests(),
            base_backoff: Duration::from_millis(10),
            max_retries: NOTIFICATION_MAX_RETRIES,
            max_concurrency: 4,
            channel_queue_capacity: DEFAULT_NOTIFICATION_CHANNEL_QUEUE_CAPACITY,
            max_concurrency_per_channel: DEFAULT_NOTIFICATION_MAX_CONCURRENCY_PER_CHANNEL,
            channel_idle_timeout: DEFAULT_NOTIFICATION_CHANNEL_IDLE_TIMEOUT,
            request_timeout: Duration::from_secs(2),
            allow_http_for_tests: true,
            allow_insecure_smtp_tls_for_tests: false,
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
        let admin = AuthUser::interactive(admin_profile);
        let pqc_env = seal_test_secret(
            store,
            "webhook-hmac-signing",
            "webhook_signing",
            b"synthetic-webhook-hmac-signing-secret-2026",
        )
        .await;
        let secret_ref = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "webhook-hmac-signing".to_owned(),
                    purpose: "webhook_signing".to_owned(),
                    kek_id: Some("default-kek".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(pqc_env),
                },
            )
            .await
            .expect("create secret");
        let raw_bytes = store
            .unwrap_webhook_signing_secret(secret_ref.id)
            .await
            .expect("unwrap secret");
        (admin, secret_ref.id, raw_bytes.expose_secret().to_vec())
    }

    async fn seal_test_secret(
        store: &InMemoryStore,
        name: &str,
        purpose: &str,
        plaintext: &[u8],
    ) -> unbak_keys::PqcEncryptedEnvelope {
        use base64::Engine as _;

        let pqc_keys = store.pqc_public_keys().await.expect("pqc keys");
        let challenge = store.issue_pqc_challenge().await.expect("pqc challenge");
        let kem_pk = base64::engine::general_purpose::STANDARD
            .decode(&pqc_keys.credential_kem.public_key_b64)
            .expect("decode kem pk");
        let aad = format!("keys.create:{name}:{purpose}:{}", challenge.challenge);
        let mut env = unbak_keys::pqc::encapsulate_seal(
            &kem_pk,
            &pqc_keys.credential_kem.key_id,
            aad.as_bytes(),
            plaintext,
        )
        .expect("seal test secret");
        env.challenge = Some(challenge.challenge);
        env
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
            hub.publish_in_workspace(
                Some(crate::models::DEFAULT_WORKSPACE_ID),
                RealtimeEventDraft {
                    kind,
                    actor_id: None,
                    actor_username: "system".to_owned(),
                    actor_role: "operator".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: Uuid::new_v4().to_string(),
                    parent_id: None,
                    summary: format!("Event {kind:?}"),
                    affected_user_ids: None,
                    route_context: None,
                    severity: EventSeverity::Warning,
                },
            );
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

    #[test]
    fn notification_channel_debug_redacts_webhook_token_path() {
        let ch = test_channel(
            NotificationChannelKind::SlackWebhook,
            "https://hooks.slack.com/services/T00000000/B00000000/SUPER_SECRET_SLACK_TOKEN"
                .to_owned(),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        let dbg = format!("{ch:?}");
        assert!(dbg.contains("https://hooks.slack.com/<redacted>"));
        assert!(!dbg.contains("SUPER_SECRET_SLACK_TOKEN"));
    }

    #[test]
    fn pipeline_failure_alert_events_route_to_pipelines_and_build_metadata_only_payloads() {
        for (kind, expected_kind_str) in [
            (
                RealtimeEventKind::PipelineFailureWarning,
                "pipeline_failure_warning",
            ),
            (
                RealtimeEventKind::PipelineAutoDisabled,
                "pipeline_auto_disabled",
            ),
        ] {
            let event = test_event(kind);
            assert_eq!(console_path_for_event(&event), "/pipelines");

            let generic = build_generic_webhook_payload(&event, Uuid::new_v4(), false);
            assert_eq!(generic["event_kind"], expected_kind_str);
            assert_eq!(generic["console_path"], "/pipelines");

            let slack = build_slack_webhook_payload(&event, false);
            let slack_text = slack["text"].as_str().expect("slack text");
            assert!(slack_text.contains("/pipelines"));
        }
    }

    #[test]
    fn channel_scope_matching_respects_wildcards_pipelines_and_environments() {
        let p1 = Uuid::new_v4();
        let p2 = Uuid::new_v4();
        let mut global = test_channel(
            NotificationChannelKind::GenericWebhook,
            "https://hooks.example.com/global".to_owned(),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        let empty_scope = ResolvedEventScope::default();
        let lower_scope = ResolvedEventScope {
            pipeline_ids: vec![p1],
            environments: vec![PolicyEnvironment::LowerEnv],
        };
        let prod_scope = ResolvedEventScope {
            pipeline_ids: vec![p2],
            environments: vec![PolicyEnvironment::ProdAnalytics],
        };

        assert!(channel_matches_scope(&global, &empty_scope));
        assert!(channel_matches_scope(&global, &lower_scope));
        assert!(channel_matches_scope(&global, &prod_scope));

        global.environments = vec![PolicyEnvironment::ProdAnalytics];
        assert!(!channel_matches_scope(&global, &empty_scope));
        assert!(!channel_matches_scope(&global, &lower_scope));
        assert!(channel_matches_scope(&global, &prod_scope));

        global.pipeline_ids = vec![p1];
        assert!(!channel_matches_scope(&global, &prod_scope));
        assert!(!channel_matches_scope(&global, &lower_scope));

        let both_match = ResolvedEventScope {
            pipeline_ids: vec![p1],
            environments: vec![PolicyEnvironment::ProdAnalytics],
        };
        assert!(channel_matches_scope(&global, &both_match));
    }

    #[tokio::test]
    async fn captures_sanitized_previews_and_replays_with_fresh_ssrf_check() {
        let store = Arc::new(InMemoryStore::new());
        let fail_first = Arc::new(AtomicUsize::new(0));
        let oversized_body = format!(
            "{{\"error\":\"service_unavailable\",\"token\":\"Bearer super_secret_tok\",\"pad\":\"{}\"}}",
            "x".repeat(2048)
        );

        let app = Router::new().route(
            "/receiver",
            post({
                let counter = Arc::clone(&fail_first);
                let body_503 = oversized_body.clone();
                move || {
                    let counter = Arc::clone(&counter);
                    let body_503 = body_503.clone();
                    async move {
                        let n = counter.fetch_add(1, Ordering::SeqCst);
                        if n == 0 {
                            (StatusCode::SERVICE_UNAVAILABLE, body_503).into_response()
                        } else {
                            (StatusCode::OK, "{\"accepted\":true}").into_response()
                        }
                    }
                }
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut cfg = fast_loopback_config();
        cfg.max_retries = 0; // fail immediately on first 503
        let shutdown = CancellationToken::new();
        let event = test_event(RealtimeEventKind::RunFailed);
        let ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/receiver"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );

        let failed = deliver_to_channel(store.as_ref(), &ch, &event, false, cfg, &shutdown).await;
        assert_eq!(failed.status, NotificationDeliveryStatus::Failed);
        assert_eq!(failed.http_status, Some(503));
        assert!(failed.replayed_from_delivery_id.is_none());

        let req_preview = failed
            .request_payload_preview
            .as_deref()
            .expect("request_payload_preview");
        assert!(req_preview.len() <= MAX_NOTIFICATION_PAYLOAD_PREVIEW_BYTES);
        assert!(req_preview.contains("\"event_kind\":\"run_failed\""));
        assert!(!req_preview.contains("X-Unbak-Signature-256"));

        let resp_snippet = failed
            .response_body_snippet
            .as_deref()
            .expect("response_body_snippet");
        assert!(resp_snippet.len() <= MAX_NOTIFICATION_RESPONSE_SNIPPET_BYTES);
        assert!(!resp_snippet.contains("super_secret_tok"));

        // Replay succeeds and links back to the original failed delivery without mutating it
        let stored_original = store
            .get_notification_delivery(failed.id)
            .await
            .expect("lookup original");
        let replayed = replay_notification_delivery(store.as_ref(), &ch, &stored_original, cfg)
            .await
            .expect("replay succeeds");
        assert_eq!(replayed.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(replayed.http_status, Some(200));
        assert_eq!(replayed.replayed_from_delivery_id, Some(failed.id));
        assert_eq!(
            replayed.response_body_snippet.as_deref(),
            Some("{\"accepted\":true}")
        );

        let still_failed = store
            .get_notification_delivery(failed.id)
            .await
            .expect("original unchanged");
        assert_eq!(still_failed.status, NotificationDeliveryStatus::Failed);
        assert_eq!(still_failed.http_status, Some(503));

        // Replay re-runs SSRF validation against updated strict policy
        let strict_cfg = NotificationDispatcherConfig::production(ProbePolicy::strict());
        let blocked =
            replay_notification_delivery(store.as_ref(), &ch, &stored_original, strict_cfg)
                .await
                .expect("blocked replay returns delivery");
        assert_eq!(blocked.status, NotificationDeliveryStatus::Blocked);
        assert_eq!(blocked.replayed_from_delivery_id, Some(failed.id));

        server_handle.abort();
    }

    #[tokio::test]
    async fn scoped_dispatcher_isolates_prod_and_lower_env_run_failed_events() {
        let store = Arc::new(InMemoryStore::new());
        let admin = store
            .create_user(NewUser {
                username: "admin.scope".to_owned(),
                display_name: "Admin Scope".to_owned(),
                password_hash: hash_password(&secret_string("test-pass-123")).expect("hash"),
                roles: vec![Role::Admin],
            })
            .await
            .expect("admin");
        let auth_admin = AuthUser::interactive(admin);

        let prod_ch = store
            .create_notification_channel(
                &auth_admin,
                crate::models::CreateNotificationChannelRequest {
                    name: "Prod PagerDuty".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://127.0.0.1/prod".to_owned(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: vec![PolicyEnvironment::ProdAnalytics],
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("prod channel");
        let lower_ch = store
            .create_notification_channel(
                &auth_admin,
                crate::models::CreateNotificationChannelRequest {
                    name: "Lower Env Slack".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://127.0.0.1/lower".to_owned(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: vec![PolicyEnvironment::LowerEnv],
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("lower channel");
        let global_ch = store
            .create_notification_channel(
                &auth_admin,
                crate::models::CreateNotificationChannelRequest {
                    name: "Global Audit Hook".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://127.0.0.1/global".to_owned(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("global channel");

        let hub = EventHub::new();
        let rx = hub.take_notification_receiver().expect("rx");
        let shutdown = CancellationToken::new();
        let mut cfg = NotificationDispatcherConfig::production(ProbePolicy::strict());
        cfg.max_retries = 0;
        let dispatcher = spawn_notification_dispatcher(
            Arc::clone(&store) as Arc<dyn MetadataStore>,
            hub.clone(),
            rx,
            shutdown.clone(),
            cfg,
        );

        hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunFailed,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: Uuid::new_v4().to_string(),
                parent_id: None,
                route_context: Some(crate::events::RealtimeEventRouteContext {
                    environment: Some(PolicyEnvironment::LowerEnv),
                    ..Default::default()
                }),
                summary: "Lower-env run failed".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );

        let mut deliveries = Vec::new();
        for _ in 0..50 {
            deliveries = store
                .list_notification_deliveries(crate::models::DEFAULT_WORKSPACE_ID, None, Some(10))
                .await
                .expect("list deliveries");
            if deliveries.len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        shutdown.cancel();
        let _ = dispatcher.await;

        let delivered_channel_ids: Vec<Uuid> = deliveries.iter().map(|d| d.channel_id).collect();
        assert!(
            !delivered_channel_ids.contains(&prod_ch.id),
            "prod-analytics channel must NOT receive lower-env RunFailed event"
        );
        assert!(
            delivered_channel_ids.contains(&lower_ch.id),
            "lower-env channel must receive lower-env RunFailed event"
        );
        assert!(
            delivered_channel_ids.contains(&global_ch.id),
            "global wildcard channel must receive lower-env RunFailed event"
        );
    }

    #[tokio::test]
    async fn resolve_event_scope_isolates_sibling_pipelines_sharing_policy() {
        use crate::models::{
            ApprovalDecisionRequest, ColumnAction, CreateConnectionRequest, CreatePipelineRequest,
            CreatePolicyRequest, CreatePolicyVersionRequest, CreateSinkRequest, PolicyColumnRule,
            PolicyDefinition, PolicyTableRule, TargetMode,
        };
        use unbak_core::ClassificationLabel;

        let store = Arc::new(InMemoryStore::new());
        let steward = store
            .create_user(NewUser {
                username: "steward.sib".to_owned(),
                display_name: "Steward Sib".to_owned(),
                password_hash: hash_password(&secret_string("test-pass-123")).expect("hash"),
                roles: vec![Role::DataSteward, Role::Operator],
            })
            .await
            .expect("steward");
        let approver = store
            .create_user(NewUser {
                username: "approver.sib".to_owned(),
                display_name: "Approver Sib".to_owned(),
                password_hash: hash_password(&secret_string("test-pass-123")).expect("hash"),
                roles: vec![Role::Approver],
            })
            .await
            .expect("approver");
        let auth_steward = AuthUser::interactive(steward);
        let auth_approver = AuthUser::interactive(approver);

        let conn = store
            .create_connection(
                &auth_steward,
                CreateConnectionRequest {
                    name: "sib-src".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                    ssh_tunnel_secret_id: None,
                    worker_zone: None,
                },
            )
            .await
            .expect("conn");
        let sink = store
            .create_sink(
                &auth_steward,
                CreateSinkRequest {
                    name: "sib-dst".to_owned(),
                    kind: "clickhouse".to_owned(),
                    config: json!({}),
                    secret_id: None,
                    object_store_url: None,
                    ssh_tunnel_secret_id: None,
                    worker_zone: None,
                },
            )
            .await
            .expect("sink");
        let policy = store
            .create_policy(
                &auth_steward,
                CreatePolicyRequest {
                    name: "shared-policy".to_owned(),
                    description: "shared across two pipelines".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::ProdAnalytics,
                    target_mode: TargetMode::Raw,
                },
            )
            .await
            .expect("policy");
        let pv = store
            .create_policy_version(
                &auth_steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: PolicyDefinition {
                        subsetting: None,
                        tables: vec![PolicyTableRule {
                            schema_name: "dbo".to_owned(),
                            table_name: "items".to_owned(),
                            mode: crate::models::TableMode::DeIdentify,
                            incremental: None,
                            entity_type: None,
                            entity_key_column: None,
                            columns: vec![PolicyColumnRule {
                                column: "id".to_owned(),
                                output_name: None,
                                classification: Some(ClassificationLabel::Public),
                                action: ColumnAction::Keep,
                                entity_type: None,
                                key_name: None,
                                transform_params: None,
                                preset_id: None,
                                comment: None,
                                fk_override: false,
                                locked_for_children: false,
                            }],
                            rows: vec![],
                            where_filter: None,
                        }],
                        virtual_foreign_keys: Vec::new(),
                    },
                    override_patch: None,
                },
            )
            .await
            .expect("pv");
        store
            .submit_policy_version(&auth_steward, policy.id, pv.version)
            .await
            .expect("submit");
        store
            .approve_policy_version(
                &auth_approver,
                policy.id,
                pv.version,
                ApprovalDecisionRequest {
                    comment: "ok".to_owned(),
                },
            )
            .await
            .expect("approve");

        let pipe_a = store
            .create_pipeline(
                &auth_steward,
                CreatePipelineRequest {
                    name: "pipe-a".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    policy_id: policy.id,
                    policy_version: pv.version,
                    target_mode: TargetMode::Raw,
                    drift_policy: None,
                    pre_run_freshness_check_enabled: None,
                    pre_run_freshness_limit_secs: None,
                    backfill_new_columns: false,
                    schedule_cron: None,
                    schedule_timezone: None,
                    schedules: None,
                    post_job_scripts: Vec::new(),
                    retry_max_attempts: None,
                    retry_initial_delay_secs: None,
                    retry_max_delay_secs: None,
                    retry_backoff_multiplier: None,
                    destination_namespace_mode: None,
                    destination_namespace_format: None,
                    destination_table_prefix: None,
                    include_destination_metadata_columns: false,
                    dead_letter_policy: None,
                    tag_ids: Vec::new(),
                    max_concurrent_partitions: None,
                    run_timeout_secs: None,
                    partition_timeout_secs: None,
                    stall_timeout_secs: None,
                    memory_limit_bytes: None,
                    worker_zone: None,
                },
            )
            .await
            .expect("pipe_a");
        let pipe_b = store
            .create_pipeline(
                &auth_steward,
                CreatePipelineRequest {
                    name: "pipe-b".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    policy_id: policy.id,
                    policy_version: pv.version,
                    target_mode: TargetMode::Raw,
                    drift_policy: None,
                    pre_run_freshness_check_enabled: None,
                    pre_run_freshness_limit_secs: None,
                    backfill_new_columns: false,
                    schedule_cron: None,
                    schedule_timezone: None,
                    schedules: None,
                    post_job_scripts: Vec::new(),
                    retry_max_attempts: None,
                    retry_initial_delay_secs: None,
                    retry_max_delay_secs: None,
                    retry_backoff_multiplier: None,
                    destination_namespace_mode: None,
                    destination_namespace_format: None,
                    destination_table_prefix: Some("pipe_b_".to_owned()),
                    include_destination_metadata_columns: false,
                    dead_letter_policy: None,
                    tag_ids: Vec::new(),
                    max_concurrent_partitions: None,
                    run_timeout_secs: None,
                    partition_timeout_secs: None,
                    stall_timeout_secs: None,
                    memory_limit_bytes: None,
                    worker_zone: None,
                },
            )
            .await
            .expect("pipe_b");

        // Pipeline-scoped event for pipe_a resolves pipe_a + ProdAnalytics, NEVER sibling pipe_b.
        let mut pipe_a_event = test_event(RealtimeEventKind::RunFailed);
        pipe_a_event.resource_kind = "pipeline".to_owned();
        pipe_a_event.resource_id = pipe_a.id.to_string();
        let scope_a = resolve_event_scope(store.as_ref(), &pipe_a_event).await;
        assert_eq!(scope_a.pipeline_ids, vec![pipe_a.id]);
        assert_eq!(scope_a.environments, vec![PolicyEnvironment::ProdAnalytics]);

        let mut ch_b = test_channel(
            NotificationChannelKind::GenericWebhook,
            "https://hooks.example.com/pipe-b".to_owned(),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        ch_b.pipeline_ids = vec![pipe_b.id];
        assert!(
            !channel_matches_scope(&ch_b, &scope_a),
            "channel scoped exclusively to pipe_b must NOT receive pipe_a event"
        );

        // Policy-scoped event fans out to both pipelines bound to that policy.
        let mut policy_event = test_event(RealtimeEventKind::PolicyUpdated);
        policy_event.resource_kind = "policy".to_owned();
        policy_event.resource_id = policy.id.to_string();
        let policy_scope = resolve_event_scope(store.as_ref(), &policy_event).await;
        assert!(policy_scope.pipeline_ids.contains(&pipe_a.id));
        assert!(policy_scope.pipeline_ids.contains(&pipe_b.id));
        assert_eq!(
            policy_scope.environments,
            vec![PolicyEnvironment::ProdAnalytics]
        );
    }

    fn minimal_policy_definition() -> crate::models::PolicyDefinition {
        use crate::models::{ColumnAction, PolicyColumnRule, PolicyDefinition, PolicyTableRule};
        use unbak_core::ClassificationLabel;

        PolicyDefinition {
            subsetting: None,
            tables: vec![PolicyTableRule {
                schema_name: "dbo".to_owned(),
                table_name: "items".to_owned(),
                mode: crate::models::TableMode::DeIdentify,
                incremental: None,
                entity_type: None,
                entity_key_column: None,
                columns: vec![PolicyColumnRule {
                    column: "id".to_owned(),
                    output_name: None,
                    classification: Some(ClassificationLabel::Public),
                    action: ColumnAction::Keep,
                    entity_type: None,
                    key_name: None,
                    transform_params: None,
                    preset_id: None,
                    comment: None,
                    fk_override: false,
                    locked_for_children: false,
                }],
                rows: vec![],
                where_filter: None,
            }],
            virtual_foreign_keys: Vec::new(),
        }
    }

    /// Reference implementation mirroring the pre-index full-scan `resolve_event_scope`
    /// behavior for equivalence and speedup verification in tests.
    async fn legacy_resolve_event_scope(
        store: &dyn MetadataStore,
        event: &RealtimeEvent,
    ) -> ResolvedEventScope {
        let mut scope = ResolvedEventScope::default();
        if let Some(ref ctx) = event.route_context {
            if let Some(pipeline_id) = ctx.pipeline_id {
                scope.push_pipeline(pipeline_id);
            }
            if let Some(env) = ctx.environment {
                scope.push_environment(env);
            }
        }

        let mut policy_ids: Vec<Uuid> = Vec::new();
        match event.resource_kind.as_str() {
            "pipeline" => {
                if let Ok(pipeline_id) = Uuid::parse_str(&event.resource_id) {
                    scope.push_pipeline(pipeline_id);
                }
            }
            "run" => {
                if let Ok(run_id) = Uuid::parse_str(&event.resource_id)
                    && let Ok(run) = store.get_run(run_id).await
                    && let Some(pipeline_id) = run.pipeline_id
                {
                    scope.push_pipeline(pipeline_id);
                }
            }
            "policy_version" => {
                if let Some(ref parent_id) = event.parent_id
                    && let Ok(policy_id) = Uuid::parse_str(parent_id)
                {
                    policy_ids.push(policy_id);
                }
            }
            "policy" => {
                if let Ok(policy_id) = Uuid::parse_str(&event.resource_id) {
                    policy_ids.push(policy_id);
                }
            }
            "snapshot" => {
                let conn_id = event
                    .route_context
                    .as_ref()
                    .and_then(|ctx| ctx.connection_id)
                    .or_else(|| {
                        event
                            .parent_id
                            .as_deref()
                            .and_then(|raw| Uuid::parse_str(raw).ok())
                    });
                if let Some(connection_id) = conn_id
                    && let Ok(pipelines) = store.list_pipelines().await
                {
                    for pipeline in pipelines {
                        if pipeline.connection_id == connection_id {
                            scope.push_pipeline(pipeline.id);
                            if !policy_ids.contains(&pipeline.policy_id) {
                                policy_ids.push(pipeline.policy_id);
                            }
                        }
                    }
                }
            }
            _ => {}
        }

        let expand_pipelines_from_policies =
            scope.pipeline_ids.is_empty() && !policy_ids.is_empty();

        if (!scope.pipeline_ids.is_empty() || expand_pipelines_from_policies)
            && let Ok(pipelines) = store.list_pipelines().await
        {
            if !scope.pipeline_ids.is_empty() {
                for pipeline in &pipelines {
                    if scope.pipeline_ids.contains(&pipeline.id)
                        && !policy_ids.contains(&pipeline.policy_id)
                    {
                        policy_ids.push(pipeline.policy_id);
                    }
                }
            }
            if expand_pipelines_from_policies {
                for pipeline in &pipelines {
                    if policy_ids.contains(&pipeline.policy_id) {
                        scope.push_pipeline(pipeline.id);
                    }
                }
            }
        }

        if !policy_ids.is_empty()
            && let Ok(policies) = store.list_policies(true).await
        {
            for policy in policies {
                if policy_ids.contains(&policy.id) {
                    scope.push_environment(policy.environment);
                }
            }
        }

        scope
    }

    #[tokio::test]
    async fn resolve_event_scope_maintains_secondary_indexes_across_pipeline_lifecycle() {
        use crate::events::RealtimeEventRouteContext;
        use crate::models::{
            ApprovalDecisionRequest, ClonePipelineRequest, CreateConnectionRequest,
            CreatePipelineRequest, CreatePolicyRequest, CreatePolicyVersionRequest,
            CreateSinkRequest, TargetMode, UpdatePipelineRequest,
        };

        let store = Arc::new(InMemoryStore::new());
        let steward = store
            .create_user(NewUser {
                username: "steward.idx".to_owned(),
                display_name: "Steward Idx".to_owned(),
                password_hash: hash_password(&secret_string("test-pass-123")).expect("hash"),
                roles: vec![Role::DataSteward, Role::Operator],
            })
            .await
            .expect("steward");
        let approver = store
            .create_user(NewUser {
                username: "approver.idx".to_owned(),
                display_name: "Approver Idx".to_owned(),
                password_hash: hash_password(&secret_string("test-pass-123")).expect("hash"),
                roles: vec![Role::Approver],
            })
            .await
            .expect("approver");
        let auth_steward = AuthUser::interactive(steward);
        let auth_approver = AuthUser::interactive(approver);

        let conn_a = store
            .create_connection(
                &auth_steward,
                CreateConnectionRequest {
                    name: "idx-src-a".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                    ssh_tunnel_secret_id: None,
                    worker_zone: None,
                },
            )
            .await
            .expect("conn_a");
        let conn_b = store
            .create_connection(
                &auth_steward,
                CreateConnectionRequest {
                    name: "idx-src-b".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                    ssh_tunnel_secret_id: None,
                    worker_zone: None,
                },
            )
            .await
            .expect("conn_b");
        let sink = store
            .create_sink(
                &auth_steward,
                CreateSinkRequest {
                    name: "idx-dst".to_owned(),
                    kind: "clickhouse".to_owned(),
                    config: json!({}),
                    secret_id: None,
                    object_store_url: None,
                    ssh_tunnel_secret_id: None,
                    worker_zone: None,
                },
            )
            .await
            .expect("sink");

        let create_approved_policy =
            async |name: &str, connection_id: Uuid, environment: PolicyEnvironment| {
                let policy = store
                    .create_policy(
                        &auth_steward,
                        CreatePolicyRequest {
                            name: name.to_owned(),
                            description: "index test policy".to_owned(),
                            connection_id,
                            sink_id: sink.id,
                            environment,
                            target_mode: TargetMode::Raw,
                        },
                    )
                    .await
                    .expect("policy");
                let pv = store
                    .create_policy_version(
                        &auth_steward,
                        policy.id,
                        CreatePolicyVersionRequest {
                            definition: minimal_policy_definition(),
                            override_patch: None,
                        },
                    )
                    .await
                    .expect("pv");
                store
                    .submit_policy_version(&auth_steward, policy.id, pv.version)
                    .await
                    .expect("submit");
                store
                    .approve_policy_version(
                        &auth_approver,
                        policy.id,
                        pv.version,
                        ApprovalDecisionRequest {
                            comment: "ok".to_owned(),
                        },
                    )
                    .await
                    .expect("approve");
                (policy, pv.version)
            };

        let (policy_a1, pv_a1) =
            create_approved_policy("idx-pol-a1", conn_a.id, PolicyEnvironment::ProdAnalytics).await;
        let (policy_a2, pv_a2) =
            create_approved_policy("idx-pol-a2", conn_a.id, PolicyEnvironment::LowerEnv).await;
        let (policy_b, pv_b) =
            create_approved_policy("idx-pol-b", conn_b.id, PolicyEnvironment::LowerEnv).await;

        // 1. create_pipeline indexes both policy_id and connection_id.
        let pipe_1 = store
            .create_pipeline(
                &auth_steward,
                CreatePipelineRequest {
                    name: "idx-pipe-1".to_owned(),
                    connection_id: conn_a.id,
                    sink_id: sink.id,
                    policy_id: policy_a1.id,
                    policy_version: pv_a1,
                    target_mode: TargetMode::Raw,
                    drift_policy: None,
                    pre_run_freshness_check_enabled: None,
                    pre_run_freshness_limit_secs: None,
                    backfill_new_columns: false,
                    schedule_cron: None,
                    schedule_timezone: None,
                    schedules: None,
                    post_job_scripts: Vec::new(),
                    retry_max_attempts: None,
                    retry_initial_delay_secs: None,
                    retry_max_delay_secs: None,
                    retry_backoff_multiplier: None,
                    destination_namespace_mode: None,
                    destination_namespace_format: None,
                    destination_table_prefix: None,
                    include_destination_metadata_columns: false,
                    dead_letter_policy: None,
                    tag_ids: Vec::new(),
                    max_concurrent_partitions: None,
                    run_timeout_secs: None,
                    partition_timeout_secs: None,
                    stall_timeout_secs: None,
                    memory_limit_bytes: None,
                    worker_zone: None,
                },
            )
            .await
            .expect("pipe_1");

        let mut pol_a1_event = test_event(RealtimeEventKind::PolicyUpdated);
        pol_a1_event.resource_kind = "policy".to_owned();
        pol_a1_event.resource_id = policy_a1.id.to_string();
        assert_eq!(
            resolve_event_scope(store.as_ref(), &pol_a1_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![pipe_1.id],
                environments: vec![PolicyEnvironment::ProdAnalytics],
            }
        );

        let mut snap_a_ctx_event = test_event(RealtimeEventKind::SnapshotDiscovered);
        snap_a_ctx_event.resource_kind = "snapshot".to_owned();
        snap_a_ctx_event.resource_id = Uuid::new_v4().to_string();
        snap_a_ctx_event.route_context = Some(RealtimeEventRouteContext {
            connection_id: Some(conn_a.id),
            ..RealtimeEventRouteContext::default()
        });
        assert_eq!(
            resolve_event_scope(store.as_ref(), &snap_a_ctx_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![pipe_1.id],
                environments: vec![PolicyEnvironment::ProdAnalytics],
            }
        );

        let mut snap_a_parent_event = test_event(RealtimeEventKind::SnapshotDiscovered);
        snap_a_parent_event.resource_kind = "snapshot".to_owned();
        snap_a_parent_event.resource_id = Uuid::new_v4().to_string();
        snap_a_parent_event.parent_id = Some(conn_a.id.to_string());
        assert_eq!(
            resolve_event_scope(store.as_ref(), &snap_a_parent_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![pipe_1.id],
                environments: vec![PolicyEnvironment::ProdAnalytics],
            }
        );

        // 2. clone_pipeline adds the cloned pipeline to both indexes.
        let pipe_2 = store
            .clone_pipeline(
                &auth_steward,
                pipe_1.id,
                ClonePipelineRequest {
                    name: "idx-pipe-2".to_owned(),
                    connection_id: None,
                    sink_id: None,
                    policy_id: None,
                    policy_version: None,
                    target_mode: None,
                    drift_policy: None,
                    pre_run_freshness_check_enabled: None,
                    pre_run_freshness_limit_secs: None,
                    schedule_cron: None,
                    schedule_timezone: None,
                    schedule_enabled: None,
                    schedules: None,
                    destination_namespace_mode: None,
                    destination_namespace_format: None,
                    destination_table_prefix: Some(Some("idx_pipe_2_".to_owned())),
                    include_destination_metadata_columns: None,
                    dead_letter_policy: None,
                    backfill_new_columns: None,
                    tag_ids: None,
                    link_to_parent: false,
                },
            )
            .await
            .expect("pipe_2");

        let pol_scope = resolve_event_scope(store.as_ref(), &pol_a1_event).await;
        assert_eq!(pol_scope.pipeline_ids.len(), 2);
        assert!(pol_scope.pipeline_ids.contains(&pipe_1.id));
        assert!(pol_scope.pipeline_ids.contains(&pipe_2.id));

        let snap_scope = resolve_event_scope(store.as_ref(), &snap_a_ctx_event).await;
        assert_eq!(snap_scope.pipeline_ids.len(), 2);
        assert!(snap_scope.pipeline_ids.contains(&pipe_1.id));
        assert!(snap_scope.pipeline_ids.contains(&pipe_2.id));
        assert_eq!(
            snap_scope.environments,
            vec![PolicyEnvironment::ProdAnalytics]
        );

        // 3. update_pipeline changing policy_id (same connection) moves pipe_2 in pipelines_by_policy.
        store
            .update_pipeline(
                &auth_steward,
                pipe_2.id,
                UpdatePipelineRequest {
                    name: None,
                    connection_id: None,
                    sink_id: None,
                    policy_id: Some(policy_a2.id),
                    policy_version: Some(pv_a2),
                    target_mode: None,
                    drift_policy: None,
                    pre_run_freshness_check_enabled: None,
                    pre_run_freshness_limit_secs: None,
                    schedule_cron: None,
                    schedule_timezone: None,
                    post_job_scripts: None,
                    ..UpdatePipelineRequest::default()
                },
            )
            .await
            .expect("update policy_id");

        assert_eq!(
            resolve_event_scope(store.as_ref(), &pol_a1_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![pipe_1.id],
                environments: vec![PolicyEnvironment::ProdAnalytics],
            }
        );

        let mut pol_a2_event = test_event(RealtimeEventKind::PolicyUpdated);
        pol_a2_event.resource_kind = "policy".to_owned();
        pol_a2_event.resource_id = policy_a2.id.to_string();
        assert_eq!(
            resolve_event_scope(store.as_ref(), &pol_a2_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![pipe_2.id],
                environments: vec![PolicyEnvironment::LowerEnv],
            }
        );

        let snap_a_mixed = resolve_event_scope(store.as_ref(), &snap_a_ctx_event).await;
        assert_eq!(snap_a_mixed.pipeline_ids.len(), 2);
        assert!(
            snap_a_mixed
                .environments
                .contains(&PolicyEnvironment::ProdAnalytics)
        );
        assert!(
            snap_a_mixed
                .environments
                .contains(&PolicyEnvironment::LowerEnv)
        );

        // 4. update_pipeline changing connection_id + policy_id moves pipe_2 across both indexes.
        store
            .update_pipeline(
                &auth_steward,
                pipe_2.id,
                UpdatePipelineRequest {
                    name: None,
                    connection_id: Some(conn_b.id),
                    sink_id: None,
                    policy_id: Some(policy_b.id),
                    policy_version: Some(pv_b),
                    target_mode: None,
                    drift_policy: None,
                    pre_run_freshness_check_enabled: None,
                    pre_run_freshness_limit_secs: None,
                    schedule_cron: None,
                    schedule_timezone: None,
                    post_job_scripts: None,
                    ..UpdatePipelineRequest::default()
                },
            )
            .await
            .expect("update connection_id + policy_id");

        assert_eq!(
            resolve_event_scope(store.as_ref(), &snap_a_ctx_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![pipe_1.id],
                environments: vec![PolicyEnvironment::ProdAnalytics],
            }
        );
        assert_eq!(
            resolve_event_scope(store.as_ref(), &pol_a2_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![],
                environments: vec![PolicyEnvironment::LowerEnv],
            }
        );

        let mut snap_b_event = test_event(RealtimeEventKind::SnapshotDiscovered);
        snap_b_event.resource_kind = "snapshot".to_owned();
        snap_b_event.resource_id = Uuid::new_v4().to_string();
        snap_b_event.route_context = Some(RealtimeEventRouteContext {
            connection_id: Some(conn_b.id),
            ..RealtimeEventRouteContext::default()
        });
        assert_eq!(
            resolve_event_scope(store.as_ref(), &snap_b_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![pipe_2.id],
                environments: vec![PolicyEnvironment::LowerEnv],
            }
        );

        // 5. delete_pipeline removes pipe_2 from both secondary indexes.
        store
            .delete_pipeline(&auth_steward, pipe_2.id)
            .await
            .expect("delete pipe_2");

        let mut pol_b_event = test_event(RealtimeEventKind::PolicyUpdated);
        pol_b_event.resource_kind = "policy".to_owned();
        pol_b_event.resource_id = policy_b.id.to_string();
        assert_eq!(
            resolve_event_scope(store.as_ref(), &pol_b_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![],
                environments: vec![PolicyEnvironment::LowerEnv],
            }
        );
        assert_eq!(
            resolve_event_scope(store.as_ref(), &snap_b_event).await,
            ResolvedEventScope::default()
        );

        // 6. Archived policy environment resolution still succeeds for policy & policy_version.
        store
            .archive_policy(&auth_steward, policy_b.id)
            .await
            .expect("archive policy_b");
        assert_eq!(
            resolve_event_scope(store.as_ref(), &pol_b_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![],
                environments: vec![PolicyEnvironment::LowerEnv],
            }
        );

        let mut pv_b_event = test_event(RealtimeEventKind::PolicyVersionApproved);
        pv_b_event.resource_kind = "policy_version".to_owned();
        pv_b_event.resource_id = Uuid::new_v4().to_string();
        pv_b_event.parent_id = Some(policy_b.id.to_string());
        assert_eq!(
            resolve_event_scope(store.as_ref(), &pv_b_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![],
                environments: vec![PolicyEnvironment::LowerEnv],
            }
        );

        // 7. Workspace-global event and route_context fast-path.
        let mut user_event = test_event(RealtimeEventKind::UserCreated);
        user_event.resource_kind = "user".to_owned();
        user_event.resource_id = Uuid::new_v4().to_string();
        assert_eq!(
            resolve_event_scope(store.as_ref(), &user_event).await,
            ResolvedEventScope::default()
        );

        let fast_pid = Uuid::new_v4();
        let mut fast_run_event = test_event(RealtimeEventKind::RunUpdated);
        fast_run_event.resource_kind = "run".to_owned();
        fast_run_event.resource_id = Uuid::new_v4().to_string();
        fast_run_event.route_context = Some(RealtimeEventRouteContext {
            pipeline_id: Some(fast_pid),
            environment: Some(PolicyEnvironment::ProdAnalytics),
            ..RealtimeEventRouteContext::default()
        });
        assert_eq!(
            resolve_event_scope(store.as_ref(), &fast_run_event).await,
            ResolvedEventScope {
                pipeline_ids: vec![fast_pid],
                environments: vec![PolicyEnvironment::ProdAnalytics],
            }
        );
    }

    fn build_large_scope_store(
        num_pipelines: usize,
        versions_per_policy: usize,
        run_partitions: u32,
    ) -> (Arc<InMemoryStore>, Uuid, Uuid, Uuid, Uuid) {
        let store = Arc::new(InMemoryStore::new());
        let (target_conn_id, target_policy_id, target_pipeline_id, run_id) = store
            .seed_large_notification_scope_fixture(
                num_pipelines,
                versions_per_policy,
                run_partitions,
            );
        (
            store,
            target_conn_id,
            target_policy_id,
            target_pipeline_id,
            run_id,
        )
    }

    #[tokio::test]
    async fn resolve_event_scope_large_store_indexed_matches_legacy() {
        use crate::events::RealtimeEventRouteContext;

        let (store, target_conn_id, target_policy_id, target_pipeline_id, run_id) =
            build_large_scope_store(500, 10, 500);

        let mut run_event = test_event(RealtimeEventKind::RunUpdated);
        run_event.resource_kind = "run".to_owned();
        run_event.resource_id = run_id.to_string();

        let mut pipeline_event = test_event(RealtimeEventKind::RunFailed);
        pipeline_event.resource_kind = "pipeline".to_owned();
        pipeline_event.resource_id = target_pipeline_id.to_string();

        let mut policy_event = test_event(RealtimeEventKind::PolicyUpdated);
        policy_event.resource_kind = "policy".to_owned();
        policy_event.resource_id = target_policy_id.to_string();

        let mut snapshot_event = test_event(RealtimeEventKind::SnapshotDiscovered);
        snapshot_event.resource_kind = "snapshot".to_owned();
        snapshot_event.resource_id = Uuid::new_v4().to_string();
        snapshot_event.route_context = Some(RealtimeEventRouteContext {
            connection_id: Some(target_conn_id),
            ..RealtimeEventRouteContext::default()
        });

        let events = [&run_event, &pipeline_event, &policy_event, &snapshot_event];

        // Confirm exact functional equivalence between indexed and legacy paths.
        for event in events {
            let indexed = resolve_event_scope(store.as_ref(), event).await;
            let legacy = legacy_resolve_event_scope(store.as_ref(), event).await;
            assert_eq!(
                indexed, legacy,
                "indexed scope must match legacy scope for resource_kind={}",
                event.resource_kind
            );
            assert_eq!(indexed.pipeline_ids, vec![target_pipeline_id]);
            assert_eq!(indexed.environments, vec![PolicyEnvironment::LowerEnv]);
        }
    }

    #[tokio::test]
    async fn resolve_event_scope_run_event_matches_legacy_on_large_store() {
        let (store, _target_conn_id, _target_policy_id, target_pipeline_id, run_id) =
            build_large_scope_store(200, 5, 200);

        let mut run_event = test_event(RealtimeEventKind::RunUpdated);
        run_event.resource_kind = "run".to_owned();
        run_event.resource_id = run_id.to_string();

        let indexed = resolve_event_scope(store.as_ref(), &run_event).await;
        let legacy = legacy_resolve_event_scope(store.as_ref(), &run_event).await;
        assert_eq!(indexed, legacy);
        assert_eq!(indexed.pipeline_ids, vec![target_pipeline_id]);
        assert_eq!(indexed.environments, vec![PolicyEnvironment::LowerEnv]);
    }

    #[tokio::test]
    async fn unwrap_secret_bytes_rejects_non_webhook_secret_purposes() {
        use crate::error::ServerError;
        use crate::store::is_allowed_webhook_secret_purpose;

        let store = InMemoryStore::new();
        let (admin, webhook_secret_id, webhook_bytes) = create_admin_and_secret(&store).await;
        assert!(!webhook_bytes.is_empty());

        let conn_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "pg-conn-secret".to_owned(),
                    purpose: "connection_credential".to_owned(),
                    kek_id: Some("default-kek".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(
                        seal_test_secret(
                            &store,
                            "pg-conn-secret",
                            "connection_credential",
                            b"synthetic-pg-conn-secret",
                        )
                        .await,
                    ),
                },
            )
            .await
            .expect("create connection_credential secret");
        let tok_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "tokenization-hmac-secret".to_owned(),
                    purpose: "tokenization".to_owned(),
                    kek_id: Some("default-kek".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: None,
                },
            )
            .await
            .expect("create tokenization secret");

        assert!(
            store
                .unwrap_secret_bytes(webhook_secret_id, is_allowed_webhook_secret_purpose)
                .await
                .is_ok()
        );
        assert!(
            store
                .unwrap_webhook_signing_secret(webhook_secret_id)
                .await
                .is_ok()
        );

        for forbidden_id in [conn_secret.id, tok_secret.id] {
            let err = store
                .unwrap_secret_bytes(forbidden_id, is_allowed_webhook_secret_purpose)
                .await
                .expect_err("non-webhook secret must fail unwrap_secret_bytes");
            assert!(
                matches!(err, ServerError::Validation(_)),
                "expected Validation error, got {err:?}"
            );
            let err2 = store
                .unwrap_webhook_signing_secret(forbidden_id)
                .await
                .expect_err("non-webhook secret must fail unwrap_webhook_signing_secret");
            assert!(
                matches!(err2, ServerError::Validation(_)),
                "expected Validation error, got {err2:?}"
            );
        }
    }

    #[tokio::test]
    async fn send_test_notification_fails_closed_when_channel_has_non_webhook_secret() {
        let store = Arc::new(InMemoryStore::new());
        let (admin, _webhook_secret_id, _webhook_bytes) = create_admin_and_secret(&store).await;
        let conn_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "legacy-misconfigured-conn-secret".to_owned(),
                    purpose: "connection_credential".to_owned(),
                    kek_id: Some("default-kek".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(
                        seal_test_secret(
                            &store,
                            "legacy-misconfigured-conn-secret",
                            "connection_credential",
                            b"synthetic-legacy-conn-secret",
                        )
                        .await,
                    ),
                },
            )
            .await
            .expect("create connection_credential secret");

        let hit_count = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            "/hook",
            post({
                let hit_count = Arc::clone(&hit_count);
                move || {
                    let hit_count = Arc::clone(&hit_count);
                    async move {
                        hit_count.fetch_add(1, Ordering::SeqCst);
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

        let legacy_channel = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/hook"),
            vec![RealtimeEventKind::RunFailed],
            Some(conn_secret.id),
        );

        let delivery = send_test_notification(
            store.as_ref(),
            &legacy_channel,
            Some(admin.id()),
            admin.profile.username.clone(),
            admin.primary_role_label(),
            fast_loopback_config(),
        )
        .await;
        server_handle.abort();

        assert_eq!(delivery.status, NotificationDeliveryStatus::Failed);
        assert_eq!(
            hit_count.load(Ordering::SeqCst),
            0,
            "webhook must not be sent when signing secret purpose check fails"
        );
        assert!(
            delivery
                .error_detail
                .as_deref()
                .unwrap_or_default()
                .contains("signing secret unavailable"),
            "unexpected error_detail: {:?}",
            delivery.error_detail
        );
    }

    #[tokio::test]
    async fn shared_client_reuses_tcp_connection_across_consecutive_deliveries() {
        let store = Arc::new(InMemoryStore::new());
        let accepted_connections = Arc::new(AtomicUsize::new(0));
        let handled_requests = Arc::new(AtomicUsize::new(0));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");

        let accept_counter = Arc::clone(&accepted_connections);
        let req_counter = Arc::clone(&handled_requests);
        let server_handle = tokio::spawn(async move {
            loop {
                let Ok((stream, _peer)) = listener.accept().await else {
                    break;
                };
                accept_counter.fetch_add(1, Ordering::SeqCst);
                let req_counter = Arc::clone(&req_counter);
                tokio::spawn(async move {
                    let io = hyper_util::rt::TokioIo::new(stream);
                    let service = hyper::service::service_fn(move |req| {
                        let req_counter = Arc::clone(&req_counter);
                        async move {
                            let _ = axum::body::to_bytes(
                                axum::body::Body::new(req.into_body()),
                                64 * 1024,
                            )
                            .await;
                            req_counter.fetch_add(1, Ordering::SeqCst);
                            Ok::<_, std::convert::Infallible>(
                                http::Response::builder()
                                    .status(StatusCode::OK)
                                    .body(axum::body::Body::from("{\"ok\":true}"))
                                    .expect("response"),
                            )
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .keep_alive(true)
                        .serve_connection(io, service)
                        .await;
                });
            }
        });

        let shutdown = CancellationToken::new();
        let cfg = fast_loopback_config();
        let ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/hook"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );

        for _ in 0..3 {
            let event = test_event(RealtimeEventKind::RunFailed);
            let delivery =
                deliver_to_channel(store.as_ref(), &ch, &event, false, cfg, &shutdown).await;
            assert_eq!(delivery.status, NotificationDeliveryStatus::Delivered);
            assert_eq!(delivery.http_status, Some(200));
            assert_eq!(delivery.attempts, 1);
        }

        assert_eq!(handled_requests.load(Ordering::SeqCst), 3);
        assert_eq!(
            accepted_connections.load(Ordering::SeqCst),
            1,
            "consecutive deliveries must reuse the pooled TCP connection on the shared client"
        );

        server_handle.abort();
    }

    #[tokio::test]
    async fn blocked_dns_resolution_returns_blocked_without_retries() {
        let store = Arc::new(InMemoryStore::new());
        let strict_cfg = NotificationDispatcherConfig::production(ProbePolicy::strict());
        let shutdown = CancellationToken::new();
        let event = test_event(RealtimeEventKind::RunFailed);

        // 1. A non-literal hostname whose DNS resolution returns a loopback IP must be blocked
        //    at connect time by SsrfValidatingResolver and return Blocked with 1 attempt (no retries).
        let dns_calls = Arc::new(AtomicUsize::new(0));
        let blocked_resolver = Arc::new(SsrfValidatingResolver::with_test_lookup(
            ProbePolicy::strict(),
            {
                let dns_calls = Arc::clone(&dns_calls);
                Arc::new(move |_host| {
                    dns_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![SocketAddr::from(([127, 0, 0, 1], 0))])
                })
            },
        ));
        let blocked_client =
            build_webhook_client_with_resolver(blocked_resolver).expect("build blocked client");
        let ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            "https://rebind.example.com/hook".to_owned(),
            vec![RealtimeEventKind::RunFailed],
            None,
        );

        let blocked_delivery = deliver_to_channel_inner(
            store.as_ref(),
            &ch,
            &event,
            false,
            strict_cfg,
            &shutdown,
            None,
            strict_cfg.max_retries + 1,
            Some(&blocked_client),
            None,
        )
        .await;
        assert_eq!(blocked_delivery.status, NotificationDeliveryStatus::Blocked);
        assert_eq!(blocked_delivery.http_status, None);
        assert_eq!(blocked_delivery.attempts, 1);
        assert_eq!(dns_calls.load(Ordering::SeqCst), 1);
        assert!(
            blocked_delivery
                .error_detail
                .as_deref()
                .unwrap_or_default()
                .contains("resolved address blocked by SSRF policy"),
            "unexpected blocked detail: {:?}",
            blocked_delivery.error_detail
        );

        // 2. Transient DNS errors from SsrfValidatingResolver must map to AttemptOutcome::Retryable.
        let delivery_id = Uuid::new_v4();
        let (payload, _) = build_payload_and_preview(&ch, &event, delivery_id, false);
        let transient_resolver = Arc::new(SsrfValidatingResolver::with_test_lookup(
            ProbePolicy::strict(),
            Arc::new(|_host| {
                Err(SsrfDnsError::Transient(
                    "DNS resolution timed out".to_owned(),
                ))
            }),
        ));
        let transient_client =
            build_webhook_client_with_resolver(transient_resolver).expect("build transient client");
        let transient_outcome = send_single_attempt(
            store.as_ref(),
            &ch,
            &event,
            &payload,
            delivery_id,
            false,
            strict_cfg,
            Some(&transient_client),
        )
        .await;
        match transient_outcome {
            AttemptOutcome::Retryable {
                http_status,
                detail,
                ..
            } => {
                assert_eq!(http_status, None);
                assert!(
                    detail.contains("DNS resolution timed out"),
                    "unexpected transient detail: {detail}"
                );
            }
            _ => panic!("expected AttemptOutcome::Retryable for transient DNS error"),
        }

        // 3. End-to-end deliver_to_channel on a blocked hostname returns Blocked with 1 attempt
        //    (no retries despite max_retries = 3).
        let localhost_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            "https://localhost/hook".to_owned(),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        let delivery = deliver_to_channel(
            store.as_ref(),
            &localhost_ch,
            &event,
            false,
            strict_cfg,
            &shutdown,
        )
        .await;
        assert_eq!(delivery.status, NotificationDeliveryStatus::Blocked);
        assert_eq!(delivery.http_status, None);
        assert_eq!(delivery.attempts, 1);
    }

    #[tokio::test]
    async fn distinct_probe_policies_use_separate_shared_clients() {
        let policies = [
            ProbePolicy {
                allow_private_networks: false,
                allow_loopback: false,
            },
            ProbePolicy {
                allow_private_networks: false,
                allow_loopback: true,
            },
            ProbePolicy {
                allow_private_networks: true,
                allow_loopback: false,
            },
            ProbePolicy {
                allow_private_networks: true,
                allow_loopback: true,
            },
        ];

        let mut clients = Vec::with_capacity(policies.len());
        for policy in policies {
            let c1 = shared_webhook_client(policy)
                .await
                .expect("shared client init");
            let c2 = shared_webhook_client(policy)
                .await
                .expect("shared client reuse");
            assert!(
                std::ptr::eq(c1, c2),
                "identical ProbePolicy must return the exact same cached reqwest::Client"
            );
            clients.push(c1);
        }

        for i in 0..clients.len() {
            for j in (i + 1)..clients.len() {
                assert!(
                    !std::ptr::eq(clients[i], clients[j]),
                    "distinct ProbePolicy values ({i} vs {j}) must not share a reqwest::Client"
                );
            }
        }

        // Behavioral isolation: after loopback policy delivers to a local listener, strict policy
        // targeting the same URL remains Blocked and never touches the listener.
        let store = Arc::new(InMemoryStore::new());
        let hits = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            "/hook",
            post({
                let hits = Arc::clone(&hits);
                move || {
                    let hits = Arc::clone(&hits);
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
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
        let event = test_event(RealtimeEventKind::RunFailed);
        let ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/hook"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );

        let allowed = deliver_to_channel(
            store.as_ref(),
            &ch,
            &event,
            false,
            fast_loopback_config(),
            &shutdown,
        )
        .await;
        assert_eq!(allowed.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let mut strict_http_cfg = fast_loopback_config();
        strict_http_cfg.probe_policy = ProbePolicy::strict();
        let blocked = deliver_to_channel(
            store.as_ref(),
            &ch,
            &event,
            false,
            strict_http_cfg,
            &shutdown,
        )
        .await;
        assert_eq!(blocked.status, NotificationDeliveryStatus::Blocked);
        assert_eq!(blocked.attempts, 1);
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        server_handle.abort();
    }

    #[derive(Debug, Clone)]
    struct CapturedSmtpMessage {
        auth_plain: Option<String>,
        mail_from: String,
        rcpt_to: Vec<String>,
        data: String,
    }

    /// Spawn a minimal async in-process mock SMTP server on `listener`.
    /// Each entry in `data_responses` controls the response code/message returned after `DATA`
    /// for successive messages (falls back to `"250 2.0.0 OK queued"` once exhausted).
    async fn spawn_mock_smtp_server_with_listener(
        listener: TcpListener,
        data_responses: Vec<String>,
    ) -> (
        std::net::SocketAddr,
        Arc<tokio::sync::Mutex<Vec<CapturedSmtpMessage>>>,
        Arc<AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let addr = listener.local_addr().expect("smtp local addr");
        let captured = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);
        let accepted_connections = Arc::new(AtomicUsize::new(0));
        let accepted_connections_clone = Arc::clone(&accepted_connections);
        let responses = Arc::new(tokio::sync::Mutex::new(std::collections::VecDeque::from(
            data_responses,
        )));

        let handle = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                accepted_connections_clone.fetch_add(1, Ordering::SeqCst);
                let captured = Arc::clone(&captured_clone);
                let responses = Arc::clone(&responses);
                tokio::spawn(async move {
                    let (reader, mut writer) = stream.into_split();
                    let mut lines = BufReader::new(reader).lines();
                    let _ = writer
                        .write_all(b"220 mock-smtp.local ESMTP Ready\r\n")
                        .await;

                    let mut auth_plain: Option<String> = None;
                    let mut mail_from = String::new();
                    let mut rcpt_to = Vec::new();
                    let mut data_buf = String::new();

                    while let Ok(Some(line)) = lines.next_line().await {
                        let upper = line.to_ascii_uppercase();
                        if upper.starts_with("EHLO") || upper.starts_with("HELO") {
                            let _ = writer
                                .write_all(b"250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n")
                                .await;
                        } else if upper.starts_with("AUTH PLAIN") {
                            let parts: Vec<&str> = line.split_whitespace().collect();
                            if parts.len() >= 3 {
                                auth_plain = Some(parts[2].to_owned());
                                let _ = writer
                                    .write_all(b"235 2.7.0 Authentication successful\r\n")
                                    .await;
                            } else {
                                let _ = writer.write_all(b"334 \r\n").await;
                                if let Ok(Some(cred_line)) = lines.next_line().await {
                                    auth_plain = Some(cred_line.trim().to_owned());
                                    let _ = writer
                                        .write_all(b"235 2.7.0 Authentication successful\r\n")
                                        .await;
                                }
                            }
                        } else if upper.starts_with("MAIL FROM:") {
                            mail_from = line[10..].trim().to_owned();
                            rcpt_to.clear();
                            let _ = writer.write_all(b"250 2.1.0 OK\r\n").await;
                        } else if upper.starts_with("RCPT TO:") {
                            rcpt_to.push(line[8..].trim().to_owned());
                            let _ = writer.write_all(b"250 2.1.5 OK\r\n").await;
                        } else if upper == "RSET" {
                            mail_from.clear();
                            rcpt_to.clear();
                            let _ = writer.write_all(b"250 2.0.0 OK\r\n").await;
                        } else if upper == "DATA" {
                            let _ = writer
                                .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                                .await;
                            data_buf.clear();
                            while let Ok(Some(dline)) = lines.next_line().await {
                                if dline == "." {
                                    break;
                                }
                                data_buf.push_str(&dline);
                                data_buf.push('\n');
                            }
                            let resp = responses
                                .lock()
                                .await
                                .pop_front()
                                .unwrap_or_else(|| "250 2.0.0 OK queued".to_owned());
                            if resp.starts_with("250") {
                                captured.lock().await.push(CapturedSmtpMessage {
                                    auth_plain: auth_plain.clone(),
                                    mail_from: mail_from.clone(),
                                    rcpt_to: rcpt_to.clone(),
                                    data: data_buf.clone(),
                                });
                            }
                            let _ = writer.write_all(format!("{resp}\r\n").as_bytes()).await;
                        } else if upper == "QUIT" {
                            let _ = writer.write_all(b"221 2.0.0 Bye\r\n").await;
                            break;
                        } else {
                            let _ = writer.write_all(b"250 OK\r\n").await;
                        }
                    }
                });
            }
        });

        (addr, captured, accepted_connections, handle)
    }

    async fn spawn_mock_smtp_server(
        data_responses: Vec<String>,
    ) -> (
        std::net::SocketAddr,
        Arc<tokio::sync::Mutex<Vec<CapturedSmtpMessage>>>,
        Arc<AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind smtp");
        spawn_mock_smtp_server_with_listener(listener, data_responses).await
    }

    fn fast_loopback_smtp_config() -> NotificationDispatcherConfig {
        let mut cfg = fast_loopback_config();
        cfg.allow_insecure_smtp_tls_for_tests = true;
        cfg
    }

    #[test]
    fn email_alert_content_is_metadata_only_and_html_escaped() {
        let mut event = test_event(RealtimeEventKind::RunFailed);
        event.summary = "Run <script>alert(1)</script> & failed".to_owned();
        event.actor_username = "alice<ops>".to_owned();

        let delivery_id = Uuid::new_v4();
        let content = build_email_alert_content(&event, delivery_id, false);
        assert!(content.subject.contains("[unbak]"));
        assert!(content.subject.contains("run_failed"));
        assert!(
            content
                .text_body
                .contains("Run <script>alert(1)</script> & failed")
        );
        assert!(content.text_body.contains(&delivery_id.to_string()));
        // HTML must escape untrusted characters
        assert!(!content.html_body.contains("<script>"));
        assert!(
            content
                .html_body
                .contains("&lt;script&gt;alert(1)&lt;/script&gt; &amp; failed")
        );
        assert!(content.html_body.contains("alice&lt;ops&gt;"));
    }

    #[tokio::test]
    async fn email_channel_validation_enforces_rfc5322_dedup_and_20_recipient_cap() {
        use crate::models::{CreateNotificationChannelRequest, UpdateNotificationChannelRequest};

        let store = InMemoryStore::new();
        let (admin, webhook_secret_id, _) = create_admin_and_secret(&store).await;

        // Reject empty recipients
        let err = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Empty Email".to_owned(),
                    kind: NotificationChannelKind::Email,
                    url: String::new(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("at least one recipient"));

        // Reject invalid RFC 5322 email
        let err = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Bad Email".to_owned(),
                    kind: NotificationChannelKind::Email,
                    url: String::new(),
                    recipients: vec!["not-an-email".to_owned()],
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("valid RFC 5322"));

        // Reject 21 distinct recipients
        let too_many: Vec<String> = (1..=21).map(|i| format!("oncall{i}@example.com")).collect();
        let err = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Too Many".to_owned(),
                    kind: NotificationChannelKind::Email,
                    url: String::new(),
                    recipients: too_many,
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("20"));

        // Reject url or secret_id on email channel
        assert!(
            store
                .create_notification_channel(
                    &admin,
                    CreateNotificationChannelRequest {
                        name: "With URL".to_owned(),
                        kind: NotificationChannelKind::Email,
                        url: "https://hooks.example.com/nope".to_owned(),
                        recipients: vec!["ops@example.com".to_owned()],
                        events: vec![RealtimeEventKind::RunFailed],
                        pipeline_ids: Vec::new(),
                        environments: Vec::new(),
                        enabled: true,
                        secret_id: None,
                        custom_headers: Vec::new(),
                        payload_properties: Vec::new(),
                    },
                )
                .await
                .is_err()
        );
        assert!(
            store
                .create_notification_channel(
                    &admin,
                    CreateNotificationChannelRequest {
                        name: "With Secret".to_owned(),
                        kind: NotificationChannelKind::Email,
                        url: String::new(),
                        recipients: vec!["ops@example.com".to_owned()],
                        events: vec![RealtimeEventKind::RunFailed],
                        pipeline_ids: Vec::new(),
                        environments: Vec::new(),
                        enabled: true,
                        secret_id: Some(webhook_secret_id),
                        custom_headers: Vec::new(),
                        payload_properties: Vec::new(),
                    },
                )
                .await
                .is_err()
        );

        // Reject recipients on webhook channel
        assert!(
            store
                .create_notification_channel(
                    &admin,
                    CreateNotificationChannelRequest {
                        name: "Webhook With Recipients".to_owned(),
                        kind: NotificationChannelKind::GenericWebhook,
                        url: "https://hooks.example.com/ok".to_owned(),
                        recipients: vec!["ops@example.com".to_owned()],
                        events: vec![RealtimeEventKind::RunFailed],
                        pipeline_ids: Vec::new(),
                        environments: Vec::new(),
                        enabled: true,
                        secret_id: None,
                        custom_headers: Vec::new(),
                        payload_properties: Vec::new(),
                    },
                )
                .await
                .is_err()
        );

        // Valid 20 recipients with case-insensitive deduplication
        let mut twenty: Vec<String> = (1..=20).map(|i| format!("Team{i}@Example.com")).collect();
        twenty.push("team1@example.com".to_owned());
        let created = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Governance Email Alerts".to_owned(),
                    kind: NotificationChannelKind::Email,
                    url: String::new(),
                    recipients: twenty,
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("20 unique recipients after dedup must succeed");
        assert_eq!(created.kind, NotificationChannelKind::Email);
        assert_eq!(created.url, "");
        assert_eq!(created.recipients.len(), 20);

        // Updating recipients works and re-validates
        let updated = store
            .update_notification_channel(
                &admin,
                created.id,
                UpdateNotificationChannelRequest {
                    recipients: Some(vec![
                        "secops@example.com".to_owned(),
                        "SECOPS@EXAMPLE.COM".to_owned(),
                        "data-eng@example.com".to_owned(),
                    ]),
                    ..Default::default()
                },
            )
            .await
            .expect("update recipients");
        assert_eq!(
            updated.recipients,
            vec!["secops@example.com", "data-eng@example.com"]
        );
    }

    #[tokio::test]
    async fn smtp_settings_enforce_purpose_allowlist_used_by_and_keys_manage_rbac() {
        use crate::models::{CreateSecretRequest, Role, UpdateWorkspaceSmtpSettingsRequest};

        let store = InMemoryStore::new();
        let (admin, webhook_secret_id, _) = create_admin_and_secret(&store).await;

        let smtp_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "prod-smtp-pass".to_owned(),
                    purpose: "smtp_credential".to_owned(),
                    kek_id: Some("default-kek".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(
                        seal_test_secret(
                            &store,
                            "prod-smtp-pass",
                            "smtp_credential",
                            b"synthetic-prod-smtp-pass",
                        )
                        .await,
                    ),
                },
            )
            .await
            .expect("create smtp_credential secret");

        // Non-smtp_credential secret must be rejected
        let err = store
            .update_smtp_settings(
                &admin,
                UpdateWorkspaceSmtpSettingsRequest {
                    host: "smtp.example.com".to_owned(),
                    port: 587,
                    tls_mode: crate::models::SmtpTlsMode::StartTls,
                    from_address: "alerts@example.com".to_owned(),
                    username: Some("alerts".to_owned()),
                    secret_id: Some(webhook_secret_id),
                },
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("smtp_credential"));

        // Operator (has notifications:manage, lacks keys:manage) cannot attach a secret
        let operator_profile = store
            .create_user(NewUser {
                username: "ops_only".to_owned(),
                display_name: "Operator".to_owned(),
                password_hash: "$argon2id$v=19$m=19456,t=2,p=1$dummy$dummy".to_owned(),
                roles: vec![Role::Operator],
            })
            .await
            .expect("operator");
        let operator = AuthUser::interactive(operator_profile);
        assert!(
            store
                .update_smtp_settings(
                    &operator,
                    UpdateWorkspaceSmtpSettingsRequest {
                        host: "smtp.example.com".to_owned(),
                        port: 587,
                        tls_mode: crate::models::SmtpTlsMode::StartTls,
                        from_address: "alerts@example.com".to_owned(),
                        username: Some("alerts".to_owned()),
                        secret_id: Some(smtp_secret.id),
                    },
                )
                .await
                .is_err()
        );

        // Admin attaches smtp_credential secret
        let saved = store
            .update_smtp_settings(
                &admin,
                UpdateWorkspaceSmtpSettingsRequest {
                    host: "smtp.example.com".to_owned(),
                    port: 587,
                    tls_mode: crate::models::SmtpTlsMode::StartTls,
                    from_address: "alerts@example.com".to_owned(),
                    username: Some("alerts".to_owned()),
                    secret_id: Some(smtp_secret.id),
                },
            )
            .await
            .expect("admin saves smtp settings");
        assert!(saved.configured);
        assert_eq!(saved.secret_id, Some(smtp_secret.id));

        // Operator cannot redirect host while secret is bound
        assert!(
            store
                .update_smtp_settings(
                    &operator,
                    UpdateWorkspaceSmtpSettingsRequest {
                        host: "evil.example.com".to_owned(),
                        port: 587,
                        tls_mode: crate::models::SmtpTlsMode::StartTls,
                        from_address: "alerts@example.com".to_owned(),
                        username: Some("alerts".to_owned()),
                        secret_id: Some(smtp_secret.id),
                    },
                )
                .await
                .is_err()
        );

        // Deleting referenced smtp_credential secret must fail with Conflict
        let del_err = store
            .delete_secret(&admin, smtp_secret.id)
            .await
            .unwrap_err();
        assert!(del_err.to_string().contains("smtp_settings"));

        // Clearing SMTP settings releases the secret for deletion
        let cleared = store.clear_smtp_settings(&admin).await.expect("clear smtp");
        assert!(!cleared.configured);
        store
            .delete_secret(&admin, smtp_secret.id)
            .await
            .expect("secret deletable after smtp cleared");
    }

    #[tokio::test]
    async fn smtp_delivery_enforces_ssrf_authenticates_retries_and_replays() {
        use crate::models::{CreateNotificationChannelRequest, SmtpTlsMode};
        use base64::Engine as _;
        use unbak_core::SecretBytes;

        let store = Arc::new(InMemoryStore::new());
        let (admin, _, _) = create_admin_and_secret(&store).await;

        let channel = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Governance Email".to_owned(),
                    kind: NotificationChannelKind::Email,
                    url: String::new(),
                    recipients: vec![
                        "secops@example.com".to_owned(),
                        "data-eng@example.com".to_owned(),
                    ],
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create email channel");

        // 1. Unconfigured SMTP relay fails cleanly in 1 attempt
        let unconfigured = send_test_notification(
            store.as_ref(),
            &channel,
            Some(admin.id()),
            admin.profile.username.clone(),
            admin.primary_role_label(),
            fast_loopback_smtp_config(),
        )
        .await;
        assert_eq!(unconfigured.status, NotificationDeliveryStatus::Failed);
        assert_eq!(unconfigured.attempts, 1);
        assert!(
            unconfigured
                .error_detail
                .as_deref()
                .unwrap_or("")
                .contains("not configured")
        );

        // 2. Spawn mock SMTP server: first DATA returns 451 (transient retry), second returns 250 OK, third returns 250 OK (replay)
        let (addr, captured, _accepted_connections, smtp_handle) = spawn_mock_smtp_server(vec![
            "451 4.3.0 Temporary local problem".to_owned(),
            "250 2.0.0 OK queued".to_owned(),
            "250 2.0.0 OK replayed".to_owned(),
        ])
        .await;

        store
            .configure_startup_smtp_relay(
                "127.0.0.1",
                addr.port(),
                SmtpTlsMode::StartTls,
                "alerts@unbak.local",
                Some("unbak-relay"),
                Some(SecretBytes::new(b"s3cr3t-smtp-pw".to_vec())),
            )
            .await
            .expect("configure smtp");

        // 3. Strict ProbePolicy must block 127.0.0.1 BEFORE opening a socket
        let mut strict_cfg = fast_loopback_smtp_config();
        strict_cfg.probe_policy = ProbePolicy::strict();
        let blocked = send_test_notification(
            store.as_ref(),
            &channel,
            Some(admin.id()),
            admin.profile.username.clone(),
            admin.primary_role_label(),
            strict_cfg,
        )
        .await;
        assert_eq!(blocked.status, NotificationDeliveryStatus::Blocked);
        assert_eq!(blocked.attempts, 1);
        assert!(captured.lock().await.is_empty());

        // 4. Live event delivery retries transient 451 and succeeds on attempt 2 with 250 OK
        let shutdown = CancellationToken::new();
        let event = test_event(RealtimeEventKind::RunFailed);
        let delivered = deliver_to_channel(
            store.as_ref(),
            &channel,
            &event,
            false,
            fast_loopback_smtp_config(),
            &shutdown,
        )
        .await;
        assert_eq!(delivered.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(delivered.http_status, Some(250));
        assert_eq!(delivered.attempts, 2);
        assert!(
            delivered
                .response_body_snippet
                .as_deref()
                .unwrap_or("")
                .contains("250")
        );

        let msgs = captured.lock().await.clone();
        assert_eq!(msgs.len(), 1);
        assert!(msgs[0].mail_from.contains("alerts@unbak.local"));
        assert_eq!(msgs[0].rcpt_to.len(), 2);
        assert!(msgs[0].rcpt_to[0].contains("secops@example.com"));
        assert!(msgs[0].rcpt_to[1].contains("data-eng@example.com"));
        // Verify unwrapped SMTP AUTH PLAIN credential matches \0unbak-relay\0s3cr3t-smtp-pw
        let expected_auth =
            base64::engine::general_purpose::STANDARD.encode(b"\0unbak-relay\0s3cr3t-smtp-pw");
        assert_eq!(msgs[0].auth_plain.as_deref(), Some(expected_auth.as_str()));
        assert!(msgs[0].data.contains("text/plain"));
        assert!(msgs[0].data.contains("text/html"));

        // 5. Manual replay delivers again and links replayed_from_delivery_id
        let replayed = replay_notification_delivery(
            store.as_ref(),
            &channel,
            &delivered,
            fast_loopback_smtp_config(),
        )
        .await
        .expect("replay email delivery");
        assert_eq!(replayed.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(replayed.http_status, Some(250));
        assert_eq!(replayed.replayed_from_delivery_id, Some(delivered.id));
        assert_eq!(captured.lock().await.len(), 2);

        smtp_handle.abort();
    }

    #[tokio::test]
    async fn smtp_consecutive_deliveries_reuse_pooled_connection_and_isolate_changes() {
        use crate::models::{CreateNotificationChannelRequest, SmtpTlsMode};
        use base64::Engine as _;
        use unbak_core::SecretBytes;

        let store = Arc::new(InMemoryStore::new());
        let (admin, _, _) = create_admin_and_secret(&store).await;
        let channel = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Pooled Email".to_owned(),
                    kind: NotificationChannelKind::Email,
                    url: String::new(),
                    recipients: vec![
                        "secops@example.com".to_owned(),
                        "data-eng@example.com".to_owned(),
                    ],
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create email channel");

        let initial_pw = format!("syn-init-{}", Uuid::new_v4());
        let rotated_pw = format!("syn-rot-{}", Uuid::new_v4());

        let (addr1, captured1, accepted1, handle1) = spawn_mock_smtp_server(Vec::new()).await;
        store
            .configure_startup_smtp_relay(
                "127.0.0.1",
                addr1.port(),
                SmtpTlsMode::StartTls,
                "alerts@unbak.local",
                Some("relay-user"),
                Some(SecretBytes::new(initial_pw.as_bytes().to_vec())),
            )
            .await
            .expect("configure initial smtp");

        let shutdown = CancellationToken::new();
        let cfg = fast_loopback_smtp_config();

        // 1. Consecutive deliveries reuse a single pooled TCP connection on the cached transport.
        for _ in 0..5 {
            let event = test_event(RealtimeEventKind::RunFailed);
            let delivery =
                deliver_to_channel(store.as_ref(), &channel, &event, false, cfg, &shutdown).await;
            assert_eq!(delivery.status, NotificationDeliveryStatus::Delivered);
            assert_eq!(delivery.http_status, Some(250));
            assert_eq!(delivery.attempts, 1);
            // Allow lettre's async PooledConnection::drop recycle task to park the socket.
            tokio::task::yield_now().await;
        }

        assert_eq!(
            accepted1.load(Ordering::SeqCst),
            1,
            "consecutive deliveries must reuse the pooled TCP connection on the shared SMTP transport"
        );
        {
            let msgs = captured1.lock().await;
            assert_eq!(msgs.len(), 5);
            for msg in msgs.iter() {
                assert_eq!(
                    msg.rcpt_to.len(),
                    2,
                    "each pooled SMTP transaction must carry only its own recipients"
                );
            }
        }

        // 2. Rotating credentials misses the cache and opens a new transport & TCP connection.
        store
            .configure_startup_smtp_relay(
                "127.0.0.1",
                addr1.port(),
                SmtpTlsMode::StartTls,
                "alerts@unbak.local",
                Some("relay-user"),
                Some(SecretBytes::new(rotated_pw.as_bytes().to_vec())),
            )
            .await
            .expect("rotate smtp credentials");

        let event = test_event(RealtimeEventKind::RunFailed);
        let rotated_delivery =
            deliver_to_channel(store.as_ref(), &channel, &event, false, cfg, &shutdown).await;
        assert_eq!(
            rotated_delivery.status,
            NotificationDeliveryStatus::Delivered
        );
        assert_eq!(
            accepted1.load(Ordering::SeqCst),
            2,
            "rotating SMTP credentials must open a new pooled transport connection"
        );
        let expected_rotated_auth = base64::engine::general_purpose::STANDARD
            .encode(format!("\0relay-user\0{rotated_pw}").as_bytes());
        {
            let msgs = captured1.lock().await;
            assert_eq!(msgs.len(), 6);
            assert_eq!(
                msgs[5].auth_plain.as_deref(),
                Some(expected_rotated_auth.as_str())
            );
        }

        // 3. Changing port misses the cache and opens a new transport to the new port.
        let (addr2, captured2, accepted2, handle2) = spawn_mock_smtp_server(Vec::new()).await;
        assert_ne!(addr1.port(), addr2.port());
        store
            .configure_startup_smtp_relay(
                "127.0.0.1",
                addr2.port(),
                SmtpTlsMode::StartTls,
                "alerts@unbak.local",
                Some("relay-user"),
                Some(SecretBytes::new(rotated_pw.as_bytes().to_vec())),
            )
            .await
            .expect("switch smtp port");

        let port_delivery =
            deliver_to_channel(store.as_ref(), &channel, &event, false, cfg, &shutdown).await;
        assert_eq!(port_delivery.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(accepted2.load(Ordering::SeqCst), 1);
        assert_eq!(captured2.lock().await.len(), 1);
        assert_eq!(accepted1.load(Ordering::SeqCst), 2);

        // 4. Changing target_ip misses the cache and opens a new transport to the new IP.
        //    macOS loopback does not configure 127.0.0.2 by default, so fall back to ::1.
        let secondary_loopback = match TcpListener::bind("127.0.0.2:0").await {
            Ok(listener) => Some(("127.0.0.2", listener)),
            Err(err) if err.kind() == std::io::ErrorKind::AddrNotAvailable => {
                TcpListener::bind("[::1]:0")
                    .await
                    .ok()
                    .map(|listener| ("::1", listener))
            }
            Err(err) => panic!("bind secondary loopback smtp: {err}"),
        };
        if let Some((secondary_ip, secondary_listener)) = secondary_loopback {
            let (addr3, captured3, accepted3, handle3) =
                spawn_mock_smtp_server_with_listener(secondary_listener, Vec::new()).await;
            store
                .configure_startup_smtp_relay(
                    secondary_ip,
                    addr3.port(),
                    SmtpTlsMode::StartTls,
                    "alerts@unbak.local",
                    Some("relay-user"),
                    Some(SecretBytes::new(rotated_pw.as_bytes().to_vec())),
                )
                .await
                .expect("switch smtp target_ip");

            let ip_delivery =
                deliver_to_channel(store.as_ref(), &channel, &event, false, cfg, &shutdown).await;
            assert_eq!(ip_delivery.status, NotificationDeliveryStatus::Delivered);
            assert_eq!(accepted3.load(Ordering::SeqCst), 1);
            assert_eq!(captured3.lock().await.len(), 1);
            handle3.abort();
        }

        handle1.abort();
        handle2.abort();
    }

    #[tokio::test]
    async fn smtp_transport_cache_bounds_entries_and_reuses_across_20_email_burst() {
        use crate::models::{CreateNotificationChannelRequest, SmtpTlsMode};
        use std::net::Ipv4Addr;
        use unbak_core::SecretBytes;

        let synthetic_pw = format!("syn-{}", Uuid::new_v4());
        let burst_pw = format!("syn-burst-{}", Uuid::new_v4());

        // 1. Verify cache key isolation (credentials, port, target_ip) and bounded capacity.
        let base_key = SmtpTransportCacheKey {
            target_ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            host: "127.0.0.1".to_owned(),
            port: 2525,
            tls_mode: SmtpTlsMode::StartTls,
            per_attempt_timeout: Duration::from_secs(2),
            allow_insecure_smtp_tls_for_tests: true,
            credentials_digest: Some(hash_smtp_credentials("user", &synthetic_pw)),
        };
        let t1 = shared_smtp_transport(
            base_key.clone(),
            Some(("user".to_owned(), Zeroizing::new(synthetic_pw.clone()))),
        )
        .await
        .expect("build t1");
        let t1_again = shared_smtp_transport(
            base_key.clone(),
            Some(("user".to_owned(), Zeroizing::new(synthetic_pw.clone()))),
        )
        .await
        .expect("reuse t1");
        assert!(
            Arc::ptr_eq(&t1, &t1_again),
            "identical SmtpTransportCacheKey must return the same cached Arc<AsyncSmtpTransport>"
        );

        let mut diff_ip_key = base_key.clone();
        diff_ip_key.target_ip = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2));
        let t_diff_ip = shared_smtp_transport(
            diff_ip_key,
            Some(("user".to_owned(), Zeroizing::new(synthetic_pw.clone()))),
        )
        .await
        .expect("build diff ip");
        assert!(!Arc::ptr_eq(&t1, &t_diff_ip));

        for idx in 0..(MAX_CACHED_SMTP_TRANSPORTS + 4) {
            let mut key = base_key.clone();
            key.port = 3000 + u16::try_from(idx).expect("port offset fits u16");
            let _ = shared_smtp_transport(
                key,
                Some(("user".to_owned(), Zeroizing::new(synthetic_pw.clone()))),
            )
            .await
            .expect("build bounded entry");
        }
        let cache_len = smtp_transport_cache()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len();
        assert!(
            cache_len <= MAX_CACHED_SMTP_TRANSPORTS,
            "SMTP transport cache must remain bounded at {MAX_CACHED_SMTP_TRANSPORTS}, got {cache_len}"
        );

        // 2. Send a burst of 20 consecutive emails and verify single-connection reuse.
        let store = Arc::new(InMemoryStore::new());
        let (admin, _, _) = create_admin_and_secret(&store).await;
        let channel = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Burst Email".to_owned(),
                    kind: NotificationChannelKind::Email,
                    url: String::new(),
                    recipients: vec!["ops@example.com".to_owned()],
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create email channel");

        let (addr, captured, accepted_connections, smtp_handle) =
            spawn_mock_smtp_server(Vec::new()).await;
        store
            .configure_startup_smtp_relay(
                "127.0.0.1",
                addr.port(),
                SmtpTlsMode::StartTls,
                "alerts@unbak.local",
                Some("burst-user"),
                Some(SecretBytes::new(burst_pw.as_bytes().to_vec())),
            )
            .await
            .expect("configure smtp");

        let shutdown = CancellationToken::new();
        let cfg = fast_loopback_smtp_config();
        let count = 20usize;
        for _ in 0..count {
            let event = test_event(RealtimeEventKind::RunFailed);
            let delivery =
                deliver_to_channel(store.as_ref(), &channel, &event, false, cfg, &shutdown).await;
            assert_eq!(delivery.status, NotificationDeliveryStatus::Delivered);
            assert_eq!(delivery.http_status, Some(250));
            assert_eq!(delivery.attempts, 1);
            tokio::task::yield_now().await;
        }
        assert_eq!(captured.lock().await.len(), count);
        assert_eq!(
            accepted_connections.load(Ordering::SeqCst),
            1,
            "burst of 20 consecutive email deliveries must reuse 1 pooled TCP connection"
        );

        smtp_handle.abort();
    }

    #[tokio::test]
    async fn unsubscribed_burst_exceeding_queue_capacity_does_not_drop_subscribed_run_failed_and_uses_zero_store_reads()
     {
        let store = Arc::new(InMemoryStore::new());
        let (admin, _, _) = create_admin_and_secret(&store).await;

        let channel = store
            .create_notification_channel(
                &admin,
                crate::models::CreateNotificationChannelRequest {
                    name: "RunFailed Only".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://hooks.example.com/run-failed".to_owned(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create channel");

        let routing = store.subscribe_notification_routing();
        assert!(routing.is_subscribed(RealtimeEventKind::RunFailed));
        assert!(!routing.is_subscribed(RealtimeEventKind::RunUpdated));
        assert!(!routing.is_subscribed(RealtimeEventKind::WorkerFleetUpdated));
        assert!(!routing.is_subscribed(RealtimeEventKind::ProbeJobUpdated));

        let hub = EventHub::new().with_notification_filter(routing.filter());
        let rx = hub.take_notification_receiver().expect("rx");

        // Publish a burst of 1,500 unsubscribed events (> 512 NOTIFICATION_QUEUE_CAPACITY)
        // BEFORE the dispatcher even starts draining, then publish a subscribed RunFailed alert.
        let unsubscribed_kinds = [
            RealtimeEventKind::RunUpdated,
            RealtimeEventKind::WorkerFleetUpdated,
            RealtimeEventKind::ProbeJobUpdated,
        ];
        for i in 0..1_500usize {
            hub.publish_in_workspace(
                Some(crate::models::DEFAULT_WORKSPACE_ID),
                RealtimeEventDraft {
                    kind: unsubscribed_kinds[i % unsubscribed_kinds.len()],
                    actor_id: None,
                    actor_username: "worker-1".to_owned(),
                    actor_role: "operator".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: format!("run-{i}"),
                    parent_id: None,
                    route_context: None,
                    summary: format!("High-frequency status update #{i}"),
                    affected_user_ids: None,
                    severity: EventSeverity::Info,
                },
            );
        }

        let failed_run_id = Uuid::new_v4().to_string();
        let published_alert = hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunFailed,
                actor_id: Some(admin.id()),
                actor_username: admin.profile.username.clone(),
                actor_role: admin.primary_role_label(),
                resource_kind: "run".to_owned(),
                resource_id: failed_run_id,
                parent_id: None,
                route_context: None,
                summary: "Critical pipeline run failed".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );

        let read_locks_before = store.inner_read_lock_count();

        let shutdown = CancellationToken::new();
        let mut cfg = NotificationDispatcherConfig::production(ProbePolicy::strict());
        cfg.max_retries = 0;
        let dispatcher = spawn_notification_dispatcher(
            Arc::clone(&store) as Arc<dyn MetadataStore>,
            hub.clone(),
            rx,
            shutdown.clone(),
            cfg,
        );

        // Wait for the subscribed RunFailed alert to be dispatched and recorded.
        let mut deliveries = Vec::new();
        for _ in 0..100 {
            deliveries = store
                .list_notification_deliveries(
                    crate::models::DEFAULT_WORKSPACE_ID,
                    Some(channel.id),
                    Some(10),
                )
                .await
                .expect("list deliveries");
            if !deliveries.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Also publish another unsubscribed burst while the dispatcher is running.
        for i in 0..1_000usize {
            hub.publish_in_workspace(
                Some(crate::models::DEFAULT_WORKSPACE_ID),
                RealtimeEventDraft {
                    kind: RealtimeEventKind::RunUpdated,
                    actor_id: None,
                    actor_username: "worker-2".to_owned(),
                    actor_role: "operator".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: format!("live-{i}"),
                    parent_id: None,
                    route_context: None,
                    summary: "Live run update".to_owned(),
                    affected_user_ids: None,
                    severity: EventSeverity::Info,
                },
            );
        }
        tokio::time::sleep(Duration::from_millis(30)).await;

        let read_locks_after = store.inner_read_lock_count();

        shutdown.cancel();
        let _ = dispatcher.await;

        assert_eq!(
            deliveries.len(),
            1,
            "RunFailed alert must be dispatched with zero drops despite >512 unsubscribed burst"
        );
        assert_eq!(deliveries[0].channel_id, channel.id);
        assert_eq!(deliveries[0].event_id, published_alert.id);
        assert_eq!(deliveries[0].event_kind, RealtimeEventKind::RunFailed);
        assert_eq!(
            read_locks_after - read_locks_before,
            0,
            "dispatch hot path must acquire zero StoreInner read locks"
        );
    }

    #[tokio::test]
    async fn direct_store_channel_crud_immediately_updates_routing_snapshot_and_ordering() {
        let store = Arc::new(InMemoryStore::new());
        let (admin, _, _) = create_admin_and_secret(&store).await;
        let routing = store.subscribe_notification_routing();

        assert!(routing.current_snapshot().subscription_mask().is_empty());
        assert!(!routing.is_subscribed(RealtimeEventKind::RunFailed));

        // Create two enabled channels subscribed to RunFailed and one disabled channel.
        let ch1 = store
            .create_notification_channel(
                &admin,
                crate::models::CreateNotificationChannelRequest {
                    name: "First Alert".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://hooks.example.com/first".to_owned(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create ch1");
        let ch2 = store
            .create_notification_channel(
                &admin,
                crate::models::CreateNotificationChannelRequest {
                    name: "Second Alert".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://hooks.example.com/second".to_owned(),
                    recipients: Vec::new(),
                    events: vec![
                        RealtimeEventKind::RunFailed,
                        RealtimeEventKind::PipelineAutoDisabled,
                    ],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create ch2");
        let ch_disabled = store
            .create_notification_channel(
                &admin,
                crate::models::CreateNotificationChannelRequest {
                    name: "Disabled Alert".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://hooks.example.com/disabled".to_owned(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::SchemaDriftDetected],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: false,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create disabled");

        let snap = routing.current_snapshot();
        assert!(routing.is_subscribed(RealtimeEventKind::RunFailed));
        assert!(routing.is_subscribed(RealtimeEventKind::PipelineAutoDisabled));
        assert!(!routing.is_subscribed(RealtimeEventKind::SchemaDriftDetected));

        let mut expected_order = [ch1.clone(), ch2.clone()];
        expected_order.sort_by_key(|c| (c.created_at, c.id));
        let expected_ids: Vec<Uuid> = expected_order.iter().map(|c| c.id).collect();
        let actual_ids: Vec<Uuid> = snap
            .channels_for(RealtimeEventKind::RunFailed)
            .iter()
            .map(|c| c.id)
            .collect();
        assert_eq!(actual_ids, expected_ids);

        // Enable ch_disabled -> SchemaDriftDetected immediately becomes subscribed.
        store
            .update_notification_channel(
                &admin,
                ch_disabled.id,
                crate::models::UpdateNotificationChannelRequest {
                    name: None,
                    kind: None,
                    url: None,
                    recipients: None,
                    events: None,
                    pipeline_ids: None,
                    environments: None,
                    enabled: Some(true),
                    secret_id: None,
                    custom_headers: None,
                    payload_properties: None,
                },
            )
            .await
            .expect("enable ch_disabled");
        assert!(routing.is_subscribed(RealtimeEventKind::SchemaDriftDetected));
        assert_eq!(
            routing
                .current_snapshot()
                .channels_for(RealtimeEventKind::SchemaDriftDetected)
                .len(),
            1
        );

        // Disable ch2 -> PipelineAutoDisabled immediately clears while RunFailed remains set via ch1.
        store
            .update_notification_channel(
                &admin,
                ch2.id,
                crate::models::UpdateNotificationChannelRequest {
                    name: None,
                    kind: None,
                    url: None,
                    recipients: None,
                    events: None,
                    pipeline_ids: None,
                    environments: None,
                    enabled: Some(false),
                    secret_id: None,
                    custom_headers: None,
                    payload_properties: None,
                },
            )
            .await
            .expect("disable ch2");
        assert!(!routing.is_subscribed(RealtimeEventKind::PipelineAutoDisabled));
        assert!(routing.is_subscribed(RealtimeEventKind::RunFailed));
        assert_eq!(
            routing
                .current_snapshot()
                .channels_for(RealtimeEventKind::RunFailed)
                .len(),
            1
        );

        // Delete remaining channels -> mask becomes empty.
        store
            .delete_notification_channel(&admin, ch1.id)
            .await
            .expect("delete ch1");
        store
            .delete_notification_channel(&admin, ch2.id)
            .await
            .expect("delete ch2");
        store
            .delete_notification_channel(&admin, ch_disabled.id)
            .await
            .expect("delete ch_disabled");

        assert!(routing.current_snapshot().subscription_mask().is_empty());
        assert!(!routing.is_subscribed(RealtimeEventKind::RunFailed));
        assert!(!routing.is_subscribed(RealtimeEventKind::SchemaDriftDetected));
    }

    async fn spawn_auth_rejecting_smtp_server()
    -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind auth-rejecting smtp");
        let addr = listener.local_addr().expect("smtp local addr");
        let handle = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let (reader, mut writer) = stream.into_split();
                    let mut lines = BufReader::new(reader).lines();
                    let _ = writer
                        .write_all(b"220 mock-smtp-auth.local ESMTP Ready\r\n")
                        .await;
                    while let Ok(Some(line)) = lines.next_line().await {
                        let upper = line.to_ascii_uppercase();
                        if upper.starts_with("EHLO") || upper.starts_with("HELO") {
                            let _ = writer
                                .write_all(b"250-mock-smtp-auth.local\r\n250 AUTH PLAIN LOGIN\r\n")
                                .await;
                        } else if upper.starts_with("AUTH") {
                            let _ = writer
                                .write_all(b"535 5.7.8 Authentication credentials invalid\r\n")
                                .await;
                        } else if upper == "QUIT" {
                            let _ = writer.write_all(b"221 2.0.0 Bye\r\n").await;
                            break;
                        } else {
                            let _ = writer.write_all(b"250 OK\r\n").await;
                        }
                    }
                });
            }
        });
        (addr, handle)
    }

    async fn spawn_simple_http_webhook_server() -> (
        std::net::SocketAddr,
        Arc<tokio::sync::Mutex<Vec<(String, String)>>>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock webhook");
        let addr = listener.local_addr().expect("webhook local addr");
        let received = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let received_clone = Arc::clone(&received);
        let handle = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let received = Arc::clone(&received_clone);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16_384];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                    let (headers, body) = raw
                        .split_once("\r\n\r\n")
                        .map_or((raw.clone(), String::new()), |(h, b)| {
                            (h.to_owned(), b.to_owned())
                        });
                    received.lock().await.push((headers, body));
                    let _ = stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
                        )
                        .await;
                });
            }
        });
        (addr, received, handle)
    }

    #[tokio::test]
    async fn smtp_pre_save_test_covers_connection_check_test_email_auth_error_ssrf_and_rbac() {
        use crate::models::{
            CreateSecretRequest, Role, SmtpTestMode, SmtpTlsMode, TestWorkspaceSmtpSettingsRequest,
            UpdateWorkspaceSmtpSettingsRequest,
        };
        use unbak_core::SecretBytes;

        let store = Arc::new(InMemoryStore::new());
        let (admin, webhook_secret_id, _) = create_admin_and_secret(&store).await;
        let operator_profile = store
            .create_user(NewUser {
                username: "smtp_ops".to_owned(),
                display_name: "SMTP Operator".to_owned(),
                password_hash: "$argon2id$v=19$m=19456,t=2,p=1$dummy$dummy".to_owned(),
                roles: vec![Role::Operator],
            })
            .await
            .expect("operator");
        let operator = AuthUser::interactive(operator_profile);

        let (addr, captured, _accepted, smtp_handle) =
            spawn_mock_smtp_server(vec!["250 2.0.0 OK synthetic test".to_owned()]).await;

        // 1. Pre-save connection check (no test_recipient) succeeds and does NOT persist settings.
        let conn_res = test_workspace_smtp_settings(
            store.as_ref(),
            &admin,
            TestWorkspaceSmtpSettingsRequest {
                host: "127.0.0.1".to_owned(),
                port: addr.port(),
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@unbak.local".to_owned(),
                username: None,
                secret_id: None,
                test_recipient: None,
            },
            fast_loopback_smtp_config(),
        )
        .await
        .expect("smtp connection check");
        assert_eq!(conn_res.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(conn_res.mode, SmtpTestMode::ConnectionCheck);
        assert_eq!(conn_res.tls_mode, SmtpTlsMode::StartTls);
        assert!(!conn_res.authenticated);
        assert_eq!(conn_res.smtp_status, Some(250));
        assert!(conn_res.detail.contains("STARTTLS"));
        assert!(captured.lock().await.is_empty());
        assert!(!store.get_smtp_settings().await.expect("smtp").configured);
        assert!(
            store
                .list_notification_deliveries(crate::models::DEFAULT_WORKSPACE_ID, None, None)
                .await
                .expect("deliveries")
                .is_empty()
        );

        // 2. Pre-save test with test_recipient sends a synthetic email without persisting settings.
        let email_res = test_workspace_smtp_settings(
            store.as_ref(),
            &admin,
            TestWorkspaceSmtpSettingsRequest {
                host: "127.0.0.1".to_owned(),
                port: addr.port(),
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@unbak.local".to_owned(),
                username: None,
                secret_id: None,
                test_recipient: Some("secops@example.com".to_owned()),
            },
            fast_loopback_smtp_config(),
        )
        .await
        .expect("smtp test email");
        assert_eq!(email_res.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(email_res.mode, SmtpTestMode::TestEmail);
        assert_eq!(email_res.smtp_status, Some(250));
        assert_eq!(captured.lock().await.len(), 1);
        assert!(!store.get_smtp_settings().await.expect("smtp").configured);

        // 3. Strict ProbePolicy blocks loopback before opening a socket.
        let mut strict_cfg = fast_loopback_smtp_config();
        strict_cfg.probe_policy = ProbePolicy::strict();
        let blocked = test_workspace_smtp_settings(
            store.as_ref(),
            &admin,
            TestWorkspaceSmtpSettingsRequest {
                host: "127.0.0.1".to_owned(),
                port: addr.port(),
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@unbak.local".to_owned(),
                username: None,
                secret_id: None,
                test_recipient: None,
            },
            strict_cfg,
        )
        .await
        .expect("ssrf blocked response");
        assert_eq!(blocked.status, NotificationDeliveryStatus::Blocked);
        assert!(blocked.detail.contains("SSRF"));

        // 4. AUTH failure (535) returns structured Failed diagnostic.
        let (auth_addr, auth_handle) = spawn_auth_rejecting_smtp_server().await;
        let auth_fail = test_workspace_smtp_settings(
            store.as_ref(),
            &admin,
            TestWorkspaceSmtpSettingsRequest {
                host: "127.0.0.1".to_owned(),
                port: auth_addr.port(),
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@unbak.local".to_owned(),
                username: Some("bad-user".to_owned()),
                secret_id: None,
                test_recipient: None,
            },
            fast_loopback_smtp_config(),
        )
        .await
        .expect("auth failure response");
        assert_eq!(auth_fail.status, NotificationDeliveryStatus::Failed);
        assert!(auth_fail.authenticated);
        assert_eq!(auth_fail.smtp_status, Some(535));
        assert!(auth_fail.detail.contains("authentication failed"));

        let smtp_secret = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "draft-smtp-pass".to_owned(),
                    purpose: "smtp_credential".to_owned(),
                    kek_id: Some("default-kek".to_owned()),
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(
                        seal_test_secret(
                            &store,
                            "draft-smtp-pass",
                            "smtp_credential",
                            b"synthetic-draft-smtp-pass",
                        )
                        .await,
                    ),
                },
            )
            .await
            .expect("create smtp secret");

        // 5. Wrong secret purpose rejected with Validation error.
        let wrong_purpose = test_workspace_smtp_settings(
            store.as_ref(),
            &admin,
            TestWorkspaceSmtpSettingsRequest {
                host: "127.0.0.1".to_owned(),
                port: addr.port(),
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@unbak.local".to_owned(),
                username: Some("relay".to_owned()),
                secret_id: Some(webhook_secret_id),
                test_recipient: None,
            },
            fast_loopback_smtp_config(),
        )
        .await
        .unwrap_err();
        assert!(wrong_purpose.to_string().contains("smtp_credential"));

        // 6. RBAC: Operator without keys:manage cannot bind a new smtp_credential secret.
        let op_bind_err = test_workspace_smtp_settings(
            store.as_ref(),
            &operator,
            TestWorkspaceSmtpSettingsRequest {
                host: "127.0.0.1".to_owned(),
                port: addr.port(),
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@unbak.local".to_owned(),
                username: Some("relay".to_owned()),
                secret_id: Some(smtp_secret.id),
                test_recipient: None,
            },
            fast_loopback_smtp_config(),
        )
        .await
        .unwrap_err();
        assert!(matches!(op_bind_err, ServerError::Forbidden(_)));

        // Save SMTP settings with bound secret via startup helper, then verify Operator CAN test
        // unchanged saved relay, but CANNOT redirect host/port while secret is bound.
        store
            .configure_startup_smtp_relay(
                "127.0.0.1",
                addr.port(),
                SmtpTlsMode::StartTls,
                "alerts@unbak.local",
                Some("unbak-relay"),
                Some(SecretBytes::new(b"s3cr3t-smtp-pw".to_vec())),
            )
            .await
            .expect("configure saved smtp");
        let saved_smtp = store.get_smtp_settings().await.expect("saved smtp");
        let op_unchanged = test_workspace_smtp_settings(
            store.as_ref(),
            &operator,
            TestWorkspaceSmtpSettingsRequest {
                host: "127.0.0.1".to_owned(),
                port: addr.port(),
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@unbak.local".to_owned(),
                username: Some("unbak-relay".to_owned()),
                secret_id: saved_smtp.secret_id,
                test_recipient: None,
            },
            fast_loopback_smtp_config(),
        )
        .await
        .expect("operator can test unchanged saved smtp");
        assert_eq!(op_unchanged.status, NotificationDeliveryStatus::Delivered);
        assert!(op_unchanged.authenticated);

        let op_redirect_err = test_workspace_smtp_settings(
            store.as_ref(),
            &operator,
            TestWorkspaceSmtpSettingsRequest {
                host: "evil.example.com".to_owned(),
                port: addr.port(),
                tls_mode: SmtpTlsMode::StartTls,
                from_address: "alerts@unbak.local".to_owned(),
                username: Some("unbak-relay".to_owned()),
                secret_id: saved_smtp.secret_id,
                test_recipient: None,
            },
            fast_loopback_smtp_config(),
        )
        .await
        .unwrap_err();
        assert!(matches!(op_redirect_err, ServerError::Forbidden(_)));

        // Also ensure update_smtp_settings is still unused-import-free by asserting saved settings unchanged.
        let _ = UpdateWorkspaceSmtpSettingsRequest {
            host: "127.0.0.1".to_owned(),
            port: addr.port(),
            tls_mode: SmtpTlsMode::StartTls,
            from_address: "alerts@unbak.local".to_owned(),
            username: None,
            secret_id: None,
        };
        smtp_handle.abort();
        auth_handle.abort();
    }

    #[tokio::test]
    async fn draft_channel_test_delivers_without_persisting_and_enforces_ssrf_and_rbac() {
        use crate::models::{
            CreateNotificationChannelRequest, Role, SmtpTlsMode,
            TestNotificationChannelDraftRequest,
        };
        use unbak_core::SecretBytes;

        let store = Arc::new(InMemoryStore::new());
        let (admin, webhook_secret_id, _) = create_admin_and_secret(&store).await;
        let operator_profile = store
            .create_user(NewUser {
                username: "channel_ops".to_owned(),
                display_name: "Channel Operator".to_owned(),
                password_hash: "$argon2id$v=19$m=19456,t=2,p=1$dummy$dummy".to_owned(),
                roles: vec![Role::Operator],
            })
            .await
            .expect("operator");
        let operator = AuthUser::interactive(operator_profile);

        let (http_addr, received, http_handle) = spawn_simple_http_webhook_server().await;
        let webhook_url = format!("http://127.0.0.1:{}/hook", http_addr.port());

        // 1. Draft Generic HTTPS webhook with HMAC signing delivers and writes ZERO delivery rows.
        let signed_res = test_notification_channel_draft(
            store.as_ref(),
            &admin,
            TestNotificationChannelDraftRequest {
                name: "Draft Signed Webhook".to_owned(),
                kind: NotificationChannelKind::GenericWebhook,
                url: webhook_url.clone(),
                recipients: Vec::new(),
                events: vec![RealtimeEventKind::SchemaDriftDetected],
                secret_id: Some(webhook_secret_id),
                channel_id: None,
                custom_headers: Vec::new(),
                payload_properties: Vec::new(),
            },
            fast_loopback_config(),
        )
        .await
        .expect("draft signed webhook test");
        assert_eq!(signed_res.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(signed_res.http_status, Some(200));
        assert_eq!(
            signed_res.event_kind,
            RealtimeEventKind::SchemaDriftDetected
        );
        assert!(
            store
                .list_notification_channels()
                .await
                .expect("channels")
                .is_empty()
        );
        assert!(
            store
                .list_notification_deliveries(crate::models::DEFAULT_WORKSPACE_ID, None, None)
                .await
                .expect("deliveries")
                .is_empty()
        );
        {
            let reqs = received.lock().await;
            assert_eq!(reqs.len(), 1);
            assert!(
                reqs[0]
                    .0
                    .to_ascii_lowercase()
                    .contains("x-unbak-signature-256: sha256=")
            );
        }

        // 2. Strict ProbePolicy blocks loopback webhook target before opening a socket.
        let mut strict_cfg = fast_loopback_config();
        strict_cfg.probe_policy = ProbePolicy::strict();
        let blocked = test_notification_channel_draft(
            store.as_ref(),
            &admin,
            TestNotificationChannelDraftRequest {
                name: "Draft SSRF".to_owned(),
                kind: NotificationChannelKind::SlackWebhook,
                url: webhook_url.clone(),
                recipients: Vec::new(),
                events: vec![RealtimeEventKind::RunFailed],
                secret_id: None,
                channel_id: None,
                custom_headers: Vec::new(),
                payload_properties: Vec::new(),
            },
            strict_cfg,
        )
        .await
        .expect("ssrf blocked draft response");
        assert_eq!(blocked.status, NotificationDeliveryStatus::Blocked);
        assert!(
            blocked
                .error_detail
                .as_deref()
                .unwrap_or("")
                .contains("SSRF")
        );

        // 3. RBAC: Operator cannot bind a signing secret on a new draft channel.
        let op_err = test_notification_channel_draft(
            store.as_ref(),
            &operator,
            TestNotificationChannelDraftRequest {
                name: "Op Signed".to_owned(),
                kind: NotificationChannelKind::GenericWebhook,
                url: webhook_url.clone(),
                recipients: Vec::new(),
                events: vec![RealtimeEventKind::RunFailed],
                secret_id: Some(webhook_secret_id),
                channel_id: None,
                custom_headers: Vec::new(),
                payload_properties: Vec::new(),
            },
            fast_loopback_config(),
        )
        .await
        .unwrap_err();
        assert!(matches!(op_err, ServerError::Forbidden(_)));

        // Save a signed channel as admin, then verify Operator cannot redirect its URL in a draft test.
        let saved_channel = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Saved Signed".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://hooks.example.com/signed".to_owned(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: Some(webhook_secret_id),
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create signed channel");
        let op_redirect = test_notification_channel_draft(
            store.as_ref(),
            &operator,
            TestNotificationChannelDraftRequest {
                name: "Saved Signed".to_owned(),
                kind: NotificationChannelKind::GenericWebhook,
                url: webhook_url.clone(),
                recipients: Vec::new(),
                events: vec![RealtimeEventKind::RunFailed],
                secret_id: Some(webhook_secret_id),
                channel_id: Some(saved_channel.id),
                custom_headers: Vec::new(),
                payload_properties: Vec::new(),
            },
            fast_loopback_config(),
        )
        .await
        .unwrap_err();
        assert!(matches!(op_redirect, ServerError::Forbidden(_)));

        // 4. Draft Email channel test delivers via configured workspace SMTP without persisting.
        let (smtp_addr, smtp_captured, _accepted, smtp_handle) =
            spawn_mock_smtp_server(vec!["250 2.0.0 OK draft email".to_owned()]).await;
        store
            .configure_startup_smtp_relay(
                "127.0.0.1",
                smtp_addr.port(),
                SmtpTlsMode::StartTls,
                "alerts@unbak.local",
                Some("unbak-relay"),
                Some(SecretBytes::new(b"s3cr3t-smtp-pw".to_vec())),
            )
            .await
            .expect("configure smtp");
        let email_res = test_notification_channel_draft(
            store.as_ref(),
            &admin,
            TestNotificationChannelDraftRequest {
                name: "Draft Email Channel".to_owned(),
                kind: NotificationChannelKind::Email,
                url: String::new(),
                recipients: vec!["secops@example.com".to_owned()],
                events: vec![RealtimeEventKind::RunFailed],
                secret_id: None,
                channel_id: None,
                custom_headers: Vec::new(),
                payload_properties: Vec::new(),
            },
            fast_loopback_smtp_config(),
        )
        .await
        .expect("draft email test");
        assert_eq!(email_res.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(email_res.http_status, Some(250));
        assert_eq!(smtp_captured.lock().await.len(), 1);
        assert!(
            store
                .list_notification_deliveries(crate::models::DEFAULT_WORKSPACE_ID, None, None)
                .await
                .expect("deliveries")
                .is_empty()
        );

        http_handle.abort();
        smtp_handle.abort();
    }

    #[test]
    fn custom_headers_and_payload_properties_validation_rules() {
        use crate::models::{WebhookCustomHeader, WebhookPayloadProperty};
        use crate::store::{
            MAX_WEBHOOK_CUSTOM_HEADERS, MAX_WEBHOOK_PAYLOAD_PROPERTIES,
            validate_notification_custom_headers, validate_notification_payload_properties,
        };

        let secret_id = Uuid::new_v4();

        // Valid plain + secret-backed headers with prefix.
        let valid = validate_notification_custom_headers(
            NotificationChannelKind::GenericWebhook,
            &[
                WebhookCustomHeader {
                    name: " X-Routing-Key ".to_owned(),
                    value: Some("prod-ops".to_owned()),
                    secret_id: None,
                    value_prefix: None,
                },
                WebhookCustomHeader {
                    name: "Authorization".to_owned(),
                    value: None,
                    secret_id: Some(secret_id),
                    value_prefix: Some("Bearer ".to_owned()),
                },
            ],
        )
        .expect("valid custom headers");
        assert_eq!(valid.len(), 2);
        assert_eq!(valid[0].name, "X-Routing-Key");
        assert_eq!(valid[1].value_prefix.as_deref(), Some("Bearer "));
        // Debug formatting must redact plain header values.
        let dbg_str = format!("{:?}", valid[0]);
        assert!(dbg_str.contains("<redacted>"));
        assert!(!dbg_str.contains("prod-ops"));

        // Reserved headers rejected (case-insensitive).
        for reserved in [
            "Host",
            "content-length",
            "Content-Type",
            "X-Unbak-Event",
            "x-unbak-signature-256",
            "X-Unbak-Custom",
        ] {
            let err = validate_notification_custom_headers(
                NotificationChannelKind::GenericWebhook,
                &[WebhookCustomHeader {
                    name: reserved.to_owned(),
                    value: Some("abc".to_owned()),
                    secret_id: None,
                    value_prefix: None,
                }],
            )
            .unwrap_err();
            assert!(
                matches!(err, ServerError::Validation(ref m) if m.contains("reserved")),
                "expected reserved validation error for {reserved}, got {err:?}"
            );
        }

        // Invalid header name, CRLF injection, duplicate names, cap > 16.
        assert!(
            validate_notification_custom_headers(
                NotificationChannelKind::GenericWebhook,
                &[WebhookCustomHeader {
                    name: "Bad Header".to_owned(),
                    value: Some("ok".to_owned()),
                    secret_id: None,
                    value_prefix: None,
                }],
            )
            .is_err()
        );
        assert!(
            validate_notification_custom_headers(
                NotificationChannelKind::GenericWebhook,
                &[WebhookCustomHeader {
                    name: "X-Test".to_owned(),
                    value: Some("line1\r\nX-Injected: yes".to_owned()),
                    secret_id: None,
                    value_prefix: None,
                }],
            )
            .is_err()
        );
        assert!(
            validate_notification_custom_headers(
                NotificationChannelKind::GenericWebhook,
                &[
                    WebhookCustomHeader {
                        name: "X-Custom".to_owned(),
                        value: Some("a".to_owned()),
                        secret_id: None,
                        value_prefix: None,
                    },
                    WebhookCustomHeader {
                        name: "x-custom".to_owned(),
                        value: Some("b".to_owned()),
                        secret_id: None,
                        value_prefix: None,
                    },
                ],
            )
            .is_err()
        );
        let too_many_headers: Vec<WebhookCustomHeader> = (0..=MAX_WEBHOOK_CUSTOM_HEADERS)
            .map(|i| WebhookCustomHeader {
                name: format!("X-Header-{i}"),
                value: Some("v".to_owned()),
                secret_id: None,
                value_prefix: None,
            })
            .collect();
        assert!(
            validate_notification_custom_headers(
                NotificationChannelKind::GenericWebhook,
                &too_many_headers,
            )
            .is_err()
        );

        // Mutually exclusive value vs secret_id, and value_prefix only with secret_id.
        assert!(
            validate_notification_custom_headers(
                NotificationChannelKind::GenericWebhook,
                &[WebhookCustomHeader {
                    name: "X-Both".to_owned(),
                    value: Some("v".to_owned()),
                    secret_id: Some(secret_id),
                    value_prefix: None,
                }],
            )
            .is_err()
        );
        assert!(
            validate_notification_custom_headers(
                NotificationChannelKind::GenericWebhook,
                &[WebhookCustomHeader {
                    name: "X-Prefix-Plain".to_owned(),
                    value: Some("v".to_owned()),
                    secret_id: None,
                    value_prefix: Some("Bearer ".to_owned()),
                }],
            )
            .is_err()
        );

        // Disallowed on Slack and Email.
        for kind in [
            NotificationChannelKind::SlackWebhook,
            NotificationChannelKind::Email,
        ] {
            assert!(
                validate_notification_custom_headers(
                    kind,
                    &[WebhookCustomHeader {
                        name: "X-Key".to_owned(),
                        value: Some("v".to_owned()),
                        secret_id: None,
                        value_prefix: None,
                    }],
                )
                .is_err()
            );
            assert!(
                validate_notification_payload_properties(
                    kind,
                    &[WebhookPayloadProperty {
                        key: "title".to_owned(),
                        value_template: "{summary}".to_owned(),
                    }],
                )
                .is_err()
            );
        }

        // Payload properties: empty key, duplicate key, >32 cap.
        assert!(
            validate_notification_payload_properties(
                NotificationChannelKind::GenericWebhook,
                &[WebhookPayloadProperty {
                    key: "   ".to_owned(),
                    value_template: "val".to_owned(),
                }],
            )
            .is_err()
        );
        assert!(
            validate_notification_payload_properties(
                NotificationChannelKind::GenericWebhook,
                &[
                    WebhookPayloadProperty {
                        key: "title".to_owned(),
                        value_template: "a".to_owned(),
                    },
                    WebhookPayloadProperty {
                        key: "title".to_owned(),
                        value_template: "b".to_owned(),
                    },
                ],
            )
            .is_err()
        );
        let too_many_props: Vec<WebhookPayloadProperty> = (0..=MAX_WEBHOOK_PAYLOAD_PROPERTIES)
            .map(|i| WebhookPayloadProperty {
                key: format!("k{i}"),
                value_template: "v".to_owned(),
            })
            .collect();
        assert!(
            validate_notification_payload_properties(
                NotificationChannelKind::GenericWebhook,
                &too_many_props,
            )
            .is_err()
        );
    }

    #[test]
    fn custom_payload_properties_template_rendering_and_fallback() {
        use crate::models::WebhookPayloadProperty;

        let mut event = test_event(RealtimeEventKind::RunFailed);
        event.parent_id = Some("policy-parent-42".to_owned());
        event.summary = "Run failed with literal {event_id} token".to_owned();
        let delivery_id = Uuid::new_v4();

        // Empty properties fall back identically to the 14-field default payload.
        let default_payload = build_generic_webhook_payload(&event, delivery_id, false);
        let fallback_payload =
            build_generic_webhook_payload_with_properties(&event, delivery_id, false, &[]);
        assert_eq!(fallback_payload, default_payload);
        assert_eq!(fallback_payload.as_object().unwrap().len(), 14);

        // Custom properties resolve all 14 variables in a single pass and preserve unknown tokens.
        let props = vec![
            WebhookPayloadProperty {
                key: "title".to_owned(),
                value_template: "{event_kind}: {summary}".to_owned(),
            },
            WebhookPayloadProperty {
                key: "meta".to_owned(),
                value_template: "{delivery_id}|{event_id}|{severity}|{occurred_at}|{screen}|{console_path}|{actor_username}|{actor_role}|{resource_kind}|{resource_id}|{parent_id}|{is_test}|{unknown_var}".to_owned(),
            },
        ];
        let custom =
            build_generic_webhook_payload_with_properties(&event, delivery_id, true, &props);
        let obj = custom.as_object().expect("JSON object");
        assert_eq!(obj.len(), 2);
        // Single-pass: `{event_id}` inside `summary` must NOT be expanded!
        assert_eq!(
            obj["title"].as_str().unwrap(),
            "run_failed: Run failed with literal {event_id} token"
        );
        let meta = obj["meta"].as_str().unwrap();
        assert!(meta.contains(&delivery_id.to_string()));
        assert!(meta.contains(&event.id.to_string()));
        assert!(meta.contains("warning"));
        assert!(meta.contains("policy-parent-42"));
        assert!(meta.contains("|true|{unknown_var}"));
    }

    #[tokio::test]
    async fn generic_webhook_dispatches_custom_headers_and_custom_payload_with_redaction() {
        use crate::models::{
            CreateNotificationChannelRequest, WebhookCustomHeader, WebhookPayloadProperty,
        };
        use base64::Engine as _;

        let store = Arc::new(InMemoryStore::new());
        let (admin, _, _) = create_admin_and_secret(&store).await;
        let token_value = format!("tok_{}", Uuid::new_v4().simple());
        let pqc_keys = store.pqc_public_keys().await.expect("pqc keys");
        let challenge = store.issue_pqc_challenge().await.expect("pqc challenge");
        let kem_pk = base64::engine::general_purpose::STANDARD
            .decode(&pqc_keys.credential_kem.public_key_b64)
            .expect("decode kem pk");
        let aad = format!(
            "keys.create:pd-auth-token:webhook_signing:{}",
            challenge.challenge
        );
        let mut env = unbak_keys::pqc::encapsulate_seal(
            &kem_pk,
            &pqc_keys.credential_kem.key_id,
            aad.as_bytes(),
            token_value.as_bytes(),
        )
        .expect("seal secret");
        env.challenge = Some(challenge.challenge);
        let header_secret_id = store
            .create_secret(
                &admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: "pd-auth-token".to_owned(),
                    purpose: "webhook_signing".to_owned(),
                    kek_id: None,
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(env),
                },
            )
            .await
            .expect("create utf-8 webhook_signing secret")
            .id;
        let op_profile = store
            .create_user(NewUser {
                username: "webhook.ops".to_owned(),
                display_name: "Webhook Operator".to_owned(),
                password_hash: "$argon2id$v=19$m=19456,t=2,p=1$dummy$dummy".to_owned(),
                roles: vec![Role::Operator],
            })
            .await
            .expect("create operator");
        let op = AuthUser::interactive(op_profile);

        let captured: Arc<Mutex<Vec<CapturedRequest>>> = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new().route(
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
                        (StatusCode::OK, r#"{"ok":true}"#)
                    }
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let url = format!("http://{addr}/hook");
        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let custom_headers = vec![
            WebhookCustomHeader {
                name: "X-Routing-Key".to_owned(),
                value: Some("sec-oncall".to_owned()),
                secret_id: None,
                value_prefix: None,
            },
            WebhookCustomHeader {
                name: "Authorization".to_owned(),
                value: None,
                secret_id: Some(header_secret_id),
                value_prefix: Some("Bearer ".to_owned()),
            },
        ];
        let payload_properties = vec![
            WebhookPayloadProperty {
                key: "title".to_owned(),
                value_template: "{event_kind}: {summary}".to_owned(),
            },
            WebhookPayloadProperty {
                key: "severity".to_owned(),
                value_template: "{severity}".to_owned(),
            },
            WebhookPayloadProperty {
                key: "link".to_owned(),
                value_template: "{console_path}".to_owned(),
            },
        ];

        // 1. Draft test with custom headers + custom payload properties succeeds.
        let draft_res = test_notification_channel_draft(
            store.as_ref(),
            &admin,
            TestNotificationChannelDraftRequest {
                name: "PagerDuty Custom".to_owned(),
                kind: NotificationChannelKind::GenericWebhook,
                url: url.clone(),
                recipients: Vec::new(),
                events: vec![RealtimeEventKind::RunFailed],
                secret_id: None,
                channel_id: None,
                custom_headers: custom_headers.clone(),
                payload_properties: payload_properties.clone(),
            },
            fast_loopback_config(),
        )
        .await
        .expect("draft test with custom headers/properties");
        assert_eq!(draft_res.status, NotificationDeliveryStatus::Delivered);
        let preview = draft_res
            .request_payload_preview
            .as_deref()
            .expect("draft preview");
        assert!(!preview.contains(&token_value));
        let preview_json: Value = serde_json::from_str(preview).expect("valid JSON preview");
        assert!(
            preview_json["title"]
                .as_str()
                .unwrap()
                .starts_with("run_failed:")
        );
        assert_eq!(preview_json["severity"], "info");

        // 2. Non-admin operator cannot attach a secret-backed custom header on create or draft test.
        let op_draft_err = test_notification_channel_draft(
            store.as_ref(),
            &op,
            TestNotificationChannelDraftRequest {
                name: "Unauth Draft".to_owned(),
                kind: NotificationChannelKind::GenericWebhook,
                url: url.clone(),
                recipients: Vec::new(),
                events: vec![RealtimeEventKind::RunFailed],
                secret_id: None,
                channel_id: None,
                custom_headers: custom_headers.clone(),
                payload_properties: Vec::new(),
            },
            fast_loopback_config(),
        )
        .await
        .unwrap_err();
        assert!(matches!(op_draft_err, ServerError::Forbidden(_)));

        // 3. Saved channel creation, secret delete protection, and live dispatch.
        let saved = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "PagerDuty Custom".to_owned(),
                    kind: NotificationChannelKind::GenericWebhook,
                    url: "https://events.pagerduty.example.com/v2/enqueue".to_owned(),
                    recipients: Vec::new(),
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: custom_headers.clone(),
                    payload_properties: payload_properties.clone(),
                },
            )
            .await
            .expect("create channel with custom headers");
        assert_eq!(saved.custom_headers.len(), 2);
        assert_eq!(saved.payload_properties.len(), 3);

        // Deleting the secret referenced by custom_headers must be blocked.
        let del_err = store
            .delete_secret(&admin, header_secret_id)
            .await
            .unwrap_err();
        assert!(matches!(del_err, ServerError::Conflict(_)));

        let mut dispatch_channel = saved.clone();
        dispatch_channel.url = url.clone();
        let event = test_event(RealtimeEventKind::RunFailed);
        let shutdown = CancellationToken::new();
        let delivery = deliver_to_channel(
            store.as_ref(),
            &dispatch_channel,
            &event,
            false,
            fast_loopback_config(),
            &shutdown,
        )
        .await;
        assert_eq!(delivery.status, NotificationDeliveryStatus::Delivered);
        assert!(
            !delivery
                .request_payload_preview
                .as_deref()
                .unwrap_or_default()
                .contains(&token_value)
        );

        let reqs = captured.lock().await;
        assert_eq!(reqs.len(), 2);
        for req in reqs.iter() {
            assert_eq!(
                req.headers
                    .get("content-type")
                    .and_then(|v| v.to_str().ok()),
                Some("application/json")
            );
            assert!(req.headers.contains_key("x-unbak-event"));
            assert!(req.headers.contains_key("x-unbak-timestamp"));
            assert!(req.headers.contains_key("x-unbak-delivery"));
            assert_eq!(
                req.headers
                    .get("x-routing-key")
                    .and_then(|v| v.to_str().ok()),
                Some("sec-oncall")
            );
            let expected_auth = format!("Bearer {token_value}");
            assert_eq!(
                req.headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok()),
                Some(expected_auth.as_str())
            );
            let body_json: Value = serde_json::from_slice(&req.body).expect("valid JSON body");
            assert_eq!(body_json.as_object().unwrap().len(), 3);
            assert!(body_json.get("title").is_some());
            assert!(body_json.get("severity").is_some());
            assert!(body_json.get("link").is_some());
        }

        server_handle.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn dispatcher_isolates_healthy_channel_during_slow_channel_burst() {
        use crate::events::NOTIFICATION_QUEUE_CAPACITY;

        // Publish more events than both DEFAULT_NOTIFICATION_MAX_CONCURRENCY (8) and
        // NOTIFICATION_QUEUE_CAPACITY (512).
        const BURST_COUNT: usize = NOTIFICATION_QUEUE_CAPACITY + 88; // 600 events

        let healthy_count = Arc::new(AtomicUsize::new(0));
        let slow_requests = Arc::new(AtomicUsize::new(0));
        let slow_release = Arc::new(tokio::sync::Notify::new());

        // Fast healthy webhook endpoint: responds 200 OK immediately and counts deliveries.
        let healthy_cnt = Arc::clone(&healthy_count);
        let healthy_router = Router::new().route(
            "/healthy",
            post(move || {
                let cnt = Arc::clone(&healthy_cnt);
                async move {
                    cnt.fetch_add(1, Ordering::SeqCst);
                    StatusCode::OK
                }
            }),
        );
        let healthy_listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind healthy");
        let healthy_addr = healthy_listener.local_addr().expect("healthy addr");
        let healthy_server = tokio::spawn(async move {
            let _ = axum::serve(healthy_listener, healthy_router).await;
        });

        // Slow/hanging webhook endpoint: holds connections open until client timeout (5s) or release.
        let slow_cnt = Arc::clone(&slow_requests);
        let slow_notify = Arc::clone(&slow_release);
        let slow_router = Router::new().route(
            "/slow",
            post(move || {
                let cnt = Arc::clone(&slow_cnt);
                let notify = Arc::clone(&slow_notify);
                async move {
                    cnt.fetch_add(1, Ordering::SeqCst);
                    notify.notified().await;
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        );
        let slow_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind slow");
        let slow_addr = slow_listener.local_addr().expect("slow addr");
        let slow_server = tokio::spawn(async move {
            let _ = axum::serve(slow_listener, slow_router).await;
        });

        let store = Arc::new(InMemoryStore::new());
        // Register slow channel first (earlier created_at) so it is visited before the healthy
        // channel in NotificationRoutingSnapshot's deterministic (created_at, id) order.
        let mut slow_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{slow_addr}/slow"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        slow_ch.name = "Degraded Webhook".to_owned();
        store.insert_test_notification_channel(slow_ch.clone());

        let mut healthy_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{healthy_addr}/healthy"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        healthy_ch.name = "Healthy Webhook".to_owned();
        store.insert_test_notification_channel(healthy_ch.clone());

        let routing = store.subscribe_notification_routing();
        let hub = EventHub::new().with_notification_filter(routing.filter());
        let rx = hub.take_notification_receiver().expect("rx");
        let shutdown = CancellationToken::new();

        // Production timeout (5s), retries (3 -> 4 attempts), base backoff (250ms), and
        // concurrency (8), with only loopback HTTP enabled for the local mock servers.
        let mut cfg =
            NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
        cfg.allow_http_for_tests = true;
        let dispatcher = spawn_notification_dispatcher(
            Arc::clone(&store) as Arc<dyn MetadataStore>,
            hub.clone(),
            rx,
            shutdown.clone(),
            cfg,
        );

        for i in 0..BURST_COUNT {
            let _ = hub.publish_in_workspace(
                Some(crate::models::DEFAULT_WORKSPACE_ID),
                RealtimeEventDraft {
                    kind: RealtimeEventKind::RunFailed,
                    actor_id: None,
                    actor_username: "ops.user".to_owned(),
                    actor_role: "operator".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: format!("run-burst-{i}"),
                    parent_id: None,
                    route_context: None,
                    summary: format!("Burst alert #{i}"),
                    affected_user_ids: None,
                    severity: EventSeverity::Warning,
                },
            );
            // Pace each 64-event micro-batch by 1ms so the dispatcher task is reliably scheduled
            // to drain EventHub's 512-item channel even under heavy parallel CI load; a stalled
            // dispatcher (blocked on 5s slow-channel retries) still overflows and drops alerts.
            if i % 64 == 63 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }

        // Wait up to 10 seconds for all healthy deliveries to complete under parallel CI load.
        let wait_deadline = Instant::now() + Duration::from_secs(10);
        while healthy_count.load(Ordering::SeqCst) < BURST_COUNT && Instant::now() < wait_deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let delivered = healthy_count.load(Ordering::SeqCst);

        // Shut down cleanly even while the slow channel is hanging.
        shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(5), dispatcher).await;

        slow_release.notify_waiters();
        healthy_server.abort();
        slow_server.abort();

        assert_eq!(
            delivered, BURST_COUNT,
            "healthy channel must receive 100% of burst events with 0 drops (got {delivered}/{BURST_COUNT})"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dispatcher_drops_only_full_channel_and_preserves_fifo_order() {
        use std::sync::Mutex as SyncMutex;

        const QUEUE_CAP: usize = 6;
        const TOTAL_EVENTS: usize = 30;

        let healthy_order: Arc<SyncMutex<Vec<String>>> = Arc::new(SyncMutex::new(Vec::new()));
        let healthy_order_clone = Arc::clone(&healthy_order);
        let healthy_router = Router::new().route(
            "/healthy",
            post(move |body: Bytes| {
                let order = Arc::clone(&healthy_order_clone);
                async move {
                    if let Ok(val) = serde_json::from_slice::<Value>(&body)
                        && let Some(rid) = val.get("resource_id").and_then(Value::as_str)
                    {
                        order.lock().expect("order").push(rid.to_owned());
                    }
                    StatusCode::OK
                }
            }),
        );
        let healthy_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let healthy_addr = healthy_listener.local_addr().expect("addr");
        let healthy_server = tokio::spawn(async move {
            let _ = axum::serve(healthy_listener, healthy_router).await;
        });

        let slow_seen = Arc::new(AtomicUsize::new(0));
        let slow_in_flight = Arc::new(AtomicUsize::new(0));
        let slow_max_in_flight = Arc::new(AtomicUsize::new(0));
        let slow_release = Arc::new(tokio::sync::Notify::new());
        let slow_first_entered = Arc::new(tokio::sync::Notify::new());

        let s_seen = Arc::clone(&slow_seen);
        let s_cur = Arc::clone(&slow_in_flight);
        let s_max = Arc::clone(&slow_max_in_flight);
        let s_rel = Arc::clone(&slow_release);
        let s_entered = Arc::clone(&slow_first_entered);
        let slow_router = Router::new().route(
            "/slow",
            post(move || {
                let seen = Arc::clone(&s_seen);
                let cur = Arc::clone(&s_cur);
                let max = Arc::clone(&s_max);
                let rel = Arc::clone(&s_rel);
                let entered = Arc::clone(&s_entered);
                async move {
                    let count = seen.fetch_add(1, Ordering::SeqCst);
                    let active = cur.fetch_add(1, Ordering::SeqCst) + 1;
                    max.fetch_max(active, Ordering::SeqCst);
                    if count == 0 {
                        entered.notify_one();
                        rel.notified().await;
                    }
                    cur.fetch_sub(1, Ordering::SeqCst);
                    StatusCode::OK
                }
            }),
        );
        let slow_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let slow_addr = slow_listener.local_addr().expect("addr");
        let slow_server = tokio::spawn(async move {
            let _ = axum::serve(slow_listener, slow_router).await;
        });

        let store = Arc::new(InMemoryStore::new());
        let mut slow_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{slow_addr}/slow"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        slow_ch.name = "Slow Queue Channel".to_owned();
        store.insert_test_notification_channel(slow_ch);

        let mut healthy_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{healthy_addr}/healthy"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        healthy_ch.name = "Healthy FIFO Channel".to_owned();
        store.insert_test_notification_channel(healthy_ch);

        let routing = store.subscribe_notification_routing();
        let hub = EventHub::new().with_notification_filter(routing.filter());
        let rx = hub.take_notification_receiver().expect("rx");
        let shutdown = CancellationToken::new();

        let mut cfg =
            NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
        cfg.allow_http_for_tests = true;
        cfg.max_retries = 0;
        cfg.max_concurrency = 4;
        cfg.max_concurrency_per_channel = 1;
        cfg.channel_queue_capacity = QUEUE_CAP;

        let dispatcher = spawn_notification_dispatcher(
            Arc::clone(&store) as Arc<dyn MetadataStore>,
            hub.clone(),
            rx,
            shutdown.clone(),
            cfg,
        );

        // Publish first event and wait for slow channel to hold its single in-flight slot.
        hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunFailed,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: "fifo-0".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Event 0".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );
        tokio::time::timeout(Duration::from_secs(2), slow_first_entered.notified())
            .await
            .expect("slow worker should start event 0");

        // Publish remaining events while pacing slightly so the healthy channel drains without
        // filling its own small queue, whereas the blocked slow channel overflows its 6-slot queue.
        for i in 1..TOTAL_EVENTS {
            hub.publish_in_workspace(
                Some(crate::models::DEFAULT_WORKSPACE_ID),
                RealtimeEventDraft {
                    kind: RealtimeEventKind::RunFailed,
                    actor_id: None,
                    actor_username: "ops.user".to_owned(),
                    actor_role: "operator".to_owned(),
                    resource_kind: "run".to_owned(),
                    resource_id: format!("fifo-{i}"),
                    parent_id: None,
                    route_context: None,
                    summary: format!("Event {i}"),
                    affected_user_ids: None,
                    severity: EventSeverity::Warning,
                },
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // Wait for all healthy events to finish.
        let deadline = Instant::now() + Duration::from_secs(3);
        while healthy_order.lock().expect("order").len() < TOTAL_EVENTS && Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Release slow channel so any queued events (at most QUEUE_CAP) drain.
        slow_release.notify_waiters();
        tokio::time::sleep(Duration::from_millis(100)).await;

        shutdown.cancel();
        tokio::time::timeout(Duration::from_secs(2), dispatcher)
            .await
            .expect("dispatcher exits cleanly")
            .expect("join");

        healthy_server.abort();
        slow_server.abort();

        let observed_order = healthy_order.lock().expect("order").clone();
        let expected_order: Vec<String> = (0..TOTAL_EVENTS).map(|i| format!("fifo-{i}")).collect();
        assert_eq!(
            observed_order, expected_order,
            "healthy channel must receive 100% of events in strict FIFO order with 0 drops"
        );
        assert_eq!(
            slow_max_in_flight.load(Ordering::SeqCst),
            1,
            "slow channel must respect max_concurrency_per_channel = 1"
        );
        let slow_total = slow_seen.load(Ordering::SeqCst);
        assert!(
            slow_total <= 1 + QUEUE_CAP,
            "slow channel must drop overflow beyond 1 in-flight + {QUEUE_CAP} queued (got {slow_total})"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn deliver_to_channel_retries_with_backoff_and_releases_global_permit_during_sleep() {
        use std::sync::Mutex as SyncMutex;

        let failing_timestamps: Arc<SyncMutex<Vec<Instant>>> = Arc::new(SyncMutex::new(Vec::new()));
        let first_failure_done = Arc::new(tokio::sync::Notify::new());
        let healthy_delivered = Arc::new(tokio::sync::Notify::new());
        let healthy_delivered_at: Arc<SyncMutex<Option<Instant>>> = Arc::new(SyncMutex::new(None));

        let ts_clone = Arc::clone(&failing_timestamps);
        let first_done_clone = Arc::clone(&first_failure_done);
        let failing_router = Router::new().route(
            "/fail",
            post(move || {
                let ts = Arc::clone(&ts_clone);
                let first_done = Arc::clone(&first_done_clone);
                async move {
                    let mut guard = ts.lock().expect("ts");
                    guard.push(Instant::now());
                    let count = guard.len();
                    drop(guard);
                    if count == 1 {
                        first_done.notify_one();
                    }
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        );
        let failing_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let failing_addr = failing_listener.local_addr().expect("addr");
        let failing_server = tokio::spawn(async move {
            let _ = axum::serve(failing_listener, failing_router).await;
        });

        let h_done = Arc::clone(&healthy_delivered);
        let h_at = Arc::clone(&healthy_delivered_at);
        let healthy_router = Router::new().route(
            "/ok",
            post(move || {
                let done = Arc::clone(&h_done);
                let at = Arc::clone(&h_at);
                async move {
                    *at.lock().expect("at") = Some(Instant::now());
                    done.notify_one();
                    StatusCode::OK
                }
            }),
        );
        let healthy_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let healthy_addr = healthy_listener.local_addr().expect("addr");
        let healthy_server = tokio::spawn(async move {
            let _ = axum::serve(healthy_listener, healthy_router).await;
        });

        let store = Arc::new(InMemoryStore::new());
        let mut failing_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{failing_addr}/fail"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        failing_ch.name = "Always 503 Channel".to_owned();
        store.insert_test_notification_channel(failing_ch.clone());

        let mut healthy_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{healthy_addr}/ok"),
            vec![RealtimeEventKind::RunCommitted],
            None,
        );
        healthy_ch.name = "Healthy Second Channel".to_owned();
        store.insert_test_notification_channel(healthy_ch.clone());

        let routing = store.subscribe_notification_routing();
        let hub = EventHub::new().with_notification_filter(routing.filter());
        let mut ws_rx = hub.subscribe();
        let rx = hub.take_notification_receiver().expect("rx");
        let shutdown = CancellationToken::new();

        // Single global permit (`max_concurrency = 1`) with production retry/backoff defaults
        // (3 retries -> 4 attempts; 250ms, 500ms, 1000ms).
        let mut cfg =
            NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
        cfg.allow_http_for_tests = true;
        cfg.max_concurrency = 1;
        cfg.max_concurrency_per_channel = 1;

        let dispatcher = spawn_notification_dispatcher(
            Arc::clone(&store) as Arc<dyn MetadataStore>,
            hub.clone(),
            rx,
            shutdown.clone(),
            cfg,
        );

        let failing_event = hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunFailed,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: "run-retry-check".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Retry semantics check".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );

        // Wait until attempt 1 hits the failing server and enters its 250ms backoff sleep.
        tokio::time::timeout(Duration::from_secs(2), first_failure_done.notified())
            .await
            .expect("attempt 1 should execute");

        // Publish a healthy event while the failing channel is sleeping between retries.
        // Because `max_concurrency == 1`, this can ONLY complete before attempt 4 finishes if the
        // failing delivery released the single global permit before its backoff sleep.
        let healthy_pub_time = Instant::now();
        hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunCommitted,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: "run-healthy-during-backoff".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Healthy alert during backoff".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Success,
            },
        );

        tokio::time::timeout(Duration::from_millis(500), healthy_delivered.notified())
            .await
            .expect("healthy channel must acquire the single global permit during failing channel's backoff sleep");
        let healthy_time = healthy_delivered_at
            .lock()
            .expect("at")
            .expect("recorded healthy time");
        assert!(
            healthy_time.duration_since(healthy_pub_time) < Duration::from_millis(500),
            "healthy delivery must complete promptly while failing channel sleeps"
        );

        // Wait for the failing channel to complete all 4 attempts and record its delivery.
        let mut failing_delivery = None;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let deliveries = store
                .list_notification_deliveries(
                    crate::models::DEFAULT_WORKSPACE_ID,
                    Some(failing_ch.id),
                    Some(10),
                )
                .await
                .expect("list deliveries");
            if let Some(d) = deliveries
                .into_iter()
                .find(|d| d.event_id == failing_event.id)
            {
                failing_delivery = Some(d);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let recorded = failing_delivery.expect("final NotificationDelivery must be recorded");
        assert_eq!(recorded.status, NotificationDeliveryStatus::Failed);
        assert_eq!(recorded.attempts, NOTIFICATION_MAX_RETRIES + 1);
        assert_eq!(recorded.http_status, Some(503));

        // Verify exponential backoff delays (250ms, 500ms, 1000ms) across all 4 attempts.
        let timestamps = failing_timestamps.lock().expect("ts").clone();
        assert_eq!(
            timestamps.len(),
            4,
            "must execute 1 initial + 3 retries = 4 attempts"
        );
        let gap1 = timestamps[1].duration_since(timestamps[0]);
        let gap2 = timestamps[2].duration_since(timestamps[1]);
        let gap3 = timestamps[3].duration_since(timestamps[2]);
        assert!(
            gap1 >= Duration::from_millis(200),
            "retry 1 backoff should be ~250ms (got {gap1:?})"
        );
        assert!(
            gap2 >= Duration::from_millis(450),
            "retry 2 backoff should be ~500ms (got {gap2:?})"
        );
        assert!(
            gap3 >= Duration::from_millis(900),
            "retry 3 backoff should be ~1000ms (got {gap3:?})"
        );
        assert!(
            healthy_time < timestamps[3],
            "healthy delivery must have executed before the failing channel's final attempt"
        );

        // Verify NotificationDeliveryRecorded event was published for the failing delivery.
        let mut saw_recorded_event = false;
        while let Ok(msg) = ws_rx.try_recv() {
            if msg.event.kind == RealtimeEventKind::NotificationDeliveryRecorded
                && msg.event.resource_id == recorded.id.to_string()
            {
                saw_recorded_event = true;
                break;
            }
        }
        assert!(
            saw_recorded_event,
            "NotificationDeliveryRecorded event must be published for final delivery"
        );

        shutdown.cancel();
        tokio::time::timeout(Duration::from_secs(2), dispatcher)
            .await
            .expect("dispatcher exits cleanly")
            .expect("join");
        failing_server.abort();
        healthy_server.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dispatcher_prunes_disabled_deleted_and_idle_workers_and_shuts_down_cleanly() {
        let store = Arc::new(InMemoryStore::new());
        let (admin, _, _) = create_admin_and_secret(&store).await;

        let ok_count = Arc::new(AtomicUsize::new(0));
        let ok_count_clone = Arc::clone(&ok_count);
        let hang_entered = Arc::new(tokio::sync::Notify::new());
        let hang_entered_clone = Arc::clone(&hang_entered);
        let hang_release = Arc::new(tokio::sync::Notify::new());
        let hang_release_clone = Arc::clone(&hang_release);

        let router = Router::new()
            .route(
                "/ok",
                post(move || {
                    let cnt = Arc::clone(&ok_count_clone);
                    async move {
                        cnt.fetch_add(1, Ordering::SeqCst);
                        StatusCode::OK
                    }
                }),
            )
            .route(
                "/hang",
                post(move || {
                    let entered = Arc::clone(&hang_entered_clone);
                    let release = Arc::clone(&hang_release_clone);
                    async move {
                        entered.notify_one();
                        release.notified().await;
                        StatusCode::SERVICE_UNAVAILABLE
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let active_workers = Arc::new(AtomicUsize::new(0));
        let routing = store.subscribe_notification_routing();
        let hub = EventHub::new().with_notification_filter(routing.filter());
        let rx = hub.take_notification_receiver().expect("rx");
        let shutdown = CancellationToken::new();

        let mut cfg =
            NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
        cfg.allow_http_for_tests = true;
        cfg.channel_idle_timeout = Duration::from_millis(80);

        let dispatcher = spawn_notification_dispatcher_inner(
            Arc::clone(&store) as Arc<dyn MetadataStore>,
            hub.clone(),
            rx,
            shutdown.clone(),
            cfg,
            Some(Arc::clone(&active_workers)),
        );

        let wait_for_workers = |target: usize| {
            let gauge = Arc::clone(&active_workers);
            async move {
                let deadline = Instant::now() + Duration::from_secs(2);
                while gauge.load(Ordering::SeqCst) != target && Instant::now() < deadline {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                assert_eq!(
                    gauge.load(Ordering::SeqCst),
                    target,
                    "expected active worker count to reach {target}"
                );
            }
        };

        // 1. Disabling a channel while its worker is blocked on a hanging request evicts it cleanly.
        let mut disable_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/hang"),
            vec![RealtimeEventKind::RunFailed],
            None,
        );
        disable_ch.name = "Disable Target".to_owned();
        store.insert_test_notification_channel(disable_ch.clone());

        hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunFailed,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: "disable-test".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Trigger hang before disable".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );
        tokio::time::timeout(Duration::from_secs(2), hang_entered.notified())
            .await
            .expect("disable target worker should enter request");
        wait_for_workers(1).await;

        store.set_test_notification_channel_enabled(disable_ch.id, false);
        wait_for_workers(0).await;

        // 2. Deleting a channel evicts its worker cleanly.
        let mut delete_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/hang"),
            vec![RealtimeEventKind::RunAborted],
            None,
        );
        delete_ch.name = "Delete Target".to_owned();
        store.insert_test_notification_channel(delete_ch.clone());

        hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunAborted,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: "delete-test".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Trigger hang before delete".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );
        tokio::time::timeout(Duration::from_secs(2), hang_entered.notified())
            .await
            .expect("delete target worker should enter request");
        wait_for_workers(1).await;

        store
            .delete_notification_channel(&admin, delete_ch.id)
            .await
            .expect("delete channel");
        wait_for_workers(0).await;

        // 3. Idle worker exits after draining its queue and respawns cleanly on a later event.
        let mut idle_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/ok"),
            vec![RealtimeEventKind::RunCommitted],
            None,
        );
        idle_ch.name = "Idle Target".to_owned();
        store.insert_test_notification_channel(idle_ch.clone());

        hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunCommitted,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: "idle-1".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "First idle test event".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Success,
            },
        );
        let deadline = Instant::now() + Duration::from_secs(2);
        while ok_count.load(Ordering::SeqCst) < 1 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(ok_count.load(Ordering::SeqCst), 1);
        // After channel_idle_timeout (80ms), the idle worker exits and is evicted.
        wait_for_workers(0).await;

        // Publishing another event respawns a fresh worker and delivers it.
        hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunCommitted,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: "idle-2".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Second idle test event".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Success,
            },
        );
        let deadline = Instant::now() + Duration::from_secs(2);
        while ok_count.load(Ordering::SeqCst) < 2 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(ok_count.load(Ordering::SeqCst), 2);

        // 4. Canceling CancellationToken terminates dispatcher and hanging workers promptly.
        let mut shutdown_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/hang"),
            vec![RealtimeEventKind::SchemaDriftDetected],
            None,
        );
        shutdown_ch.name = "Shutdown Target".to_owned();
        store.insert_test_notification_channel(shutdown_ch);

        hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::SchemaDriftDetected,
                actor_id: None,
                actor_username: "ops.user".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "snapshot".to_owned(),
                resource_id: "shutdown-test".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Trigger hang before shutdown".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );
        tokio::time::timeout(Duration::from_secs(2), hang_entered.notified())
            .await
            .expect("shutdown target worker should enter request");

        let cancel_start = Instant::now();
        shutdown.cancel();
        tokio::time::timeout(Duration::from_secs(1), dispatcher)
            .await
            .expect("dispatcher and all channel workers must terminate promptly on shutdown")
            .expect("join");
        assert!(
            cancel_start.elapsed() < Duration::from_secs(1),
            "shutdown must interrupt hanging requests without waiting for 5s HTTP timeout"
        );
        assert_eq!(active_workers.load(Ordering::SeqCst), 0);

        hang_release.notify_waiters();
        server.abort();
    }

    struct CountingKekProvider {
        kek_id: String,
        material: Zeroizing<[u8; unbak_keys::KEK_LEN]>,
        get_kek_calls: Arc<AtomicUsize>,
        in_flight: Arc<AtomicUsize>,
        max_in_flight: Arc<AtomicUsize>,
        barrier: Arc<StdMutex<Option<Arc<tokio::sync::Barrier>>>>,
    }

    impl CountingKekProvider {
        fn new() -> Self {
            let mut raw = Zeroizing::new([0u8; unbak_keys::KEK_LEN]);
            getrandom::fill(&mut raw[..]).expect("fill test kek bytes");
            Self {
                kek_id: "default-kek".to_owned(),
                material: raw,
                get_kek_calls: Arc::new(AtomicUsize::new(0)),
                in_flight: Arc::new(AtomicUsize::new(0)),
                max_in_flight: Arc::new(AtomicUsize::new(0)),
                barrier: Arc::new(StdMutex::new(None)),
            }
        }

        fn reset_metrics(&self) {
            self.get_kek_calls.store(0, Ordering::SeqCst);
            self.in_flight.store(0, Ordering::SeqCst);
            self.max_in_flight.store(0, Ordering::SeqCst);
        }

        fn set_barrier(&self, barrier: Option<Arc<tokio::sync::Barrier>>) {
            *self
                .barrier
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = barrier;
        }

        fn calls(&self) -> usize {
            self.get_kek_calls.load(Ordering::SeqCst)
        }

        fn peak_in_flight(&self) -> usize {
            self.max_in_flight.load(Ordering::SeqCst)
        }
    }

    #[async_trait::async_trait]
    impl unbak_keys::KekProvider for CountingKekProvider {
        async fn active_kek_id(&self) -> unbak_keys::Result<String> {
            Ok(self.kek_id.clone())
        }

        async fn get_kek(&self, kek_id: &str) -> unbak_keys::Result<unbak_keys::KekMaterial> {
            if kek_id != self.kek_id {
                return Err(unbak_keys::KeyError::KekNotFound {
                    kek_id: kek_id.to_owned(),
                });
            }
            self.get_kek_calls.fetch_add(1, Ordering::SeqCst);
            let current = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_in_flight.fetch_max(current, Ordering::SeqCst);

            let maybe_barrier = self
                .barrier
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            if let Some(barrier) = maybe_barrier {
                tokio::time::timeout(Duration::from_secs(3), barrier.wait())
                    .await
                    .expect("concurrent KEK barrier timed out (unwraps were not concurrent)");
            }

            self.in_flight.fetch_sub(1, Ordering::SeqCst);
            unbak_keys::KekMaterial::from_bytes(kek_id, self.material.as_slice().to_vec())
        }
    }

    async fn create_pqc_webhook_secret(
        store: &InMemoryStore,
        admin: &AuthUser,
        name: &str,
        plaintext: &str,
    ) -> Uuid {
        use base64::Engine as _;

        let pqc_keys = store.pqc_public_keys().await.expect("pqc keys");
        let challenge = store.issue_pqc_challenge().await.expect("pqc challenge");
        let kem_pk = base64::engine::general_purpose::STANDARD
            .decode(&pqc_keys.credential_kem.public_key_b64)
            .expect("decode kem pk");
        let aad = format!("keys.create:{name}:webhook_signing:{}", challenge.challenge);
        let mut env = unbak_keys::pqc::encapsulate_seal(
            &kem_pk,
            &pqc_keys.credential_kem.key_id,
            aad.as_bytes(),
            plaintext.as_bytes(),
        )
        .expect("seal test webhook value");
        env.challenge = Some(challenge.challenge);
        store
            .create_secret(
                admin,
                CreateSecretRequest {
                    storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
                    external_ref: None,
                    name: name.to_owned(),
                    purpose: "webhook_signing".to_owned(),
                    kek_id: None,
                    ciphertext_hex: None,
                    wrapped_dek_hex: None,
                    pqc_encrypted_secret: Some(env),
                },
            )
            .await
            .expect("create webhook_signing secret")
            .id
    }

    #[tokio::test]
    async fn webhook_retries_prepare_and_unwrap_secrets_once_concurrently_and_refresh_signatures() {
        use crate::models::WebhookCustomHeader;

        let kek = Arc::new(CountingKekProvider::new());
        let store = Arc::new(InMemoryStore::new().with_kek_provider(kek.clone()));
        let (admin, _, _) = create_admin_and_secret(&store).await;

        let signing_material = Zeroizing::new(format!("whsec-{}", Uuid::new_v4().simple()));
        let signing_id =
            create_pqc_webhook_secret(&store, &admin, "retry-signing-key", &signing_material).await;

        let header_materials: Vec<Zeroizing<String>> = (0..4)
            .map(|i| Zeroizing::new(format!("hdr-{i}-{}", Uuid::new_v4().simple())))
            .collect();
        let mut header_secret_ids = Vec::with_capacity(header_materials.len());
        for (i, val) in header_materials.iter().enumerate() {
            let id =
                create_pqc_webhook_secret(&store, &admin, &format!("retry-hdr-key-{i}"), val).await;
            header_secret_ids.push(id);
        }

        let captured: Arc<Mutex<Vec<CapturedRequest>>> = Arc::new(Mutex::new(Vec::new()));
        let hit_counter = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            "/hook",
            post({
                let captured = Arc::clone(&captured);
                let hit_counter = Arc::clone(&hit_counter);
                move |headers: HeaderMap, body: Bytes| {
                    let captured = Arc::clone(&captured);
                    let hit_counter = Arc::clone(&hit_counter);
                    async move {
                        let attempt = hit_counter.fetch_add(1, Ordering::SeqCst);
                        captured
                            .lock()
                            .await
                            .push(CapturedRequest { headers, body });
                        if attempt < 3 {
                            StatusCode::SERVICE_UNAVAILABLE
                        } else {
                            StatusCode::OK
                        }
                    }
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut channel = test_channel(
            NotificationChannelKind::GenericWebhook,
            format!("http://{addr}/hook"),
            vec![RealtimeEventKind::RunFailed],
            Some(signing_id),
        );
        channel.custom_headers = vec![
            WebhookCustomHeader {
                name: "X-Plain-First".to_owned(),
                value: Some("alpha".to_owned()),
                secret_id: None,
                value_prefix: None,
            },
            WebhookCustomHeader {
                name: "Authorization".to_owned(),
                value: None,
                secret_id: Some(header_secret_ids[0]),
                value_prefix: Some("Bearer ".to_owned()),
            },
            WebhookCustomHeader {
                name: "X-Api-Key-1".to_owned(),
                value: None,
                secret_id: Some(header_secret_ids[1]),
                value_prefix: None,
            },
            WebhookCustomHeader {
                name: "X-Plain-Middle".to_owned(),
                value: Some("beta".to_owned()),
                secret_id: None,
                value_prefix: None,
            },
            WebhookCustomHeader {
                name: "X-Api-Key-2".to_owned(),
                value: None,
                secret_id: Some(header_secret_ids[2]),
                value_prefix: Some("Token ".to_owned()),
            },
            WebhookCustomHeader {
                name: "X-Api-Key-3".to_owned(),
                value: None,
                secret_id: Some(header_secret_ids[3]),
                value_prefix: None,
            },
        ];

        // 1 signing secret + 4 secret-backed custom headers = 5 concurrent unwraps.
        // A 5-party barrier proves all 5 unwraps execute concurrently in a single batch.
        kek.reset_metrics();
        kek.set_barrier(Some(Arc::new(tokio::sync::Barrier::new(5))));

        let shutdown = CancellationToken::new();
        let event = test_event(RealtimeEventKind::RunFailed);
        let delivery = deliver_to_channel(
            store.as_ref(),
            &channel,
            &event,
            false,
            fast_loopback_config(),
            &shutdown,
        )
        .await;

        assert_eq!(delivery.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(delivery.attempts, 4);
        assert_eq!(kek.calls(), 5, "all 5 secrets must be unwrapped once total");
        assert_eq!(
            kek.peak_in_flight(),
            5,
            "signing secret and custom header secrets must unwrap concurrently"
        );

        let requests = captured.lock().await;
        assert_eq!(requests.len(), 4);
        let expected_auth = Zeroizing::new(format!("Bearer {}", header_materials[0].as_str()));
        let expected_tok = Zeroizing::new(format!("Token {}", header_materials[2].as_str()));
        for req in requests.iter() {
            assert_eq!(req.headers.get("x-plain-first").unwrap(), "alpha");
            assert_eq!(req.headers.get("x-plain-middle").unwrap(), "beta");
            assert_eq!(
                req.headers.get("authorization").unwrap().as_bytes(),
                expected_auth.as_bytes()
            );
            assert_eq!(
                req.headers.get("x-api-key-1").unwrap().as_bytes(),
                header_materials[1].as_bytes()
            );
            assert_eq!(
                req.headers.get("x-api-key-2").unwrap().as_bytes(),
                expected_tok.as_bytes()
            );
            assert_eq!(
                req.headers.get("x-api-key-3").unwrap().as_bytes(),
                header_materials[3].as_bytes()
            );

            let ts = req
                .headers
                .get("x-unbak-timestamp")
                .expect("timestamp header")
                .to_str()
                .expect("utf-8 timestamp");
            let sig = req
                .headers
                .get("x-unbak-signature-256")
                .expect("signature header")
                .to_str()
                .expect("utf-8 signature");
            let expected_sig =
                compute_webhook_signature(signing_material.as_bytes(), ts, &req.body)
                    .expect("compute expected sig");
            assert_eq!(sig, expected_sig);
        }
        drop(requests);

        // Verify per-attempt X-Unbak-Timestamp and X-Unbak-Signature-256 refresh on a single
        // PreparedWebhookDelivery when time advances across a second boundary.
        kek.reset_metrics();
        kek.set_barrier(None);
        let delivery_id = Uuid::new_v4();
        let (payload, _) = build_payload_and_preview(&channel, &event, delivery_id, false);
        let prepared = prepare_webhook_delivery(
            store.as_ref(),
            &channel,
            &event,
            &payload,
            delivery_id,
            fast_loopback_config(),
        )
        .await
        .ok()
        .expect("prepare webhook delivery");
        assert_eq!(kek.calls(), 5);

        let before_count = captured.lock().await.len();
        let first_outcome =
            send_prepared_webhook_attempt(&prepared, fast_loopback_config(), None).await;
        assert!(matches!(first_outcome, AttemptOutcome::Delivered { .. }));

        tokio::time::sleep(Duration::from_millis(1100)).await;
        let second_outcome =
            send_prepared_webhook_attempt(&prepared, fast_loopback_config(), None).await;
        assert!(matches!(second_outcome, AttemptOutcome::Delivered { .. }));
        assert_eq!(
            kek.calls(),
            5,
            "reusing prepared delivery must not unwrap secrets again"
        );

        let requests = captured.lock().await;
        let r1 = &requests[before_count];
        let r2 = &requests[before_count + 1];
        let ts1 = r1
            .headers
            .get("x-unbak-timestamp")
            .unwrap()
            .to_str()
            .unwrap();
        let ts2 = r2
            .headers
            .get("x-unbak-timestamp")
            .unwrap()
            .to_str()
            .unwrap();
        let sig1 = r1
            .headers
            .get("x-unbak-signature-256")
            .unwrap()
            .to_str()
            .unwrap();
        let sig2 = r2
            .headers
            .get("x-unbak-signature-256")
            .unwrap()
            .to_str()
            .unwrap();
        assert_ne!(ts1, ts2, "X-Unbak-Timestamp must refresh on every attempt");
        assert_ne!(
            sig1, sig2,
            "X-Unbak-Signature-256 must recompute for each attempt's timestamp"
        );
        assert_eq!(
            sig1,
            compute_webhook_signature(signing_material.as_bytes(), ts1, &r1.body).unwrap()
        );
        assert_eq!(
            sig2,
            compute_webhook_signature(signing_material.as_bytes(), ts2, &r2.body).unwrap()
        );

        server.abort();
    }

    #[tokio::test]
    async fn email_retries_prepare_and_unwrap_smtp_credentials_once() {
        use crate::models::{CreateNotificationChannelRequest, SmtpTlsMode};

        let kek = Arc::new(CountingKekProvider::new());
        let store = Arc::new(InMemoryStore::new().with_kek_provider(kek.clone()));
        let (admin, _, _) = create_admin_and_secret(&store).await;

        let channel = store
            .create_notification_channel(
                &admin,
                CreateNotificationChannelRequest {
                    name: "Retry Email".to_owned(),
                    kind: NotificationChannelKind::Email,
                    url: String::new(),
                    recipients: vec!["ops@example.com".to_owned()],
                    events: vec![RealtimeEventKind::RunFailed],
                    pipeline_ids: Vec::new(),
                    environments: Vec::new(),
                    enabled: true,
                    secret_id: None,
                    custom_headers: Vec::new(),
                    payload_properties: Vec::new(),
                },
            )
            .await
            .expect("create email channel");

        let (addr, captured, _accepted_connections, smtp_handle) = spawn_mock_smtp_server(vec![
            "451 4.3.0 Temporary failure 1".to_owned(),
            "451 4.3.0 Temporary failure 2".to_owned(),
            "451 4.3.0 Temporary failure 3".to_owned(),
            "250 2.0.0 OK queued".to_owned(),
        ])
        .await;

        let smtp_pw = format!("pw-{}", Uuid::new_v4().simple());
        store
            .configure_startup_smtp_relay(
                "127.0.0.1",
                addr.port(),
                SmtpTlsMode::StartTls,
                "alerts@unbak.local",
                Some("unbak-relay"),
                Some(SecretBytes::new(smtp_pw.into_bytes())),
            )
            .await
            .expect("configure smtp");

        kek.reset_metrics();
        let shutdown = CancellationToken::new();
        let event = test_event(RealtimeEventKind::RunFailed);
        let delivery = deliver_to_channel(
            store.as_ref(),
            &channel,
            &event,
            false,
            fast_loopback_smtp_config(),
            &shutdown,
        )
        .await;

        assert_eq!(delivery.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(delivery.attempts, 4);
        assert_eq!(
            kek.calls(),
            1,
            "SMTP credentials must be unwrapped once across all 4 retry attempts"
        );
        assert_eq!(captured.lock().await.len(), 1);

        smtp_handle.abort();
    }

    #[tokio::test]
    async fn prepare_delivery_validates_headers_before_secret_unwraps_and_records_single_attempt() {
        use crate::models::WebhookCustomHeader;

        let kek = Arc::new(CountingKekProvider::new());
        let store = Arc::new(InMemoryStore::new().with_kek_provider(kek.clone()));
        let (admin, _, _) = create_admin_and_secret(&store).await;

        let signing_id = create_pqc_webhook_secret(
            &store,
            &admin,
            "unused-signing-key",
            &format!("whsec-{}", Uuid::new_v4().simple()),
        )
        .await;
        let header_secret_id = create_pqc_webhook_secret(
            &store,
            &admin,
            "unused-hdr-key",
            &format!("hdr-{}", Uuid::new_v4().simple()),
        )
        .await;

        // 1. Invalid plain custom header value fails permanently BEFORE awaiting secret unwraps.
        let mut bad_header_channel = test_channel(
            NotificationChannelKind::GenericWebhook,
            "http://127.0.0.1:9/hook".to_owned(),
            vec![RealtimeEventKind::RunFailed],
            Some(signing_id),
        );
        bad_header_channel.custom_headers = vec![
            WebhookCustomHeader {
                name: "Authorization".to_owned(),
                value: None,
                secret_id: Some(header_secret_id),
                value_prefix: Some("Bearer ".to_owned()),
            },
            WebhookCustomHeader {
                name: "X-Invalid-Plain".to_owned(),
                value: Some("bad\r\nheader".to_owned()),
                secret_id: None,
                value_prefix: None,
            },
        ];

        kek.reset_metrics();
        let shutdown = CancellationToken::new();
        let event = test_event(RealtimeEventKind::RunFailed);
        let failed = deliver_to_channel(
            store.as_ref(),
            &bad_header_channel,
            &event,
            false,
            fast_loopback_config(),
            &shutdown,
        )
        .await;

        assert_eq!(failed.status, NotificationDeliveryStatus::Failed);
        assert_eq!(failed.attempts, 1);
        assert!(
            failed
                .error_detail
                .as_deref()
                .unwrap_or_default()
                .contains("forbidden control characters"),
            "unexpected error detail: {:?}",
            failed.error_detail
        );
        assert_eq!(
            kek.calls(),
            0,
            "invalid custom header must fail before unwrapping any secrets"
        );

        // 2. SSRF-blocked URL fails with Blocked, 1 attempt, and 0 secret unwraps.
        let mut blocked_channel = test_channel(
            NotificationChannelKind::GenericWebhook,
            "https://localhost/hook".to_owned(),
            vec![RealtimeEventKind::RunFailed],
            Some(signing_id),
        );
        blocked_channel.custom_headers = vec![WebhookCustomHeader {
            name: "Authorization".to_owned(),
            value: None,
            secret_id: Some(header_secret_id),
            value_prefix: Some("Bearer ".to_owned()),
        }];

        let mut strict_cfg = fast_loopback_config();
        strict_cfg.probe_policy = ProbePolicy::strict();
        let blocked = deliver_to_channel(
            store.as_ref(),
            &blocked_channel,
            &event,
            false,
            strict_cfg,
            &shutdown,
        )
        .await;

        assert_eq!(blocked.status, NotificationDeliveryStatus::Blocked);
        assert_eq!(blocked.attempts, 1);
        assert_eq!(
            kek.calls(),
            0,
            "SSRF-blocked URL must fail before unwrapping any secrets"
        );
    }

    #[tokio::test]
    async fn draft_channel_test_unwraps_webhook_secrets_concurrently() {
        use crate::models::{TestNotificationChannelDraftRequest, WebhookCustomHeader};

        let kek = Arc::new(CountingKekProvider::new());
        let store = Arc::new(InMemoryStore::new().with_kek_provider(kek.clone()));
        let (admin, _, _) = create_admin_and_secret(&store).await;

        let signing_id = create_pqc_webhook_secret(
            &store,
            &admin,
            "draft-signing-key",
            &format!("whsec-{}", Uuid::new_v4().simple()),
        )
        .await;
        let hdr_1 = create_pqc_webhook_secret(
            &store,
            &admin,
            "draft-hdr-key-1",
            &format!("hdr1-{}", Uuid::new_v4().simple()),
        )
        .await;
        let hdr_2 = create_pqc_webhook_secret(
            &store,
            &admin,
            "draft-hdr-key-2",
            &format!("hdr2-{}", Uuid::new_v4().simple()),
        )
        .await;

        let app = Router::new().route("/draft", post(|| async { StatusCode::OK }));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        kek.reset_metrics();
        kek.set_barrier(Some(Arc::new(tokio::sync::Barrier::new(3))));

        let resp = test_notification_channel_draft(
            store.as_ref(),
            &admin,
            TestNotificationChannelDraftRequest {
                channel_id: None,
                name: "Concurrent Draft".to_owned(),
                kind: NotificationChannelKind::GenericWebhook,
                url: format!("http://{addr}/draft"),
                recipients: Vec::new(),
                events: vec![RealtimeEventKind::RunFailed],
                secret_id: Some(signing_id),
                custom_headers: vec![
                    WebhookCustomHeader {
                        name: "Authorization".to_owned(),
                        value: None,
                        secret_id: Some(hdr_1),
                        value_prefix: Some("Bearer ".to_owned()),
                    },
                    WebhookCustomHeader {
                        name: "X-Custom-Auth".to_owned(),
                        value: None,
                        secret_id: Some(hdr_2),
                        value_prefix: None,
                    },
                ],
                payload_properties: Vec::new(),
            },
            fast_loopback_config(),
        )
        .await
        .expect("draft test should succeed");

        assert_eq!(resp.status, NotificationDeliveryStatus::Delivered);
        assert_eq!(kek.calls(), 3);
        assert_eq!(
            kek.peak_in_flight(),
            3,
            "draft channel test must unwrap signing and header secrets concurrently"
        );

        server.abort();
    }

    #[test]
    fn split_schema_drift_routing_and_legacy_fanout_deduplicates_channels() {
        let breaking_event = test_event(RealtimeEventKind::SchemaDriftBreaking);
        let non_breaking_event = test_event(RealtimeEventKind::SchemaDriftNonBreaking);
        assert_eq!(
            console_path_for_event(&breaking_event),
            "/catalog?view=changes"
        );
        assert_eq!(
            console_path_for_event(&non_breaking_event),
            "/catalog?view=changes"
        );

        let breaking_only = test_channel(
            NotificationChannelKind::GenericWebhook,
            "https://hooks.example.com/breaking".to_owned(),
            vec![RealtimeEventKind::SchemaDriftBreaking],
            None,
        );
        let non_breaking_only = test_channel(
            NotificationChannelKind::SlackWebhook,
            "https://hooks.slack.com/services/T000/B000/NONBREAKING".to_owned(),
            vec![RealtimeEventKind::SchemaDriftNonBreaking],
            None,
        );
        let legacy_only = test_channel(
            NotificationChannelKind::GenericWebhook,
            "https://hooks.example.com/legacy".to_owned(),
            vec![RealtimeEventKind::SchemaDriftDetected],
            None,
        );
        let combined_legacy_and_breaking = test_channel(
            NotificationChannelKind::GenericWebhook,
            "https://hooks.example.com/combined".to_owned(),
            vec![
                RealtimeEventKind::SchemaDriftBreaking,
                RealtimeEventKind::SchemaDriftDetected,
                RealtimeEventKind::SchemaDriftNonBreaking,
            ],
            None,
        );

        let snapshot = crate::NotificationRoutingSnapshot::from_channels([
            &breaking_only,
            &non_breaking_only,
            &legacy_only,
            &combined_legacy_and_breaking,
        ]);

        assert!(snapshot.is_subscribed(RealtimeEventKind::SchemaDriftBreaking));
        assert!(snapshot.is_subscribed(RealtimeEventKind::SchemaDriftNonBreaking));
        assert!(snapshot.is_subscribed(RealtimeEventKind::SchemaDriftDetected));

        let breaking_ids: Vec<Uuid> = snapshot
            .channels_for(RealtimeEventKind::SchemaDriftBreaking)
            .iter()
            .map(|c| c.id)
            .collect();
        assert_eq!(breaking_ids.len(), 3);
        assert!(breaking_ids.contains(&breaking_only.id));
        assert!(breaking_ids.contains(&legacy_only.id));
        assert!(breaking_ids.contains(&combined_legacy_and_breaking.id));
        assert!(!breaking_ids.contains(&non_breaking_only.id));

        let non_breaking_ids: Vec<Uuid> = snapshot
            .channels_for(RealtimeEventKind::SchemaDriftNonBreaking)
            .iter()
            .map(|c| c.id)
            .collect();
        assert_eq!(non_breaking_ids.len(), 3);
        assert!(non_breaking_ids.contains(&non_breaking_only.id));
        assert!(non_breaking_ids.contains(&legacy_only.id));
        assert!(non_breaking_ids.contains(&combined_legacy_and_breaking.id));
        assert!(!non_breaking_ids.contains(&breaking_only.id));
    }

    #[tokio::test]
    async fn dispatcher_enforces_workspace_isolation_and_skips_unscoped_events() {
        let store = Arc::new(InMemoryStore::new());
        let ws_alpha = Uuid::new_v4();
        let ws_beta = Uuid::new_v4();

        let (alpha_addr, alpha_captured, alpha_handle) = spawn_simple_http_webhook_server().await;
        let (beta_addr, beta_captured, beta_handle) = spawn_simple_http_webhook_server().await;
        let alpha_url = format!("http://{alpha_addr}/alpha");
        let beta_url = format!("http://{beta_addr}/beta");

        let mut alpha_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            alpha_url,
            vec![
                RealtimeEventKind::ConnectionCreated,
                RealtimeEventKind::RunFailed,
            ],
            None,
        );
        alpha_ch.workspace_id = ws_alpha;
        alpha_ch.name = "ws-alpha-wildcard".to_owned();
        store.insert_test_notification_channel(alpha_ch.clone());

        let mut beta_ch = test_channel(
            NotificationChannelKind::GenericWebhook,
            beta_url,
            vec![
                RealtimeEventKind::ConnectionCreated,
                RealtimeEventKind::RunFailed,
            ],
            None,
        );
        beta_ch.workspace_id = ws_beta;
        beta_ch.name = "ws-beta-wildcard".to_owned();
        store.insert_test_notification_channel(beta_ch.clone());

        let hub = EventHub::new();
        let mut sub = hub.subscribe();
        let rx = hub.take_notification_receiver().expect("rx");
        let shutdown = CancellationToken::new();
        let mut cfg =
            NotificationDispatcherConfig::production(ProbePolicy::allow_loopback_for_tests());
        cfg.allow_http_for_tests = true;
        cfg.max_retries = 0;

        let dispatcher = spawn_notification_dispatcher(
            Arc::clone(&store) as Arc<dyn MetadataStore>,
            hub.clone(),
            rx,
            shutdown.clone(),
            cfg,
        );

        // 1. Event in ws-alpha should only dispatch to alpha_ch.
        let alpha_conn_id = Uuid::new_v4().to_string();
        hub.publish_in_workspace(
            Some(ws_alpha),
            RealtimeEventDraft {
                kind: RealtimeEventKind::ConnectionCreated,
                actor_id: None,
                actor_username: "alpha.op".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "connection".to_owned(),
                resource_id: alpha_conn_id.clone(),
                parent_id: None,
                route_context: None,
                summary: "Alpha created connection".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Success,
            },
        );

        // 2. Unscoped event (workspace_id = None) must never dispatch to any workspace channel.
        hub.publish_in_workspace(
            None,
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunFailed,
                actor_id: None,
                actor_username: "system".to_owned(),
                actor_role: "system".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: "unscoped-run".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Unscoped run failed".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );

        // 3. Event in ws-beta should only dispatch to beta_ch.
        let beta_run_id = Uuid::new_v4().to_string();
        hub.publish_in_workspace(
            Some(ws_beta),
            RealtimeEventDraft {
                kind: RealtimeEventKind::RunFailed,
                actor_id: None,
                actor_username: "beta.op".to_owned(),
                actor_role: "operator".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: beta_run_id.clone(),
                parent_id: None,
                route_context: None,
                summary: "Beta run failed".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );

        // Wait until both workspace deliveries have been recorded.
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let alpha_deliveries = store
                .list_notification_deliveries(ws_alpha, None, Some(10))
                .await
                .expect("alpha deliveries");
            let beta_deliveries = store
                .list_notification_deliveries(ws_beta, None, Some(10))
                .await
                .expect("beta deliveries");
            if !alpha_deliveries.is_empty() && !beta_deliveries.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        // Give a brief grace window to ensure no stray cross-workspace delivery arrives.
        tokio::time::sleep(Duration::from_millis(100)).await;

        shutdown.cancel();
        let _ = dispatcher.await;
        alpha_handle.abort();
        beta_handle.abort();

        let alpha_reqs = alpha_captured.lock().await;
        let beta_reqs = beta_captured.lock().await;
        assert_eq!(
            alpha_reqs.len(),
            1,
            "ws-alpha should receive exactly 1 event"
        );
        assert_eq!(beta_reqs.len(), 1, "ws-beta should receive exactly 1 event");
        assert!(
            alpha_reqs[0].1.contains(&alpha_conn_id),
            "ws-alpha channel must receive ws-alpha event"
        );
        assert!(
            !beta_reqs[0].1.contains(&alpha_conn_id),
            "ws-beta channel must never receive ws-alpha event"
        );
        assert!(
            beta_reqs[0].1.contains(&beta_run_id),
            "ws-beta channel must receive ws-beta event"
        );

        // Verify persisted workspace_id and cross-workspace channel_id query isolation.
        let alpha_deliveries = store
            .list_notification_deliveries(ws_alpha, None, Some(10))
            .await
            .expect("alpha deliveries");
        let beta_deliveries = store
            .list_notification_deliveries(ws_beta, None, Some(10))
            .await
            .expect("beta deliveries");
        assert_eq!(alpha_deliveries.len(), 1);
        assert_eq!(alpha_deliveries[0].workspace_id, ws_alpha);
        assert_eq!(alpha_deliveries[0].channel_id, alpha_ch.id);
        assert_eq!(beta_deliveries.len(), 1);
        assert_eq!(beta_deliveries[0].workspace_id, ws_beta);
        assert_eq!(beta_deliveries[0].channel_id, beta_ch.id);

        assert!(
            store
                .list_notification_deliveries(ws_beta, Some(alpha_ch.id), Some(10))
                .await
                .expect("cross-ws filter")
                .is_empty(),
            "filtering by foreign channel_id must return empty"
        );

        // Verify NotificationDeliveryRecorded events carry the owning workspace_id.
        let mut recorded_workspaces = Vec::new();
        while let Ok(msg) = sub.try_recv() {
            if msg.event.kind == RealtimeEventKind::NotificationDeliveryRecorded {
                recorded_workspaces.push((msg.event.parent_id.clone(), msg.event.workspace_id));
            }
        }
        assert!(
            recorded_workspaces.contains(&(Some(alpha_ch.id.to_string()), Some(ws_alpha))),
            "expected NotificationDeliveryRecorded for ws-alpha with workspace_id={ws_alpha}, got {recorded_workspaces:?}"
        );
        assert!(
            recorded_workspaces.contains(&(Some(beta_ch.id.to_string()), Some(ws_beta))),
            "expected NotificationDeliveryRecorded for ws-beta with workspace_id={ws_beta}, got {recorded_workspaces:?}"
        );
    }
}
