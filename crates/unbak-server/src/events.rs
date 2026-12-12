//! Real-time control-plane event hub and authenticated WebSocket stream (`GET /api/events/ws`).
//!
//! Security invariants (ADR 0006, ADR 0008, ADR 0012, ADR 0013):
//! - **No bearer tokens in URL query parameters.** Clients authenticate in-band via the first
//!   WebSocket JSON text frame (`{"type":"auth","token":"..."}`) within [`WS_AUTH_TIMEOUT`].
//! - **Identical authentication to REST.** Tokens are verified through
//!   [`crate::auth::authenticate_bearer_token`] (FIPS 204 `ML-DSA-65` signature + SHA-256 hash
//!   revocation state).
//! - **Deny-by-default RBAC filtering.** Every broadcast event is checked against the subscriber's
//!   live resolved permissions before serialization.
//! - **Zero PHI / zero secrets on the wire.** Event summaries carry resource IDs, actor usernames,
//!   and human-readable governance actions only — never raw samples, passwords, or key material.
//! - **Immediate session revocation & live profile refresh.** When user/role mutations occur,
//!   active WebSocket subscribers immediately re-validate their bearer token and receive either
//!   `session_revoked` (followed by close code `4401`) or `profile_updated`.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use futures::{SinkExt as _, StreamExt as _};
use jiff::Timestamp;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast};
use tokio::time::{Instant, timeout};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::api::AppState;
use crate::auth::{
    AuthUser, ZeroizingSecret, authenticate_bearer_token, authenticate_bearer_token_hash_only,
    secret_string,
};
use crate::error::{ErrorBody, ErrorEnvelope, ServerError};
use crate::models::{Permission, UserProfile};

/// Maximum duration allowed for a freshly upgraded WebSocket to send its in-band `auth` frame.
pub const WS_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Custom WebSocket close code emitted when authentication fails or an active session is revoked.
///
/// Clients treat `4401` as terminal for the current token and do not reconnect until re-authenticated.
pub const WS_CLOSE_UNAUTHORIZED: u16 = 4401;

/// Standard RFC 6455 WebSocket close code emitted during graceful server shutdown (`1001`).
pub const WS_CLOSE_GOING_AWAY: u16 = 1001;

/// Standard RFC 6455 WebSocket close code emitted on transient server-side verification errors (`1011`).
pub const WS_CLOSE_INTERNAL_ERROR: u16 = 1011;

/// Maximum incoming WebSocket message size (`16 KiB`).
///
/// An in-band `auth` JSON frame carrying an `ML-DSA-65` bearer token is ~5 KiB; capping incoming
/// messages at 16 KiB rejects multi-megabyte unauthenticated frames before deserialization.
pub const WS_MAX_MESSAGE_SIZE: usize = 16 * 1024;

/// Maximum incoming WebSocket frame size (`16 KiB`).
pub const WS_MAX_FRAME_SIZE: usize = 16 * 1024;

/// Default maximum concurrent live WebSocket connections per control-plane instance.
pub const DEFAULT_MAX_WS_CONNECTIONS: usize = 1024;

/// Default periodic server-side token expiry/revocation re-validation interval for idle sockets.
pub const DEFAULT_WS_AUTH_RECHECK_INTERVAL: Duration = Duration::from_secs(60);

/// Default minimum interval between full `ML-DSA-65` signature re-verifications triggered by
/// client [`WsClientFrame::Ping`] frames on an already-authenticated WebSocket connection.
///
/// Within this cooldown window, `Ping` frames still perform O(1) hash revocation, expiry, and live
/// permission checks via [`crate::store::MetadataStore::authenticate_token`].
pub const DEFAULT_WS_PING_PQC_COOLDOWN: Duration = Duration::from_secs(30);

/// Broadcast channel capacity per control-plane instance.
const EVENT_CHANNEL_CAPACITY: usize = 512;

/// Categorized domain event kinds covering all 7 governance UI screens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RealtimeEventKind {
    /// A new source connection was registered.
    ConnectionCreated,
    /// A new target sink was registered.
    SinkCreated,
    /// A new source snapshot was discovered.
    SnapshotDiscovered,
    /// Catalog documentation was created or updated.
    CatalogDocUpdated,
    /// A classification suggestion was accepted, rejected, or overridden.
    ClassificationReviewed,
    /// An audited sample unmask occurred (metadata only; never contains sample values).
    SampleUnmasked,
    /// A new governance policy was created.
    PolicyCreated,
    /// A new draft policy version was saved.
    PolicyVersionCreated,
    /// A draft policy version was submitted for four-eyes approval.
    PolicyVersionSubmitted,
    /// A policy version was approved by a peer approver.
    PolicyVersionApproved,
    /// A policy version was rejected by an approver.
    PolicyVersionRejected,
    /// A new extraction pipeline was created.
    PipelineCreated,
    /// A pipeline run was started.
    RunStarted,
    /// A pipeline run or partition state progressed.
    RunUpdated,
    /// A pipeline run committed atomically.
    RunCommitted,
    /// A pipeline run was aborted.
    RunAborted,
    /// An administrator created a new user account.
    UserCreated,
    /// An administrator updated a user's roles, status, or permission overrides.
    UserUpdated,
    /// An administrator deleted a user account.
    UserDeleted,
    /// An administrator reset a user's password and revoked sessions.
    UserPasswordReset,
    /// An administrator revoked a user's active sessions.
    UserSessionsRevoked,
    /// An administrator created a custom RBAC role.
    RoleCreated,
    /// An administrator updated a role's metadata or permission matrix.
    RoleUpdated,
    /// An administrator deleted a custom RBAC role.
    RoleDeleted,
    /// A new envelope-encrypted secret/key was registered.
    KeyCreated,
    /// An envelope-encrypted secret/key was rotated.
    KeyRotated,
    /// Active NIST FIPS 203/204 post-quantum keys were rotated.
    PqcKeysRotated,
}

impl RealtimeEventKind {
    /// Target Governance UI screen ID associated with this event.
    pub const fn default_screen(self) -> &'static str {
        match self {
            Self::ConnectionCreated | Self::SinkCreated | Self::SnapshotDiscovered => "connections",
            Self::CatalogDocUpdated => "catalog",
            Self::ClassificationReviewed | Self::SampleUnmasked => "classifications",
            Self::PolicyCreated | Self::PolicyVersionCreated => "policies",
            Self::PolicyVersionSubmitted
            | Self::PolicyVersionApproved
            | Self::PolicyVersionRejected => "approvals",
            Self::PipelineCreated
            | Self::RunStarted
            | Self::RunUpdated
            | Self::RunCommitted
            | Self::RunAborted => "pipelines",
            Self::UserCreated
            | Self::UserUpdated
            | Self::UserDeleted
            | Self::UserPasswordReset
            | Self::UserSessionsRevoked
            | Self::RoleCreated
            | Self::RoleUpdated
            | Self::RoleDeleted
            | Self::KeyCreated
            | Self::KeyRotated
            | Self::PqcKeysRotated => "users",
        }
    }

    /// Returns `true` when this event can alter active user sessions or resolved permissions.
    pub const fn affects_auth_state(self) -> bool {
        matches!(
            self,
            Self::UserUpdated
                | Self::UserDeleted
                | Self::UserPasswordReset
                | Self::UserSessionsRevoked
                | Self::RoleUpdated
                | Self::RoleDeleted
        )
    }
}

/// Visual severity hint for live UI notifications.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventSeverity {
    /// Routine collaborative update.
    Info,
    /// Positive milestone (approval, commit, creation).
    Success,
    /// Security-sensitive or attention-requiring event (rejection, abort, revocation, rotation).
    Warning,
}

/// Real-time control-plane notification payload streamed over `GET /api/events/ws`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RealtimeEvent {
    /// Globally unique event identifier.
    pub id: Uuid,
    /// Monotonically increasing sequence number for this server process.
    pub seq: u64,
    /// UTC timestamp when the mutation completed.
    pub occurred_at: Timestamp,
    /// Strongly typed mutation event kind.
    pub kind: RealtimeEventKind,
    /// Primary Governance Console screen affected (`connections`, `catalog`, `classifications`,
    /// `policies`, `approvals`, `pipelines`, `users`).
    pub screen: String,
    /// Acting user ID (if user-initiated).
    pub actor_id: Option<Uuid>,
    /// Acting username (display only).
    pub actor_username: String,
    /// Acting user's primary role slug.
    pub actor_role: String,
    /// Resource type identifier (e.g., `policy_version`, `run`, `user`, `role`).
    pub resource_kind: String,
    /// Resource UUID or slug.
    pub resource_id: String,
    /// Optional parent resource ID (e.g., `snapshot_id`, `policy_id`, `pipeline_id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// Safe human-readable notification summary (never contains raw PHI, passwords, or secrets).
    pub summary: String,
    /// Optional list of user IDs directly targeted by an access/session change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub affected_user_ids: Option<Vec<Uuid>>,
    /// Notification severity hint.
    pub severity: EventSeverity,
}

/// Input builder passed to [`EventHub::publish`].
#[derive(Debug, Clone)]
pub struct RealtimeEventDraft {
    /// Mutation event kind.
    pub kind: RealtimeEventKind,
    /// Acting user ID.
    pub actor_id: Option<Uuid>,
    /// Acting username.
    pub actor_username: String,
    /// Acting primary role slug.
    pub actor_role: String,
    /// Resource kind label.
    pub resource_kind: String,
    /// Resource identifier.
    pub resource_id: String,
    /// Optional parent identifier.
    pub parent_id: Option<String>,
    /// Human-readable notification summary (zero PHI/secrets).
    pub summary: String,
    /// Optional affected user IDs.
    pub affected_user_ids: Option<Vec<Uuid>>,
    /// Notification severity.
    pub severity: EventSeverity,
}

mod serde_zeroizing_secret {
    use super::*;

    pub(super) fn serialize<S>(
        secret: &ZeroizingSecret,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(secret.expose_secret().as_str())
    }

    pub(super) fn deserialize<'de, D>(
        deserializer: D,
    ) -> std::result::Result<ZeroizingSecret, D::Error>
    where
        D: Deserializer<'de>,
    {
        String::deserialize(deserializer).map(secret_string)
    }
}

/// Client-to-server WebSocket JSON text frame.
///
/// Intentionally does not implement `Clone` because [`WsClientFrame::Auth`] carries a sensitive
/// zeroizing bearer token buffer (ADR 0008).
#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsClientFrame {
    /// In-band authentication frame carrying an `ML-DSA-65` bearer token.
    Auth {
        /// Zeroizing, redacted bearer token buffer.
        #[serde(with = "serde_zeroizing_secret")]
        token: ZeroizingSecret,
    },
    /// Application-level keepalive ping.
    Ping,
}

impl fmt::Debug for WsClientFrame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Auth { .. } => f
                .debug_struct("Auth")
                .field("token", &"[REDACTED]")
                .finish(),
            Self::Ping => f.write_str("Ping"),
        }
    }
}

/// Server-to-client WebSocket JSON text frame.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsServerFrame {
    /// Confirms that in-band authentication succeeded and live streaming has started.
    Authenticated {
        /// Authenticated user UUID.
        user_id: Uuid,
        /// Unique server-side WebSocket connection UUID.
        connection_id: Uuid,
    },
    /// Real-time domain mutation event filtered for the subscriber's permissions.
    Event {
        /// Event payload.
        event: RealtimeEvent,
    },
    /// Sent to a subscriber whose roles, permissions, or display name changed while connected.
    ProfileUpdated {
        /// Freshly resolved user profile.
        user: UserProfile,
    },
    /// Sent immediately before closing with `4401` when the subscriber's session is revoked.
    SessionRevoked {
        /// Human-readable revocation explanation.
        reason: String,
    },
    /// Sent when a slow client fell behind the broadcast ring buffer and should refetch queries.
    Resync {
        /// Number of skipped events.
        skipped: u64,
    },
    /// Reply to [`WsClientFrame::Ping`].
    Pong,
    /// Protocol or authentication error before closing the socket.
    Error {
        /// Machine-readable error code.
        code: String,
        /// Human-readable error message.
        message: String,
    },
}

/// Broadcast hub fanning control-plane mutations out to all live WebSocket subscribers.
#[derive(Clone)]
pub struct EventHub {
    sender: broadcast::Sender<RealtimeEvent>,
    next_seq: Arc<AtomicU64>,
    connections: Arc<Semaphore>,
    max_connections: usize,
    shutdown: CancellationToken,
    auth_recheck_interval: Duration,
    ping_pqc_cooldown: Duration,
}

impl fmt::Debug for EventHub {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EventHub")
            .field("subscribers", &self.sender.receiver_count())
            .field("active_connections", &self.active_connections())
            .field("max_connections", &self.max_connections)
            .field("next_seq", &self.next_seq.load(Ordering::Relaxed))
            .finish()
    }
}

impl Default for EventHub {
    fn default() -> Self {
        Self::new()
    }
}

impl EventHub {
    /// Construct a fresh [`EventHub`] with a bounded broadcast buffer, connection cap, and
    /// graceful-shutdown [`CancellationToken`].
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(EVENT_CHANNEL_CAPACITY);
        Self {
            sender,
            next_seq: Arc::new(AtomicU64::new(1)),
            connections: Arc::new(Semaphore::new(DEFAULT_MAX_WS_CONNECTIONS)),
            max_connections: DEFAULT_MAX_WS_CONNECTIONS,
            shutdown: CancellationToken::new(),
            auth_recheck_interval: DEFAULT_WS_AUTH_RECHECK_INTERVAL,
            ping_pqc_cooldown: DEFAULT_WS_PING_PQC_COOLDOWN,
        }
    }

    /// Override the maximum number of simultaneous WebSocket connections accepted by this hub.
    #[must_use]
    pub fn with_max_connections(mut self, max_connections: usize) -> Self {
        let capped = max_connections.max(1);
        self.max_connections = capped;
        self.connections = Arc::new(Semaphore::new(capped));
        self
    }

    /// Attach a [`CancellationToken`] observed by every active WebSocket task during shutdown.
    #[must_use]
    pub fn with_shutdown_token(mut self, shutdown: CancellationToken) -> Self {
        self.shutdown = shutdown;
        self
    }

    /// Override the periodic server-side token expiry/revocation re-validation interval.
    #[must_use]
    pub fn with_auth_recheck_interval(mut self, interval: Duration) -> Self {
        self.auth_recheck_interval = interval.max(Duration::from_millis(10));
        self
    }

    /// Override the cooldown window for skipping redundant `ML-DSA-65` signature re-verification
    /// on repeated [`WsClientFrame::Ping`] frames.
    #[must_use]
    pub const fn with_ping_pqc_cooldown(mut self, cooldown: Duration) -> Self {
        self.ping_pqc_cooldown = cooldown;
        self
    }

    /// Return a clone of the hub's graceful-shutdown [`CancellationToken`].
    #[must_use]
    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }

    /// Signal all active WebSocket tasks to close cleanly (`1001 Going Away`).
    pub fn shutdown(&self) {
        self.shutdown.cancel();
    }

    /// Periodic token re-validation interval configured on this hub.
    #[must_use]
    pub const fn auth_recheck_interval(&self) -> Duration {
        self.auth_recheck_interval
    }

    /// Cooldown window between full `ML-DSA-65` signature re-verifications on client `Ping` frames.
    #[must_use]
    pub const fn ping_pqc_cooldown(&self) -> Duration {
        self.ping_pqc_cooldown
    }

    /// Publish a typed [`RealtimeEvent`] to all currently connected subscribers.
    ///
    /// Publishing never fails when zero subscribers are connected.
    pub fn publish(&self, draft: RealtimeEventDraft) -> RealtimeEvent {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let event = RealtimeEvent {
            id: Uuid::new_v4(),
            seq,
            occurred_at: Timestamp::now(),
            screen: draft.kind.default_screen().to_owned(),
            kind: draft.kind,
            actor_id: draft.actor_id,
            actor_username: draft.actor_username,
            actor_role: draft.actor_role,
            resource_kind: draft.resource_kind,
            resource_id: draft.resource_id,
            parent_id: draft.parent_id,
            summary: draft.summary,
            affected_user_ids: draft.affected_user_ids,
            severity: draft.severity,
        };
        let _ = self.sender.send(event.clone());
        event
    }

    /// Subscribe to the live broadcast stream.
    pub fn subscribe(&self) -> broadcast::Receiver<RealtimeEvent> {
        self.sender.subscribe()
    }

    /// Current active broadcast subscriber count (useful for observability and tests).
    pub fn subscriber_count(&self) -> usize {
        self.sender.receiver_count()
    }

    /// Current number of active upgraded WebSocket connections held against this hub's cap.
    #[must_use]
    pub fn active_connections(&self) -> usize {
        self.max_connections
            .saturating_sub(self.connections.available_permits())
    }

    pub(crate) fn try_acquire_connection(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.connections).try_acquire_owned().ok()
    }
}

/// Enforce deny-by-default per-subscriber RBAC filtering on every outgoing [`RealtimeEvent`].
pub fn can_receive_event(user: &AuthUser, event: &RealtimeEvent) -> bool {
    match event.kind {
        // Every active session needs fresh ML-KEM-768 / ML-DSA-65 public keys immediately.
        RealtimeEventKind::PqcKeysRotated => true,
        RealtimeEventKind::SampleUnmasked => {
            user.has_any_permission(&[Permission::AuditRead, Permission::SamplesUnmask])
        }
        RealtimeEventKind::KeyCreated | RealtimeEventKind::KeyRotated => {
            user.has_any_permission(&[
                Permission::KeysRead,
                Permission::KeysManage,
                Permission::AuditRead,
            ])
        }
        RealtimeEventKind::UserCreated
        | RealtimeEventKind::UserUpdated
        | RealtimeEventKind::UserDeleted
        | RealtimeEventKind::UserPasswordReset
        | RealtimeEventKind::UserSessionsRevoked
        | RealtimeEventKind::RoleCreated
        | RealtimeEventKind::RoleUpdated
        | RealtimeEventKind::RoleDeleted => user.has_any_permission(&[
            Permission::UsersManage,
            Permission::RolesManage,
            Permission::AuditRead,
        ]),
        RealtimeEventKind::ConnectionCreated
        | RealtimeEventKind::SinkCreated
        | RealtimeEventKind::SnapshotDiscovered
        | RealtimeEventKind::CatalogDocUpdated
        | RealtimeEventKind::ClassificationReviewed
        | RealtimeEventKind::PolicyCreated
        | RealtimeEventKind::PolicyVersionCreated
        | RealtimeEventKind::PolicyVersionSubmitted
        | RealtimeEventKind::PolicyVersionApproved
        | RealtimeEventKind::PolicyVersionRejected
        | RealtimeEventKind::PipelineCreated
        | RealtimeEventKind::RunStarted
        | RealtimeEventKind::RunUpdated
        | RealtimeEventKind::RunCommitted
        | RealtimeEventKind::RunAborted => user.has_permission(Permission::CatalogRead),
    }
}

/// Axum upgrade handler for `GET /api/events/ws`.
pub async fn ws_events_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    if state.events.shutdown_token().is_cancelled() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(ErrorEnvelope {
                error: ErrorBody {
                    code: "service_unavailable".to_owned(),
                    message: "server is shutting down".to_owned(),
                },
            }),
        )
            .into_response();
    }

    let Some(conn_permit) = state.events.try_acquire_connection() else {
        return ServerError::TooManyRequests(
            "websocket connection limit exceeded; retry shortly".to_owned(),
        )
        .into_response();
    };

    ws.max_message_size(WS_MAX_MESSAGE_SIZE)
        .max_frame_size(WS_MAX_FRAME_SIZE)
        .on_upgrade(move |socket| handle_ws_connection(socket, state, conn_permit))
}

async fn send_frame<S>(sink: &mut S, frame: &WsServerFrame) -> bool
where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    let Ok(payload) = serde_json::to_string(frame) else {
        return false;
    };
    sink.send(Message::Text(payload.into())).await.is_ok()
}

async fn close_with_code<S>(sink: &mut S, code: u16, close_reason: &'static str)
where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: close_reason.into(),
        })))
        .await;
}

async fn close_unauthorized<S>(sink: &mut S, frame: &WsServerFrame, close_reason: &'static str)
where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    let _ = send_frame(sink, frame).await;
    close_with_code(sink, WS_CLOSE_UNAUTHORIZED, close_reason).await;
}

enum InitialAuthError {
    Shutdown,
    Unauthorized(String),
    Transient(String),
}

async fn await_initial_auth<R>(
    receiver: &mut R,
    state: &AppState,
    shutdown: &CancellationToken,
) -> std::result::Result<(AuthUser, ZeroizingSecret), InitialAuthError>
where
    R: futures::Stream<Item = std::result::Result<Message, axum::Error>> + Unpin,
{
    let frame = tokio::select! {
        biased;
        () = shutdown.cancelled() => return Err(InitialAuthError::Shutdown),
        res = timeout(WS_AUTH_TIMEOUT, async {
            while let Some(item) = receiver.next().await {
                match item {
                    Ok(Message::Text(text)) => {
                        return serde_json::from_str::<WsClientFrame>(text.as_str())
                            .map_err(|_| InitialAuthError::Unauthorized("invalid JSON auth frame".to_owned()));
                    }
                    Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => continue,
                    Ok(Message::Close(_)) => {
                        return Err(InitialAuthError::Unauthorized(
                            "connection closed before auth".to_owned(),
                        ));
                    }
                    Ok(Message::Binary(_)) => {
                        return Err(InitialAuthError::Unauthorized(
                            "expected JSON text auth frame".to_owned(),
                        ));
                    }
                    Err(_) => {
                        return Err(InitialAuthError::Unauthorized(
                            "websocket read error during auth".to_owned(),
                        ));
                    }
                }
            }
            Err(InitialAuthError::Unauthorized(
                "connection closed before auth".to_owned(),
            ))
        }) => {
            res.map_err(|_| InitialAuthError::Unauthorized("authentication timed out".to_owned()))??
        }
    };

    let WsClientFrame::Auth { token } = frame else {
        return Err(InitialAuthError::Unauthorized(
            "first websocket frame must be an auth frame".to_owned(),
        ));
    };

    match authenticate_bearer_token(state.store.as_ref(), token.expose_secret().as_str()).await {
        Ok(auth_user) => Ok((auth_user, token)),
        Err(ServerError::Unauthorized(msg)) => Err(InitialAuthError::Unauthorized(msg)),
        Err(other) => Err(InitialAuthError::Transient(other.to_string())),
    }
}

/// Re-validate the active bearer token and live permissions against `state.store`.
///
/// Returns `true` if the connection remains authorized and open, or `false` after sending the
/// appropriate termination frame (`SessionRevoked` + `4401` on revocation/expiry/downgrade, or
/// `1011` on transient verification failure).
async fn revalidate_ws_session<S>(
    ws_tx: &mut S,
    state: &AppState,
    current_user: &mut AuthUser,
    raw_token: &ZeroizingSecret,
    verify_pqc_signature: bool,
) -> bool
where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    let auth_result = if verify_pqc_signature {
        authenticate_bearer_token(state.store.as_ref(), raw_token.expose_secret().as_str()).await
    } else {
        authenticate_bearer_token_hash_only(
            state.store.as_ref(),
            raw_token.expose_secret().as_str(),
        )
        .await
    };
    match auth_result {
        Err(ServerError::Unauthorized(_)) => {
            close_unauthorized(
                ws_tx,
                &WsServerFrame::SessionRevoked {
                    reason:
                        "Your session expired or was revoked by an administrator. Sign in again."
                            .to_owned(),
                },
                "session revoked",
            )
            .await;
            false
        }
        Err(other) => {
            tracing::warn!(
                user_id = %current_user.id(),
                error = %other,
                "transient error re-validating websocket session; closing socket"
            );
            close_with_code(
                ws_tx,
                WS_CLOSE_INTERNAL_ERROR,
                "temporary verification error",
            )
            .await;
            false
        }
        Ok(fresh_user) => {
            let permissions_shrank = current_user
                .profile
                .permissions
                .iter()
                .any(|perm| !fresh_user.profile.permissions.contains(perm));
            if permissions_shrank {
                close_unauthorized(
                    ws_tx,
                    &WsServerFrame::SessionRevoked {
                        reason: "Your permissions were reduced by an administrator. Sign in again."
                            .to_owned(),
                    },
                    "permissions reduced",
                )
                .await;
                return false;
            }

            let profile_changed = fresh_user.profile.roles != current_user.profile.roles
                || fresh_user.profile.permissions != current_user.profile.permissions
                || fresh_user.profile.display_name != current_user.profile.display_name;
            *current_user = fresh_user;
            !profile_changed
                || send_frame(
                    ws_tx,
                    &WsServerFrame::ProfileUpdated {
                        user: current_user.profile.clone(),
                    },
                )
                .await
        }
    }
}

fn auth_event_targets_user(event: &RealtimeEvent, user_id: Uuid) -> bool {
    event
        .affected_user_ids
        .as_ref()
        .is_none_or(|ids| ids.contains(&user_id))
}

async fn handle_ws_connection(
    socket: WebSocket,
    state: AppState,
    _conn_permit: OwnedSemaphorePermit,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let shutdown = state.events.shutdown_token();

    let (mut current_user, mut raw_token) =
        match await_initial_auth(&mut ws_rx, &state, &shutdown).await {
            Ok(pair) => pair,
            Err(InitialAuthError::Shutdown) => {
                close_with_code(&mut ws_tx, WS_CLOSE_GOING_AWAY, "server shutting down").await;
                return;
            }
            Err(InitialAuthError::Unauthorized(message)) => {
                close_unauthorized(
                    &mut ws_tx,
                    &WsServerFrame::Error {
                        code: "unauthorized".to_owned(),
                        message,
                    },
                    "unauthorized",
                )
                .await;
                return;
            }
            Err(InitialAuthError::Transient(err)) => {
                tracing::warn!(
                    error = %err,
                    "transient error during websocket authentication; closing socket"
                );
                close_with_code(
                    &mut ws_tx,
                    WS_CLOSE_INTERNAL_ERROR,
                    "temporary verification error",
                )
                .await;
                return;
            }
        };

    let connection_id = Uuid::new_v4();
    let mut events_rx = state.events.subscribe();

    if !send_frame(
        &mut ws_tx,
        &WsServerFrame::Authenticated {
            user_id: current_user.id(),
            connection_id,
        },
    )
    .await
    {
        return;
    }

    let mut recheck_interval = tokio::time::interval(state.events.auth_recheck_interval());
    recheck_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Consume the immediate tick right after initial auth so the first check occurs after one interval.
    recheck_interval.tick().await;
    let mut last_full_revalidation = Instant::now();

    loop {
        tokio::select! {
            biased;
            () = shutdown.cancelled() => {
                close_with_code(&mut ws_tx, WS_CLOSE_GOING_AWAY, "server shutting down").await;
                break;
            }
            _ = recheck_interval.tick() => {
                if !revalidate_ws_session(&mut ws_tx, &state, &mut current_user, &raw_token, true)
                    .await
                {
                    break;
                }
                last_full_revalidation = Instant::now();
            }
            recv = events_rx.recv() => {
                match recv {
                    Ok(event) => {
                        if event.kind.affects_auth_state()
                            && auth_event_targets_user(&event, current_user.id())
                        {
                            if !revalidate_ws_session(
                                &mut ws_tx,
                                &state,
                                &mut current_user,
                                &raw_token,
                                true,
                            )
                            .await
                            {
                                break;
                            }
                            last_full_revalidation = Instant::now();
                        }

                        if can_receive_event(&current_user, &event)
                            && !send_frame(&mut ws_tx, &WsServerFrame::Event { event }).await
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        // A skipped event may have been a session revocation or permission downgrade:
                        // always re-validate the bearer token before notifying the client to resync.
                        if !revalidate_ws_session(
                            &mut ws_tx,
                            &state,
                            &mut current_user,
                            &raw_token,
                            true,
                        )
                        .await
                        {
                            break;
                        }
                        last_full_revalidation = Instant::now();
                        if !send_frame(&mut ws_tx, &WsServerFrame::Resync { skipped }).await {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<WsClientFrame>(text.as_str()) {
                            Ok(WsClientFrame::Ping) => {
                                let verify_pqc = last_full_revalidation.elapsed()
                                    >= state.events.ping_pqc_cooldown();
                                if !revalidate_ws_session(
                                    &mut ws_tx,
                                    &state,
                                    &mut current_user,
                                    &raw_token,
                                    verify_pqc,
                                )
                                .await
                                {
                                    break;
                                }
                                if verify_pqc {
                                    last_full_revalidation = Instant::now();
                                }
                                if !send_frame(&mut ws_tx, &WsServerFrame::Pong).await {
                                    break;
                                }
                            }
                            Ok(WsClientFrame::Auth { token }) => {
                                match authenticate_bearer_token(
                                    state.store.as_ref(),
                                    token.expose_secret().as_str(),
                                )
                                .await
                                {
                                    Ok(fresh_user) => {
                                        current_user = fresh_user;
                                        raw_token = token;
                                        last_full_revalidation = Instant::now();
                                        if !send_frame(
                                            &mut ws_tx,
                                            &WsServerFrame::Authenticated {
                                                user_id: current_user.id(),
                                                connection_id,
                                            },
                                        )
                                        .await
                                        {
                                            break;
                                        }
                                    }
                                    Err(ServerError::Unauthorized(msg)) => {
                                        close_unauthorized(
                                            &mut ws_tx,
                                            &WsServerFrame::Error {
                                                code: "unauthorized".to_owned(),
                                                message: msg,
                                            },
                                            "unauthorized",
                                        )
                                        .await;
                                        break;
                                    }
                                    Err(other) => {
                                        tracing::warn!(
                                            user_id = %current_user.id(),
                                            error = %other,
                                            "transient error re-authenticating websocket; closing socket"
                                        );
                                        close_with_code(
                                            &mut ws_tx,
                                            WS_CLOSE_INTERNAL_ERROR,
                                            "temporary verification error",
                                        )
                                        .await;
                                        break;
                                    }
                                }
                            }
                            Err(_) => {
                                if !send_frame(
                                    &mut ws_tx,
                                    &WsServerFrame::Error {
                                        code: "validation_error".to_owned(),
                                        message: "unrecognized client websocket frame".to_owned(),
                                    },
                                )
                                .await
                                {
                                    break;
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_tx.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Binary(_))) => {
                        let _ = send_frame(
                            &mut ws_tx,
                            &WsServerFrame::Error {
                                code: "validation_error".to_owned(),
                                message: "binary websocket frames are not supported".to_owned(),
                            },
                        )
                        .await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{Permission, UserProfile};

    fn user_with_permissions(perms: Vec<Permission>) -> AuthUser {
        AuthUser {
            profile: UserProfile {
                id: Uuid::new_v4(),
                username: "test.user".to_owned(),
                display_name: "Test User".to_owned(),
                roles: vec!["viewer".to_owned()],
                permissions: perms,
                permission_overrides: vec![],
                active: true,
                active_sessions: 1,
                created_at: Timestamp::now(),
            },
        }
    }

    #[test]
    fn rbac_event_filtering_enforces_least_privilege() {
        let hub = EventHub::new();
        let viewer = user_with_permissions(vec![Permission::CatalogRead]);
        let approver = user_with_permissions(vec![
            Permission::CatalogRead,
            Permission::AuditRead,
            Permission::SamplesUnmask,
        ]);
        let admin = user_with_permissions(vec![
            Permission::CatalogRead,
            Permission::UsersManage,
            Permission::RolesManage,
            Permission::KeysManage,
        ]);

        let policy_ev = hub.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::PolicyVersionSubmitted,
            actor_id: None,
            actor_username: "alex.steward".to_owned(),
            actor_role: "data_steward".to_owned(),
            resource_kind: "policy_version".to_owned(),
            resource_id: "pol-1".to_owned(),
            parent_id: None,
            summary: "Submitted policy v2".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Info,
        });
        assert_eq!(policy_ev.screen, "approvals");
        assert!(can_receive_event(&viewer, &policy_ev));
        assert!(can_receive_event(&approver, &policy_ev));

        let user_ev = hub.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::UserCreated,
            actor_id: None,
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: "u-1".to_owned(),
            parent_id: None,
            summary: "Created user".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Success,
        });
        assert!(!can_receive_event(&viewer, &user_ev));
        assert!(can_receive_event(&approver, &user_ev));
        assert!(can_receive_event(&admin, &user_ev));

        let unmask_ev = hub.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::SampleUnmasked,
            actor_id: None,
            actor_username: "morgan.approver".to_owned(),
            actor_role: "approver".to_owned(),
            resource_kind: "sample".to_owned(),
            resource_id: "s-1".to_owned(),
            parent_id: None,
            summary: "Audited unmask recorded".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        });
        assert!(!can_receive_event(&viewer, &unmask_ev));
        assert!(can_receive_event(&approver, &unmask_ev));
        assert!(!can_receive_event(&admin, &unmask_ev));

        let pqc_ev = hub.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::PqcKeysRotated,
            actor_id: None,
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "pqc_key".to_owned(),
            resource_id: "pqc-kem-v2".to_owned(),
            parent_id: None,
            summary: "Rotated PQC keys".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        });
        assert!(can_receive_event(&viewer, &pqc_ev));
        assert!(can_receive_event(&approver, &pqc_ev));
        assert!(can_receive_event(&admin, &pqc_ev));

        // Client auth frame debug redacts bearer token and round-trips through JSON.
        let auth_frame = WsClientFrame::Auth {
            token: secret_string("super-secret-bearer"),
        };
        let dbg = format!("{auth_frame:?}");
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("super-secret-bearer"));
        let encoded = serde_json::to_string(&auth_frame).expect("serialize auth frame");
        let decoded: WsClientFrame =
            serde_json::from_str(&encoded).expect("deserialize auth frame");
        match decoded {
            WsClientFrame::Auth { token } => {
                assert_eq!(token.expose_secret().as_str(), "super-secret-bearer");
            }
            WsClientFrame::Ping => panic!("expected Auth frame"),
        }
    }

    #[test]
    fn auth_event_targets_user_respects_affected_user_ids() {
        let hub = EventHub::new();
        let target_id = Uuid::new_v4();
        let other_id = Uuid::new_v4();

        let targeted = hub.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::UserUpdated,
            actor_id: None,
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: target_id.to_string(),
            parent_id: None,
            summary: "Updated single user".to_owned(),
            affected_user_ids: Some(vec![target_id]),
            severity: EventSeverity::Info,
        });
        assert!(auth_event_targets_user(&targeted, target_id));
        assert!(!auth_event_targets_user(&targeted, other_id));

        let global_role = hub.publish(RealtimeEventDraft {
            kind: RealtimeEventKind::RoleUpdated,
            actor_id: None,
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "role".to_owned(),
            resource_id: "role-1".to_owned(),
            parent_id: None,
            summary: "Updated role".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        });
        assert!(auth_event_targets_user(&global_role, target_id));
        assert!(auth_event_targets_user(&global_role, other_id));
    }

    #[test]
    fn event_hub_enforces_connection_cap_and_shutdown_token() {
        let shutdown = CancellationToken::new();
        let hub = EventHub::new()
            .with_max_connections(2)
            .with_shutdown_token(shutdown.clone())
            .with_auth_recheck_interval(Duration::from_millis(50))
            .with_ping_pqc_cooldown(Duration::from_secs(15));

        assert_eq!(hub.active_connections(), 0);
        assert_eq!(hub.auth_recheck_interval(), Duration::from_millis(50));
        assert_eq!(hub.ping_pqc_cooldown(), Duration::from_secs(15));
        assert_eq!(
            EventHub::new().ping_pqc_cooldown(),
            DEFAULT_WS_PING_PQC_COOLDOWN
        );

        let p1 = hub.try_acquire_connection().expect("first permit");
        let p2 = hub.try_acquire_connection().expect("second permit");
        assert_eq!(hub.active_connections(), 2);
        assert!(hub.try_acquire_connection().is_none());

        drop(p1);
        assert_eq!(hub.active_connections(), 1);
        let p3 = hub.try_acquire_connection().expect("reclaimed permit");
        assert_eq!(hub.active_connections(), 2);
        drop(p2);
        drop(p3);
        assert_eq!(hub.active_connections(), 0);

        assert!(!hub.shutdown_token().is_cancelled());
        hub.shutdown();
        assert!(shutdown.is_cancelled());
        assert!(hub.shutdown_token().is_cancelled());
    }
}
