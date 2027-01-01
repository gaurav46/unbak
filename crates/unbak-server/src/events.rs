//! Real-time control-plane event hub and authenticated WebSocket stream (`GET /api/events/ws`).
//!
//! Security invariants (ADR 0006, ADR 0008, ADR 0012, ADR 0013):
//! - **No bearer tokens in URL query parameters.** Clients authenticate in-band via the first
//!   WebSocket JSON text frame (`{"type":"auth","token":"..."}`) within [`WS_AUTH_TIMEOUT`].
//! - **Identical authentication to REST.** Tokens are verified through
//!   [`crate::auth::authenticate_bearer_token`] (FIPS 204 `ML-DSA-65` signature + SHA-256 hash
//!   revocation state).
//! - **Deny-by-default RBAC filtering.** Every broadcast event is checked against the subscriber's
//!   live resolved permissions before transmission.
//! - **Zero PHI / zero secrets on the wire.** Event summaries carry resource IDs, actor usernames,
//!   and human-readable governance actions only — never raw samples, passwords, or key material.
//! - **Immediate session revocation & live profile refresh.** When user/role mutations occur,
//!   active WebSocket subscribers immediately re-validate their bearer token and receive either
//!   `session_revoked` (followed by close code `4401`) or `profile_updated`.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::http::uri::Authority;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures::{SinkExt as _, StreamExt as _};
use jiff::Timestamp;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast, mpsc};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::api::AppState;
use crate::auth::{
    AuthUser, ZeroizingSecret, authenticate_bearer_token, authenticate_token_hash,
    hash_bearer_token, secret_string,
};
use crate::error::{ErrorBody, ErrorEnvelope, ServerError};
use crate::models::{Permission, UserProfile};

/// Maximum duration allowed for a freshly upgraded WebSocket to send its in-band `auth` frame.
pub const WS_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Custom WebSocket close code emitted when authentication fails or an active session is revoked.
///
/// Clients treat `4401` as terminal for the current token and do not reconnect until re-authenticated.
pub const WS_CLOSE_UNAUTHORIZED: u16 = 4401;

/// Custom WebSocket close code emitted when the caller's session is valid but access to the
/// requested or active workspace is denied or revoked.
///
/// Clients preserve the authenticated session and recover by refreshing accessible workspaces.
pub const WS_CLOSE_WORKSPACE_FORBIDDEN: u16 = 4403;

/// Standard RFC 6455 WebSocket close code emitted during graceful server shutdown (`1001`).
pub const WS_CLOSE_GOING_AWAY: u16 = 1001;

/// Standard RFC 6455 WebSocket close code emitted on transient server-side verification errors (`1011`).
pub const WS_CLOSE_INTERNAL_ERROR: u16 = 1011;

/// Standard RFC 6455 WebSocket close code emitted when connection limits are exceeded (`1013`).
pub const WS_CLOSE_TRY_AGAIN_LATER: u16 = 1013;

/// Maximum incoming WebSocket message size (`16 KiB`).
///
/// An in-band `auth` JSON frame carrying an `ML-DSA-65` bearer token is ~5 KiB; capping incoming
/// messages at 16 KiB rejects multi-megabyte unauthenticated frames before deserialization.
pub const WS_MAX_MESSAGE_SIZE: usize = 16 * 1024;

/// Maximum incoming WebSocket frame size (`16 KiB`).
pub const WS_MAX_FRAME_SIZE: usize = 16 * 1024;

/// Default maximum concurrent live authenticated WebSocket connections per control-plane instance.
pub const DEFAULT_MAX_WS_CONNECTIONS: usize = 1024;

/// Default maximum concurrent unauthenticated WebSocket handshakes awaiting in-band auth.
pub const DEFAULT_MAX_WS_PRE_AUTH_CONNECTIONS: usize = 64;

/// Default maximum concurrent authenticated WebSocket connections per user.
pub const DEFAULT_MAX_WS_CONNECTIONS_PER_USER: usize = 16;

/// Default periodic server-side token expiry/revocation re-validation interval for idle sockets.
pub const DEFAULT_WS_AUTH_RECHECK_INTERVAL: Duration = Duration::from_mins(1);

/// Broadcast channel capacity per control-plane instance.
const EVENT_CHANNEL_CAPACITY: usize = 512;

/// Bounded in-process notification dispatch queue capacity.
///
/// Decouples synchronous API handlers from outbound webhook/Slack HTTP deliveries so slow or
/// unreachable external endpoints never block control-plane requests.
pub const NOTIFICATION_QUEUE_CAPACITY: usize = 512;

/// Categorized domain event kinds for the 10-screen Governance Console.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RealtimeEventKind {
    /// A new source connection was registered.
    ConnectionCreated,
    /// An existing source connection was updated.
    ConnectionUpdated,
    /// An existing source connection was deleted.
    ConnectionDeleted,
    /// A new target sink was registered.
    SinkCreated,
    /// An existing target sink was updated.
    SinkUpdated,
    /// An existing target sink was deleted.
    SinkDeleted,
    /// A new source snapshot was discovered.
    SnapshotDiscovered,
    /// A snapshot discovery job was queued, leased, or failed.
    DiscoveryJobUpdated,
    /// A worker-dispatched connection or sink probe job was queued, progressed, completed, or failed.
    ProbeJobUpdated,
    /// Schema drift was detected when comparing a newly discovered snapshot against its predecessor.
    SchemaDriftDetected,
    /// Breaking schema drift (dropped tables/columns, type changes, or PK changes) was detected.
    SchemaDriftBreaking,
    /// Non-breaking schema drift (additive tables/columns or safe nullability changes) was detected.
    SchemaDriftNonBreaking,
    /// Catalog documentation was created or updated.
    CatalogDocUpdated,
    /// A classification suggestion was accepted, rejected, or overridden.
    ClassificationReviewed,
    /// A custom sensitivity classification rule pack was created.
    ClassificationRulePackCreated,
    /// A custom sensitivity classification rule pack was updated or toggled.
    ClassificationRulePackUpdated,
    /// A custom sensitivity classification rule pack was deleted.
    ClassificationRulePackDeleted,
    /// A custom workspace transform preset was created.
    TransformPresetCreated,
    /// A custom workspace transform preset was updated.
    TransformPresetUpdated,
    /// A custom workspace transform preset was deleted.
    TransformPresetDeleted,
    /// An audited sample unmask occurred (metadata only; never contains sample values).
    SampleUnmasked,
    /// A new governance policy was created.
    PolicyCreated,
    /// A governance policy's metadata or bindings were updated.
    PolicyUpdated,
    /// A governance policy was soft-archived.
    PolicyArchived,
    /// A soft-archived governance policy was restored.
    PolicyRestored,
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
    /// An extraction pipeline's schedule or configuration was updated.
    PipelineUpdated,
    /// An existing extraction pipeline was deleted.
    PipelineDeleted,
    /// A scheduled pipeline reached its consecutive failure warning threshold.
    PipelineFailureWarning,
    /// A scheduled pipeline reached its consecutive failure auto-disable threshold and was paused.
    PipelineAutoDisabled,
    /// A pipeline run was started.
    RunStarted,
    /// A pipeline run or partition state progressed.
    RunUpdated,
    /// A pipeline run committed atomically.
    RunCommitted,
    /// A pipeline run failed terminally after a non-retryable or exhausted partition failure.
    RunFailed,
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
    /// An administrator created a user group.
    GroupCreated,
    /// An administrator updated a user group's metadata, roles, or membership.
    GroupUpdated,
    /// An administrator deleted a user group.
    GroupDeleted,
    /// A new envelope-encrypted secret/key was registered.
    KeyCreated,
    /// An envelope-encrypted secret/key was updated in place.
    KeyUpdated,
    /// An envelope-encrypted secret/key was deleted.
    KeyDeleted,
    /// An envelope-encrypted secret/key was rotated.
    KeyRotated,
    /// Active NIST FIPS 203/204 post-quantum keys were rotated.
    PqcKeysRotated,
    /// An administrator created an outbound alert notification channel.
    NotificationChannelCreated,
    /// An administrator updated an outbound alert notification channel.
    NotificationChannelUpdated,
    /// An administrator deleted an outbound alert notification channel.
    NotificationChannelDeleted,
    /// An outbound alert notification delivery attempt finished and was recorded.
    NotificationDeliveryRecorded,
    /// A tracked `unbak-worker` joined, became stale, went offline, or recovered.
    WorkerFleetUpdated,
    /// A platform administrator created a new workspace.
    WorkspaceCreated,
    /// A platform administrator updated, archived, or restored a workspace.
    WorkspaceUpdated,
    /// A platform administrator updated direct member or group role bindings inside a workspace.
    WorkspaceMembershipUpdated,
}

impl RealtimeEventKind {
    /// Target Governance UI screen ID associated with this event.
    pub const fn default_screen(self) -> &'static str {
        match self {
            Self::ConnectionCreated
            | Self::ConnectionUpdated
            | Self::ConnectionDeleted
            | Self::SinkCreated
            | Self::SinkUpdated
            | Self::SinkDeleted
            | Self::SnapshotDiscovered
            | Self::DiscoveryJobUpdated
            | Self::ProbeJobUpdated => "connections",
            Self::CatalogDocUpdated
            | Self::SchemaDriftDetected
            | Self::SchemaDriftBreaking
            | Self::SchemaDriftNonBreaking => "catalog",
            Self::ClassificationReviewed
            | Self::ClassificationRulePackCreated
            | Self::ClassificationRulePackUpdated
            | Self::ClassificationRulePackDeleted
            | Self::SampleUnmasked => "classifications",
            Self::PolicyCreated
            | Self::PolicyUpdated
            | Self::PolicyArchived
            | Self::PolicyRestored
            | Self::PolicyVersionCreated
            | Self::TransformPresetCreated
            | Self::TransformPresetUpdated
            | Self::TransformPresetDeleted => "policies",
            Self::PolicyVersionSubmitted
            | Self::PolicyVersionApproved
            | Self::PolicyVersionRejected => "approvals",
            Self::PipelineCreated
            | Self::PipelineUpdated
            | Self::PipelineDeleted
            | Self::PipelineFailureWarning
            | Self::PipelineAutoDisabled
            | Self::RunStarted
            | Self::RunUpdated
            | Self::RunCommitted
            | Self::RunFailed
            | Self::RunAborted => "pipelines",
            Self::KeyCreated | Self::KeyUpdated | Self::KeyDeleted | Self::KeyRotated => "keys",
            Self::UserCreated
            | Self::UserUpdated
            | Self::UserDeleted
            | Self::UserPasswordReset
            | Self::UserSessionsRevoked
            | Self::RoleCreated
            | Self::RoleUpdated
            | Self::RoleDeleted
            | Self::GroupCreated
            | Self::GroupUpdated
            | Self::GroupDeleted
            | Self::WorkspaceCreated
            | Self::WorkspaceUpdated
            | Self::WorkspaceMembershipUpdated => "users",
            Self::PqcKeysRotated
            | Self::NotificationChannelCreated
            | Self::NotificationChannelUpdated
            | Self::NotificationChannelDeleted
            | Self::NotificationDeliveryRecorded
            | Self::WorkerFleetUpdated => "security",
        }
    }

    /// Returns `true` when this event kind is explicitly instance-wide (not bound to a single
    /// workspace) and may legitimately be published with `workspace_id: None`.
    ///
    /// Every other variant is workspace-scoped and [`can_receive_event`] fails closed whenever
    /// `event.workspace_id` is `None` or does not match the subscriber's active workspace.
    #[must_use]
    pub const fn is_instance_wide(self) -> bool {
        matches!(
            self,
            Self::PqcKeysRotated
                | Self::WorkerFleetUpdated
                | Self::WorkspaceCreated
                | Self::WorkspaceUpdated
                | Self::WorkspaceMembershipUpdated
                | Self::UserCreated
                | Self::UserUpdated
                | Self::UserDeleted
                | Self::UserPasswordReset
                | Self::UserSessionsRevoked
                | Self::RoleCreated
                | Self::RoleUpdated
                | Self::RoleDeleted
                | Self::GroupCreated
                | Self::GroupUpdated
                | Self::GroupDeleted
        )
    }

    /// Returns `true` when this event kind belongs to a specific workspace and must carry a
    /// matching `workspace_id` to be delivered over WebSocket.
    #[must_use]
    pub const fn is_workspace_scoped(self) -> bool {
        !self.is_instance_wide()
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
                | Self::GroupUpdated
                | Self::GroupDeleted
                | Self::WorkspaceUpdated
                | Self::WorkspaceMembershipUpdated
        )
    }

    /// Total number of [`RealtimeEventKind`] variants.
    pub const COUNT: usize = 63;

    /// Stable compact index in `0..Self::COUNT` for fixed-size bitmask and snapshot indexing.
    #[must_use]
    pub const fn index(self) -> usize {
        match self {
            Self::ConnectionCreated => 0,
            Self::ConnectionUpdated => 1,
            Self::ConnectionDeleted => 2,
            Self::SinkCreated => 3,
            Self::SinkUpdated => 4,
            Self::SinkDeleted => 5,
            Self::SnapshotDiscovered => 6,
            Self::DiscoveryJobUpdated => 7,
            Self::ProbeJobUpdated => 8,
            Self::SchemaDriftDetected => 9,
            Self::CatalogDocUpdated => 10,
            Self::ClassificationReviewed => 11,
            Self::ClassificationRulePackCreated => 12,
            Self::ClassificationRulePackUpdated => 13,
            Self::ClassificationRulePackDeleted => 14,
            Self::TransformPresetCreated => 15,
            Self::TransformPresetUpdated => 16,
            Self::TransformPresetDeleted => 17,
            Self::SampleUnmasked => 18,
            Self::PolicyCreated => 19,
            Self::PolicyUpdated => 20,
            Self::PolicyArchived => 21,
            Self::PolicyRestored => 22,
            Self::PolicyVersionCreated => 23,
            Self::PolicyVersionSubmitted => 24,
            Self::PolicyVersionApproved => 25,
            Self::PolicyVersionRejected => 26,
            Self::PipelineCreated => 27,
            Self::PipelineUpdated => 28,
            Self::PipelineDeleted => 29,
            Self::PipelineFailureWarning => 30,
            Self::PipelineAutoDisabled => 31,
            Self::RunStarted => 32,
            Self::RunUpdated => 33,
            Self::RunCommitted => 34,
            Self::RunFailed => 35,
            Self::RunAborted => 36,
            Self::UserCreated => 37,
            Self::UserUpdated => 38,
            Self::UserDeleted => 39,
            Self::UserPasswordReset => 40,
            Self::UserSessionsRevoked => 41,
            Self::RoleCreated => 42,
            Self::RoleUpdated => 43,
            Self::RoleDeleted => 44,
            Self::KeyCreated => 45,
            Self::KeyUpdated => 46,
            Self::KeyDeleted => 47,
            Self::KeyRotated => 48,
            Self::PqcKeysRotated => 49,
            Self::NotificationChannelCreated => 50,
            Self::NotificationChannelUpdated => 51,
            Self::NotificationChannelDeleted => 52,
            Self::NotificationDeliveryRecorded => 53,
            Self::WorkerFleetUpdated => 54,
            Self::SchemaDriftBreaking => 55,
            Self::SchemaDriftNonBreaking => 56,
            Self::GroupCreated => 57,
            Self::GroupUpdated => 58,
            Self::GroupDeleted => 59,
            Self::WorkspaceCreated => 60,
            Self::WorkspaceUpdated => 61,
            Self::WorkspaceMembershipUpdated => 62,
        }
    }
}

/// Number of 64-bit words backing [`NotificationSubscriptionMask`] (128 bits total, supporting
/// growth beyond 64 [`RealtimeEventKind`] variants).
const NOTIFICATION_MASK_WORDS: usize = 2;

/// Total bit capacity of [`NotificationSubscriptionMask`].
const NOTIFICATION_MASK_BITS: usize = NOTIFICATION_MASK_WORDS * 64;

const _: () = assert!(
    RealtimeEventKind::COUNT <= NOTIFICATION_MASK_BITS,
    "RealtimeEventKind::COUNT exceeds NotificationSubscriptionMask capacity; increase NOTIFICATION_MASK_WORDS"
);

/// Compact, fixed-size 128-bit bitmask tracking which [`RealtimeEventKind`] variants have at least
/// one enabled outbound notification subscriber.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct NotificationSubscriptionMask {
    words: [u64; NOTIFICATION_MASK_WORDS],
}

impl NotificationSubscriptionMask {
    /// Empty mask with no subscribed event kinds.
    pub const EMPTY: Self = Self {
        words: [0; NOTIFICATION_MASK_WORDS],
    };

    /// Mark `kind` as having at least one enabled subscriber.
    pub const fn insert(&mut self, kind: RealtimeEventKind) {
        self.insert_index(kind.index());
    }

    /// Mark raw bit `index` (in `0..128`) as set.
    const fn insert_index(&mut self, index: usize) {
        let word = index / 64;
        let bit = 1u64 << (index % 64);
        self.words[word] |= bit;
    }

    /// Returns `true` if `kind` has at least one enabled subscriber in this mask.
    #[must_use]
    pub const fn contains(self, kind: RealtimeEventKind) -> bool {
        self.contains_index(kind.index())
    }

    /// Returns `true` if raw bit `index` (in `0..128`) is set.
    #[must_use]
    const fn contains_index(self, index: usize) -> bool {
        let word = index / 64;
        let bit = 1u64 << (index % 64);
        (self.words[word] & bit) != 0
    }

    /// Returns `true` when no event kind is subscribed.
    #[must_use]
    pub const fn is_empty(self) -> bool {
        self.words[0] == 0 && self.words[1] == 0
    }

    /// Raw underlying 64-bit words.
    #[must_use]
    pub const fn words(self) -> [u64; NOTIFICATION_MASK_WORDS] {
        self.words
    }
}

/// Lock-free atomic representation of [`NotificationSubscriptionMask`] shared between a store and
/// [`EventHub`] for O(1) pre-enqueue filtering.
#[derive(Debug)]
pub struct AtomicNotificationSubscriptionMask {
    words: [AtomicU64; NOTIFICATION_MASK_WORDS],
}

impl AtomicNotificationSubscriptionMask {
    /// Create a new atomic mask initialized to `initial`.
    #[must_use]
    pub const fn new(initial: NotificationSubscriptionMask) -> Self {
        Self {
            words: [
                AtomicU64::new(initial.words[0]),
                AtomicU64::new(initial.words[1]),
            ],
        }
    }

    /// Replace the stored bitmask using `Release` ordering so readers observing a newly set bit
    /// also observe the routing snapshot published beforehand.
    pub fn store(&self, mask: NotificationSubscriptionMask) {
        self.words[0].store(mask.words[0], Ordering::Release);
        self.words[1].store(mask.words[1], Ordering::Release);
    }

    /// Check whether `kind` currently has at least one enabled subscriber using a single O(1)
    /// `Acquire` atomic load.
    #[must_use]
    pub fn contains(&self, kind: RealtimeEventKind) -> bool {
        let index = kind.index();
        let word = index / 64;
        let bit = 1u64 << (index % 64);
        (self.words[word].load(Ordering::Acquire) & bit) != 0
    }

    /// Load a snapshot of the current bitmask words.
    #[must_use]
    pub fn load(&self) -> NotificationSubscriptionMask {
        NotificationSubscriptionMask {
            words: [
                self.words[0].load(Ordering::Acquire),
                self.words[1].load(Ordering::Acquire),
            ],
        }
    }
}

/// Read-only, lock-free subscription filter handle attached to [`EventHub`] so
/// [`EventHub::publish_in_workspace`] can skip cloning and queueing unsubscribed event kinds in O(1).
#[derive(Debug, Clone)]
pub struct NotificationSubscriptionFilter {
    mask: Arc<AtomicNotificationSubscriptionMask>,
}

impl NotificationSubscriptionFilter {
    /// Create a filter handle backed by a store-owned [`AtomicNotificationSubscriptionMask`].
    #[must_use]
    pub fn new(mask: Arc<AtomicNotificationSubscriptionMask>) -> Self {
        Self { mask }
    }

    /// Returns `true` if at least one enabled notification channel currently subscribes to `kind`.
    #[must_use]
    pub fn is_subscribed(&self, kind: RealtimeEventKind) -> bool {
        self.mask.contains(kind)
    }

    /// Load the current [`NotificationSubscriptionMask`].
    #[must_use]
    pub fn mask(&self) -> NotificationSubscriptionMask {
        self.mask.load()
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

/// Typed navigation metadata carried on [`RealtimeEvent`] so UI deep-links never guess
/// query parameters from `resource_id` or `parent_id`.
///
/// Security invariant: only opaque resource identifiers and schema/table/column names —
/// never raw PHI, sample values, or secrets.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RealtimeEventRouteContext {
    /// Target source connection UUID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<Uuid>,
    /// Target source snapshot UUID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<Uuid>,
    /// Schema-qualified table reference (e.g., `dbo.Patients`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table: Option<String>,
    /// Column name within `table`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<String>,
    /// Target pipeline UUID, when the event is scoped to a pipeline or pipeline run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pipeline_id: Option<Uuid>,
    /// Target policy environment (`prod-analytics` or `lower-env`), when resolved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<crate::models::PolicyEnvironment>,
}

impl RealtimeEventRouteContext {
    /// Returns `true` when all route context fields are `None`.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.connection_id.is_none()
            && self.snapshot_id.is_none()
            && self.table.is_none()
            && self.column.is_none()
            && self.pipeline_id.is_none()
            && self.environment.is_none()
    }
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
    /// `policies`, `approvals`, `pipelines`, `keys`, `users`, `security`).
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
    /// Owning workspace ID for workspace-scoped events (`None` for instance-wide events).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<Uuid>,
    /// Optional parent resource ID (e.g., `snapshot_id`, `policy_id`, `pipeline_id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// Optional typed navigation context for UI deep-links (never contains raw PHI or secrets).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_context: Option<RealtimeEventRouteContext>,
    /// Safe human-readable notification summary (never contains raw PHI, passwords, or secrets).
    pub summary: String,
    /// Optional list of user IDs directly targeted by an access/session change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub affected_user_ids: Option<Vec<Uuid>>,
    /// Notification severity hint.
    pub severity: EventSeverity,
}

/// Input builder passed to [`EventHub::publish_in_workspace`] or [`EventHub::publish_global`].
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
    /// Optional typed navigation context for UI deep-links (zero PHI/secrets).
    pub route_context: Option<RealtimeEventRouteContext>,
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
        /// Optional target workspace ID or slug for scoping the real-time event stream.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_id: Option<String>,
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
        /// Freshly resolved user profile at authentication time.
        user: UserProfile,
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
    /// Sent immediately before closing with `4403` when the subscriber loses access to the active
    /// workspace while their login session remains valid.
    WorkspaceAccessRevoked {
        /// Human-readable workspace denial explanation.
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

/// Pre-serialized broadcast payload shared across all active WebSocket subscribers.
///
/// Wrapping [`RealtimeEvent`] and its pre-encoded [`WsServerFrame::Event`] JSON payload in an
/// `Arc<BroadcastEvent>` avoids per-subscriber `RealtimeEvent` cloning and redundant JSON
/// serialization during fan-out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BroadcastEvent {
    /// Structured domain event inspected for auth re-validation and RBAC filtering.
    pub event: RealtimeEvent,
    /// Pre-serialized [`WsServerFrame::Event`] JSON text frame, shared via `O(1)` reference
    /// counting across all authorized WebSocket subscribers.
    ///
    /// `None` only if JSON serialization unexpectedly fails.
    pub frame_json: Option<Utf8Bytes>,
}

/// Borrowed serializer mirroring [`WsServerFrame::Event`] so [`EventHub::publish_in_workspace`]
/// can encode `&RealtimeEvent` without cloning.
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsEventFrameRef<'a> {
    Event { event: &'a RealtimeEvent },
}

/// Reason why an authenticated WebSocket connection slot could not be acquired.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConnectionLimitError {
    GlobalCap,
    PerUserCap,
}

/// RAII guard holding both a global authenticated WebSocket permit and a per-user slot.
pub(crate) struct AuthenticatedConnectionGuard {
    _global_permit: OwnedSemaphorePermit,
    user_id: Uuid,
    user_connections: Arc<Mutex<HashMap<Uuid, usize>>>,
    max_per_user: usize,
}

impl AuthenticatedConnectionGuard {
    /// Transfer this connection's per-user slot to `new_user_id` if an authenticated socket
    /// re-authenticates as a different user.
    pub(crate) fn transfer_user(&mut self, new_user_id: Uuid) -> bool {
        if self.user_id == new_user_id {
            return true;
        }
        let mut counts = self
            .user_connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let target_count = counts.get(&new_user_id).copied().unwrap_or(0);
        if target_count >= self.max_per_user {
            return false;
        }
        if let Some(prev) = counts.get_mut(&self.user_id) {
            if *prev <= 1 {
                counts.remove(&self.user_id);
            } else {
                *prev -= 1;
            }
        }
        counts.insert(new_user_id, target_count + 1);
        self.user_id = new_user_id;
        true
    }
}

impl Drop for AuthenticatedConnectionGuard {
    fn drop(&mut self) {
        let mut counts = self
            .user_connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = counts.get_mut(&self.user_id) {
            if *count <= 1 {
                counts.remove(&self.user_id);
            } else {
                *count -= 1;
            }
        }
    }
}

/// Broadcast hub fanning control-plane mutations out to all live WebSocket subscribers.
#[derive(Clone)]
pub struct EventHub {
    sender: broadcast::Sender<Arc<BroadcastEvent>>,
    notification_tx: mpsc::Sender<RealtimeEvent>,
    notification_rx: Arc<Mutex<Option<mpsc::Receiver<RealtimeEvent>>>>,
    notification_filter: Option<NotificationSubscriptionFilter>,
    next_seq: Arc<AtomicU64>,
    connections: Arc<Semaphore>,
    max_connections: usize,
    pre_auth_connections: Arc<Semaphore>,
    max_pre_auth_connections: usize,
    user_connections: Arc<Mutex<HashMap<Uuid, usize>>>,
    max_connections_per_user: usize,
    shutdown: CancellationToken,
    auth_recheck_interval: Duration,
}

impl fmt::Debug for EventHub {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EventHub")
            .field("subscribers", &self.sender.receiver_count())
            .field(
                "has_notification_filter",
                &self.notification_filter.is_some(),
            )
            .field("active_connections", &self.active_connections())
            .field("max_connections", &self.max_connections)
            .field(
                "active_pre_auth_connections",
                &self.active_pre_auth_connections(),
            )
            .field("max_pre_auth_connections", &self.max_pre_auth_connections)
            .field("max_connections_per_user", &self.max_connections_per_user)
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
    /// Construct a fresh [`EventHub`] with a bounded broadcast buffer, isolated pre-auth and
    /// authenticated connection caps, per-user cap, and graceful-shutdown [`CancellationToken`].
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(EVENT_CHANNEL_CAPACITY);
        let (notification_tx, notification_rx) = mpsc::channel(NOTIFICATION_QUEUE_CAPACITY);
        Self {
            sender,
            notification_tx,
            notification_rx: Arc::new(Mutex::new(Some(notification_rx))),
            notification_filter: None,
            next_seq: Arc::new(AtomicU64::new(1)),
            connections: Arc::new(Semaphore::new(DEFAULT_MAX_WS_CONNECTIONS)),
            max_connections: DEFAULT_MAX_WS_CONNECTIONS,
            pre_auth_connections: Arc::new(Semaphore::new(DEFAULT_MAX_WS_PRE_AUTH_CONNECTIONS)),
            max_pre_auth_connections: DEFAULT_MAX_WS_PRE_AUTH_CONNECTIONS,
            user_connections: Arc::new(Mutex::new(HashMap::new())),
            max_connections_per_user: DEFAULT_MAX_WS_CONNECTIONS_PER_USER,
            shutdown: CancellationToken::new(),
            auth_recheck_interval: DEFAULT_WS_AUTH_RECHECK_INTERVAL,
        }
    }

    /// Attach a store-owned [`NotificationSubscriptionFilter`] so
    /// [`EventHub::publish_in_workspace`] checks the atomic subscription bitmask in O(1) before
    /// cloning or enqueueing events onto the bounded notification queue.
    #[must_use]
    pub fn with_notification_filter(mut self, filter: NotificationSubscriptionFilter) -> Self {
        self.notification_filter = Some(filter);
        self
    }

    /// Override the maximum number of simultaneous authenticated WebSocket connections accepted by
    /// this hub.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_max_connections(mut self, max_connections: usize) -> Self {
        let capped = max_connections.max(1);
        self.max_connections = capped;
        self.connections = Arc::new(Semaphore::new(capped));
        self
    }

    /// Override the maximum number of simultaneous unauthenticated WebSocket handshakes awaiting
    /// in-band authentication.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_max_pre_auth_connections(mut self, max_pre_auth_connections: usize) -> Self {
        let capped = max_pre_auth_connections.max(1);
        self.max_pre_auth_connections = capped;
        self.pre_auth_connections = Arc::new(Semaphore::new(capped));
        self
    }

    /// Override the maximum number of simultaneous authenticated WebSocket connections per user.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_max_connections_per_user(mut self, max_connections_per_user: usize) -> Self {
        self.max_connections_per_user = max_connections_per_user.max(1);
        self
    }

    /// Attach a [`CancellationToken`] observed by every active WebSocket task during shutdown.
    #[must_use]
    pub fn with_shutdown_token(mut self, shutdown: CancellationToken) -> Self {
        self.shutdown = shutdown;
        self
    }

    /// Override the periodic server-side token expiry/revocation re-validation interval.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn with_auth_recheck_interval(mut self, interval: Duration) -> Self {
        self.auth_recheck_interval = interval.max(Duration::from_millis(10));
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

    /// Publish an explicitly instance-wide [`RealtimeEvent`] (`workspace_id: None`) to all
    /// currently connected subscribers.
    ///
    /// Callers emitting workspace-scoped event kinds MUST use [`EventHub::publish_in_workspace`]
    /// with `Some(workspace_id)` instead. Publishing never fails when zero subscribers are
    /// connected.
    pub fn publish_global(&self, draft: RealtimeEventDraft) -> RealtimeEvent {
        debug_assert!(
            draft.kind.is_instance_wide(),
            "workspace-scoped event kind {:?} must be published via EventHub::publish_in_workspace",
            draft.kind
        );
        self.publish_in_workspace(None, draft)
    }

    /// Publish a typed [`RealtimeEvent`] scoped to `workspace_id` (`None` for instance-wide
    /// events) to all currently connected subscribers.
    ///
    /// Publishing never fails when zero subscribers are connected.
    pub fn publish_in_workspace(
        &self,
        workspace_id: Option<Uuid>,
        draft: RealtimeEventDraft,
    ) -> RealtimeEvent {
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
            workspace_id,
            parent_id: draft.parent_id,
            route_context: draft.route_context.filter(|ctx| !ctx.is_empty()),
            summary: draft.summary,
            affected_user_ids: draft.affected_user_ids,
            severity: draft.severity,
        };
        if self.sender.receiver_count() > 0 {
            let frame_json = match serde_json::to_string(&WsEventFrameRef::Event { event: &event })
            {
                Ok(json) => Some(Utf8Bytes::from(json)),
                Err(err) => {
                    tracing::warn!(
                        event_id = %event.id,
                        seq = event.seq,
                        error = %err,
                        "failed to pre-serialize websocket event frame"
                    );
                    None
                }
            };
            let shared = Arc::new(BroadcastEvent {
                event: event.clone(),
                frame_json,
            });
            let _ = self.sender.send(shared);
        }
        // Forward published events into the bounded notification dispatch queue even when zero
        // WebSocket browser clients are connected, except delivery-recorded events (to prevent
        // recursive outbound delivery loops). When a store-owned subscription filter is attached,
        // skip cloning and enqueueing unsubscribed event kinds via an O(1) atomic mask lookup.
        let should_enqueue_notification = event.kind
            != RealtimeEventKind::NotificationDeliveryRecorded
            && self
                .notification_filter
                .as_ref()
                .is_none_or(|filter| filter.is_subscribed(event.kind));
        if should_enqueue_notification
            && let Err(mpsc::error::TrySendError::Full(_)) =
                self.notification_tx.try_send(event.clone())
        {
            tracing::warn!(
                event_id = %event.id,
                seq = event.seq,
                kind = ?event.kind,
                "notification dispatch queue is full; dropping outbound alert event"
            );
        }
        event
    }

    /// Take the single receiver half of the bounded in-process notification dispatch queue.
    ///
    /// Returns `None` if a background notification dispatcher has already claimed the receiver.
    pub fn take_notification_receiver(&self) -> Option<mpsc::Receiver<RealtimeEvent>> {
        self.notification_rx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    /// Subscribe to the live broadcast stream.
    pub fn subscribe(&self) -> broadcast::Receiver<Arc<BroadcastEvent>> {
        self.sender.subscribe()
    }

    /// Current active broadcast subscriber count.
    #[cfg(test)]
    fn subscriber_count(&self) -> usize {
        self.sender.receiver_count()
    }

    /// Current number of active authenticated WebSocket connections held against this hub's cap.
    #[must_use]
    pub fn active_connections(&self) -> usize {
        self.max_connections
            .saturating_sub(self.connections.available_permits())
    }

    /// Current number of unauthenticated WebSocket handshakes awaiting in-band authentication.
    #[must_use]
    pub fn active_pre_auth_connections(&self) -> usize {
        self.max_pre_auth_connections
            .saturating_sub(self.pre_auth_connections.available_permits())
    }

    /// Current number of active authenticated WebSocket connections held by `user_id`.
    #[cfg(any(test, feature = "test-support"))]
    #[must_use]
    pub fn active_connections_for_user(&self, user_id: Uuid) -> usize {
        self.user_connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&user_id)
            .copied()
            .unwrap_or(0)
    }

    pub(crate) fn has_authenticated_capacity(&self) -> bool {
        self.connections.available_permits() > 0
    }

    #[cfg(test)]
    pub(crate) fn try_acquire_connection(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.connections).try_acquire_owned().ok()
    }

    pub(crate) fn try_acquire_pre_auth_connection(&self) -> Option<OwnedSemaphorePermit> {
        Arc::clone(&self.pre_auth_connections)
            .try_acquire_owned()
            .ok()
    }

    pub(crate) fn try_acquire_authenticated_connection(
        &self,
        user_id: Uuid,
    ) -> std::result::Result<AuthenticatedConnectionGuard, ConnectionLimitError> {
        let global_permit = Arc::clone(&self.connections)
            .try_acquire_owned()
            .map_err(|_| ConnectionLimitError::GlobalCap)?;
        let mut counts = self
            .user_connections
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let current = counts.get(&user_id).copied().unwrap_or(0);
        if current >= self.max_connections_per_user {
            drop(global_permit);
            return Err(ConnectionLimitError::PerUserCap);
        }
        counts.insert(user_id, current + 1);
        Ok(AuthenticatedConnectionGuard {
            _global_permit: global_permit,
            user_id,
            user_connections: Arc::clone(&self.user_connections),
            max_per_user: self.max_connections_per_user,
        })
    }
}

/// Enforce deny-by-default per-subscriber workspace isolation and RBAC filtering on every
/// outgoing [`RealtimeEvent`].
pub fn can_receive_event(user: &AuthUser, event: &RealtimeEvent) -> bool {
    if event.kind.is_workspace_scoped() {
        if event.workspace_id != Some(user.workspace_id) {
            return false;
        }
    } else if let Some(event_ws_id) = event.workspace_id
        && event_ws_id != user.workspace_id
    {
        return false;
    }
    match event.kind {
        // Every active session needs fresh ML-KEM-768 / ML-DSA-65 public keys and worker fleet
        // liveness status immediately (matches authenticated access of /api/system/status).
        RealtimeEventKind::PqcKeysRotated | RealtimeEventKind::WorkerFleetUpdated => true,
        // Workspace lifecycle and membership mutations are platform-admin operations.
        // Affected users still trigger silent server-side session revalidation via
        // `affects_auth_state()` before this filter runs, so restricting event frame delivery to
        // platform admins prevents leaking foreign workspace metadata and `affected_user_ids`.
        RealtimeEventKind::WorkspaceCreated
        | RealtimeEventKind::WorkspaceUpdated
        | RealtimeEventKind::WorkspaceMembershipUpdated => user.is_platform_admin,
        RealtimeEventKind::SampleUnmasked => {
            user.has_any_permission(&[Permission::AuditRead, Permission::SamplesUnmask])
        }
        RealtimeEventKind::KeyCreated
        | RealtimeEventKind::KeyUpdated
        | RealtimeEventKind::KeyDeleted
        | RealtimeEventKind::KeyRotated => user.has_any_permission(&[
            Permission::KeysRead,
            Permission::KeysManage,
            Permission::AuditRead,
        ]),
        // Identity mutations are instance-wide platform-admin operations.
        // Affected users still trigger silent server-side session revalidation via
        // `affects_auth_state()` before this filter runs, so restricting event frame delivery to
        // platform admins prevents leaking cross-tenant identity metadata and `affected_user_ids`.
        RealtimeEventKind::UserCreated
        | RealtimeEventKind::UserUpdated
        | RealtimeEventKind::UserDeleted
        | RealtimeEventKind::UserPasswordReset
        | RealtimeEventKind::UserSessionsRevoked
        | RealtimeEventKind::RoleCreated
        | RealtimeEventKind::RoleUpdated
        | RealtimeEventKind::RoleDeleted
        | RealtimeEventKind::GroupCreated
        | RealtimeEventKind::GroupUpdated
        | RealtimeEventKind::GroupDeleted => {
            user.is_platform_admin
                && user.has_any_permission(&[
                    Permission::UsersManage,
                    Permission::RolesManage,
                    Permission::AuditRead,
                ])
        }
        RealtimeEventKind::NotificationChannelCreated
        | RealtimeEventKind::NotificationChannelUpdated
        | RealtimeEventKind::NotificationChannelDeleted
        | RealtimeEventKind::NotificationDeliveryRecorded => {
            user.has_permission(Permission::NotificationsManage)
        }
        RealtimeEventKind::ConnectionCreated
        | RealtimeEventKind::ConnectionUpdated
        | RealtimeEventKind::ConnectionDeleted
        | RealtimeEventKind::SinkCreated
        | RealtimeEventKind::SinkUpdated
        | RealtimeEventKind::SinkDeleted
        | RealtimeEventKind::SnapshotDiscovered
        | RealtimeEventKind::DiscoveryJobUpdated
        | RealtimeEventKind::ProbeJobUpdated
        | RealtimeEventKind::SchemaDriftDetected
        | RealtimeEventKind::SchemaDriftBreaking
        | RealtimeEventKind::SchemaDriftNonBreaking
        | RealtimeEventKind::CatalogDocUpdated
        | RealtimeEventKind::ClassificationReviewed
        | RealtimeEventKind::ClassificationRulePackCreated
        | RealtimeEventKind::ClassificationRulePackUpdated
        | RealtimeEventKind::ClassificationRulePackDeleted
        | RealtimeEventKind::TransformPresetCreated
        | RealtimeEventKind::TransformPresetUpdated
        | RealtimeEventKind::TransformPresetDeleted
        | RealtimeEventKind::PolicyCreated
        | RealtimeEventKind::PolicyUpdated
        | RealtimeEventKind::PolicyArchived
        | RealtimeEventKind::PolicyRestored
        | RealtimeEventKind::PolicyVersionCreated
        | RealtimeEventKind::PolicyVersionSubmitted
        | RealtimeEventKind::PolicyVersionApproved
        | RealtimeEventKind::PolicyVersionRejected
        | RealtimeEventKind::PipelineCreated
        | RealtimeEventKind::PipelineUpdated
        | RealtimeEventKind::PipelineDeleted
        | RealtimeEventKind::PipelineFailureWarning
        | RealtimeEventKind::PipelineAutoDisabled
        | RealtimeEventKind::RunStarted
        | RealtimeEventKind::RunUpdated
        | RealtimeEventKind::RunCommitted
        | RealtimeEventKind::RunFailed
        | RealtimeEventKind::RunAborted => user.has_permission(Permission::CatalogRead),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedOrigin {
    is_https: bool,
    host: String,
    explicit_port: Option<u16>,
}

impl ParsedOrigin {
    const fn default_port(&self) -> u16 {
        if self.is_https { 443 } else { 80 }
    }

    pub(crate) fn effective_port(&self) -> u16 {
        self.explicit_port.unwrap_or_else(|| self.default_port())
    }

    pub(crate) fn matches_origin(&self, other: &Self) -> bool {
        self.is_https == other.is_https
            && self.host.eq_ignore_ascii_case(&other.host)
            && self.effective_port() == other.effective_port()
    }

    pub(crate) fn to_normalized_string(&self) -> String {
        let scheme = if self.is_https { "https" } else { "http" };
        let host = self.host.to_ascii_lowercase();
        let port = self.effective_port();
        if port == self.default_port() {
            format!("{scheme}://{host}")
        } else {
            format!("{scheme}://{host}:{port}")
        }
    }
}

struct ParsedHost {
    host: String,
    port: Option<u16>,
}

pub(crate) fn parse_origin(raw: &str) -> Option<ParsedOrigin> {
    if raw.is_empty() || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let (scheme, rest) = raw.split_once("://")?;
    let is_https = if scheme.eq_ignore_ascii_case("https") {
        true
    } else if scheme.eq_ignore_ascii_case("http") {
        false
    } else {
        return None;
    };
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('\\')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.contains('"')
        || rest.contains('\'')
        || rest.ends_with(':')
    {
        return None;
    }
    let (host_part, explicit_port) = if rest.starts_with('[') {
        let close = rest.find(']')?;
        let host = &rest[..=close];
        let tail = &rest[close + 1..];
        let port = if tail.is_empty() {
            None
        } else {
            let port_str = tail.strip_prefix(':')?;
            if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let parsed = port_str.parse::<u16>().ok()?;
            if parsed == 0 {
                return None;
            }
            Some(parsed)
        };
        (host, port)
    } else {
        if rest.contains('[') || rest.contains(']') {
            return None;
        }
        if let Some((host, port_str)) = rest.split_once(':') {
            if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let parsed = port_str.parse::<u16>().ok()?;
            if parsed == 0 {
                return None;
            }
            (host, Some(parsed))
        } else {
            (rest, None)
        }
    };
    if host_part.is_empty() {
        return None;
    }
    let authority = Authority::try_from(rest).ok()?;
    if authority.host().is_empty() || authority.port_u16() != explicit_port {
        return None;
    }
    Some(ParsedOrigin {
        is_https,
        host: authority.host().to_owned(),
        explicit_port,
    })
}

fn parse_host(raw: &str) -> Option<ParsedHost> {
    if raw.is_empty()
        || raw.contains('@')
        || raw.ends_with(':')
        || raw.bytes().any(|b| b.is_ascii_whitespace())
    {
        return None;
    }
    let authority = Authority::try_from(raw).ok()?;
    if authority.host().is_empty() {
        return None;
    }
    if authority.port().is_some() && authority.port_u16().is_none() {
        return None;
    }
    Some(ParsedHost {
        host: authority.host().to_owned(),
        port: authority.port_u16(),
    })
}

/// Validate the WebSocket upgrade `Origin` header against `allowed_origins` and the request `Host`.
///
/// - Requests omitting `Origin` (non-browser clients) are allowed.
/// - Duplicate, malformed, non-HTTP(S), or `null` `Origin` headers are rejected.
/// - Present `Origin` headers are accepted if they match an entry in `allowed_origins` or match
///   the request `Host` header (allowing both `http` and `https` schemes for the matching host and
///   port behind TLS-terminating reverse proxies).
fn is_allowed_ws_origin(headers: &HeaderMap, allowed_origins: &[HeaderValue]) -> bool {
    let mut origin_headers = headers.get_all(header::ORIGIN).iter();
    let Some(origin_hv) = origin_headers.next() else {
        return true;
    };
    if origin_headers.next().is_some() {
        return false;
    }
    let Ok(origin_str) = origin_hv.to_str() else {
        return false;
    };
    let Some(origin) = parse_origin(origin_str) else {
        return false;
    };

    if allowed_origins.iter().any(|allowed| {
        allowed == origin_hv
            || allowed
                .to_str()
                .ok()
                .and_then(parse_origin)
                .is_some_and(|parsed| origin.matches_origin(&parsed))
    }) {
        return true;
    }

    let mut host_headers = headers.get_all(header::HOST).iter();
    let Some(host_hv) = host_headers.next() else {
        return false;
    };
    if host_headers.next().is_some() {
        return false;
    }
    let Ok(host_str) = host_hv.to_str() else {
        return false;
    };
    let Some(host) = parse_host(host_str) else {
        return false;
    };

    if !origin.host.eq_ignore_ascii_case(&host.host) {
        return false;
    }

    match host.port {
        Some(host_port) => origin.effective_port() == host_port,
        None => {
            origin.explicit_port.is_none() || origin.explicit_port == Some(origin.default_port())
        }
    }
}

/// Axum upgrade handler for `GET /api/events/ws`.
pub async fn ws_events_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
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

    if !is_allowed_ws_origin(&headers, &state.allowed_origins) {
        return ServerError::Forbidden("websocket origin not allowed".to_owned()).into_response();
    }

    if !state.events.has_authenticated_capacity() {
        return ServerError::TooManyRequests(
            "websocket connection limit exceeded; retry shortly".to_owned(),
        )
        .into_response();
    }

    let Some(pre_auth_permit) = state.events.try_acquire_pre_auth_connection() else {
        return ServerError::TooManyRequests(
            "websocket pre-authentication handshake limit exceeded; retry shortly".to_owned(),
        )
        .into_response();
    };

    ws.max_message_size(WS_MAX_MESSAGE_SIZE)
        .max_frame_size(WS_MAX_FRAME_SIZE)
        .on_upgrade(move |socket| handle_ws_connection(socket, state, pre_auth_permit))
}

async fn send_frame<S>(sink: &mut S, frame: &WsServerFrame) -> bool
where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    let Ok(payload) = serde_json::to_string(frame) else {
        return false;
    };
    send_text_frame(sink, payload.into()).await
}

async fn send_text_frame<S>(sink: &mut S, payload: Utf8Bytes) -> bool
where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    sink.send(Message::Text(payload)).await.is_ok()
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

async fn close_workspace_forbidden<S>(
    sink: &mut S,
    frame: &WsServerFrame,
    close_reason: &'static str,
) where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    let _ = send_frame(sink, frame).await;
    close_with_code(sink, WS_CLOSE_WORKSPACE_FORBIDDEN, close_reason).await;
}

enum InitialAuthError {
    Shutdown,
    Unauthorized(String),
    WorkspaceForbidden(String),
    Transient(String),
}

async fn await_initial_auth<R>(
    receiver: &mut R,
    state: &AppState,
    shutdown: &CancellationToken,
) -> std::result::Result<(AuthUser, [u8; 32]), InitialAuthError>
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

    let WsClientFrame::Auth {
        token,
        workspace_id,
    } = frame
    else {
        return Err(InitialAuthError::Unauthorized(
            "first websocket frame must be an auth frame".to_owned(),
        ));
    };

    let inactivity_timeout_secs = state
        .runtime_settings_snapshot()
        .session_inactivity_timeout_secs;
    let auth_user = match authenticate_bearer_token(
        state.store.as_ref(),
        token.expose_secret().as_str(),
        inactivity_timeout_secs,
    )
    .await
    {
        Ok(u) => u,
        Err(ServerError::Unauthorized(msg)) => return Err(InitialAuthError::Unauthorized(msg)),
        Err(other) => return Err(InitialAuthError::Transient(other.to_string())),
    };

    let scoped_user = match state
        .store
        .resolve_workspace_context(&auth_user, workspace_id.as_deref())
        .await
    {
        Ok(u) => u,
        Err(ServerError::Forbidden(msg)) => {
            return Err(InitialAuthError::WorkspaceForbidden(msg));
        }
        Err(ServerError::Unauthorized(msg)) => {
            return Err(InitialAuthError::Unauthorized(msg));
        }
        Err(other) => return Err(InitialAuthError::Transient(other.to_string())),
    };

    let token_hash = hash_bearer_token(&token);
    Ok((scoped_user, token_hash))
}

/// Re-validate the active bearer token hash and live permissions against `state.store`.
///
/// Returns `true` if the connection remains authorized and open, or `false` after sending the
/// appropriate termination frame (`SessionRevoked` + `4401` on revocation/expiry/downgrade, or
/// `1011` on transient verification failure).
async fn revalidate_ws_session<S>(
    ws_tx: &mut S,
    state: &AppState,
    current_user: &mut AuthUser,
    token_hash: &[u8; 32],
) -> bool
where
    S: futures::Sink<Message, Error = axum::Error> + Unpin,
{
    let inactivity_timeout_secs = state
        .runtime_settings_snapshot()
        .session_inactivity_timeout_secs;
    match authenticate_token_hash(
        state.store.as_ref(),
        token_hash,
        inactivity_timeout_secs,
        false,
    )
    .await
    {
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
        Ok(fresh_base_user) => {
            let active_ws = current_user.workspace_id.to_string();
            let fresh_user = match state
                .store
                .resolve_workspace_context(&fresh_base_user, Some(active_ws.as_str()))
                .await
            {
                Ok(u) => u,
                Err(ServerError::Forbidden(_)) => {
                    close_workspace_forbidden(
                        ws_tx,
                        &WsServerFrame::WorkspaceAccessRevoked {
                            reason:
                                "Your access to this workspace was revoked by an administrator."
                                    .to_owned(),
                        },
                        "workspace access revoked",
                    )
                    .await;
                    return false;
                }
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
                    return false;
                }
                Err(other) => {
                    tracing::warn!(
                        user_id = %current_user.id(),
                        error = %other,
                        "transient error re-validating workspace context; closing socket"
                    );
                    close_with_code(
                        ws_tx,
                        WS_CLOSE_INTERNAL_ERROR,
                        "temporary verification error",
                    )
                    .await;
                    return false;
                }
            };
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
    pre_auth_permit: OwnedSemaphorePermit,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let shutdown = state.events.shutdown_token();

    let (mut current_user, mut token_hash) =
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
            Err(InitialAuthError::WorkspaceForbidden(message)) => {
                close_workspace_forbidden(
                    &mut ws_tx,
                    &WsServerFrame::Error {
                        code: "workspace_forbidden".to_owned(),
                        message,
                    },
                    "workspace access denied",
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

    // Promote from a bounded pre-auth handshake slot to an authenticated connection slot
    // (enforcing both the global authenticated cap and per-user cap) and release the pre-auth
    // permit immediately.
    let auth_guard_result = state
        .events
        .try_acquire_authenticated_connection(current_user.id());
    drop(pre_auth_permit);
    let mut auth_guard = match auth_guard_result {
        Ok(guard) => guard,
        Err(ConnectionLimitError::GlobalCap) => {
            let _ = send_frame(
                &mut ws_tx,
                &WsServerFrame::Error {
                    code: "too_many_requests".to_owned(),
                    message: "websocket connection limit exceeded; retry shortly".to_owned(),
                },
            )
            .await;
            close_with_code(
                &mut ws_tx,
                WS_CLOSE_TRY_AGAIN_LATER,
                "connection limit exceeded",
            )
            .await;
            return;
        }
        Err(ConnectionLimitError::PerUserCap) => {
            let _ = send_frame(
                &mut ws_tx,
                &WsServerFrame::Error {
                    code: "too_many_requests".to_owned(),
                    message: "per-user websocket connection limit exceeded; retry shortly"
                        .to_owned(),
                },
            )
            .await;
            close_with_code(
                &mut ws_tx,
                WS_CLOSE_TRY_AGAIN_LATER,
                "per-user connection limit exceeded",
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
            user: current_user.profile.clone(),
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

    loop {
        tokio::select! {
            biased;
            () = shutdown.cancelled() => {
                close_with_code(&mut ws_tx, WS_CLOSE_GOING_AWAY, "server shutting down").await;
                break;
            }
            _ = recheck_interval.tick() => {
                if !revalidate_ws_session(&mut ws_tx, &state, &mut current_user, &token_hash).await
                {
                    break;
                }
                recheck_interval.reset();
            }
            recv = events_rx.recv() => {
                match recv {
                    Ok(shared) => {
                        if shared.event.kind.affects_auth_state()
                            && auth_event_targets_user(&shared.event, current_user.id())
                        {
                            if !revalidate_ws_session(
                                &mut ws_tx,
                                &state,
                                &mut current_user,
                                &token_hash,
                            )
                            .await
                            {
                                break;
                            }
                            recheck_interval.reset();
                        }

                        if can_receive_event(&current_user, &shared.event) {
                            match shared.frame_json.as_ref() {
                                Some(frame_json) => {
                                    if !send_text_frame(&mut ws_tx, frame_json.clone()).await {
                                        break;
                                    }
                                }
                                None => {
                                    tracing::warn!(
                                        event_id = %shared.event.id,
                                        seq = shared.event.seq,
                                        "skipping websocket event with missing pre-serialized payload"
                                    );
                                }
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        // A skipped event may have been a session revocation or permission downgrade:
                        // always re-validate the bearer token hash before notifying the client to resync.
                        if !revalidate_ws_session(
                            &mut ws_tx,
                            &state,
                            &mut current_user,
                            &token_hash,
                        )
                        .await
                        {
                            break;
                        }
                        recheck_interval.reset();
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
                                if !revalidate_ws_session(
                                    &mut ws_tx,
                                    &state,
                                    &mut current_user,
                                    &token_hash,
                                )
                                .await
                                {
                                    break;
                                }
                                recheck_interval.reset();
                                if !send_frame(&mut ws_tx, &WsServerFrame::Pong).await {
                                    break;
                                }
                            }
                            Ok(WsClientFrame::Auth {
                                token,
                                workspace_id,
                            }) => {
                                let inactivity_timeout_secs = state
                                    .runtime_settings_snapshot()
                                    .session_inactivity_timeout_secs;
                                match authenticate_bearer_token(
                                    state.store.as_ref(),
                                    token.expose_secret().as_str(),
                                    inactivity_timeout_secs,
                                )
                                .await
                                {
                                    Ok(fresh_base_user) => {
                                        let fresh_user = match state
                                            .store
                                            .resolve_workspace_context(
                                                &fresh_base_user,
                                                workspace_id.as_deref(),
                                            )
                                            .await
                                        {
                                            Ok(u) => u,
                                            Err(ServerError::Forbidden(msg)) => {
                                                close_workspace_forbidden(
                                                    &mut ws_tx,
                                                    &WsServerFrame::WorkspaceAccessRevoked {
                                                        reason: msg,
                                                    },
                                                    "workspace access denied",
                                                )
                                                .await;
                                                break;
                                            }
                                            Err(ServerError::Unauthorized(msg)) => {
                                                close_unauthorized(
                                                    &mut ws_tx,
                                                    &WsServerFrame::SessionRevoked { reason: msg },
                                                    "session revoked",
                                                )
                                                .await;
                                                break;
                                            }
                                            Err(other) => {
                                                tracing::warn!(
                                                    user_id = %current_user.id(),
                                                    error = %other,
                                                    "transient error resolving workspace context on ws re-auth"
                                                );
                                                close_with_code(
                                                    &mut ws_tx,
                                                    WS_CLOSE_INTERNAL_ERROR,
                                                    "temporary verification error",
                                                )
                                                .await;
                                                break;
                                            }
                                        };
                                        if !auth_guard.transfer_user(fresh_user.id()) {
                                            let _ = send_frame(
                                                &mut ws_tx,
                                                &WsServerFrame::Error {
                                                    code: "too_many_requests".to_owned(),
                                                    message: "per-user websocket connection limit exceeded; retry shortly"
                                                        .to_owned(),
                                                },
                                            )
                                            .await;
                                            close_with_code(
                                                &mut ws_tx,
                                                WS_CLOSE_TRY_AGAIN_LATER,
                                                "per-user connection limit exceeded",
                                            )
                                            .await;
                                            break;
                                        }
                                        current_user = fresh_user;
                                        token_hash = hash_bearer_token(&token);
                                        recheck_interval.reset();
                                        if !send_frame(
                                            &mut ws_tx,
                                            &WsServerFrame::Authenticated {
                                                user_id: current_user.id(),
                                                connection_id,
                                                user: current_user.profile.clone(),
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
        AuthUser::interactive(UserProfile {
            active_workspace_id: None,
            is_platform_admin: false,
            id: Uuid::new_v4(),
            username: "test.user".to_owned(),
            display_name: "Test User".to_owned(),
            email: None,
            roles: vec!["viewer".to_owned()],
            groups: vec![],
            permissions: perms,
            permission_overrides: vec![],
            active: true,
            active_sessions: 1,
            auth_source: crate::models::AuthSource::Local,
            sso_issuer: None,
            provisioning_source: crate::models::ProvisioningSource::Local,
            scim_external_id: None,
            created_at: Timestamp::now(),
        })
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
        let workspace_admin = user_with_permissions(vec![
            Permission::CatalogRead,
            Permission::UsersManage,
            Permission::RolesManage,
            Permission::AuditRead,
        ]);
        let mut admin = user_with_permissions(vec![
            Permission::CatalogRead,
            Permission::UsersManage,
            Permission::RolesManage,
            Permission::KeysManage,
        ]);
        admin.is_platform_admin = true;
        admin.profile.is_platform_admin = true;

        let policy_ev = hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::PolicyVersionSubmitted,
                actor_id: None,
                actor_username: "alex.steward".to_owned(),
                actor_role: "data_steward".to_owned(),
                resource_kind: "policy_version".to_owned(),
                resource_id: "pol-1".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Submitted policy v2".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Info,
            },
        );
        assert_eq!(policy_ev.screen, "approvals");
        assert!(can_receive_event(&viewer, &policy_ev));
        assert!(can_receive_event(&approver, &policy_ev));

        let user_ev = hub.publish_global(RealtimeEventDraft {
            kind: RealtimeEventKind::UserCreated,
            actor_id: None,
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: "u-1".to_owned(),
            parent_id: None,
            route_context: None,
            summary: "Created user".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Success,
        });
        assert!(!can_receive_event(&viewer, &user_ev));
        assert!(!can_receive_event(&approver, &user_ev));
        assert!(!can_receive_event(&workspace_admin, &user_ev));
        assert!(can_receive_event(&admin, &user_ev));

        let unmask_ev = hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::SampleUnmasked,
                actor_id: None,
                actor_username: "morgan.approver".to_owned(),
                actor_role: "approver".to_owned(),
                resource_kind: "sample".to_owned(),
                resource_id: "s-1".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Audited unmask recorded".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Warning,
            },
        );
        assert!(!can_receive_event(&viewer, &unmask_ev));
        assert!(can_receive_event(&approver, &unmask_ev));
        assert!(!can_receive_event(&admin, &unmask_ev));

        let pqc_ev = hub.publish_global(RealtimeEventDraft {
            kind: RealtimeEventKind::PqcKeysRotated,
            actor_id: None,
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "pqc_key".to_owned(),
            resource_id: "pqc-kem-v2".to_owned(),
            parent_id: None,
            route_context: None,
            summary: "Rotated PQC keys".to_owned(),
            affected_user_ids: None,
            severity: EventSeverity::Warning,
        });
        assert_eq!(
            RealtimeEventKind::PqcKeysRotated.default_screen(),
            "security"
        );
        assert_eq!(pqc_ev.screen, "security");
        assert!(can_receive_event(&viewer, &pqc_ev));
        assert!(can_receive_event(&approver, &pqc_ev));
        assert!(can_receive_event(&admin, &pqc_ev));

        // Client auth frame debug redacts bearer token and round-trips through JSON.
        let auth_frame = WsClientFrame::Auth {
            workspace_id: None,
            token: secret_string("super-secret-bearer"),
        };
        let dbg = format!("{auth_frame:?}");
        assert!(dbg.contains("[REDACTED]"));
        assert!(!dbg.contains("super-secret-bearer"));
        let encoded = serde_json::to_string(&auth_frame).expect("serialize auth frame");
        let decoded: WsClientFrame =
            serde_json::from_str(&encoded).expect("deserialize auth frame");
        match decoded {
            WsClientFrame::Auth { token, .. } => {
                assert_eq!(token.expose_secret().as_str(), "super-secret-bearer");
            }
            WsClientFrame::Ping => panic!("expected Auth frame"),
        }
    }

    #[test]
    fn can_receive_event_fails_closed_for_unscoped_workspace_events_and_allows_global_events() {
        let hub = EventHub::new();
        let ws_a = Uuid::new_v4();
        let ws_b = Uuid::new_v4();

        let mut user_b = user_with_permissions(vec![
            Permission::CatalogRead,
            Permission::NotificationsManage,
            Permission::PipelinesManage,
            Permission::KeysManage,
            Permission::AuditRead,
            Permission::SamplesUnmask,
        ]);
        user_b.workspace_id = ws_b;
        user_b.profile.active_workspace_id = Some(ws_b);

        let mk_draft = |kind: RealtimeEventKind| RealtimeEventDraft {
            kind,
            actor_id: None,
            actor_username: "system:test".to_owned(),
            actor_role: "system:test".to_owned(),
            resource_kind: "resource".to_owned(),
            resource_id: Uuid::new_v4().to_string(),
            parent_id: None,
            route_context: None,
            summary: format!("test {kind:?}"),
            affected_user_ids: None,
            severity: EventSeverity::Info,
        };

        // Workspace-scoped event kinds MUST fail closed when workspace_id is None or mismatched,
        // even when the subscriber holds the matching role permission.
        for kind in [
            RealtimeEventKind::NotificationChannelCreated,
            RealtimeEventKind::NotificationChannelUpdated,
            RealtimeEventKind::NotificationChannelDeleted,
            RealtimeEventKind::NotificationDeliveryRecorded,
            RealtimeEventKind::RunStarted,
            RealtimeEventKind::RunFailed,
            RealtimeEventKind::PipelineUpdated,
            RealtimeEventKind::DiscoveryJobUpdated,
        ] {
            assert!(
                kind.is_workspace_scoped(),
                "{kind:?} should be workspace-scoped"
            );

            let unscoped = hub.publish_in_workspace(None, mk_draft(kind));
            assert!(
                !can_receive_event(&user_b, &unscoped),
                "{kind:?} with workspace_id=None must be rejected"
            );

            let foreign = hub.publish_in_workspace(Some(ws_a), mk_draft(kind));
            assert!(
                !can_receive_event(&user_b, &foreign),
                "{kind:?} from foreign workspace must be rejected"
            );

            let local = hub.publish_in_workspace(Some(ws_b), mk_draft(kind));
            assert!(
                can_receive_event(&user_b, &local),
                "{kind:?} from subscriber workspace should be delivered"
            );
        }

        // Explicitly instance-wide global events still deliver with workspace_id: None.
        for kind in [
            RealtimeEventKind::PqcKeysRotated,
            RealtimeEventKind::WorkerFleetUpdated,
        ] {
            assert!(kind.is_instance_wide(), "{kind:?} should be instance-wide");
            let global_ev = hub.publish_global(mk_draft(kind));
            assert_eq!(global_ev.workspace_id, None);
            assert!(
                can_receive_event(&user_b, &global_ev),
                "global {kind:?} must still reach authenticated subscribers"
            );
        }
    }

    #[test]
    fn can_receive_event_requires_platform_admin_for_identity_events() {
        let hub = EventHub::new();
        let ws_admin = user_with_permissions(vec![
            Permission::CatalogRead,
            Permission::UsersManage,
            Permission::RolesManage,
            Permission::AuditRead,
        ]);
        let mut platform_admin = user_with_permissions(vec![
            Permission::CatalogRead,
            Permission::UsersManage,
            Permission::RolesManage,
            Permission::AuditRead,
        ]);
        platform_admin.is_platform_admin = true;
        platform_admin.profile.is_platform_admin = true;

        let mut platform_admin_without_identity_perms =
            user_with_permissions(vec![Permission::CatalogRead]);
        platform_admin_without_identity_perms.is_platform_admin = true;
        platform_admin_without_identity_perms
            .profile
            .is_platform_admin = true;

        let identity_kinds = [
            RealtimeEventKind::UserCreated,
            RealtimeEventKind::UserUpdated,
            RealtimeEventKind::UserDeleted,
            RealtimeEventKind::UserPasswordReset,
            RealtimeEventKind::UserSessionsRevoked,
            RealtimeEventKind::RoleCreated,
            RealtimeEventKind::RoleUpdated,
            RealtimeEventKind::RoleDeleted,
            RealtimeEventKind::GroupCreated,
            RealtimeEventKind::GroupUpdated,
            RealtimeEventKind::GroupDeleted,
        ];

        for kind in identity_kinds {
            assert!(kind.is_instance_wide(), "{kind:?} should be instance-wide");
            let ev = hub.publish_global(RealtimeEventDraft {
                kind,
                actor_id: None,
                actor_username: "casey.admin".to_owned(),
                actor_role: "admin".to_owned(),
                resource_kind: "identity".to_owned(),
                resource_id: Uuid::new_v4().to_string(),
                parent_id: None,
                route_context: None,
                summary: format!("identity event {kind:?}"),
                affected_user_ids: None,
                severity: EventSeverity::Info,
            });
            assert!(
                !can_receive_event(&ws_admin, &ev),
                "non-platform-admin workspace admin must not receive {kind:?}"
            );
            assert!(
                !can_receive_event(&platform_admin_without_identity_perms, &ev),
                "platform admin without identity/audit permissions must not receive {kind:?}"
            );
            assert!(
                can_receive_event(&platform_admin, &ev),
                "platform admin with identity/audit permissions should receive {kind:?}"
            );
        }
    }

    #[test]
    fn auth_event_targets_user_respects_affected_user_ids() {
        let hub = EventHub::new();
        let target_id = Uuid::new_v4();
        let other_id = Uuid::new_v4();

        let targeted = hub.publish_global(RealtimeEventDraft {
            kind: RealtimeEventKind::UserUpdated,
            actor_id: None,
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: target_id.to_string(),
            parent_id: None,
            route_context: None,
            summary: "Updated single user".to_owned(),
            affected_user_ids: Some(vec![target_id]),
            severity: EventSeverity::Info,
        });
        assert!(auth_event_targets_user(&targeted, target_id));
        assert!(!auth_event_targets_user(&targeted, other_id));

        let global_role = hub.publish_global(RealtimeEventDraft {
            kind: RealtimeEventKind::RoleUpdated,
            actor_id: None,
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "role".to_owned(),
            resource_id: "role-1".to_owned(),
            parent_id: None,
            route_context: None,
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
            .with_auth_recheck_interval(Duration::from_millis(50));

        assert_eq!(hub.active_connections(), 0);
        assert_eq!(hub.auth_recheck_interval(), Duration::from_millis(50));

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

    #[test]
    fn ws_origin_validation_enforces_same_origin_and_allowlist() {
        let allowlist = vec![
            HeaderValue::from_static("http://127.0.0.1:5173"),
            HeaderValue::from_static("https://console.example.test"),
        ];

        // Non-browser client omitting Origin is allowed.
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8080"));
        assert!(is_allowed_ws_origin(&headers, &[]));

        // Same-origin HTTP and HTTPS (behind TLS-terminating reverse proxy) are allowed.
        for origin in ["http://127.0.0.1:8080", "https://127.0.0.1:8080"] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8080"));
            h.insert(header::ORIGIN, HeaderValue::from_static(origin));
            assert!(is_allowed_ws_origin(&h, &[]), "expected {origin} allowed");
        }

        // Default-port Host without explicit port accepts http/https default-port origins.
        for origin in [
            "https://unbak.example.test",
            "http://unbak.example.test",
            "https://UNBAK.EXAMPLE.TEST:443",
            "http://unbak.example.test:80",
        ] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, HeaderValue::from_static("unbak.example.test"));
            h.insert(header::ORIGIN, HeaderValue::from_static(origin));
            assert!(is_allowed_ws_origin(&h, &[]), "expected {origin} allowed");
        }

        // IPv6 same-origin matches.
        let mut ipv6 = HeaderMap::new();
        ipv6.insert(header::HOST, HeaderValue::from_static("[::1]:8080"));
        ipv6.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://[::1]:8080"),
        );
        assert!(is_allowed_ws_origin(&ipv6, &[]));

        // Explicit allow-listed origins are accepted even when Host differs.
        for origin in ["http://127.0.0.1:5173", "https://CONSOLE.EXAMPLE.TEST:443"] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8080"));
            h.insert(header::ORIGIN, HeaderValue::from_static(origin));
            assert!(
                is_allowed_ws_origin(&h, &allowlist),
                "expected allow-listed {origin} allowed"
            );
        }

        // Disallowed, mismatched-port, null, and malformed origins are rejected.
        for bad_origin in [
            "https://untrusted.example",
            "http://127.0.0.1:9090",
            "http://127.0.0.1",
            "null",
            "file:///tmp/index.html",
            "https://127.0.0.1:8080/path",
            "https://user@127.0.0.1:8080",
            "ws://127.0.0.1:8080",
        ] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8080"));
            h.insert(header::ORIGIN, HeaderValue::from_static(bad_origin));
            assert!(
                !is_allowed_ws_origin(&h, &allowlist),
                "expected {bad_origin} rejected"
            );
        }

        // Non-default port against portless Host is rejected.
        let mut non_default_port = HeaderMap::new();
        non_default_port.insert(header::HOST, HeaderValue::from_static("unbak.example.test"));
        non_default_port.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://unbak.example.test:8443"),
        );
        assert!(!is_allowed_ws_origin(&non_default_port, &[]));

        // Duplicate Origin headers are rejected.
        let mut dup = HeaderMap::new();
        dup.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8080"));
        dup.append(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:8080"),
        );
        dup.append(
            header::ORIGIN,
            HeaderValue::from_static("https://untrusted.example"),
        );
        assert!(!is_allowed_ws_origin(&dup, &allowlist));
    }

    #[test]
    fn event_hub_isolates_pre_auth_permits_and_enforces_per_user_cap() {
        let hub = EventHub::new()
            .with_max_connections(4)
            .with_max_pre_auth_connections(2)
            .with_max_connections_per_user(2);
        let user_a = Uuid::new_v4();
        let user_b = Uuid::new_v4();

        // Saturating pre-auth handshakes does not touch authenticated capacity.
        let pre1 = hub
            .try_acquire_pre_auth_connection()
            .expect("first pre-auth permit");
        let pre2 = hub
            .try_acquire_pre_auth_connection()
            .expect("second pre-auth permit");
        assert_eq!(hub.active_pre_auth_connections(), 2);
        assert_eq!(hub.active_connections(), 0);
        assert!(hub.has_authenticated_capacity());
        assert!(hub.try_acquire_pre_auth_connection().is_none());

        // Authenticated connections still acquire from the isolated authenticated pool.
        let a1 = hub
            .try_acquire_authenticated_connection(user_a)
            .expect("user_a conn 1");
        let a2 = hub
            .try_acquire_authenticated_connection(user_a)
            .expect("user_a conn 2");
        assert_eq!(hub.active_connections(), 2);
        assert_eq!(hub.active_connections_for_user(user_a), 2);
        assert!(matches!(
            hub.try_acquire_authenticated_connection(user_a),
            Err(ConnectionLimitError::PerUserCap)
        ));

        // Another user can still acquire remaining authenticated slots.
        let mut b1 = hub
            .try_acquire_authenticated_connection(user_b)
            .expect("user_b conn 1");
        assert_eq!(hub.active_connections(), 3);
        assert_eq!(hub.active_connections_for_user(user_b), 1);

        // Transferring to a user already at their cap fails without mutating counts.
        assert!(!b1.transfer_user(user_a));
        assert_eq!(hub.active_connections_for_user(user_a), 2);
        assert_eq!(hub.active_connections_for_user(user_b), 1);

        drop(a1);
        assert_eq!(hub.active_connections_for_user(user_a), 1);
        assert!(b1.transfer_user(user_a));
        assert_eq!(hub.active_connections_for_user(user_a), 2);
        assert_eq!(hub.active_connections_for_user(user_b), 0);

        drop(pre1);
        drop(pre2);
        drop(a2);
        drop(b1);
        assert_eq!(hub.active_pre_auth_connections(), 0);
        assert_eq!(hub.active_connections(), 0);
        assert_eq!(hub.active_connections_for_user(user_a), 0);
    }

    #[test]
    fn event_hub_preserializes_matching_json_and_shares_arc_across_subscribers() {
        let hub = EventHub::new();

        // Publishing with zero subscribers still increments sequence numbers without error.
        let idle_event = hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::ConnectionCreated,
                actor_id: None,
                actor_username: "alex.steward".to_owned(),
                actor_role: "data_steward".to_owned(),
                resource_kind: "connection".to_owned(),
                resource_id: "conn-idle".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Idle publish".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Info,
            },
        );
        assert_eq!(idle_event.seq, 1);

        let mut rx_a = hub.subscribe();
        let mut rx_b = hub.subscribe();
        assert_eq!(hub.subscriber_count(), 2);

        // Publish an event with all optional fields populated.
        let actor_id = Uuid::new_v4();
        let affected_id = Uuid::new_v4();
        let full_event = hub.publish_global(RealtimeEventDraft {
            kind: RealtimeEventKind::UserUpdated,
            actor_id: Some(actor_id),
            actor_username: "casey.admin".to_owned(),
            actor_role: "admin".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: affected_id.to_string(),
            parent_id: Some("tenant-1".to_owned()),
            route_context: Some(RealtimeEventRouteContext {
                connection_id: Some(Uuid::new_v4()),
                snapshot_id: Some(Uuid::new_v4()),
                table: Some("dbo.Patients".to_owned()),
                column: None,
                pipeline_id: None,
                environment: None,
            }),
            summary: "Updated synthetic user permissions".to_owned(),
            affected_user_ids: Some(vec![affected_id]),
            severity: EventSeverity::Warning,
        });

        let msg_a = rx_a.try_recv().expect("subscriber A receives full event");
        let msg_b = rx_b.try_recv().expect("subscriber B receives full event");
        assert!(Arc::ptr_eq(&msg_a, &msg_b));
        assert_eq!(msg_a.event, full_event);

        let expected_full = serde_json::to_string(&WsServerFrame::Event { event: full_event })
            .expect("serialize expected full event");
        assert_eq!(
            msg_a.frame_json.as_ref().map(Utf8Bytes::as_str),
            Some(expected_full.as_str())
        );

        // Publish an event with optional fields omitted (`None`).
        let sparse_event = hub.publish_in_workspace(
            Some(crate::models::DEFAULT_WORKSPACE_ID),
            RealtimeEventDraft {
                kind: RealtimeEventKind::PolicyCreated,
                actor_id: None,
                actor_username: "alex.steward".to_owned(),
                actor_role: "data_steward".to_owned(),
                resource_kind: "policy".to_owned(),
                resource_id: "pol-1".to_owned(),
                parent_id: None,
                route_context: None,
                summary: "Created policy".to_owned(),
                affected_user_ids: None,
                severity: EventSeverity::Success,
            },
        );

        let sparse_a = rx_a.try_recv().expect("subscriber A receives sparse event");
        let sparse_b = rx_b.try_recv().expect("subscriber B receives sparse event");
        assert!(Arc::ptr_eq(&sparse_a, &sparse_b));
        let expected_sparse = serde_json::to_string(&WsServerFrame::Event {
            event: sparse_event,
        })
        .expect("serialize expected sparse event");
        assert!(!expected_sparse.contains("route_context"));
        assert_eq!(
            sparse_a.frame_json.as_ref().map(Utf8Bytes::as_str),
            Some(expected_sparse.as_str())
        );
    }

    #[test]
    fn subscription_mask_supports_both_words_and_unique_event_indices() {
        let all_kinds = [
            RealtimeEventKind::ConnectionCreated,
            RealtimeEventKind::ConnectionUpdated,
            RealtimeEventKind::ConnectionDeleted,
            RealtimeEventKind::SinkCreated,
            RealtimeEventKind::SinkUpdated,
            RealtimeEventKind::SinkDeleted,
            RealtimeEventKind::SnapshotDiscovered,
            RealtimeEventKind::DiscoveryJobUpdated,
            RealtimeEventKind::ProbeJobUpdated,
            RealtimeEventKind::SchemaDriftDetected,
            RealtimeEventKind::SchemaDriftBreaking,
            RealtimeEventKind::SchemaDriftNonBreaking,
            RealtimeEventKind::CatalogDocUpdated,
            RealtimeEventKind::ClassificationReviewed,
            RealtimeEventKind::ClassificationRulePackCreated,
            RealtimeEventKind::ClassificationRulePackUpdated,
            RealtimeEventKind::ClassificationRulePackDeleted,
            RealtimeEventKind::TransformPresetCreated,
            RealtimeEventKind::TransformPresetUpdated,
            RealtimeEventKind::TransformPresetDeleted,
            RealtimeEventKind::SampleUnmasked,
            RealtimeEventKind::PolicyCreated,
            RealtimeEventKind::PolicyUpdated,
            RealtimeEventKind::PolicyArchived,
            RealtimeEventKind::PolicyRestored,
            RealtimeEventKind::PolicyVersionCreated,
            RealtimeEventKind::PolicyVersionSubmitted,
            RealtimeEventKind::PolicyVersionApproved,
            RealtimeEventKind::PolicyVersionRejected,
            RealtimeEventKind::PipelineCreated,
            RealtimeEventKind::PipelineUpdated,
            RealtimeEventKind::PipelineDeleted,
            RealtimeEventKind::PipelineFailureWarning,
            RealtimeEventKind::PipelineAutoDisabled,
            RealtimeEventKind::RunStarted,
            RealtimeEventKind::RunUpdated,
            RealtimeEventKind::RunCommitted,
            RealtimeEventKind::RunFailed,
            RealtimeEventKind::RunAborted,
            RealtimeEventKind::UserCreated,
            RealtimeEventKind::UserUpdated,
            RealtimeEventKind::UserDeleted,
            RealtimeEventKind::UserPasswordReset,
            RealtimeEventKind::UserSessionsRevoked,
            RealtimeEventKind::RoleCreated,
            RealtimeEventKind::RoleUpdated,
            RealtimeEventKind::RoleDeleted,
            RealtimeEventKind::GroupCreated,
            RealtimeEventKind::GroupUpdated,
            RealtimeEventKind::GroupDeleted,
            RealtimeEventKind::KeyCreated,
            RealtimeEventKind::KeyUpdated,
            RealtimeEventKind::KeyDeleted,
            RealtimeEventKind::KeyRotated,
            RealtimeEventKind::PqcKeysRotated,
            RealtimeEventKind::NotificationChannelCreated,
            RealtimeEventKind::NotificationChannelUpdated,
            RealtimeEventKind::NotificationChannelDeleted,
            RealtimeEventKind::NotificationDeliveryRecorded,
            RealtimeEventKind::WorkerFleetUpdated,
            RealtimeEventKind::WorkspaceCreated,
            RealtimeEventKind::WorkspaceUpdated,
            RealtimeEventKind::WorkspaceMembershipUpdated,
        ];
        assert_eq!(all_kinds.len(), RealtimeEventKind::COUNT);

        let mut seen = [false; RealtimeEventKind::COUNT];
        for kind in all_kinds {
            let idx = kind.index();
            assert!(idx < RealtimeEventKind::COUNT);
            assert!(!seen[idx], "duplicate index {idx} for {kind:?}");
            seen[idx] = true;
        }
        assert!(seen.into_iter().all(|v| v));

        // Verify both 64-bit words work (including bit >= 64 for future variant growth).
        let mut mask = NotificationSubscriptionMask::EMPTY;
        assert!(mask.is_empty());
        mask.insert(RealtimeEventKind::RunFailed);
        mask.insert_index(64);
        mask.insert_index(127);
        assert!(!mask.is_empty());
        assert!(mask.contains(RealtimeEventKind::RunFailed));
        assert!(!mask.contains(RealtimeEventKind::RunUpdated));
        assert!(mask.contains_index(64));
        assert!(mask.contains_index(127));
        assert!(!mask.contains_index(65));

        let atomic = Arc::new(AtomicNotificationSubscriptionMask::new(
            NotificationSubscriptionMask::EMPTY,
        ));
        let filter = NotificationSubscriptionFilter::new(Arc::clone(&atomic));
        assert!(!filter.is_subscribed(RealtimeEventKind::RunFailed));
        atomic.store(mask);
        assert!(filter.is_subscribed(RealtimeEventKind::RunFailed));
        assert!(!filter.is_subscribed(RealtimeEventKind::RunUpdated));
        assert_eq!(filter.mask(), mask);
    }

    #[test]
    fn event_hub_filters_unsubscribed_kinds_when_attached_and_passes_through_by_default() {
        let mk_draft = |kind: RealtimeEventKind| RealtimeEventDraft {
            kind,
            actor_id: None,
            actor_username: "system".to_owned(),
            actor_role: "operator".to_owned(),
            resource_kind: "run".to_owned(),
            resource_id: "run-1".to_owned(),
            parent_id: None,
            route_context: None,
            summary: format!("event {kind:?}"),
            affected_user_ids: None,
            severity: EventSeverity::Info,
        };

        // 1. Default EventHub::new() keeps pass-through behavior (except NotificationDeliveryRecorded).
        let unfiltered = EventHub::new();
        let mut unfiltered_rx = unfiltered.take_notification_receiver().expect("rx");
        let default_ws = Some(crate::models::DEFAULT_WORKSPACE_ID);
        unfiltered.publish_in_workspace(default_ws, mk_draft(RealtimeEventKind::RunUpdated));
        unfiltered.publish_in_workspace(
            default_ws,
            mk_draft(RealtimeEventKind::NotificationDeliveryRecorded),
        );
        let received = unfiltered_rx
            .try_recv()
            .expect("unfiltered enqueues RunUpdated");
        assert_eq!(received.kind, RealtimeEventKind::RunUpdated);
        assert!(
            unfiltered_rx.try_recv().is_err(),
            "NotificationDeliveryRecorded must never be enqueued"
        );

        // 2. Filtered EventHub skips unsubscribed event kinds and only enqueues subscribed ones.
        let mut mask = NotificationSubscriptionMask::EMPTY;
        mask.insert(RealtimeEventKind::RunFailed);
        mask.insert(RealtimeEventKind::NotificationDeliveryRecorded);
        let atomic = Arc::new(AtomicNotificationSubscriptionMask::new(mask));
        let filtered = EventHub::new()
            .with_notification_filter(NotificationSubscriptionFilter::new(Arc::clone(&atomic)));
        let mut filtered_rx = filtered.take_notification_receiver().expect("rx");

        // Publish more than NOTIFICATION_QUEUE_CAPACITY unsubscribed events.
        for _ in 0..(NOTIFICATION_QUEUE_CAPACITY * 2) {
            filtered.publish_in_workspace(default_ws, mk_draft(RealtimeEventKind::RunUpdated));
            filtered.publish_global(mk_draft(RealtimeEventKind::WorkerFleetUpdated));
        }
        // Even if NotificationDeliveryRecorded bit were set, loop prevention still blocks it.
        filtered.publish_in_workspace(
            default_ws,
            mk_draft(RealtimeEventKind::NotificationDeliveryRecorded),
        );
        assert!(
            filtered_rx.try_recv().is_err(),
            "no unsubscribed or delivery-recorded events should be enqueued"
        );

        // Subscribed event is enqueued cleanly with full queue headroom.
        filtered.publish_in_workspace(default_ws, mk_draft(RealtimeEventKind::RunFailed));
        let alert = filtered_rx.try_recv().expect("RunFailed must be enqueued");
        assert_eq!(alert.kind, RealtimeEventKind::RunFailed);
        assert!(filtered_rx.try_recv().is_err());
    }

    #[test]
    fn authenticated_frame_serializes_fresh_user_profile() {
        let auth_user = user_with_permissions(vec![
            Permission::CatalogRead,
            Permission::AuditRead,
            Permission::PipelinesManage,
        ]);
        let connection_id = Uuid::new_v4();
        let frame = WsServerFrame::Authenticated {
            user_id: auth_user.id(),
            connection_id,
            user: auth_user.profile.clone(),
        };

        let json = serde_json::to_string(&frame).expect("serialize Authenticated frame");
        let parsed: WsServerFrame =
            serde_json::from_str(&json).expect("deserialize Authenticated frame");
        match parsed {
            WsServerFrame::Authenticated {
                user_id,
                connection_id: parsed_conn_id,
                user,
            } => {
                assert_eq!(user_id, auth_user.id());
                assert_eq!(parsed_conn_id, connection_id);
                assert_eq!(user.id, auth_user.profile.id);
                assert_eq!(user.username, auth_user.profile.username);
                assert_eq!(user.roles, auth_user.profile.roles);
                assert_eq!(user.permissions, auth_user.profile.permissions);
            }
            other => panic!("expected Authenticated frame, got {other:?}"),
        }
    }
}
