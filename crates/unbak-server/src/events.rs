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

use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use futures::{SinkExt as _, StreamExt as _};
use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use tokio::time::timeout;
use uuid::Uuid;

use crate::api::AppState;
use crate::auth::{AuthUser, ZeroizingSecret, authenticate_bearer_token, secret_string};
use crate::models::{Permission, UserProfile};

/// Maximum duration allowed for a freshly upgraded WebSocket to send its in-band `auth` frame.
pub const WS_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Custom WebSocket close code emitted when authentication fails or an active session is revoked.
///
/// Clients treat `4401` as terminal for the current token and do not reconnect until re-authenticated.
pub const WS_CLOSE_UNAUTHORIZED: u16 = 4401;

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

/// Client-to-server WebSocket JSON text frame.
#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WsClientFrame {
    /// In-band authentication frame carrying an `ML-DSA-65` bearer token.
    Auth {
        /// Raw bearer token (redacted from `Debug`).
        token: String,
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
}

impl fmt::Debug for EventHub {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EventHub")
            .field("subscribers", &self.sender.receiver_count())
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
    /// Construct a fresh [`EventHub`] with a bounded broadcast buffer.
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(EVENT_CHANNEL_CAPACITY);
        Self {
            sender,
            next_seq: Arc::new(AtomicU64::new(1)),
        }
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

    /// Current active subscriber count (useful for observability and tests).
    pub fn subscriber_count(&self) -> usize {
        self.sender.receiver_count()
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
    ws.on_upgrade(move |socket| handle_ws_connection(socket, state))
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

async fn close_unauthorized<S>(sink: &mut S, frame: &WsServerFrame, close_reason: &'static str)
where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    let _ = send_frame(sink, frame).await;
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code: WS_CLOSE_UNAUTHORIZED,
            reason: close_reason.into(),
        })))
        .await;
}

async fn await_initial_auth<R>(
    receiver: &mut R,
    state: &AppState,
) -> std::result::Result<(AuthUser, ZeroizingSecret), String>
where
    R: futures::Stream<Item = std::result::Result<Message, axum::Error>> + Unpin,
{
    let next_msg = timeout(WS_AUTH_TIMEOUT, async {
        while let Some(item) = receiver.next().await {
            match item {
                Ok(Message::Text(text)) => return Ok(text.to_string()),
                Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => continue,
                Ok(Message::Close(_)) => return Err("connection closed before auth".to_owned()),
                Ok(Message::Binary(_)) => {
                    return Err("expected JSON text auth frame".to_owned());
                }
                Err(_) => return Err("websocket read error during auth".to_owned()),
            }
        }
        Err("connection closed before auth".to_owned())
    })
    .await
    .map_err(|_| "authentication timed out".to_owned())??;

    let frame: WsClientFrame =
        serde_json::from_str(&next_msg).map_err(|_| "invalid JSON auth frame".to_owned())?;
    let WsClientFrame::Auth { token } = frame else {
        return Err("first websocket frame must be an auth frame".to_owned());
    };

    let auth_user = authenticate_bearer_token(state.store.as_ref(), &token)
        .await
        .map_err(|e| e.to_string())?;
    Ok((auth_user, secret_string(token)))
}

async fn handle_ws_connection(socket: WebSocket, state: AppState) {
    let (mut ws_tx, mut ws_rx) = socket.split();

    let (mut current_user, mut raw_token) = match await_initial_auth(&mut ws_rx, &state).await {
        Ok(pair) => pair,
        Err(message) => {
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

    loop {
        tokio::select! {
            recv = events_rx.recv() => {
                match recv {
                    Ok(event) => {
                        if event.kind.affects_auth_state() {
                            match authenticate_bearer_token(
                                state.store.as_ref(),
                                raw_token.expose_secret().as_str(),
                            )
                            .await
                            {
                                Err(_) => {
                                    close_unauthorized(
                                        &mut ws_tx,
                                        &WsServerFrame::SessionRevoked {
                                            reason: "Your session expired or was revoked by an administrator. Sign in again.".to_owned(),
                                        },
                                        "session revoked",
                                    )
                                    .await;
                                    break;
                                }
                                Ok(fresh_user) => {
                                    let profile_changed = fresh_user.profile.roles != current_user.profile.roles
                                        || fresh_user.profile.permissions != current_user.profile.permissions
                                        || fresh_user.profile.display_name != current_user.profile.display_name;
                                    current_user = fresh_user;
                                    if profile_changed
                                        && !send_frame(
                                            &mut ws_tx,
                                            &WsServerFrame::ProfileUpdated {
                                                user: current_user.profile.clone(),
                                            },
                                        )
                                        .await
                                    {
                                        break;
                                    }
                                }
                            }
                        }

                        if can_receive_event(&current_user, &event)
                            && !send_frame(&mut ws_tx, &WsServerFrame::Event { event }).await
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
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
                                if !send_frame(&mut ws_tx, &WsServerFrame::Pong).await {
                                    break;
                                }
                            }
                            Ok(WsClientFrame::Auth { token }) => {
                                match authenticate_bearer_token(state.store.as_ref(), &token).await {
                                    Ok(fresh_user) => {
                                        current_user = fresh_user;
                                        raw_token = secret_string(token);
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
                                    Err(err) => {
                                        close_unauthorized(
                                            &mut ws_tx,
                                            &WsServerFrame::Error {
                                                code: "unauthorized".to_owned(),
                                                message: err.to_string(),
                                            },
                                            "unauthorized",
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

        // Client auth frame debug redacts bearer token.
        let dbg = format!(
            "{:?}",
            WsClientFrame::Auth {
                token: "super-secret-bearer".to_owned()
            }
        );
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("super-secret-bearer"));
    }
}
