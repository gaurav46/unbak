//! Domain models and HTTP request/response DTOs for `unbak-server`.
//!
//! Sensitive inputs (passwords, tokens, secret plaintext, unmasked samples) are kept out of logs
//! and response envelopes unless explicitly authorized and audited (e.g. Approver sample unmask).

use std::collections::BTreeMap;
use std::fmt;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

pub use unbak_classify::{ColumnRule, ColumnTypeClass, RulePack};
pub use unbak_core::DestinationNamespaceMode;
pub use unbak_keys::{ExternalBackendHealth, PqcEncryptedEnvelope, SecretStorageBackend};
pub use unbak_policy::{
    CustomCategoryValue, FakeKind, FiniteF64, GeneralizeMode, IncrementalReplicationMethod,
    IncrementalWriteStrategy, NoMatchFallback, NoiseMode, NullReferenceBehavior,
    ParseErrorFallback, WalDeleteMode,
};
use unbak_types::LogicalType;

/// Granular control-plane permissions evaluated deny-by-default (ADR 0006 & ADR 0012).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum Permission {
    /// Browse connections, sinks, snapshots, catalog tables/columns, policies, pipelines, runs, and lineage.
    #[serde(rename = "catalog:read")]
    CatalogRead,
    /// Create and manage source connections and target sinks.
    #[serde(rename = "connections:manage")]
    ConnectionsManage,
    /// Create or update data-dictionary documentation entries.
    #[serde(rename = "docs:write")]
    DocsWrite,
    /// Accept, reject, or override column sensitivity classifications.
    #[serde(rename = "classifications:review")]
    ClassificationsReview,
    /// Create, edit, enable/disable, and delete custom sensitivity classification rule packs.
    #[serde(rename = "classifications:rules_manage")]
    ClassificationsRulesManage,
    /// Inspect masked sample previews during classification review.
    #[serde(rename = "samples:view_masked")]
    SamplesViewMasked,
    /// Unmask sensitive sample values (high-risk; requires justification and PQC-signed audit trail).
    #[serde(rename = "samples:unmask")]
    SamplesUnmask,
    /// Author policies, create draft versions, and submit versions for four-eyes review.
    #[serde(rename = "policies:author")]
    PoliciesAuthor,
    /// Approve or reject policy versions (high-risk; unconditionally enforces four-eyes separation).
    #[serde(rename = "policies:approve")]
    PoliciesApprove,
    /// Create and configure data pipelines bound to approved policies.
    #[serde(rename = "pipelines:manage")]
    PipelinesManage,
    /// Run deterministic pipeline dry-runs and cost estimates.
    #[serde(rename = "pipelines:dry_run")]
    PipelinesDryRun,
    /// Start, commit, and abort pipeline runs within a workspace.
    #[serde(rename = "runs:execute")]
    RunsExecute,
    /// Enable per-run diagnostic logging and view or download unredacted diagnostic run logs (high-risk; audited).
    #[serde(rename = "runs:diagnostic_logs")]
    RunsDiagnosticLogs,
    /// Lease, heartbeat, log, complete, and fail probe, discovery, and partition jobs across all workspaces (platform-scoped; high-risk).
    #[serde(rename = "worker:execute")]
    WorkerExecute,
    /// List envelope-encrypted secret metadata references (never plaintext).
    #[serde(rename = "keys:read")]
    KeysRead,
    /// Create or rotate envelope-encrypted secrets and Post-Quantum Cryptography keys (high-risk).
    #[serde(rename = "keys:manage")]
    KeysManage,
    /// Inspect and cryptographically verify the tamper-evident audit log.
    #[serde(rename = "audit:read")]
    AuditRead,
    /// Create, update, deactivate, delete users, reset passwords, and revoke sessions (high-risk).
    #[serde(rename = "users:manage")]
    UsersManage,
    /// Create, update, and delete roles and edit granular role permission matrices (high-risk).
    #[serde(rename = "roles:manage")]
    RolesManage,
    /// Create, edit, test, toggle, and delete outbound Slack and webhook alert channels and inspect deliveries.
    #[serde(rename = "notifications:manage")]
    NotificationsManage,
    /// Override and reset live runtime environment settings without restarting the control plane (high-risk).
    #[serde(rename = "system:settings_manage")]
    SystemSettingsManage,
}

impl Permission {
    /// All 21 control-plane and platform worker permissions in canonical display order.
    pub const ALL: [Self; 21] = [
        Self::CatalogRead,
        Self::ConnectionsManage,
        Self::DocsWrite,
        Self::ClassificationsReview,
        Self::ClassificationsRulesManage,
        Self::SamplesViewMasked,
        Self::SamplesUnmask,
        Self::PoliciesAuthor,
        Self::PoliciesApprove,
        Self::PipelinesManage,
        Self::PipelinesDryRun,
        Self::RunsExecute,
        Self::RunsDiagnosticLogs,
        Self::WorkerExecute,
        Self::KeysRead,
        Self::KeysManage,
        Self::AuditRead,
        Self::UsersManage,
        Self::RolesManage,
        Self::NotificationsManage,
        Self::SystemSettingsManage,
    ];

    /// Canonical colon-namespaced permission identifier persisted in PostgreSQL and OpenAPI.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CatalogRead => "catalog:read",
            Self::ConnectionsManage => "connections:manage",
            Self::DocsWrite => "docs:write",
            Self::ClassificationsReview => "classifications:review",
            Self::ClassificationsRulesManage => "classifications:rules_manage",
            Self::SamplesViewMasked => "samples:view_masked",
            Self::SamplesUnmask => "samples:unmask",
            Self::PoliciesAuthor => "policies:author",
            Self::PoliciesApprove => "policies:approve",
            Self::PipelinesManage => "pipelines:manage",
            Self::PipelinesDryRun => "pipelines:dry_run",
            Self::RunsExecute => "runs:execute",
            Self::RunsDiagnosticLogs => "runs:diagnostic_logs",
            Self::WorkerExecute => "worker:execute",
            Self::KeysRead => "keys:read",
            Self::KeysManage => "keys:manage",
            Self::AuditRead => "audit:read",
            Self::UsersManage => "users:manage",
            Self::RolesManage => "roles:manage",
            Self::NotificationsManage => "notifications:manage",
            Self::SystemSettingsManage => "system:settings_manage",
        }
    }

    /// Logical functional category for grouping in the Admin UI permission matrix.
    pub const fn category(self) -> &'static str {
        match self {
            Self::CatalogRead | Self::ConnectionsManage | Self::DocsWrite => "Catalog & Sources",
            Self::ClassificationsReview
            | Self::ClassificationsRulesManage
            | Self::SamplesViewMasked
            | Self::SamplesUnmask => "Classification & Samples",
            Self::PoliciesAuthor | Self::PoliciesApprove => "Governance & Policies",
            Self::PipelinesManage
            | Self::PipelinesDryRun
            | Self::RunsExecute
            | Self::RunsDiagnosticLogs
            | Self::WorkerExecute => "Pipelines & Execution",
            Self::KeysRead | Self::KeysManage | Self::AuditRead | Self::NotificationsManage => {
                "Keys & Audit"
            }
            Self::UsersManage | Self::RolesManage | Self::SystemSettingsManage => "Administration",
        }
    }

    /// Short human-readable label.
    pub const fn label(self) -> &'static str {
        match self {
            Self::CatalogRead => "Read Catalog",
            Self::ConnectionsManage => "Manage Connections & Sinks",
            Self::DocsWrite => "Edit Documentation",
            Self::ClassificationsReview => "Review Classifications",
            Self::ClassificationsRulesManage => "Manage Custom Classification Rules",
            Self::SamplesViewMasked => "View Masked Samples",
            Self::SamplesUnmask => "Unmask Sensitive Samples",
            Self::PoliciesAuthor => "Author Policies",
            Self::PoliciesApprove => "Approve Policies",
            Self::PipelinesManage => "Manage Pipelines",
            Self::PipelinesDryRun => "Dry-Run Pipelines",
            Self::RunsExecute => "Execute Runs",
            Self::RunsDiagnosticLogs => "Access Diagnostic Run Logs",
            Self::WorkerExecute => "Execute Platform Workers",
            Self::KeysRead => "Inspect Key Metadata",
            Self::KeysManage => "Manage & Rotate Keys",
            Self::AuditRead => "Read & Verify Audit Log",
            Self::UsersManage => "Manage Users & Sessions",
            Self::RolesManage => "Manage Roles & Permissions",
            Self::NotificationsManage => "Manage Alert Channels",
            Self::SystemSettingsManage => "Manage System Settings",
        }
    }

    /// Detailed description explaining what this permission grants.
    pub const fn description(self) -> &'static str {
        match self {
            Self::CatalogRead => {
                "Browse connections, sinks, snapshots, catalog tables/columns, policies, pipelines, runs, and lineage."
            }
            Self::ConnectionsManage => {
                "Register and configure source connections and target sinks."
            }
            Self::DocsWrite => "Create and edit table, column, and glossary documentation.",
            Self::ClassificationsReview => {
                "Accept, reject, or override automated PHI/PII classification suggestions."
            }
            Self::ClassificationsRulesManage => {
                "Create, edit, toggle, and delete custom sensitivity classification rule packs."
            }
            Self::SamplesViewMasked => {
                "Inspect masked value previews while reviewing column classifications."
            }
            Self::SamplesUnmask => {
                "Unmask sensitive sample values with mandatory business justification and PQC-signed audit trail."
            }
            Self::PoliciesAuthor => {
                "Create governance policies, author draft versions, and submit for four-eyes review."
            }
            Self::PoliciesApprove => {
                "Approve or reject policy versions (four-eyes separation unconditionally enforced)."
            }
            Self::PipelinesManage => {
                "Create and configure pipelines linked to approved policy versions."
            }
            Self::PipelinesDryRun => {
                "Compute deterministic read plans, partition counts, and cost estimates."
            }
            Self::RunsExecute => "Start, commit, and abort pipeline runs within a workspace.",
            Self::RunsDiagnosticLogs => {
                "Enable per-run diagnostic logging and view or download unredacted diagnostic run logs with 24-hour retention and PQC-signed audit trail."
            }
            Self::WorkerExecute => {
                "Lease, heartbeat, log, complete, and fail probe, discovery, and partition jobs across all workspaces (platform-scoped service accounts and platform administrators only)."
            }
            Self::KeysRead => "Inspect envelope-encrypted secret references (never plaintext).",
            Self::KeysManage => {
                "Create or rotate envelope-encrypted secrets and NIST ML-KEM-768 / ML-DSA-65 keys."
            }
            Self::AuditRead => {
                "Read the append-only audit log and verify SHA-256 hash chain + ML-DSA-65 signatures."
            }
            Self::UsersManage => {
                "Create, edit, activate/deactivate, and delete users, reset passwords, and revoke active sessions."
            }
            Self::RolesManage => {
                "Create, edit, and delete custom roles and customize granular permission matrices."
            }
            Self::NotificationsManage => {
                "Create, edit, test, toggle, and delete outbound Slack and HTTPS webhook alert channels and inspect delivery logs."
            }
            Self::SystemSettingsManage => {
                "Override and reset live runtime environment settings without restarting the control plane."
            }
        }
    }

    /// Returns `true` for high-risk permissions requiring elevated audit awareness & confirmation.
    pub const fn is_high_risk(self) -> bool {
        matches!(
            self,
            Self::SamplesUnmask
                | Self::PoliciesApprove
                | Self::RunsDiagnosticLogs
                | Self::WorkerExecute
                | Self::KeysManage
                | Self::UsersManage
                | Self::RolesManage
                | Self::SystemSettingsManage
        )
    }

    /// Returns `true` for platform-scoped permissions that must never be assigned to workspace
    /// roles, SCIM roles, OAuth2 applications, or workspace-pinned personal API tokens.
    pub const fn is_platform_only(self) -> bool {
        matches!(self, Self::WorkerExecute)
    }

    /// Returns `true` for global administration/platform permissions that cannot be granted
    /// solely via workspace-scoped role bindings or workspace permission overrides.
    ///
    /// Delegated non-platform-admin principals may still exercise [`Self::UsersManage`] and
    /// [`Self::RolesManage`] when granted globally, whereas [`Self::SystemSettingsManage`] and
    /// [`Self::WorkerExecute`] additionally satisfy [`Self::requires_platform_admin`].
    ///
    /// Hybrid permissions such as [`Self::KeysManage`] and [`Self::NotificationsManage`] return
    /// `false` so workspace-scoped roles retain access to workspace secrets and alert channels.
    pub const fn is_global_only(self) -> bool {
        matches!(
            self,
            Self::UsersManage
                | Self::RolesManage
                | Self::SystemSettingsManage
                | Self::WorkerExecute
        )
    }

    /// Returns `true` for permissions that can never be exercised by non-platform-admin
    /// interactive users (even if assigned globally) and must be omitted when projecting
    /// effective permissions for non-platform-admin workspace sessions (except
    /// [`Self::WorkerExecute`] for unpinned service accounts).
    pub const fn requires_platform_admin(self) -> bool {
        matches!(self, Self::SystemSettingsManage | Self::WorkerExecute)
    }

    /// Construct rich metadata DTO describing this permission.
    pub fn info(self) -> PermissionInfo {
        PermissionInfo {
            permission: self,
            category: self.category().to_owned(),
            label: self.label().to_owned(),
            description: self.description().to_owned(),
            high_risk: self.is_high_risk(),
        }
    }
}

impl fmt::Display for Permission {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Descriptive permission metadata returned by `GET /api/permissions`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PermissionInfo {
    /// Canonical permission identifier.
    pub permission: Permission,
    /// Functional domain grouping.
    pub category: String,
    /// Human-readable short label.
    pub label: String,
    /// Detailed explanation of what the permission grants.
    pub description: String,
    /// Whether granting this permission triggers high-risk governance warnings.
    pub high_risk: bool,
}

/// Explicit per-user permission override effect (deny always beats grant, ADR 0006).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionEffect {
    /// Grant this permission even if none of the user's assigned roles include it.
    Grant,
    /// Explicitly revoke/deny this permission even if an assigned role grants it.
    Deny,
}

/// Per-user explicit permission grant or deny override.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PermissionOverride {
    /// Target permission.
    pub permission: Permission,
    /// Override effect (`grant` or `deny`).
    pub effect: PermissionEffect,
    /// Human-readable justification recorded in audit logs.
    #[serde(default)]
    pub reason: String,
}

/// Built-in RBAC roles defined in `docs/plan/01-goals.md`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    /// Browse catalog, docs, and lineage. Cannot view sample values.
    Viewer,
    /// Classify columns, author docs, draft policies, and inspect masked samples.
    DataSteward,
    /// Approve or reject policy versions and classifications; view unmasked samples (audited).
    Approver,
    /// Configure connections and sinks; run and schedule pipelines; operate workers.
    Operator,
    /// Manage users, roles, keys, retention, and audit inspection.
    Admin,
}

impl Role {
    /// All 5 built-in roles in canonical display order.
    pub const ALL: [Self; 5] = [
        Self::Viewer,
        Self::DataSteward,
        Self::Approver,
        Self::Operator,
        Self::Admin,
    ];

    /// Deterministic UUID seeded in PostgreSQL migration `0002` and `InMemoryStore`.
    pub const fn built_in_id(self) -> Uuid {
        match self {
            Self::Viewer => Uuid::from_u128(0x101),
            Self::DataSteward => Uuid::from_u128(0x102),
            Self::Approver => Uuid::from_u128(0x103),
            Self::Operator => Uuid::from_u128(0x104),
            Self::Admin => Uuid::from_u128(0x105),
        }
    }

    /// Canonical lowercase snake_case representation persisted in Postgres `roles`/`role_bindings`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::DataSteward => "data_steward",
            Self::Approver => "approver",
            Self::Operator => "operator",
            Self::Admin => "admin",
        }
    }

    /// Human-readable role title.
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Viewer => "Viewer",
            Self::DataSteward => "Data Steward",
            Self::Approver => "Approver",
            Self::Operator => "Operator",
            Self::Admin => "Administrator",
        }
    }

    /// Human-readable summary of this built-in role.
    pub const fn description(self) -> &'static str {
        match self {
            Self::Viewer => {
                "Browse catalog, docs, policies, runs, and lineage. Cannot view sample values."
            }
            Self::DataSteward => {
                "Classify columns, author docs, draft policies, inspect masked samples, and run dry-runs."
            }
            Self::Approver => {
                "Approve or reject policy versions (four-eyes), review classifications, view unmasked samples (audited), and inspect keys and audit logs."
            }
            Self::Operator => {
                "Configure connections and sinks, manage and dry-run pipelines, and execute runs and workers."
            }
            Self::Admin => {
                "Manage users, custom roles, granular permissions, encryption and PQC keys, and governance operations."
            }
        }
    }

    /// Default permission set seeded for this built-in role.
    pub const fn default_permissions(self) -> &'static [Permission] {
        match self {
            Self::Viewer => &[Permission::CatalogRead],
            Self::DataSteward => &[
                Permission::CatalogRead,
                Permission::DocsWrite,
                Permission::ClassificationsReview,
                Permission::ClassificationsRulesManage,
                Permission::SamplesViewMasked,
                Permission::PoliciesAuthor,
                Permission::PipelinesDryRun,
            ],
            Self::Approver => &[
                Permission::CatalogRead,
                Permission::ClassificationsReview,
                Permission::SamplesViewMasked,
                Permission::SamplesUnmask,
                Permission::PoliciesApprove,
                Permission::KeysRead,
                Permission::AuditRead,
            ],
            Self::Operator => &[
                Permission::CatalogRead,
                Permission::ConnectionsManage,
                Permission::PipelinesManage,
                Permission::PipelinesDryRun,
                Permission::RunsExecute,
                Permission::RunsDiagnosticLogs,
                Permission::NotificationsManage,
            ],
            Self::Admin => &[
                Permission::CatalogRead,
                Permission::ConnectionsManage,
                Permission::DocsWrite,
                Permission::ClassificationsReview,
                Permission::ClassificationsRulesManage,
                Permission::SamplesViewMasked,
                Permission::PoliciesAuthor,
                Permission::PipelinesManage,
                Permission::PipelinesDryRun,
                Permission::RunsExecute,
                Permission::KeysRead,
                Permission::KeysManage,
                Permission::AuditRead,
                Permission::UsersManage,
                Permission::RolesManage,
                Permission::NotificationsManage,
                Permission::SystemSettingsManage,
            ],
        }
    }
}

impl fmt::Display for Role {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Built-in or custom RBAC role definition with its assigned granular permissions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RoleRecord {
    /// Unique role identifier.
    pub id: Uuid,
    /// Canonical lowercase slug (for example `"admin"`, `"compliance_auditor"`).
    pub name: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Role purpose description.
    pub description: String,
    /// Whether this is one of the 5 seeded built-in roles (cannot be deleted).
    pub built_in: bool,
    /// Granular permissions granted by this role.
    pub permissions: Vec<Permission>,
    /// Number of user accounts currently assigned this role directly.
    pub user_count: u32,
    /// Number of user groups currently bound to this role.
    #[serde(default)]
    pub group_count: u32,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Last modification timestamp.
    pub updated_at: Timestamp,
}

/// Request body for `POST /api/roles` to create a custom role.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateRoleRequest {
    /// Lowercase role slug (`^[a-z][a-z0-9_]{1,47}$`).
    pub name: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Optional description.
    #[serde(default)]
    pub description: String,
    /// Initial granular permissions.
    pub permissions: Vec<Permission>,
}

/// Request body for `PATCH /api/roles/{id}` to update a role's metadata or permission matrix.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateRoleRequest {
    /// Updated display name.
    pub display_name: Option<String>,
    /// Updated description.
    pub description: Option<String>,
    /// Replacement permission list.
    pub permissions: Option<Vec<Permission>>,
}

/// Response returned by `DELETE /api/roles/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteRoleResponse {
    /// Deleted role ID.
    pub role_id: Uuid,
    /// Always `true`.
    pub deleted: bool,
}

/// Origin of a user's membership in a user group.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GroupMembershipSource {
    /// Added locally by an administrator.
    Local,
    /// Synchronized automatically from an OIDC identity provider group claim.
    Oidc,
}

/// Compact summary of a user group attached to a [`UserProfile`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserGroupSummary {
    /// Unique group identifier.
    pub id: Uuid,
    /// Canonical lowercase group slug.
    pub slug: String,
    /// Human-readable group display name.
    pub display_name: String,
    /// Optional external OIDC claim bound to this group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_claim: Option<String>,
    /// Assigned RBAC role slugs inherited by group members.
    #[serde(default)]
    pub roles: Vec<String>,
    /// How this user became a member (`local` or `oidc`).
    pub source: GroupMembershipSource,
}

/// Member entry returned inside [`UserGroupRecord`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GroupMemberSummary {
    /// Member user UUID.
    pub user_id: Uuid,
    /// Member login username.
    pub username: String,
    /// Member display name.
    pub display_name: String,
    /// Whether the member account is currently active.
    pub active: bool,
    /// How this member was added (`local` or `oidc`).
    pub source: GroupMembershipSource,
    /// Timestamp when the membership was recorded.
    pub added_at: Timestamp,
}

/// Named user group with assigned RBAC roles, members, optional OIDC claim binding,
/// and resolved effective permissions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserGroupRecord {
    /// Unique group identifier.
    pub id: Uuid,
    /// Unique lowercase slug (`^[a-z][a-z0-9_-]{1,63}$`).
    pub slug: String,
    /// Human-readable group display name.
    pub display_name: String,
    /// Optional group description.
    pub description: String,
    /// Optional OIDC `groups_claim` value bound to this group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_claim: Option<String>,
    /// Assigned RBAC role slugs inherited by all members.
    #[serde(default)]
    pub roles: Vec<String>,
    /// Union of granular permissions granted by `roles`.
    #[serde(default)]
    pub effective_permissions: Vec<Permission>,
    /// Current members of this group.
    #[serde(default)]
    pub members: Vec<GroupMemberSummary>,
    /// Number of members currently in this group.
    pub member_count: u32,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Last modification timestamp.
    pub updated_at: Timestamp,
}

/// Request body for `POST /api/groups` to create a named user group.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateGroupRequest {
    /// Unique lowercase group slug (`^[a-z][a-z0-9_-]{1,63}$`).
    pub slug: String,
    /// Human-readable group display name.
    pub display_name: String,
    /// Optional description.
    #[serde(default)]
    pub description: String,
    /// Optional external OIDC group claim binding.
    #[serde(default)]
    pub external_claim: Option<String>,
    /// Optional initial RBAC role slugs (requires `roles:manage` when non-empty).
    #[serde(default)]
    pub roles: Vec<String>,
}

/// Request body for `PATCH /api/groups/{id}` to update group metadata, claim binding, or roles.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateGroupRequest {
    /// Updated display name.
    pub display_name: Option<String>,
    /// Updated description.
    pub description: Option<String>,
    /// Updated external OIDC claim (pass empty string to clear).
    #[serde(default)]
    pub external_claim: Option<String>,
    /// Replacement assigned RBAC role slugs (requires `roles:manage`).
    pub roles: Option<Vec<String>>,
}

/// Request body for `POST /api/groups/{id}/members` to add a user to a group.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AddGroupMemberRequest {
    /// User UUID to add to the group.
    pub user_id: Uuid,
}

/// Request body for `PUT /api/groups/{id}/roles` to replace a group's assigned RBAC roles.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetGroupRolesRequest {
    /// Replacement assigned RBAC role slugs.
    pub roles: Vec<String>,
}

/// Response returned by `DELETE /api/groups/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteGroupResponse {
    /// Deleted group ID.
    pub group_id: Uuid,
    /// Always `true`.
    pub deleted: bool,
    /// Number of active member sessions revoked immediately on deletion.
    #[serde(default)]
    pub revoked_sessions: u32,
}

/// Active storage mode label for the built-in in-memory metadata store.
pub const STORAGE_MODE_IN_MEMORY: &str = "in_memory";

/// Health-check response returned by `GET /healthz`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthResponse {
    /// Service status (`"ok"`).
    pub status: String,
    /// Crate version string.
    pub version: String,
    /// Active metadata storage mode (`"in_memory"`).
    pub storage_mode: String,
}

/// Derived liveness state of a passively tracked `unbak-worker` instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerHealthStatus {
    /// Worker polled or sent a heartbeat within the online threshold (`<= 15s`).
    Online,
    /// Worker has not been seen for more than 15 seconds and at most 60 seconds.
    Stale,
    /// Worker has not been seen for more than 60 seconds.
    Offline,
}

/// Aggregated health state of the tracked `unbak-worker` fleet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerFleetStatus {
    /// At least one worker is online and no workers are stale.
    Healthy,
    /// At least one worker is stale (whether or not other workers are online).
    Degraded,
    /// Zero workers are online or stale.
    Offline,
}

/// Current work activity passively observed for a tracked `unbak-worker`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerActivityKind {
    /// Worker polled for work and is currently idle.
    Idle,
    /// Worker is executing a connection or sink verification probe.
    Probe,
    /// Worker is executing a snapshot discovery scan.
    Discovery,
    /// Worker is executing a pipeline run partition.
    Partition,
}

/// Optional worker memory telemetry passively reported on worker lease requests.
///
/// Security invariant: carries numeric byte limits only — never secrets, tokens, or host paths.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct WorkerMemoryTelemetry {
    /// Worker default ByteBudget memory limit in bytes (`--memory-limit-bytes`).
    pub default_memory_limit_bytes: Option<u64>,
    /// Worker effective memory ceiling in bytes for per-pipeline overrides.
    pub effective_memory_ceiling_bytes: Option<u64>,
}

/// Maximum allowed length (in ASCII bytes) for a worker zone label.
pub const MAX_WORKER_ZONE_LEN: usize = 63;

/// Normalize and validate a worker zone label.
///
/// Trims leading/trailing whitespace and lowercases ASCII characters. Empty or whitespace-only
/// strings normalize to `Ok(None)`. Non-empty values must be 1..=63 characters containing only
/// lowercase ASCII letters (`a-z`), digits (`0-9`), and hyphens (`-`), and must start and end
/// with an alphanumeric character.
///
/// # Errors
/// Returns a descriptive validation message if the zone label exceeds 63 characters or contains
/// disallowed characters.
pub fn normalize_worker_zone(raw: &str) -> std::result::Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let normalized = trimmed.to_ascii_lowercase();
    if normalized.len() > MAX_WORKER_ZONE_LEN {
        return Err(format!(
            "worker zone must be at most {MAX_WORKER_ZONE_LEN} characters"
        ));
    }
    if normalized.starts_with('-')
        || normalized.ends_with('-')
        || !normalized
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(
            "worker zone must contain only lowercase ASCII letters, digits, and hyphens, and start and end with a letter or digit".to_owned(),
        );
    }
    Ok(Some(normalized))
}

/// Normalize and validate an optional worker zone label.
///
/// # Errors
/// Returns a descriptive validation message if `raw` is `Some` and fails [`normalize_worker_zone`].
pub fn normalize_optional_worker_zone(
    raw: Option<&str>,
) -> std::result::Result<Option<String>, String> {
    match raw {
        None => Ok(None),
        Some(value) => normalize_worker_zone(value),
    }
}

/// Public status record for a passively tracked `unbak-worker` instance returned by
/// `GET /api/system/workers`.
///
/// Security invariant: exposes worker identifier, timestamps, health state, opaque job IDs,
/// optional zone tag, and numeric byte memory limits only — never secrets, bearer tokens, or host
/// file paths.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkerStatus {
    /// Worker instance identifier reported on lease/heartbeat payloads.
    pub worker_id: String,
    /// Optional worker zone label reported on lease payloads (`None` for unzoned default workers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
    /// Derived worker health state (`online`, `stale`, or `offline`).
    pub status: WorkerHealthStatus,
    /// UTC timestamp when the worker started its current online session.
    pub first_seen_at: Timestamp,
    /// UTC timestamp of the most recent authenticated worker poll or heartbeat.
    pub last_seen_at: Timestamp,
    /// Continuous uptime in whole seconds (`0` when `offline`).
    pub uptime_secs: u64,
    /// Most recently observed worker activity (`idle`, `probe`, `discovery`, or `partition`).
    pub activity_kind: WorkerActivityKind,
    /// Opaque active job or partition UUID when leased, or `null` when idle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_job_id: Option<String>,
    /// Worker default ByteBudget memory limit in bytes (`--memory-limit-bytes`), when reported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_memory_limit_bytes: Option<u64>,
    /// Worker effective memory ceiling in bytes for per-pipeline overrides, when reported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_memory_ceiling_bytes: Option<u64>,
}

/// Aggregated worker fleet summary computed from the passive worker registry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkerFleetSummary {
    /// Count of workers currently `online` (`<= 15s` since last seen).
    pub active_workers_count: u32,
    /// Count of workers currently `stale` (`15s < elapsed <= 60s`).
    pub stale_workers_count: u32,
    /// Derived aggregate fleet status (`healthy`, `degraded`, or `offline`).
    pub fleet_status: WorkerFleetStatus,
    /// Most recent heartbeat timestamp across all tracked workers, if any.
    pub last_worker_seen_at: Option<Timestamp>,
}

impl Default for WorkerFleetSummary {
    fn default() -> Self {
        Self {
            active_workers_count: 0,
            stale_workers_count: 0,
            fleet_status: WorkerFleetStatus::Offline,
            last_worker_seen_at: None,
        }
    }
}

/// Discrete worker liveness state transition emitted once per transition to avoid broadcasting on
/// every 500 ms worker poll.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkerFleetTransition {
    /// A previously unseen worker polled the control plane and became `online`.
    Joined {
        /// Worker identifier.
        worker_id: String,
    },
    /// A previously `online` worker crossed the 15-second stale threshold.
    BecameStale {
        /// Worker identifier.
        worker_id: String,
    },
    /// A previously `online` or `stale` worker crossed the 60-second offline threshold.
    WentOffline {
        /// Worker identifier.
        worker_id: String,
    },
    /// A previously `stale` or `offline` worker resumed polling and returned to `online`.
    Recovered {
        /// Worker identifier.
        worker_id: String,
    },
}

/// Authenticated runtime system status returned by `GET /api/system/status`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SystemStatusResponse {
    /// Active metadata storage mode (`"in_memory"`).
    pub storage_mode: String,
    /// Whether control-plane metadata is ephemeral and resets on server restart.
    pub ephemeral: bool,
    /// Whether `DATABASE_URL` is configured in the server environment and ignored by the active store.
    pub ignored_database_url: bool,
    /// Count of tracked `unbak-worker` instances seen within the 15-second online threshold.
    pub active_workers_count: u32,
    /// Count of tracked `unbak-worker` instances in the 15–60 second stale window.
    pub stale_workers_count: u32,
    /// Derived aggregate worker fleet status (`"healthy"`, `"degraded"`, or `"offline"`).
    pub fleet_status: WorkerFleetStatus,
    /// UTC timestamp of the most recent worker poll or heartbeat across the fleet, if any.
    #[serde(default)]
    pub last_worker_seen_at: Option<Timestamp>,
}

impl SystemStatusResponse {
    /// Construct status metadata for the built-in ephemeral [`crate::InMemoryStore`].
    #[must_use]
    pub fn in_memory(ignored_database_url: bool) -> Self {
        Self {
            storage_mode: STORAGE_MODE_IN_MEMORY.to_owned(),
            ephemeral: true,
            ignored_database_url,
            active_workers_count: 0,
            stale_workers_count: 0,
            fleet_status: WorkerFleetStatus::Offline,
            last_worker_seen_at: None,
        }
    }

    /// Return a copy populated with live worker fleet summary metrics.
    #[must_use]
    pub fn with_worker_fleet(&self, fleet: WorkerFleetSummary) -> Self {
        Self {
            storage_mode: self.storage_mode.clone(),
            ephemeral: self.ephemeral,
            ignored_database_url: self.ignored_database_url,
            active_workers_count: fleet.active_workers_count,
            stale_workers_count: fleet.stale_workers_count,
            fleet_status: fleet.fleet_status,
            last_worker_seen_at: fleet.last_worker_seen_at,
        }
    }
}

/// Authentication provenance of a user account.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthSource {
    /// Local password-authenticated account managed by `unbak-server`.
    #[default]
    Local,
    /// Account provisioned and authenticated via OpenID Connect SSO.
    Oidc,
}

/// Provisioning origin of a user account.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProvisioningSource {
    /// Locally created or invited user account.
    #[default]
    Local,
    /// Just-in-time user provisioned via OIDC sign-in.
    Oidc,
    /// Directory-provisioned user managed via SCIM 2.0 (`/scim/v2/Users`).
    Scim,
}

impl ProvisioningSource {
    /// Stable lowercase identifier string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Oidc => "oidc",
            Self::Scim => "scim",
        }
    }
}

/// Deterministic UUID for the default workspace created on startup and during migration.
pub const DEFAULT_WORKSPACE_ID: Uuid = Uuid::from_u128(1);

/// Canonical URL-safe slug for the default workspace.
pub const DEFAULT_WORKSPACE_SLUG: &str = "default";

/// Serde default helper returning [`DEFAULT_WORKSPACE_ID`].
pub const fn default_workspace_id() -> Uuid {
    DEFAULT_WORKSPACE_ID
}

/// Lifecycle status of a [`Workspace`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceStatus {
    /// Active workspace accepting reads and mutations.
    #[default]
    Active,
    /// Archived workspace (read-only; hidden from default active lists unless requested).
    Archived,
}

impl WorkspaceStatus {
    /// Canonical lowercase string representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Archived => "archived",
        }
    }
}

/// First-class multi-tenant workspace boundary isolating connections, sinks, secrets,
/// policies, presets, pipelines, runs, notification channels, and audit records.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Workspace {
    /// Unique workspace identifier.
    pub id: Uuid,
    /// Unique lowercase URL-safe workspace slug (`^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$` or `"default"`).
    pub slug: String,
    /// Human-readable display name (e.g. `"Finance Analytics"`).
    pub display_name: String,
    /// Optional workspace description.
    #[serde(default)]
    pub description: String,
    /// Lifecycle status (`active` or `archived`).
    #[serde(default)]
    pub status: WorkspaceStatus,
    /// Creator user ID (`None` for the migration-seeded default workspace).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by: Option<Uuid>,
    /// Creation timestamp in UTC.
    pub created_at: Timestamp,
    /// Last modification timestamp in UTC.
    pub updated_at: Timestamp,
    /// Timestamp when the workspace was archived, if archived.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<Timestamp>,
    /// User ID who archived this workspace, if archived.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_by: Option<Uuid>,
}

/// Summary of an accessible workspace returned by `GET /api/workspaces` for the switcher and admin list.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceSummary {
    /// Unique workspace identifier.
    pub id: Uuid,
    /// Unique lowercase URL-safe slug.
    pub slug: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Optional workspace description.
    #[serde(default)]
    pub description: String,
    /// Lifecycle status (`active` or `archived`).
    #[serde(default)]
    pub status: WorkspaceStatus,
    /// Caller's effective role slugs inside this workspace (direct + group-inherited).
    #[serde(default)]
    pub roles: Vec<String>,
    /// Primary display role slug for the caller inside this workspace (e.g. `"operator"`, `"viewer"`, `"admin"`).
    pub primary_role: String,
    /// Number of pipelines owned by this workspace.
    #[serde(default)]
    pub pipeline_count: u32,
    /// Number of source connections owned by this workspace.
    #[serde(default)]
    pub connection_count: u32,
    /// Number of distinct direct member users assigned to this workspace.
    #[serde(default)]
    pub member_count: u32,
    /// Creation timestamp in UTC.
    pub created_at: Timestamp,
    /// Last modification timestamp in UTC.
    pub updated_at: Timestamp,
    /// Archive timestamp, if archived.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<Timestamp>,
}

/// Direct user membership and role binding inside a workspace.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceMemberBinding {
    /// Member user ID.
    pub user_id: Uuid,
    /// Member username.
    pub username: String,
    /// Member display name.
    pub display_name: String,
    /// Assigned role slugs for this user inside the workspace.
    pub roles: Vec<String>,
    /// Timestamp when the binding was first created.
    pub added_at: Timestamp,
}

/// User group role binding inside a workspace.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceGroupBinding {
    /// Bound user group ID.
    pub group_id: Uuid,
    /// Bound user group slug.
    pub group_slug: String,
    /// Bound user group display name.
    pub group_display_name: String,
    /// Assigned role slugs for this group inside the workspace.
    pub roles: Vec<String>,
    /// Number of users currently in the group.
    pub member_count: u32,
    /// Timestamp when the binding was created.
    pub added_at: Timestamp,
}

/// Detailed workspace view including direct member and group role bindings (`GET /api/workspaces/{id}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceDetail {
    /// Core workspace metadata and resource counts.
    pub workspace: WorkspaceSummary,
    /// Direct user role bindings inside this workspace.
    pub members: Vec<WorkspaceMemberBinding>,
    /// Group role bindings inside this workspace.
    pub group_bindings: Vec<WorkspaceGroupBinding>,
}

/// Request body for `POST /api/workspaces`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateWorkspaceRequest {
    /// Unique lowercase slug (2..=64 chars, lowercase alphanumeric and hyphens).
    pub slug: String,
    /// Human-readable display name (1..=80 chars).
    pub display_name: String,
    /// Optional workspace description.
    #[serde(default)]
    pub description: String,
}

/// Request body for `PATCH /api/workspaces/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateWorkspaceRequest {
    /// Optional updated display name.
    #[serde(default)]
    pub display_name: Option<String>,
    /// Optional updated description.
    #[serde(default)]
    pub description: Option<String>,
    /// Optional updated lifecycle status (`active` or `archived`).
    #[serde(default)]
    pub status: Option<WorkspaceStatus>,
}

/// Request body for `PUT /api/workspaces/{id}/members/{user_id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SetWorkspaceMemberRolesRequest {
    /// Non-empty list of role slugs to assign to this user inside the workspace.
    pub roles: Vec<String>,
}

/// Request body for `PUT /api/workspaces/{id}/groups/{group_id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SetWorkspaceGroupRolesRequest {
    /// Non-empty list of role slugs to assign to this group inside the workspace.
    pub roles: Vec<String>,
}

/// Response body returned when removing a member or group binding from a workspace.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RemoveWorkspaceBindingResponse {
    /// Workspace ID from which the binding was removed.
    pub workspace_id: Uuid,
    /// Removed principal ID (user ID or group ID).
    pub principal_id: Uuid,
    /// Whether a binding existed and was removed.
    pub removed: bool,
}

/// Public user profile (never contains password hash or bearer token).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserProfile {
    /// Unique user identifier.
    pub id: Uuid,
    /// Login username.
    pub username: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Optional contact email address for invitations and self-service password recovery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// Assigned direct RBAC role slugs (built-in or custom).
    pub roles: Vec<String>,
    /// User groups this account belongs to (local and OIDC-synced).
    #[serde(default)]
    pub groups: Vec<UserGroupSummary>,
    /// Server-resolved effective granular permissions (`(direct_role_perms U group_role_perms U grants) \ denies`).
    #[serde(default)]
    pub permissions: Vec<Permission>,
    /// Explicit per-user permission grants or denies.
    #[serde(default)]
    pub permission_overrides: Vec<PermissionOverride>,
    /// Whether the account is active.
    pub active: bool,
    /// Count of non-revoked, unexpired active bearer sessions for this user.
    #[serde(default)]
    pub active_sessions: u32,
    /// Authentication provenance for this account (`local` or `oidc`).
    #[serde(default)]
    pub auth_source: AuthSource,
    /// OIDC identity provider issuer URL for SSO-managed accounts (never exposes raw OIDC `sub`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sso_issuer: Option<String>,
    /// Provisioning source (`local`, `oidc`, or `scim`).
    #[serde(default)]
    pub provisioning_source: ProvisioningSource,
    /// Optional SCIM 2.0 `externalId` assigned by the identity provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scim_external_id: Option<String>,
    /// Active workspace ID for the current request context, if resolved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_workspace_id: Option<Uuid>,
    /// Whether this user holds an instance-level platform administrator role.
    #[serde(default)]
    pub is_platform_admin: bool,
    /// Account creation timestamp.
    pub created_at: Timestamp,
}

/// Request body for `POST /api/users` to create a local user account (Admin-only).
///
/// Accepts either `pqc_encrypted_password` (ML-KEM-768 + AES-256-GCM, preferred for browser UI)
/// or plaintext `password` over TLS (CLI/automation compatibility). Custom [`fmt::Debug`] redacts
/// all credential fields.
#[derive(Clone, Serialize, Deserialize)]
pub struct CreateUserRequest {
    /// Unique login username (`^[a-zA-Z0-9._-]{2,64}$`).
    pub username: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Optional contact email address.
    #[serde(default)]
    pub email: Option<String>,
    /// Optional plaintext password over TLS (redacted in logs).
    #[serde(default)]
    pub password: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated password envelope.
    #[serde(default)]
    pub pqc_encrypted_password: Option<PqcEncryptedEnvelope>,
    /// Assigned RBAC role slugs (at least one role required).
    pub roles: Vec<String>,
    /// Optional explicit per-user permission overrides.
    #[serde(default)]
    pub permission_overrides: Vec<PermissionOverride>,
}

impl fmt::Debug for CreateUserRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateUserRequest")
            .field("username", &self.username)
            .field("display_name", &self.display_name)
            .field("email", &self.email)
            .field("password", &"<redacted>")
            .field(
                "pqc_encrypted_password",
                &self.pqc_encrypted_password.as_ref().map(|e| &e.key_id),
            )
            .field("roles", &self.roles)
            .field("permission_overrides", &self.permission_overrides)
            .finish()
    }
}

/// Request body for `PATCH /api/users/{id}` to update profile, status, roles, or overrides.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateUserRequest {
    /// Updated display name.
    pub display_name: Option<String>,
    /// Updated email address (pass empty string to clear).
    #[serde(default)]
    pub email: Option<String>,
    /// Activate or deactivate account (deactivating revokes all active sessions immediately).
    pub active: Option<bool>,
    /// Replacement assigned RBAC role slugs.
    pub roles: Option<Vec<String>>,
    /// Replacement per-user permission overrides.
    pub permission_overrides: Option<Vec<PermissionOverride>>,
}

/// Default expiry window for email user invitations (72 hours).
pub const DEFAULT_INVITATION_EXPIRY_HOURS: u32 = 72;

/// Maximum configurable expiry window for email user invitations (168 hours / 7 days).
pub const MAX_INVITATION_EXPIRY_HOURS: u32 = 168;

/// Fixed expiry window for self-service password reset links (1 hour).
pub const PASSWORD_RESET_EXPIRY_SECS: i64 = 60 * 60;

/// Lifecycle state of a user invitation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InvitationStatus {
    /// Open and awaiting self-service activation by the recipient.
    Pending,
    /// Redeemed by the recipient to create and activate their account.
    Redeemed,
    /// Cancelled by an administrator before redemption.
    Revoked,
    /// Past its expiry timestamp without being redeemed.
    Expired,
}

/// Delivery state of a user invitation's activation link.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InvitationDeliveryStatus {
    /// Invitation email was accepted by the workspace SMTP relay.
    EmailSent,
    /// Workspace SMTP relay is not configured; admin must share the generated link manually.
    ManualLink,
    /// SMTP delivery failed; admin can share the generated link manually or resend after fixing SMTP.
    EmailFailed,
}

/// Public representation of a workspace user invitation (never includes raw token material).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserInvitation {
    /// Unique invitation identifier.
    pub id: Uuid,
    /// Recipient email address.
    pub email: String,
    /// Assigned login username for the invited user.
    pub username: String,
    /// Human-readable display name for the invited user.
    pub display_name: String,
    /// Assigned RBAC role slugs.
    pub roles: Vec<String>,
    /// Explicit per-user permission overrides applied upon activation.
    #[serde(default)]
    pub permission_overrides: Vec<PermissionOverride>,
    /// Current lifecycle state (`pending`, `redeemed`, `revoked`, `expired`).
    pub status: InvitationStatus,
    /// Email delivery outcome (`email_sent`, `manual_link`, `email_failed`).
    pub delivery_status: InvitationDeliveryStatus,
    /// Sanitized SMTP delivery failure detail when `delivery_status` is `email_failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_error: Option<String>,
    /// Administrator user ID who created the invitation.
    pub invited_by_user_id: Uuid,
    /// Administrator username who created the invitation.
    pub invited_by_username: String,
    /// Invitation creation timestamp.
    pub created_at: Timestamp,
    /// Expiration timestamp after which the invitation cannot be redeemed.
    pub expires_at: Timestamp,
    /// Timestamp of the last successful SMTP send attempt, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sent_at: Option<Timestamp>,
    /// Timestamp when the invitation was redeemed, if redeemed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redeemed_at: Option<Timestamp>,
    /// Timestamp when the invitation was revoked, if revoked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<Timestamp>,
}

/// Request body for `POST /api/users/invitations`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateUserInvitationRequest {
    /// Recipient email address (RFC 5322 validated).
    pub email: String,
    /// Unique login username (`^[a-zA-Z0-9._-]{2,64}$`).
    pub username: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Assigned RBAC role slugs (at least one role required).
    pub roles: Vec<String>,
    /// Optional explicit per-user permission overrides.
    #[serde(default)]
    pub permission_overrides: Vec<PermissionOverride>,
    /// Optional expiry window in hours (defaults to 72; must be between 1 and 168).
    #[serde(default)]
    pub expires_in_hours: Option<u32>,
}

/// Response returned ONLY on initial `POST /api/users/invitations` creation or
/// `POST /api/users/invitations/{id}/resend`.
///
/// Subsequent `GET /api/users/invitations` list calls never return raw invite tokens.
/// Custom [`fmt::Debug`] redacts `invite_path` and `invite_url`.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateUserInvitationResponse {
    /// Created or refreshed invitation metadata.
    pub invitation: UserInvitation,
    /// Relative Governance Console activation path (`/invite/<token>`), shown once.
    pub invite_path: String,
    /// Absolute Governance Console activation URL when the caller origin is known, shown once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite_url: Option<String>,
    /// Whether workspace SMTP relay was configured at send time.
    pub smtp_configured: bool,
}

impl fmt::Debug for CreateUserInvitationResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateUserInvitationResponse")
            .field("invitation", &self.invitation)
            .field("invite_path", &"<redacted>")
            .field(
                "invite_url",
                &self.invite_url.as_ref().map(|_| "<redacted>"),
            )
            .field("smtp_configured", &self.smtp_configured)
            .finish()
    }
}

/// Response returned by `GET /api/users/invitations`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ListUserInvitationsResponse {
    /// Workspace invitations (never contains raw tokens).
    pub invitations: Vec<UserInvitation>,
    /// Whether workspace SMTP relay is currently configured.
    pub smtp_configured: bool,
    /// Default invitation expiry window in hours (`72`).
    pub default_expiry_hours: u32,
}

/// Response returned by `POST /api/users/invitations/{id}/revoke`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevokeUserInvitationResponse {
    /// Updated revoked invitation record.
    pub invitation: UserInvitation,
}

/// Public response returned by `GET /api/invitations/{token}` when validating an activation link.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ValidateInvitationResponse {
    /// Always `true` when returned with HTTP 200.
    pub valid: bool,
    /// Invitation UUID (used as AAD scope for PQC password encryption).
    pub invitation_id: Uuid,
    /// Recipient email address.
    pub email: String,
    /// Pre-assigned login username.
    pub username: String,
    /// Pre-assigned display name.
    pub display_name: String,
    /// Assigned RBAC role slugs.
    pub roles: Vec<String>,
    /// Invitation expiry timestamp.
    pub expires_at: Timestamp,
    /// Username of the administrator who sent the invitation.
    pub invited_by_username: String,
}

/// Public request body for `POST /api/invitations/{token}/accept`.
///
/// Accepts either `pqc_encrypted_password` (ML-KEM-768 + AES-256-GCM) or plaintext `password`
/// over TLS. Custom [`fmt::Debug`] redacts all credential fields.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcceptInvitationRequest {
    /// Optional plaintext password over TLS (redacted in logs).
    #[serde(default)]
    pub password: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated password envelope.
    #[serde(default)]
    pub pqc_encrypted_password: Option<PqcEncryptedEnvelope>,
}

impl fmt::Debug for AcceptInvitationRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AcceptInvitationRequest")
            .field("password", &"<redacted>")
            .field(
                "pqc_encrypted_password",
                &self.pqc_encrypted_password.as_ref().map(|e| &e.key_id),
            )
            .finish()
    }
}

/// Public response returned by `GET /api/auth/password-reset/status`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PasswordResetStatusResponse {
    /// Whether workspace SMTP relay is configured for self-service password reset emails.
    pub smtp_configured: bool,
}

/// Public request body for `POST /api/auth/password-reset/request`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestPasswordResetRequest {
    /// Account email address or login username.
    pub identifier: String,
}

/// Public response returned by `POST /api/auth/password-reset/request`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RequestPasswordResetResponse {
    /// `true` when SMTP is configured and the request was processed; `false` when SMTP is disabled.
    pub accepted: bool,
    /// Whether workspace SMTP relay is configured.
    pub smtp_configured: bool,
    /// Safe user-facing status or guidance message (never reveals whether an account exists).
    pub message: String,
}

/// Public response returned by `GET /api/auth/password-reset/{token}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ValidatePasswordResetResponse {
    /// Always `true` when returned with HTTP 200.
    pub valid: bool,
    /// Reset request UUID (used as AAD scope for PQC password encryption).
    pub reset_id: Uuid,
    /// Login username of the account being recovered.
    pub username: String,
    /// Display name of the account being recovered.
    pub display_name: String,
    /// Reset token expiry timestamp.
    pub expires_at: Timestamp,
}

/// Public request body for `POST /api/auth/password-reset/{token}/confirm`.
///
/// Accepts either `pqc_encrypted_password` (ML-KEM-768 + AES-256-GCM) or plaintext `password`
/// over TLS. Custom [`fmt::Debug`] redacts all credential fields.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfirmPasswordResetRequest {
    /// Optional plaintext password over TLS (redacted in logs).
    #[serde(default)]
    pub password: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated password envelope.
    #[serde(default)]
    pub pqc_encrypted_password: Option<PqcEncryptedEnvelope>,
}

impl fmt::Debug for ConfirmPasswordResetRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConfirmPasswordResetRequest")
            .field("password", &"<redacted>")
            .field(
                "pqc_encrypted_password",
                &self.pqc_encrypted_password.as_ref().map(|e| &e.key_id),
            )
            .finish()
    }
}

/// Public response returned by `POST /api/auth/password-reset/{token}/confirm`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConfirmPasswordResetResponse {
    /// Always `true` on success.
    pub reset: bool,
    /// Login username whose password was updated.
    pub username: String,
    /// Number of prior active sessions revoked by the password reset.
    pub revoked_sessions: u32,
}

/// Workspace-level self-service registration policy returned by `GET /api/settings/signup` and
/// `PUT /api/settings/signup`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceSignupSettings {
    /// Whether self-service account registration is enabled on the sign-in screen.
    pub enabled: bool,
    /// Normalized lowercase email domains permitted to self-register (exact domain match).
    pub allowed_domains: Vec<String>,
    /// Non-high-risk RBAC role slug automatically assigned to self-registered accounts.
    pub default_role: String,
    /// Timestamp of the last policy update, or `None` if still at initial defaults.
    pub updated_at: Option<Timestamp>,
    /// Whether SSO-only mode (`require_sso_auth`) currently overrides and blocks self-service
    /// signup. Computed by the API layer and omitted from update requests.
    #[serde(default)]
    pub overridden_by_sso: bool,
}

impl Default for WorkspaceSignupSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            allowed_domains: Vec::new(),
            default_role: Role::Viewer.as_str().to_owned(),
            updated_at: None,
            overridden_by_sso: false,
        }
    }
}

/// Admin request body for `PUT /api/settings/signup`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateWorkspaceSignupSettingsRequest {
    /// Whether self-service account registration should be enabled.
    pub enabled: bool,
    /// Allowed corporate email domains (normalized lowercase, exact domain match).
    #[serde(default)]
    pub allowed_domains: Vec<String>,
    /// Default non-high-risk RBAC role slug assigned to newly registered accounts.
    pub default_role: String,
}

/// Public response returned by `GET /api/auth/signup/status`.
///
/// Intentionally omits `allowed_domains` and `default_role` so unauthenticated callers cannot
/// enumerate internal workspace policies.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SignupStatusResponse {
    /// Whether self-service registration is currently enabled.
    pub enabled: bool,
}

/// Public request body for `POST /api/auth/signup`.
///
/// Accepts either `pqc_encrypted_password` (ML-KEM-768 + AES-256-GCM) or plaintext `password`
/// over TLS. Custom [`fmt::Debug`] redacts all credential fields.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SignupRequest {
    /// Full display name for the new account.
    pub display_name: String,
    /// Work email address (must match an allowed domain in the workspace signup policy).
    pub email: String,
    /// Desired local login username (`^[A-Za-z0-9._-]{2,64}$`).
    pub username: String,
    /// Optional plaintext password over TLS (redacted in logs).
    #[serde(default)]
    pub password: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated password envelope.
    #[serde(default)]
    pub pqc_encrypted_password: Option<PqcEncryptedEnvelope>,
}

impl fmt::Debug for SignupRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SignupRequest")
            .field("display_name", &self.display_name)
            .field("email", &self.email)
            .field("username", &self.username)
            .field("password", &"<redacted>")
            .field(
                "pqc_encrypted_password",
                &self.pqc_encrypted_password.as_ref().map(|e| &e.key_id),
            )
            .finish()
    }
}

/// Request body for `POST /api/users/{id}/reset-password` (Admin-only).
///
/// Custom [`fmt::Debug`] redacts all credential fields.
#[derive(Clone, Serialize, Deserialize)]
pub struct ResetPasswordRequest {
    /// Optional plaintext password over TLS (redacted in logs).
    #[serde(default)]
    pub password: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated password envelope.
    #[serde(default)]
    pub pqc_encrypted_password: Option<PqcEncryptedEnvelope>,
}

impl fmt::Debug for ResetPasswordRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResetPasswordRequest")
            .field("password", &"<redacted>")
            .field(
                "pqc_encrypted_password",
                &self.pqc_encrypted_password.as_ref().map(|e| &e.key_id),
            )
            .finish()
    }
}

/// Response returned by `POST /api/users/{id}/revoke-sessions`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevokeSessionsResponse {
    /// Target user ID.
    pub user_id: Uuid,
    /// Number of active bearer sessions revoked.
    pub revoked_count: u32,
}

/// Response returned by `DELETE /api/users/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteUserResponse {
    /// Deleted user ID.
    pub user_id: Uuid,
    /// Always `true`.
    pub deleted: bool,
}

/// Purpose classification for control-plane Post-Quantum Cryptography keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PqcKeyPurpose {
    /// NIST FIPS 203 `ML-KEM-768` encapsulation key for browser-to-server credential encryption.
    CredentialKem,
    /// NIST FIPS 204 `ML-DSA-65` signing key for tamper-evident audit log entries.
    AuditSigning,
    /// NIST FIPS 204 `ML-DSA-65` signing key for bearer session tokens.
    TokenSigning,
    /// NIST FIPS 203 `ML-KEM-768` key for hybrid v2 envelope secret wrapping.
    HybridKek,
}

/// Public Post-Quantum Cryptography key metadata exposed via `GET /api/crypto/pqc-keys`.
///
/// Contains only public key material (`encapsulation_key` or `verifying_key`), never private keys.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PqcKeySummary {
    /// Unique PQC key identifier (for example `"pqc-kem-v1"` or `"pqc-audit-v1"`).
    pub key_id: String,
    /// Key purpose.
    pub purpose: PqcKeyPurpose,
    /// Algorithm identifier (`"ML-KEM-768"` or `"ML-DSA-65"`).
    pub algorithm: String,
    /// NIST standard citation (`"NIST FIPS 203"` or `"NIST FIPS 204"`).
    pub standard: String,
    /// Standard base64-encoded public key bytes.
    pub public_key_b64: String,
    /// Lowercase hex SHA-256 fingerprint of the public key bytes.
    pub fingerprint_sha256: String,
    /// Whether this key is currently active for new operations.
    pub active: bool,
    /// Key generation timestamp.
    pub created_at: Timestamp,
    /// Retirement/rotation timestamp, if rotated.
    pub rotated_at: Option<Timestamp>,
}

/// Public PQC key bundle returned by `GET /api/crypto/pqc-keys`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PqcPublicKeysResponse {
    /// Active FIPS 203 `ML-KEM-768` encapsulation key for credential encryption.
    pub credential_kem: PqcKeySummary,
    /// Active FIPS 204 `ML-DSA-65` verifying key for audit log signature verification.
    pub audit_signing: PqcKeySummary,
    /// Active FIPS 204 `ML-DSA-65` verifying key for bearer token signature verification.
    pub token_signing: PqcKeySummary,
    /// Retired `ML-DSA-65` public keys retained so historical audit entries verify seamlessly.
    #[serde(default)]
    pub retired_signing_keys: Vec<PqcKeySummary>,
}

/// Single-use challenge token returned by `POST /api/crypto/pqc-challenge`.
///
/// Clients bind `challenge` into the `ML-KEM-768 + AES-256-GCM` AAD and attach it to
/// `PqcEncryptedEnvelope.challenge` so every credential envelope is single-use and short-lived.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PqcChallengeResponse {
    /// Single-use random 32-byte base64url-encoded challenge token.
    pub challenge: String,
    /// Active `ML-KEM-768` credential key ID this challenge is scoped to.
    pub key_id: String,
    /// UTC expiration timestamp after which this challenge is rejected.
    pub expires_at: Timestamp,
}

/// Request body for `POST /api/crypto/pqc-keys/rotate` (`keys:manage`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RotatePqcKeysRequest {
    /// Mandatory operational reason recorded in the ML-DSA-65 signed audit log.
    pub reason: String,
    /// Whether to rotate the `ML-KEM-768` credential transport keypair (default: `true`).
    #[serde(default = "default_true")]
    pub rotate_kem: bool,
    /// Whether to rotate the `ML-DSA-65` audit & token signing keypairs (default: `true`).
    #[serde(default = "default_true")]
    pub rotate_signing: bool,
}

/// Cryptographic integrity verification report returned by `GET /api/audit/verify`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditVerifyResponse {
    /// Whether the SHA-256 hash chain verified across all entries.
    pub chain_valid: bool,
    /// Whether every signed entry's FIPS 204 `ML-DSA-65` signature verified cleanly.
    pub pqc_signatures_valid: bool,
    /// Total number of audit entries checked.
    pub entries_checked: u64,
    /// Number of entries carrying an `ML-DSA-65` signature.
    pub signed_entries: u64,
    /// Active signature algorithm (`"ML-DSA-65"`).
    pub algorithm: String,
    /// Optional safe diagnostic detail if verification failed.
    pub error: Option<String>,
}

/// Public OIDC SSO capability flags returned by `GET /api/auth/oidc/status`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct OidcStatusResponse {
    /// Whether OIDC SSO is enabled for this deployment.
    pub enabled: bool,
    /// Human-readable identity provider label derived from the issuer URL (e.g. `"Okta"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_label: Option<String>,
    /// Whether local password console sign-in is disabled (`UNBAK_OIDC_REQUIRE_SSO_AUTH=true`).
    pub require_sso_auth: bool,
}

/// Read-only OIDC SSO deployment configuration returned by `GET /api/auth/oidc/config`
/// (`users:manage`). Never exposes `UNBAK_OIDC_CLIENT_SECRET`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct OidcAdminConfigResponse {
    /// Whether OIDC SSO is enabled for this deployment.
    pub enabled: bool,
    /// Human-readable identity provider label derived from the issuer URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_label: Option<String>,
    /// Active OpenID Connect discovery issuer URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuer_url: Option<String>,
    /// Active OAuth 2.0 / OIDC client identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    /// Registered OIDC callback redirect URI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect_url: Option<String>,
    /// Requested OIDC scopes.
    #[serde(default)]
    pub scopes: Vec<String>,
    /// ID token claim containing IdP group names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub groups_claim: Option<String>,
    /// Active mapping from canonical Unbak RBAC role slugs to IdP group names.
    #[serde(default)]
    pub role_mapping: BTreeMap<String, Vec<String>>,
    /// Whether local password console login is disabled (`UNBAK_OIDC_REQUIRE_SSO_AUTH=true`).
    pub require_sso_auth: bool,
    /// Whether the OIDC transaction cookie sets the `Secure` attribute.
    pub cookie_secure: bool,
    /// Session TTL in hours for minted `ML-DSA-65` bearer tokens.
    pub session_ttl_hours: u64,
}

/// Request body for `POST /api/auth/oidc/exchange`.
#[derive(Clone, Serialize, Deserialize)]
pub struct OidcExchangeRequest {
    /// Short-lived single-use exchange code issued by `GET /api/auth/oidc/callback`.
    pub code: String,
}

impl fmt::Debug for OidcExchangeRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OidcExchangeRequest")
            .field("code", &"<redacted>")
            .finish()
    }
}

/// Verified OIDC user identity and synced RBAC roles used to resolve or provision a user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OidcUserUpsert {
    /// Normalized OIDC issuer URL.
    pub issuer: String,
    /// Subject (`sub`) claim from the verified ID token.
    pub subject: String,
    /// Optional preferred username claim.
    pub preferred_username: Option<String>,
    /// Display name derived from ID token claims.
    pub display_name: String,
    /// Optional email claim.
    pub email: Option<String>,
    /// Canonical Unbak RBAC role slugs mapped from IdP groups via `UNBAK_OIDC_ROLE_MAPPING_JSON`.
    pub roles: Vec<String>,
    /// Raw IdP group claim strings from the ID token for local group `external_claim` sync.
    pub idp_groups: Vec<String>,
}

/// Login request body for `POST /api/auth/login`.
///
/// Accepts `pqc_encrypted_password` (FIPS 203 `ML-KEM-768 + AES-256-GCM`, always used by the
/// React UI) or optional `password` over TLS (CLI/integration test compatibility).
/// Custom [`fmt::Debug`] redacts all credential fields.
#[derive(Clone, Serialize, Deserialize)]
pub struct LoginRequest {
    /// Username to authenticate.
    pub username: String,
    /// Optional plaintext password over TLS (verified against Argon2id hash, never logged).
    #[serde(default)]
    pub password: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated password envelope.
    #[serde(default)]
    pub pqc_encrypted_password: Option<PqcEncryptedEnvelope>,
}

impl fmt::Debug for LoginRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginRequest")
            .field("username", &self.username)
            .field("password", &"<redacted>")
            .field(
                "pqc_encrypted_password",
                &self.pqc_encrypted_password.as_ref().map(|e| &e.key_id),
            )
            .finish()
    }
}

/// Login response returned by `POST /api/auth/login`.
///
/// Custom [`fmt::Debug`] redacts `access_token`.
#[derive(Clone, Serialize, Deserialize)]
pub struct LoginResponse {
    /// Post-quantum (`ML-DSA-65`) signed bearer token for `Authorization: Bearer <token>`.
    pub access_token: String,
    /// Token type (`"Bearer"`).
    pub token_type: String,
    /// Expiration timestamp in UTC.
    pub expires_at: Timestamp,
    /// Credential transport protection used (`"ML-KEM-768+AES-256-GCM"` or `"plaintext-over-tls"`).
    pub pqc_transport: String,
    /// Signature algorithm protecting the issued bearer token (`"ML-DSA-65"`).
    pub token_signature_algorithm: String,
    /// Authenticated user profile including resolved effective permissions.
    pub user: UserProfile,
}

impl fmt::Debug for LoginResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginResponse")
            .field("access_token", &"<redacted>")
            .field("token_type", &self.token_type)
            .field("expires_at", &self.expires_at)
            .field("pqc_transport", &self.pqc_transport)
            .field("token_signature_algorithm", &self.token_signature_algorithm)
            .field("user", &self.user)
            .finish()
    }
}

/// Lifecycle status of a personal API token returned by `GET /api/auth/tokens`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiTokenStatus {
    /// Unrevoked and unexpired token accepted for authentication.
    Active,
    /// Explicitly revoked token (never accepted again).
    Revoked,
    /// Unrevoked token whose `expires_at` timestamp has passed.
    Expired,
}

/// Request body for `POST /api/auth/tokens`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateApiTokenRequest {
    /// Human-readable token name (1..=80 characters, e.g. `"worker-local-1"`).
    pub name: String,
    /// Expiration duration in days from the allowed preset list (`7`, `30`, `90`, `180`, `365`).
    pub expires_in_days: u16,
    /// Optional subset of the caller's live effective permissions to scope this token to.
    ///
    /// When omitted (`None`), the token inherits all of the owner's live effective permissions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<Permission>>,
    /// Optional workspace ID pinning this API token to a single workspace.
    ///
    /// When omitted (`None`), the token defaults to the default workspace unless a caller supplies
    /// an authorized `X-Unbak-Workspace` header.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<Uuid>,
}

/// Metadata summary for a personal API token (never contains the cleartext secret or SHA-256 hash).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApiTokenSummary {
    /// Unique token identifier.
    pub id: Uuid,
    /// Human-readable token name.
    pub name: String,
    /// Active `ML-DSA-65` signing key identifier used when minting this token.
    pub pqc_key_id: Option<String>,
    /// Immutable permission scopes granted to this token (`None` = inherits all live permissions).
    pub scopes: Option<Vec<Permission>>,
    /// Optional workspace ID pinning this token to a single workspace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<Uuid>,
    /// Creation timestamp in UTC.
    pub created_at: Timestamp,
    /// Last UTC timestamp when this token authenticated a request (`None` = never used).
    pub last_used_at: Option<Timestamp>,
    /// Expiration timestamp in UTC.
    pub expires_at: Timestamp,
    /// Revocation timestamp in UTC, if revoked.
    pub revoked_at: Option<Timestamp>,
    /// Derived lifecycle status (`active`, `revoked`, or `expired`).
    pub status: ApiTokenStatus,
}

/// One-time response returned by `POST /api/auth/tokens`.
///
/// Custom [`fmt::Debug`] redacts `access_token` so cleartext secrets cannot reach logs.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateApiTokenResponse {
    /// Persisted token metadata record.
    pub token: ApiTokenSummary,
    /// Cleartext `ML-DSA-65` signed bearer token (`unbak_pqt_...`), returned once on creation.
    pub access_token: String,
    /// Token type (`"Bearer"`).
    pub token_type: String,
    /// Signature algorithm protecting the issued bearer token (`"ML-DSA-65"`).
    pub token_signature_algorithm: String,
}

impl fmt::Debug for CreateApiTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateApiTokenResponse")
            .field("token", &self.token)
            .field("access_token", &"<redacted>")
            .field("token_type", &self.token_type)
            .field("token_signature_algorithm", &self.token_signature_algorithm)
            .finish()
    }
}

/// Response returned by `DELETE /api/auth/tokens/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevokeApiTokenResponse {
    /// Revoked token ID.
    pub id: Uuid,
    /// Token name.
    pub name: String,
    /// UTC timestamp when the token was revoked.
    pub revoked_at: Timestamp,
    /// Updated lifecycle status (`revoked`).
    pub status: ApiTokenStatus,
}

/// Default short-lived bearer token TTL in minutes for workspace OAuth2 applications.
pub const DEFAULT_OAUTH_APPLICATION_TOKEN_TTL_MINUTES: u16 = 15;

/// Minimum allowed short-lived bearer token TTL in minutes for workspace OAuth2 applications.
pub const MIN_OAUTH_APPLICATION_TOKEN_TTL_MINUTES: u16 = 5;

/// Maximum allowed short-lived bearer token TTL in minutes for workspace OAuth2 applications.
pub const MAX_OAUTH_APPLICATION_TOKEN_TTL_MINUTES: u16 = 60;

/// Maximum allowed overlap window in minutes when rotating an OAuth2 application client secret.
pub const MAX_OAUTH_SECRET_OVERLAP_MINUTES: u16 = 60;

/// Lifecycle status of a workspace OAuth2 application.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OAuthApplicationStatus {
    /// Active application able to exchange client credentials for bearer tokens.
    Active,
    /// Permanently revoked application; credentials and active tokens are invalidated.
    Revoked,
}

/// Metadata summary for a workspace-owned OAuth2 application (never exposes `client_secret` or its hash).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OAuthApplicationSummary {
    /// Unique non-human principal identifier for this application.
    pub id: Uuid,
    /// Human-readable application name (e.g. `"github-actions-deploy"`).
    pub name: String,
    /// Optional operator description of the automation workload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Public OAuth2 `client_id` (`unbak_app_...`).
    pub client_id: String,
    /// Explicit deny-by-default permissions granted to tokens minted for this application.
    pub scopes: Vec<Permission>,
    /// Lifetime in minutes of `ML-DSA-65` bearer tokens minted via `client_credentials` (5..=60).
    pub token_ttl_minutes: u16,
    /// Lifecycle status (`active` or `revoked`).
    pub status: OAuthApplicationStatus,
    /// User UUID of the administrator who created this application (informational audit metadata only).
    pub created_by: Uuid,
    /// Username of the administrator who created this application.
    pub created_by_username: String,
    /// Creation timestamp in UTC.
    pub created_at: Timestamp,
    /// Last metadata/scope/secret update timestamp in UTC.
    pub updated_at: Timestamp,
    /// Last UTC timestamp when this application exchanged credentials or authenticated a request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<Timestamp>,
    /// Expiration timestamp of a rotated previous secret still valid during an overlap window, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_secret_expires_at: Option<Timestamp>,
    /// Revocation timestamp in UTC, if revoked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<Timestamp>,
    /// Administrator UUID who revoked the application, if revoked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_by: Option<Uuid>,
}

/// Request body for `POST /api/auth/applications`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateOAuthApplicationRequest {
    /// Human-readable application name (1..=80 characters).
    pub name: String,
    /// Optional short description (up to 256 characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Explicit non-empty permission scopes (cannot include `users:manage` or `roles:manage`).
    pub scopes: Vec<Permission>,
    /// Short-lived bearer token TTL in minutes (`5..=60`, defaults to `15`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_ttl_minutes: Option<u16>,
}

/// One-time response returned by `POST /api/auth/applications`.
///
/// Custom [`fmt::Debug`] redacts `client_secret` so cleartext secrets cannot reach logs.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateOAuthApplicationResponse {
    /// Persisted application metadata summary.
    pub application: OAuthApplicationSummary,
    /// Public OAuth2 `client_id` (`unbak_app_...`).
    pub client_id: String,
    /// Cleartext OAuth2 `client_secret` (`unbak_sec_...`), returned once on creation.
    pub client_secret: String,
}

impl fmt::Debug for CreateOAuthApplicationResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateOAuthApplicationResponse")
            .field("application", &self.application)
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .finish()
    }
}

/// Request body for `PATCH /api/auth/applications/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateOAuthApplicationRequest {
    /// Optional updated application name (1..=80 characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional updated description (`Some("")` clears the description).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Optional replacement permission scopes (non-empty; cannot include `users:manage` or `roles:manage`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<Permission>>,
    /// Optional updated bearer token TTL in minutes (`5..=60`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_ttl_minutes: Option<u16>,
}

/// Optional request body for `POST /api/auth/applications/{id}/rotate-secret`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RotateOAuthApplicationSecretRequest {
    /// Optional overlap window in minutes (`0..=60`, default `0`) during which the previous
    /// client secret remains valid alongside the newly generated secret.
    #[serde(default)]
    pub overlap_minutes: u16,
}

/// One-time response returned by `POST /api/auth/applications/{id}/rotate-secret`.
///
/// Custom [`fmt::Debug`] redacts `client_secret` so cleartext secrets cannot reach logs.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RotateOAuthApplicationSecretResponse {
    /// Updated application metadata summary.
    pub application: OAuthApplicationSummary,
    /// Public OAuth2 `client_id` (`unbak_app_...`).
    pub client_id: String,
    /// Newly generated cleartext OAuth2 `client_secret` (`unbak_sec_...`), returned once on rotation.
    pub client_secret: String,
    /// Expiration timestamp of the previous client secret when rotated with an overlap window, or
    /// `None` when the previous secret was revoked immediately.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_secret_expires_at: Option<Timestamp>,
}

impl fmt::Debug for RotateOAuthApplicationSecretResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RotateOAuthApplicationSecretResponse")
            .field("application", &self.application)
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field(
                "previous_secret_expires_at",
                &self.previous_secret_expires_at,
            )
            .finish()
    }
}

/// Response returned by `DELETE /api/auth/applications/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevokeOAuthApplicationResponse {
    /// Revoked application ID.
    pub id: Uuid,
    /// Application name.
    pub name: String,
    /// Public OAuth2 `client_id`.
    pub client_id: String,
    /// UTC timestamp when the application was revoked.
    pub revoked_at: Timestamp,
    /// Updated lifecycle status (`revoked`).
    pub status: OAuthApplicationStatus,
    /// Number of active minted bearer tokens immediately invalidated by revocation.
    pub revoked_tokens: u32,
}

/// Request payload for `POST /api/auth/oauth/token` (supports both `application/x-www-form-urlencoded`
/// and `application/json`).
///
/// Custom [`fmt::Debug`] redacts `client_secret`.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OAuthTokenRequest {
    /// OAuth2 grant type; must be `"client_credentials"`.
    #[serde(default)]
    pub grant_type: String,
    /// Public OAuth2 `client_id`.
    #[serde(default)]
    pub client_id: String,
    /// Cleartext OAuth2 `client_secret` (redacted in logs).
    #[serde(default)]
    pub client_secret: String,
    /// Optional space-delimited subset of the application's configured permission scopes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

impl fmt::Debug for OAuthTokenRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthTokenRequest")
            .field("grant_type", &self.grant_type)
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field("scope", &self.scope)
            .finish()
    }
}

/// Standard RFC 6749 OAuth2 token response returned by `POST /api/auth/oauth/token`.
///
/// Custom [`fmt::Debug`] redacts `access_token`.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OAuthTokenResponse {
    /// Short-lived `ML-DSA-65` signed bearer access token (`unbak_pqt_...`).
    pub access_token: String,
    /// Token type (`"Bearer"`).
    pub token_type: String,
    /// Access token lifetime in seconds (e.g. `900` for 15 minutes).
    pub expires_in: u64,
    /// Space-delimited list of granted permission scopes.
    pub scope: String,
}

impl fmt::Debug for OAuthTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthTokenResponse")
            .field("access_token", &"<redacted>")
            .field("token_type", &self.token_type)
            .field("expires_in", &self.expires_in)
            .field("scope", &self.scope)
            .finish()
    }
}

/// Request body for `POST /api/scim/tokens` to generate a scoped SCIM 2.0 bearer token.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateScimTokenRequest {
    /// Human-readable label for the token (e.g. `"IdP Production"` or `"Rotation Token"`).
    pub name: String,
    /// Optional expiration window in days (`1..=3650`). When omitted, the token does not expire
    /// until explicitly revoked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in_days: Option<u16>,
}

/// Persisted metadata summary for a SCIM 2.0 bearer token (never contains plaintext or SHA-256 hash).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScimTokenSummary {
    /// Unique SCIM token identifier.
    pub id: Uuid,
    /// Human-readable token label.
    pub name: String,
    /// Non-sensitive display prefix (e.g. `scim_live_8f2a...`).
    pub token_prefix: String,
    /// Creation timestamp in UTC.
    pub created_at: Timestamp,
    /// Optional expiration timestamp in UTC (`None` = non-expiring until revoked).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<Timestamp>,
    /// Last UTC timestamp when this token authenticated a `/scim/v2/*` request (`None` = never used).
    pub last_used_at: Option<Timestamp>,
    /// Revocation timestamp in UTC, if revoked.
    pub revoked_at: Option<Timestamp>,
    /// Whether the token is currently active (not revoked and not expired).
    pub active: bool,
}

/// One-time response returned by `POST /api/scim/tokens`.
///
/// Custom [`fmt::Debug`] redacts `bearer_token` so cleartext secrets cannot reach logs.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CreateScimTokenResponse {
    /// Persisted SCIM token metadata.
    pub token: ScimTokenSummary,
    /// Plaintext SCIM bearer token (`scim_live_...`), revealed once at creation time.
    pub bearer_token: String,
    /// Token type (`"Bearer"`).
    pub token_type: String,
}

impl fmt::Debug for CreateScimTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateScimTokenResponse")
            .field("token", &self.token)
            .field("bearer_token", &"<redacted>")
            .field("token_type", &self.token_type)
            .finish()
    }
}

/// Summary of a synced SCIM 2.0 group and its mapped unbak RBAC role.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScimGroupSummary {
    /// Unique SCIM group identifier.
    pub id: Uuid,
    /// Identity provider group display name (e.g. `unbak-approvers`).
    pub display_name: String,
    /// Optional identity provider `externalId`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
    /// Current count of member users in this SCIM group.
    pub member_count: u32,
    /// Mapped unbak RBAC role slug (or `None` when unmapped).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mapped_role: Option<String>,
    /// Group creation timestamp.
    pub created_at: Timestamp,
    /// Last group update timestamp.
    pub updated_at: Timestamp,
}

/// Request body for `PUT /api/scim/groups/{id}/mapping`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateScimGroupMappingRequest {
    /// Target unbak RBAC role slug, or `None` to clear the mapping.
    #[serde(default)]
    pub mapped_role: Option<String>,
}

/// Recent SCIM lifecycle activity entry derived from the tamper-evident audit log.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScimActivityEntry {
    /// Monotonic audit log sequence number.
    pub seq: u64,
    /// UTC timestamp when the SCIM event occurred.
    pub timestamp: Timestamp,
    /// Audit action identifier (e.g. `scim.user.deactivated`).
    pub action: String,
    /// Human-readable event label (e.g. `"User deactivated"`).
    pub event_label: String,
    /// Target user or group identifier/name.
    pub target: String,
    /// Concise outcome summary (e.g. `"Account disabled, 2 active sessions revoked"`).
    pub outcome: String,
    /// Actor label (SCIM token name/prefix or admin username).
    pub actor: String,
}

/// Authenticated SCIM bearer token metadata returned by [`crate::store::MetadataStore::authenticate_scim_token`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimTokenAuth {
    /// Unique SCIM token ID.
    pub token_id: Uuid,
    /// Human-readable token name.
    pub token_name: String,
    /// Non-sensitive token prefix for audit metadata.
    pub token_prefix: String,
}

/// Lightweight SCIM group membership reference attached to a SCIM user record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimGroupRef {
    /// SCIM group UUID.
    pub id: Uuid,
    /// SCIM group display name.
    pub display_name: String,
}

/// Lightweight SCIM user reference attached to a SCIM group record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimGroupMemberRef {
    /// Member user UUID.
    pub user_id: Uuid,
    /// Member login username.
    pub username: String,
    /// Member display name.
    pub display_name: String,
}

/// Supported SCIM 2.0 filter comparison operators (`eq`, `co`, `sw`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScimFilterOp {
    /// Case-insensitive exact equality (`eq`).
    Eq,
    /// Case-insensitive substring containment (`co`).
    Co,
    /// Case-insensitive prefix match (`sw`).
    Sw,
}

/// A single parsed SCIM 2.0 filter clause (`attr op value`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimFilterClause {
    /// Lowercased SCIM attribute path (e.g. `username`, `emails.value`, `externalid`).
    pub attr: String,
    /// Comparison operator.
    pub op: ScimFilterOp,
    /// Unquoted comparison value.
    pub value: String,
}

/// Paginated SCIM 2.0 store query result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimListPage<T> {
    /// Materialized records for the requested `[offset..offset + limit]` slice.
    pub items: Vec<T>,
    /// Total number of matching records before pagination.
    pub total: usize,
}

/// Lightweight SCIM user representation stored and returned by store methods.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimUserRecord {
    /// Unique user UUID.
    pub id: Uuid,
    /// SCIM `userName`.
    pub username: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Optional contact email.
    pub email: Option<String>,
    /// Whether the account is active.
    pub active: bool,
    /// Optional IdP `externalId`.
    pub scim_external_id: Option<String>,
    /// Account creation timestamp.
    pub created_at: Timestamp,
    /// SCIM groups this user currently belongs to.
    pub groups: Vec<ScimGroupRef>,
}

/// Full SCIM group representation stored and returned by store methods.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimGroupRecord {
    /// Unique group UUID.
    pub id: Uuid,
    /// Group display name.
    pub display_name: String,
    /// Optional IdP `externalId`.
    pub external_id: Option<String>,
    /// Mapped unbak RBAC role slug.
    pub mapped_role: Option<String>,
    /// Current members of the group.
    pub members: Vec<ScimGroupMemberRef>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Last modification timestamp.
    pub updated_at: Timestamp,
}

/// Input payload for creating a SCIM user via `POST /scim/v2/Users`.
#[derive(Debug, Clone)]
pub struct ScimUserCreateInput {
    /// SCIM `userName` (often an email address).
    pub username: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Optional contact email.
    pub email: Option<String>,
    /// Optional IdP `externalId`.
    pub external_id: Option<String>,
    /// Initial active state (defaults to `true`).
    pub active: bool,
}

/// Input payload for replacing or patching a SCIM user.
#[derive(Debug, Clone, Default)]
pub struct ScimUserPatchInput {
    /// Updated `userName`, if provided.
    pub username: Option<String>,
    /// Updated `displayName`, if provided.
    pub display_name: Option<String>,
    /// Updated `email` (`Some(None)` clears email).
    pub email: Option<Option<String>>,
    /// Updated `externalId` (`Some(None)` clears externalId).
    pub external_id: Option<Option<String>>,
    /// Updated `active` state, if provided.
    pub active: Option<bool>,
}

/// Result of a SCIM user update or deactivation, including revoked credential counts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimUserMutationResult {
    /// Updated SCIM user record.
    pub user: ScimUserRecord,
    /// Number of interactive bearer sessions revoked by this mutation.
    pub revoked_sessions: u32,
    /// Number of personal API tokens revoked by this mutation.
    pub revoked_api_tokens: u32,
}

/// Input payload for creating or replacing a SCIM group.
#[derive(Debug, Clone)]
pub struct ScimGroupWriteInput {
    /// Group display name.
    pub display_name: String,
    /// Optional IdP `externalId`.
    pub external_id: Option<String>,
    /// Member user UUIDs.
    pub member_ids: Vec<Uuid>,
}

/// Input payload for patching a SCIM group via `PATCH /scim/v2/Groups/{id}`.
#[derive(Debug, Clone, Default)]
pub struct ScimGroupPatchInput {
    /// Updated display name, if provided.
    pub display_name: Option<String>,
    /// Updated `externalId`, if provided.
    pub external_id: Option<Option<String>>,
    /// Full replacement of member IDs, if a `replace` operation targeted `members`.
    pub replace_members: Option<Vec<Uuid>>,
    /// Member IDs to add.
    pub add_members: Vec<Uuid>,
    /// Member IDs to remove.
    pub remove_members: Vec<Uuid>,
}

/// Result of a SCIM group mutation including affected user IDs for live notifications.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScimGroupMutationResult {
    /// Updated SCIM group record (or final state before deletion).
    pub group: ScimGroupRecord,
    /// User IDs whose effective roles were updated by this mutation.
    pub affected_user_ids: Vec<Uuid>,
}

/// Request body for `POST /api/auth/change-password` (self-service for any authenticated active user).
///
/// Accepts both current and new passwords as FIPS 203 `ML-KEM-768 + AES-256-GCM` envelopes
/// (preferred for browser UI) or plaintext over TLS (CLI/automation compatibility).
/// Custom [`fmt::Debug`] redacts all credential fields.
#[derive(Clone, Serialize, Deserialize)]
pub struct ChangePasswordRequest {
    /// Optional plaintext current password over TLS (redacted in logs).
    #[serde(default)]
    pub current_password: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated current password envelope.
    #[serde(default)]
    pub pqc_encrypted_current_password: Option<PqcEncryptedEnvelope>,
    /// Optional plaintext new password over TLS (redacted in logs).
    #[serde(default)]
    pub new_password: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated new password envelope.
    #[serde(default)]
    pub pqc_encrypted_new_password: Option<PqcEncryptedEnvelope>,
    /// When `true`, also revoke all active personal API tokens belonging to the caller.
    /// Defaults to `false` so routine password rotation keeps worker/automation tokens active.
    #[serde(default)]
    pub revoke_api_tokens: bool,
}

impl fmt::Debug for ChangePasswordRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChangePasswordRequest")
            .field("current_password", &"<redacted>")
            .field(
                "pqc_encrypted_current_password",
                &self
                    .pqc_encrypted_current_password
                    .as_ref()
                    .map(|e| &e.key_id),
            )
            .field("new_password", &"<redacted>")
            .field(
                "pqc_encrypted_new_password",
                &self.pqc_encrypted_new_password.as_ref().map(|e| &e.key_id),
            )
            .field("revoke_api_tokens", &self.revoke_api_tokens)
            .finish()
    }
}

/// Response returned by `POST /api/auth/change-password` containing a freshly rotated
/// `ML-DSA-65` bearer token for the active caller after revoking prior interactive sessions
/// (and optionally personal API tokens when requested).
///
/// Custom [`fmt::Debug`] redacts `access_token`.
#[derive(Clone, Serialize, Deserialize)]
pub struct ChangePasswordResponse {
    /// Freshly minted post-quantum (`ML-DSA-65`) signed bearer token for the active caller.
    pub access_token: String,
    /// Token type (`"Bearer"`).
    pub token_type: String,
    /// Expiration timestamp in UTC.
    pub expires_at: Timestamp,
    /// Credential transport protection used (`"ML-KEM-768+AES-256-GCM"` or `"plaintext-over-tls"`).
    pub pqc_transport: String,
    /// Signature algorithm protecting the issued bearer token (`"ML-DSA-65"`).
    pub token_signature_algorithm: String,
    /// Number of previously active interactive bearer sessions revoked.
    pub revoked_sessions: u32,
    /// Number of previously active personal API tokens revoked.
    pub revoked_api_tokens: u32,
    /// Refreshed authenticated user profile.
    pub user: UserProfile,
}

impl fmt::Debug for ChangePasswordResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChangePasswordResponse")
            .field("access_token", &"<redacted>")
            .field("token_type", &self.token_type)
            .field("expires_at", &self.expires_at)
            .field("pqc_transport", &self.pqc_transport)
            .field("token_signature_algorithm", &self.token_signature_algorithm)
            .field("revoked_sessions", &self.revoked_sessions)
            .field("revoked_api_tokens", &self.revoked_api_tokens)
            .field("user", &self.user)
            .finish()
    }
}

/// Response returned by `POST /api/auth/logout`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LogoutResponse {
    /// Always `true` once the caller's bearer token hash has been revoked.
    pub logged_out: bool,
}

/// Metadata summary for an active interactive browser/CLI session (never contains raw tokens or hashes).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ActiveSessionSummary {
    /// Unique interactive session identifier.
    pub id: Uuid,
    /// Sanitized browser/device summary derived from the `User-Agent` header.
    pub device: String,
    /// Sanitized client IP address recorded at sign-in, if available.
    pub client_ip: Option<String>,
    /// UTC timestamp when the session was created.
    pub created_at: Timestamp,
    /// Last UTC timestamp when this session authenticated a request (throttled updates).
    pub last_seen_at: Timestamp,
    /// UTC timestamp when this 12-hour interactive session expires.
    pub expires_at: Timestamp,
    /// `true` when this session corresponds to the caller's current bearer token.
    pub is_current: bool,
}

/// Response returned by `DELETE /api/auth/sessions/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RevokeSessionResponse {
    /// Revoked interactive session ID.
    pub id: Uuid,
    /// Always `true` once the interactive session has been revoked.
    pub revoked: bool,
}

/// Response returned by `POST /api/auth/logout-all`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LogoutOtherSessionsResponse {
    /// Number of other active interactive sessions revoked (excludes current session and personal API tokens).
    pub revoked_count: u32,
}

/// Resource referencing an envelope-encrypted secret (computed on read; never contains plaintext).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SecretUsageRef {
    /// Dependent resource kind (`"connection"` or `"sink"`).
    pub resource_kind: String,
    /// Dependent resource identifier.
    pub resource_id: Uuid,
    /// Dependent resource human-readable name.
    pub resource_name: String,
}

/// Envelope-encrypted secret reference returned by APIs (ADR 0008 — NEVER contains plaintext).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SecretRef {
    /// Unique secret identifier.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Unique logical secret name.
    pub name: String,
    /// Purpose tag (for example `"tokenization"`, `"date_shift"`, `"connection_credential"`).
    pub purpose: String,
    /// Key-encryption-key identifier that wrapped this secret's DEK (empty for external secret references).
    pub kek_id: String,
    /// Envelope algorithm (for example `"AES-256-GCM"`, or `"EXTERNAL"` for external secret references).
    pub algorithm: String,
    /// Storage backend where secret material resides (`internal_envelope` by default).
    #[serde(default)]
    pub storage_backend: SecretStorageBackend,
    /// Non-sensitive external secret reference pointer (ARN, GCP resource name, Azure URL, or Vault path).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_ref: Option<String>,
    /// Monotonic key version (`>= 1`).
    pub version: u32,
    /// Creator user ID.
    pub created_by: Option<Uuid>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Last rotation timestamp, if rotated.
    pub rotated_at: Option<Timestamp>,
    /// Dependent connections and sinks currently referencing this secret.
    #[serde(default)]
    pub used_by: Vec<SecretUsageRef>,
}

/// Non-sensitive KEK and external secret backend metadata returned by `GET /api/keys/metadata` (ADR 0008).
///
/// Exposes only the active KEK identifier and external secret store health status so clients can
/// prefill defaults or check configured backends without ever exposing raw key material.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KeyMetadataResponse {
    /// Identifier of the server's currently active external KEK.
    pub active_kek_id: String,
    /// Non-sensitive configuration and health status for supported external secret store backends.
    #[serde(default)]
    pub external_backends: Vec<ExternalBackendHealth>,
}

/// Request body for `POST /api/policies/validate-predicate` to parse and validate a row predicate
/// expression (including `RLIKE` regex compilation under `MAX_RLIKE_REGEX_BYTES`) without mutating
/// server state.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ValidatePredicateRequest {
    /// SQL-like row predicate expression to validate.
    pub predicate: String,
    /// Optional list of known column names for the target table. When non-empty, any referenced
    /// column missing from this list is reported as an error.
    #[serde(default)]
    pub columns: Vec<String>,
    /// Optional table name used to contextualize unknown-column errors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_name: Option<String>,
}

/// Validation result returned by `POST /api/policies/validate-predicate`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ValidatePredicateResponse {
    /// `true` when the predicate parses cleanly, all `RLIKE` patterns compile within
    /// `MAX_RLIKE_REGEX_BYTES`, and all referenced columns exist (when `columns` is provided).
    pub valid: bool,
    /// Actionable validation error message when `valid` is `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Sorted list of column names referenced by the predicate (empty when parsing failed).
    #[serde(default)]
    pub referenced_columns: Vec<String>,
}

/// Request body for `POST /api/keys/validate-external-ref` to validate reference syntax and read
/// access before saving an external secret reference.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ValidateExternalSecretRefRequest {
    /// Target external secret store backend.
    pub storage_backend: SecretStorageBackend,
    /// Provider-specific external secret reference pointer (ARN, GCP resource name, Azure URL, or Vault path).
    pub external_ref: String,
}

/// Non-sensitive response returned by `POST /api/keys/validate-external-ref`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ValidateExternalSecretRefResponse {
    /// `true` only when both reference syntax and read access succeeded.
    pub valid: bool,
    /// `true` when the reference matches the target provider's syntax rules.
    pub syntax_valid: bool,
    /// `true` when the configured external backend confirmed read access (plaintext immediately zeroized).
    pub readable: bool,
    /// Target external secret store backend.
    pub storage_backend: SecretStorageBackend,
    /// Redacted status or diagnostic message (never contains secret plaintext).
    pub message: String,
    /// Optional actionable remediation hint for permissions or path format.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

/// Request body for `POST /api/keys` to register an envelope-encrypted key or secret.
///
/// Custom [`fmt::Debug`] redacts `ciphertext` and `wrapped_dek`.
#[derive(Clone, Serialize, Deserialize)]
pub struct CreateSecretRequest {
    /// Unique logical secret name.
    pub name: String,
    /// Purpose tag (`"tokenization"`, `"date_shift"`, `"fake_seed"`, `"backup_cert"`, etc.).
    pub purpose: String,
    /// Optional identifier of the external KEK used to wrap the DEK.
    ///
    /// When omitted, `null`, or blank, defaults to the server's active KEK ID.
    #[serde(default)]
    pub kek_id: Option<String>,
    /// Target storage backend (`internal_envelope` by default, or an external secret store).
    #[serde(default)]
    pub storage_backend: SecretStorageBackend,
    /// External secret reference pointer required when `storage_backend` is not `internal_envelope`.
    #[serde(default)]
    pub external_ref: Option<String>,
    /// Optional hex-encoded ciphertext (when uploading an encrypted secret; omitted to generate a key).
    #[serde(default)]
    pub ciphertext_hex: Option<String>,
    /// Optional hex-encoded wrapped DEK.
    #[serde(default)]
    pub wrapped_dek_hex: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated secret envelope sealed in the
    /// browser against `GET /api/crypto/pqc-keys` (`credential_kem`) using a single-use challenge
    /// from `POST /api/crypto/pqc-challenge` with AAD `keys.create:<name>:<purpose>:<challenge>`.
    /// The server unwraps into zeroizing memory and re-encrypts under a fresh 256-bit DEK wrapped
    /// by the KEK (ADR 0008).
    #[serde(default)]
    pub pqc_encrypted_secret: Option<PqcEncryptedEnvelope>,
}

impl fmt::Debug for CreateSecretRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateSecretRequest")
            .field("name", &self.name)
            .field("purpose", &self.purpose)
            .field("kek_id", &self.kek_id)
            .field("storage_backend", &self.storage_backend)
            .field("external_ref", &self.external_ref)
            .field("ciphertext_hex", &"<redacted>")
            .field("wrapped_dek_hex", &"<redacted>")
            .field(
                "pqc_encrypted_secret",
                &self.pqc_encrypted_secret.as_ref().map(|e| &e.key_id),
            )
            .finish()
    }
}

/// Request body for `PATCH /api/keys/{id}` to update a secret's logical name, KEK, or credential value.
///
/// Custom [`fmt::Debug`] redacts `pqc_encrypted_secret` payload bytes (ADR 0008).
#[derive(Clone, Serialize, Deserialize)]
pub struct UpdateSecretRequest {
    /// Optional updated logical secret name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional target KEK identifier used to wrap the DEK.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kek_id: Option<String>,
    /// Optional updated external secret storage backend.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_backend: Option<SecretStorageBackend>,
    /// Optional updated external secret reference pointer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_ref: Option<String>,
    /// Optional FIPS 203 `ML-KEM-768 + AES-256-GCM` encapsulated replacement credential sealed in
    /// the browser against `GET /api/crypto/pqc-keys` (`credential_kem`) using a single-use
    /// challenge from `POST /api/crypto/pqc-challenge` with AAD
    /// `keys.update:<secret_id>:<purpose>:<challenge>`.
    ///
    /// Rejected for server-generated key purposes (`tokenization`, `date_shift`, `fake_seed`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pqc_encrypted_secret: Option<PqcEncryptedEnvelope>,
    /// Human-readable audit reason for this update.
    pub reason: String,
}

impl fmt::Debug for UpdateSecretRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UpdateSecretRequest")
            .field("name", &self.name)
            .field("kek_id", &self.kek_id)
            .field("storage_backend", &self.storage_backend)
            .field("external_ref", &self.external_ref)
            .field(
                "pqc_encrypted_secret",
                &self.pqc_encrypted_secret.as_ref().map(|e| &e.key_id),
            )
            .field("reason", &self.reason)
            .finish()
    }
}

/// Response returned by `DELETE /api/keys/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteSecretResponse {
    /// Deleted secret ID.
    pub secret_id: Uuid,
    /// Always `true`.
    pub deleted: bool,
}

/// Request body for `POST /api/keys/{id}/rotate`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RotateSecretRequest {
    /// New KEK identifier (or same KEK ID for DEK rotation).
    pub kek_id: String,
    /// Human-readable reason for rotation.
    pub reason: String,
}

/// Registered source connection (for example an S3/Azure/file `.bak` location).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Connection {
    /// Unique connection identifier.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Unique human-readable connection name.
    pub name: String,
    /// Source connector kind (for example `"mssql-bak"`, `"postgres"`).
    pub kind: String,
    /// Non-secret connector configuration JSON.
    pub config: serde_json::Value,
    /// Optional reference to an envelope-encrypted credential secret.
    pub secret_id: Option<Uuid>,
    /// Optional reference to an envelope-encrypted SSH tunnel secret (`ssh_tunnel_credential`).
    #[serde(default)]
    pub ssh_tunnel_secret_id: Option<Uuid>,
    /// Optional worker zone label restricting probes and discovery scans for this connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
    /// Creator user ID.
    pub created_by: Option<Uuid>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Most recently discovered snapshot ID for this connection, if any.
    #[serde(default)]
    pub latest_snapshot_id: Option<Uuid>,
    /// Whether this connection was seeded as part of the built-in synthetic sample dataset.
    #[serde(default)]
    pub is_sample: bool,
}

/// Source connection paired with its bounded recent snapshots and discovery jobs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConnectionOverview {
    /// Registered source connection descriptor.
    pub connection: Connection,
    /// Most recent snapshots discovered for this connection, ordered by `(discovered_at, id)` ascending.
    pub snapshots: Vec<SourceSnapshot>,
    /// Total number of snapshots stored for this connection.
    #[serde(default)]
    pub total_snapshot_count: usize,
    /// `true` when additional older snapshots exist beyond the returned `snapshots` slice.
    #[serde(default)]
    pub has_more_snapshots: bool,
    /// Most recent asynchronous discovery jobs for this connection, newest first.
    pub discovery_jobs: Vec<DiscoveryJob>,
}

/// Lightweight O(1) workspace readiness flags for the governance workflow bar.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct GovernanceReadiness {
    /// `true` if at least one source connection is registered in the workspace.
    pub has_connections: bool,
    /// `true` if at least one source snapshot has been discovered in the workspace.
    pub has_snapshots: bool,
    /// `true` if at least one active user has effective permission `policies:approve`.
    pub has_approver: bool,
}

/// Helper deserializer distinguishing omitted JSON fields (`None`), explicit `null`
/// (`Some(None)`), and explicit values (`Some(Some(v))`).
fn deserialize_double_option<'de, T, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Request body for `POST /api/connections`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateConnectionRequest {
    /// Unique connection name.
    pub name: String,
    /// Source connector kind.
    pub kind: String,
    /// Non-secret JSON configuration.
    #[serde(default)]
    pub config: serde_json::Value,
    /// Optional encrypted secret reference ID.
    pub secret_id: Option<Uuid>,
    /// Optional encrypted SSH tunnel secret reference ID (`ssh_tunnel_credential`).
    #[serde(default)]
    pub ssh_tunnel_secret_id: Option<Uuid>,
    /// Optional worker zone label restricting probes and discovery scans for this connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
}

/// Request body for `PATCH /api/connections/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateConnectionRequest {
    /// Optional updated connection name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional updated source connector kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Optional replacement non-secret JSON configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<serde_json::Value>,
    /// Optional updated secret reference ID (`null` clears the reference; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub secret_id: Option<Option<Uuid>>,
    /// Optional updated SSH tunnel secret reference ID (`null` clears; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub ssh_tunnel_secret_id: Option<Option<Uuid>>,
    /// Optional updated worker zone label (`null` clears to default unzoned; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub worker_zone: Option<Option<String>>,
}

/// Response returned by `DELETE /api/connections/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteConnectionResponse {
    /// Deleted connection ID.
    pub connection_id: Uuid,
    /// Always `true`.
    pub deleted: bool,
}

/// Registered target sink (for example `"clickhouse"` or `"iceberg"`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SinkRecord {
    /// Unique sink identifier.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Unique sink name.
    pub name: String,
    /// Sink connector kind (`"clickhouse"`, `"iceberg"`).
    pub kind: String,
    /// Optional object-store base URL for lake sinks.
    pub object_store_url: Option<String>,
    /// Non-secret sink configuration JSON.
    pub config: serde_json::Value,
    /// Optional encrypted secret reference ID.
    pub secret_id: Option<Uuid>,
    /// Optional encrypted SSH tunnel secret reference ID (`ssh_tunnel_credential`).
    #[serde(default)]
    pub ssh_tunnel_secret_id: Option<Uuid>,
    /// Optional worker zone label restricting probes for this sink.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
    /// Creator user ID.
    pub created_by: Option<Uuid>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Whether this sink was seeded as part of the built-in synthetic sample dataset.
    #[serde(default)]
    pub is_sample: bool,
}

/// Request body for `POST /api/sinks`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateSinkRequest {
    /// Unique sink name.
    pub name: String,
    /// Sink connector kind (`"clickhouse"`, `"iceberg"`).
    pub kind: String,
    /// Optional object-store URL for lake sinks.
    pub object_store_url: Option<String>,
    /// Non-secret JSON configuration.
    #[serde(default)]
    pub config: serde_json::Value,
    /// Optional encrypted secret reference ID.
    pub secret_id: Option<Uuid>,
    /// Optional encrypted SSH tunnel secret reference ID (`ssh_tunnel_credential`).
    #[serde(default)]
    pub ssh_tunnel_secret_id: Option<Uuid>,
    /// Optional worker zone label restricting probes for this sink.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
}

/// Request body for `PATCH /api/sinks/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateSinkRequest {
    /// Optional updated sink name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional updated sink connector kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Optional updated object-store URL (`null` clears; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub object_store_url: Option<Option<String>>,
    /// Optional replacement non-secret JSON configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<serde_json::Value>,
    /// Optional updated secret reference ID (`null` clears; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub secret_id: Option<Option<Uuid>>,
    /// Optional updated SSH tunnel secret reference ID (`null` clears; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub ssh_tunnel_secret_id: Option<Option<Uuid>>,
    /// Optional updated worker zone label (`null` clears to default unzoned; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub worker_zone: Option<Option<String>>,
}

/// Response returned by `DELETE /api/sinks/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteSinkResponse {
    /// Deleted sink ID.
    pub sink_id: Uuid,
    /// Always `true`.
    pub deleted: bool,
}

/// Lightweight source table reference (`schema_name` and `table_name` only).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyTableRef {
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
}

/// Compact projection of a policy version's table list for pipelines targeting a sink,
/// returned by `GET /api/sinks/{id}/policy-tables`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SinkPolicyTablesEntry {
    /// Policy identifier.
    pub policy_id: Uuid,
    /// Bound policy version number.
    pub policy_version: u32,
    /// Lifecycle state of the bound policy version.
    pub state: PolicyVersionState,
    /// Source tables selected by this policy version (schema and table names only).
    pub tables: Vec<PolicyTableRef>,
}

/// Request body for `POST /api/connections/test`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestConnectionRequest {
    /// Optional connection display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Source connector kind (`"mssql-bak"`, `"postgres"`).
    pub kind: String,
    /// Non-secret connector configuration JSON.
    #[serde(default)]
    pub config: serde_json::Value,
    /// Optional encrypted secret reference ID.
    pub secret_id: Option<Uuid>,
    /// Optional encrypted SSH tunnel secret reference ID (`ssh_tunnel_credential`).
    #[serde(default)]
    pub ssh_tunnel_secret_id: Option<Uuid>,
    /// Optional worker zone label restricting which workers may execute this draft probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
}

/// Request body for `POST /api/sinks/test`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestSinkRequest {
    /// Optional sink display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Sink connector kind (`"clickhouse"`, `"iceberg"`).
    pub kind: String,
    /// Optional object-store base URL for lake sinks.
    pub object_store_url: Option<String>,
    /// Non-secret sink configuration JSON.
    #[serde(default)]
    pub config: serde_json::Value,
    /// Optional encrypted secret reference ID.
    pub secret_id: Option<Uuid>,
    /// Optional encrypted SSH tunnel secret reference ID (`ssh_tunnel_credential`).
    #[serde(default)]
    pub ssh_tunnel_secret_id: Option<Uuid>,
    /// Optional worker zone label restricting which workers may execute this draft probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
}

/// Outcome severity for a single connection/sink probe step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeStepStatus {
    /// Check succeeded with no issues.
    Pass,
    /// Check completed with a non-blocking advisory warning or partial verification.
    Warning,
    /// Check was skipped because an earlier prerequisite step failed or no worker ran it.
    Skipped,
    /// Check failed and blocks a healthy connection.
    Fatal,
}

/// Result of a single step within a connection or sink test probe.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProbeStepResult {
    /// Short step label (for example `"Configuration"` or `"TLS & Credentials"`).
    pub name: String,
    /// Outcome status (`pass`, `warning`, `skipped`, or `fatal`).
    pub status: ProbeStepStatus,
    /// Human-readable, value-free summary of what was checked.
    pub message: String,
    /// Optional actionable resolution hint for `warning` or `fatal` steps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    /// Optional step latency in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
}

/// Aggregated response returned by connection and sink test endpoints.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ConnectionTestResponse {
    /// `true` strictly when every probe step reported `pass` (never `true` on `warning`, `skipped`, or `fatal`).
    pub ok: bool,
    /// Overall worst status across `steps` (`fatal` > `warning`/`skipped` > `pass`).
    pub status: ProbeStepStatus,
    /// Total elapsed wall-clock latency in milliseconds.
    pub total_latency_ms: u64,
    /// Ordered step-by-step probe results.
    pub steps: Vec<ProbeStepResult>,
    /// Optional asynchronous probe job ID when dispatched to a worker queue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<Uuid>,
    /// Executing worker identifier once a worker leases or completes the probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_id: Option<String>,
}

/// Discovered source snapshot (backup set / LSN point-in-time).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SourceSnapshot {
    /// Unique snapshot identifier.
    pub id: Uuid,
    /// Owning connection ID.
    pub connection_id: Uuid,
    /// Unique snapshot key within the connection (e.g., backup set GUID).
    pub snapshot_key: String,
    /// Optional source database name.
    pub database_name: Option<String>,
    /// Optional backup LSN.
    pub backup_lsn: Option<String>,
    /// Optional content digest.
    pub content_hash: Option<String>,
    /// Discovery timestamp.
    pub discovered_at: Timestamp,
    /// Whether this snapshot was seeded as part of the built-in synthetic sample dataset.
    #[serde(default)]
    pub is_sample: bool,
}

/// Response returned by `POST /api/onboarding/sample-dataset`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SeedSampleDatasetResponse {
    /// `true` when one or more synthetic sample records were newly created; `false` when already seeded.
    pub created: bool,
    /// Seeded synthetic source connection.
    pub connection: Connection,
    /// Seeded synthetic target sink.
    pub sink: SinkRecord,
    /// Seeded synthetic source snapshot.
    pub snapshot: SourceSnapshot,
    /// Number of catalog tables available in the sample snapshot.
    pub tables_count: u32,
    /// Number of masked classification suggestions available in the sample snapshot.
    pub suggestions_count: u32,
}

/// Response returned by `DELETE /api/onboarding/sample-dataset`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteSampleDatasetResponse {
    /// `true` if any sample records existed and were removed; `false` if already clean.
    pub deleted: bool,
    /// Number of sample source connections deleted.
    pub connections_deleted: u32,
    /// Number of sample target sinks deleted.
    pub sinks_deleted: u32,
    /// Number of sample snapshots deleted.
    pub snapshots_deleted: u32,
    /// Number of sample classification suggestions deleted.
    pub suggestions_deleted: u32,
    /// Number of sample-bound policies deleted (non-zero only when `cascade=true`).
    pub policies_deleted: u32,
    /// Number of sample-bound pipelines deleted (non-zero only when `cascade=true`).
    pub pipelines_deleted: u32,
}

/// Catalog column representation returned by `GET /api/snapshots/{id}/catalog`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CatalogColumnDto {
    /// Column ID.
    pub id: Uuid,
    /// Zero-based column ordinal.
    pub ordinal: u32,
    /// Column name.
    pub name: String,
    /// Native source type string.
    pub native_type: String,
    /// Canonical `unbak-types` logical type string.
    pub logical_type: String,
    /// Whether the column allows `NULL`.
    pub nullable: bool,
    /// Whether the column is part of the primary key.
    pub is_primary_key: bool,
    /// Optional unsupported-type flag explanation.
    pub unsupported_reason: Option<String>,
    /// Approved classification label, if reviewed.
    pub classification_label: Option<String>,
    /// Data-dictionary description, if documented.
    pub description: Option<String>,
}

/// Foreign-key relationship in a catalog table.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CatalogFkDto {
    /// Constraint name.
    pub constraint_name: String,
    /// Referencing column names.
    pub columns: Vec<String>,
    /// Referenced schema.
    pub referenced_schema: String,
    /// Referenced table.
    pub referenced_table: String,
    /// Referenced column names.
    pub referenced_columns: Vec<String>,
}

/// Catalog table representation returned by `GET /api/snapshots/{id}/catalog`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CatalogTableDto {
    /// Table ID.
    pub id: Uuid,
    /// Schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Table name.
    pub table_name: String,
    /// Primary key columns.
    pub primary_key: Vec<String>,
    /// Estimated row count.
    pub estimated_rows: Option<u64>,
    /// Estimated uncompressed data size in bytes.
    pub estimated_bytes: Option<u64>,
    /// Optional table-level documentation description.
    pub description: Option<String>,
    /// Columns in ordinal order.
    pub columns: Vec<CatalogColumnDto>,
    /// Foreign keys originating from this table.
    pub foreign_keys: Vec<CatalogFkDto>,
}

/// Response returned by `GET /api/snapshots/{id}/catalog`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CatalogResponse {
    /// Snapshot metadata.
    pub snapshot: SourceSnapshot,
    /// Tables discovered in this snapshot.
    pub tables: Vec<CatalogTableDto>,
    /// Bounded JSON column schemas discovered for semi-structured columns in this snapshot.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub json_schemas: Vec<JsonColumnSchemaDto>,
}

/// Kind of structural schema change detected between consecutive snapshots of a connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchemaChangeKind {
    /// A new table appeared in the newer snapshot.
    TableAdded,
    /// A previously discovered table is absent in the newer snapshot.
    TableRemoved,
    /// A new column appeared in an existing table.
    ColumnAdded,
    /// A previously discovered column was dropped from an existing table.
    ColumnRemoved,
    /// A column's logical or native SQL type changed.
    TypeChanged,
    /// A column's nullability changed (`NULL` <-> `NOT NULL`).
    NullabilityChanged,
    /// A table or column primary-key membership changed.
    PrimaryKeyChanged,
}

impl SchemaChangeKind {
    /// Canonical snake_case string representation matching SQL `CHECK` constraints.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::TableAdded => "table_added",
            Self::TableRemoved => "table_removed",
            Self::ColumnAdded => "column_added",
            Self::ColumnRemoved => "column_removed",
            Self::TypeChanged => "type_changed",
            Self::NullabilityChanged => "nullability_changed",
            Self::PrimaryKeyChanged => "primary_key_changed",
        }
    }
}

/// Governance impact classification of a detected schema change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchemaChangeSeverity {
    /// Potentially breaks existing policies or pipelines (removed table/column, type change,
    /// primary-key change, or nullability tightening on an allow-listed column).
    Breaking,
    /// Additive or non-breaking structural change (added table/column, or non-breaking nullability change).
    NonBreaking,
}

impl SchemaChangeSeverity {
    /// Canonical snake_case string representation matching SQL `CHECK` constraints.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Breaking => "breaking",
            Self::NonBreaking => "non_breaking",
        }
    }
}

/// Triage lifecycle status of a persisted schema change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchemaChangeStatus {
    /// Newly detected and not yet triaged by a steward.
    Unresolved,
    /// Reviewed and explicitly acknowledged by a steward (clears pipeline drift gates).
    Acknowledged,
    /// Resolved by a steward or automatically when an approved policy version addresses the drift.
    Resolved,
}

impl SchemaChangeStatus {
    /// Canonical snake_case string representation matching SQL `CHECK` constraints.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unresolved => "unresolved",
            Self::Acknowledged => "acknowledged",
            Self::Resolved => "resolved",
        }
    }
}

/// Metadata-only reference to an active policy affected by a schema change.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AffectedPolicyRef {
    /// Policy UUID.
    pub policy_id: Uuid,
    /// Policy display name.
    pub policy_name: String,
    /// Approved policy version number affected by the change.
    pub policy_version: u32,
}

/// Persisted schema drift ledger record comparing two consecutive snapshots of a connection.
///
/// Contains schema metadata only — never raw data samples or PHI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SchemaChange {
    /// Unique schema change UUID.
    pub id: Uuid,
    /// Source connection UUID.
    pub connection_id: Uuid,
    /// Immediately preceding baseline snapshot UUID.
    pub previous_snapshot_id: Uuid,
    /// Newer snapshot UUID where drift was detected.
    pub snapshot_id: Uuid,
    /// Schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Table name.
    pub table_name: String,
    /// Column name (`None` for table-level changes such as `table_added` / `table_removed`).
    pub column_name: Option<String>,
    /// Structural change kind.
    pub change_kind: SchemaChangeKind,
    /// Breaking vs non-breaking severity classification.
    pub severity: SchemaChangeSeverity,
    /// Current triage status (`unresolved`, `acknowledged`, or `resolved`).
    pub status: SchemaChangeStatus,
    /// Native type in the previous snapshot, if applicable.
    pub previous_native_type: Option<String>,
    /// Native type in the new snapshot, if applicable.
    pub new_native_type: Option<String>,
    /// Canonical logical type in the previous snapshot, if applicable.
    pub previous_logical_type: Option<String>,
    /// Canonical logical type in the new snapshot, if applicable.
    pub new_logical_type: Option<String>,
    /// Nullability in the previous snapshot, if applicable.
    pub previous_nullable: Option<bool>,
    /// Nullability in the new snapshot, if applicable.
    pub new_nullable: Option<bool>,
    /// Primary-key flag in the previous snapshot, if applicable.
    pub previous_is_primary_key: Option<bool>,
    /// Primary-key flag in the new snapshot, if applicable.
    pub new_is_primary_key: Option<bool>,
    /// Human-readable, metadata-only summary of the structural change.
    pub details: String,
    /// IDs of active policies impacted by this change.
    pub affected_policy_ids: Vec<Uuid>,
    /// Display references for active policies impacted by this change.
    pub affected_policies: Vec<AffectedPolicyRef>,
    /// UTC timestamp when the change was detected.
    pub detected_at: Timestamp,
    /// User UUID who acknowledged or resolved this change, if any.
    pub resolved_by: Option<Uuid>,
    /// UTC timestamp when this change was acknowledged or resolved, if any.
    pub resolved_at: Option<Timestamp>,
    /// Optional steward resolution note (metadata only; never PHI).
    pub resolution_note: Option<String>,
}

/// Lightweight summary counts of unresolved schema drift records returned by
/// `GET /api/schema-changes/summary`.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SchemaChangesSummary {
    /// Total number of unresolved schema changes (breaking and non-breaking).
    pub unresolved_count: usize,
    /// Number of unresolved schema changes classified as `breaking`.
    pub unresolved_breaking_count: usize,
}

/// Request body for `POST /api/schema-changes/{id}/resolve`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolveSchemaChangeRequest {
    /// Target triage status (`acknowledged` or `resolved`).
    pub status: SchemaChangeStatus,
    /// Optional steward note recorded in the hash-chained audit log.
    #[serde(default)]
    pub note: Option<String>,
}

/// Optional per-column transform override supplied when staging schema drift into a draft policy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApplyDriftColumnOverride {
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Source column name.
    pub column_name: String,
    /// Explicit transformation action selected by the steward.
    pub action: ColumnAction,
    /// Optional classification label override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<ClassificationLabel>,
    /// Optional logical key reference name (never key bytes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Optional typed transform parameters overriding heuristic defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<TransformParams>,
}

/// Request body for `POST /api/schema-changes/preview-draft`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewSchemaChangesForDraftRequest {
    /// Target policy UUID whose baseline definition and environment govern the preview.
    pub policy_id: Uuid,
    /// Non-empty list of schema change UUIDs from the same source connection to preview.
    pub schema_change_ids: Vec<Uuid>,
}

/// Authoritative preview row for a single schema drift change (or expanded table column)
/// returned by `POST /api/schema-changes/preview-draft`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DriftPreviewRow {
    /// Origin schema change UUID.
    pub schema_change_id: Uuid,
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Source column name (`None` for table-level rows such as `table_removed` or empty `table_added`).
    pub column_name: Option<String>,
    /// Display type hint (native type preferred, falling back to logical type).
    pub type_hint: Option<String>,
    /// Schema drift kind (`column_added`, `column_removed`, `table_added`, `table_removed`, etc.).
    pub change_kind: SchemaChangeKind,
    /// Authoritative resolved classification label (`None` when unclassified).
    pub classification: Option<ClassificationLabel>,
    /// Server-computed default action for editable rows (`None` for removal or non-editable rows).
    pub default_action: Option<ColumnAction>,
    /// Actions forbidden by server governance rules (such as `lower-env` guardrails) for this row.
    pub forbidden_actions: Vec<ColumnAction>,
    /// Existing rule in the target policy's base version, if present.
    pub existing_rule: Option<PolicyColumnRule>,
    /// Whether the operator can choose or override a transform action for this row.
    pub editable: bool,
}

/// Response returned by `POST /api/schema-changes/preview-draft`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PreviewSchemaChangesForDraftResponse {
    /// Target policy UUID.
    pub policy_id: Uuid,
    /// Target policy display name.
    pub policy_name: String,
    /// Target policy environment (`lower-env` or `prod-analytics`).
    pub environment: PolicyEnvironment,
    /// Policy version number whose definition serves as the baseline, if any.
    pub base_version: Option<u32>,
    /// Ordered list of server-resolved preview rows.
    pub rows: Vec<DriftPreviewRow>,
}

/// Request body for `POST /api/schema-changes/apply-to-draft`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplySchemaChangesToDraftRequest {
    /// Target policy UUID whose latest approved definition will be cloned into a new `Draft` version.
    pub policy_id: Uuid,
    /// Non-empty list of schema change UUIDs from the same source connection to apply.
    pub schema_change_ids: Vec<Uuid>,
    /// Optional per-column transform overrides reviewed by the steward.
    #[serde(default)]
    pub column_overrides: Vec<ApplyDriftColumnOverride>,
}

/// Response returned by `POST /api/schema-changes/apply-to-draft`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ApplySchemaChangesToDraftResponse {
    /// Target policy UUID.
    pub policy_id: Uuid,
    /// Target policy display name.
    pub policy_name: String,
    /// Policy version number whose definition was cloned as the baseline, if any.
    pub base_version: Option<u32>,
    /// Newly staged `Draft` policy version (still requires four-eyes approval before runs use it).
    pub draft_version: PolicyVersion,
    /// Deduplicated list of applied schema change UUIDs linked in the audit log.
    pub applied_schema_change_ids: Vec<Uuid>,
}

/// Kind of object documented in `doc_entries`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DocObjectKind {
    /// Table-level description.
    Table,
    /// Column-level description.
    Column,
    /// Business glossary term.
    Glossary,
}

/// Data-dictionary entry stored in `doc_entries`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DocEntry {
    /// Entry identifier.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Object kind (`table`, `column`, or `glossary`).
    pub object_kind: DocObjectKind,
    /// Canonical object reference (for example `"dbo.patients"` or `"dbo.patients.mrn"`).
    pub object_ref: String,
    /// Markdown/plain-text documentation description.
    pub description: String,
    /// Optional owner team or username.
    pub owner: Option<String>,
    /// Free-form governance tags.
    pub tags: Vec<String>,
    /// User who last updated the entry.
    pub updated_by: Option<Uuid>,
    /// Last update timestamp.
    pub updated_at: Timestamp,
}

/// Request body for `PUT /api/catalog/docs`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpsertDocRequest {
    /// Object kind (`table`, `column`, or `glossary`).
    pub object_kind: DocObjectKind,
    /// Canonical object reference.
    pub object_ref: String,
    /// Description text.
    pub description: String,
    /// Optional owner string.
    pub owner: Option<String>,
    /// Optional tags.
    #[serde(default)]
    pub tags: Vec<String>,
}

/// Sensitivity classification labels defined in `docs/plan/03-governance-deid.md` §3.2.
///
/// Re-exported from [`unbak_core::ClassificationLabel`] so `unbak-classify`, `unbak-policy`, and
/// `unbak-server` share a single 7-variant taxonomy.
pub use unbak_core::ClassificationLabel;

/// Review status of a classification suggestion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SuggestionStatus {
    /// Awaiting steward/approver review.
    Pending,
    /// Suggested label accepted.
    Accepted,
    /// Suggestion rejected.
    Rejected,
    /// Reviewer applied a different label.
    Overridden,
}

/// Classification suggestion returned by `GET /api/snapshots/{id}/classifications`.
///
/// Only masked sample strings are ever included here (and omitted for `Viewer` callers).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClassificationSuggestion {
    /// Suggestion identifier (also used as sample handle for `/api/samples/{id}/unmask`).
    pub id: Uuid,
    /// Snapshot identifier.
    pub snapshot_id: Uuid,
    /// Catalog column identifier.
    pub column_id: Uuid,
    /// Schema-qualified table name for display.
    pub table_ref: String,
    /// Column name for display.
    pub column_name: String,
    /// Suggested sensitivity label.
    pub suggested_label: ClassificationLabel,
    /// Recommended v1 policy action from `unbak_classify::recommended_v1_action`.
    pub recommended_action: String,
    /// Detector or profiler name.
    pub detector: String,
    /// Confidence score in `[0.0, 1.0]`.
    pub score: f64,
    /// Optional sample match rate in `[0.0, 1.0]`.
    pub match_rate: Option<f64>,
    /// Deterministic evidence digest.
    pub evidence_hash: String,
    /// Masked sample previews (empty for `Viewer` role).
    pub masked_samples: Vec<String>,
    /// Current review status.
    pub status: SuggestionStatus,
    /// Approved classification record, if already reviewed.
    pub approved_classification: Option<ClassificationRecord>,
}

/// Paginated response returned by `GET /api/snapshots/{id}/classifications`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClassificationListResponse {
    /// Classification suggestions for the requested page, ordered deterministically by
    /// `(table_ref ASC, column_name ASC, id ASC)`.
    pub items: Vec<ClassificationSuggestion>,
    /// Total number of suggestions matching the active filters prior to pagination.
    #[serde(default)]
    pub total: u64,
    /// Total number of suggestions in the snapshot regardless of active filters.
    #[serde(default)]
    pub snapshot_total: u64,
    /// Whether at least one suggestion in the snapshot has been reviewed (`status != pending`).
    #[serde(default)]
    pub has_reviewed: bool,
    /// Distinct sorted `table_ref` values present across all suggestions in the snapshot.
    #[serde(default)]
    pub tables: Vec<String>,
    /// Effective page size limit applied to this response.
    #[serde(default)]
    pub limit: u64,
    /// Zero-based starting offset applied to this response.
    #[serde(default)]
    pub offset: u64,
    /// Whether additional matching suggestions exist beyond `offset + items.len()`.
    #[serde(default)]
    pub has_more: bool,
}

/// Approved classification record written by steward/approver review.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClassificationRecord {
    /// Classification record ID.
    pub id: Uuid,
    /// Catalog column ID.
    pub column_id: Uuid,
    /// Source suggestion ID, if any.
    pub suggestion_id: Option<Uuid>,
    /// Approved label.
    pub label: ClassificationLabel,
    /// Monotonic classification version for this column.
    pub version: u32,
    /// Reviewer user ID.
    pub reviewed_by: Uuid,
    /// Optional rationale.
    pub rationale: Option<String>,
    /// Review timestamp.
    pub created_at: Timestamp,
}

/// Decision submitted to `POST /api/classifications/{id}/review`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewDecision {
    /// Accept the suggested label.
    Accept,
    /// Reject the suggestion.
    Reject,
    /// Override with an explicit `label`.
    Override,
}

/// Request body for `POST /api/classifications/{id}/review`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewClassificationRequest {
    /// Review action (`accept`, `reject`, or `override`).
    pub decision: ReviewDecision,
    /// Required when `decision == override`, optional otherwise.
    pub label: Option<ClassificationLabel>,
    /// Optional human rationale.
    pub rationale: Option<String>,
}

/// Persisted custom or read-only built-in sensitivity classification rule pack.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClassificationRulePackRecord {
    /// Unique rule pack identifier (deterministic UUID for built-in packs).
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Pack identifier (for example `"hipaa-18"`, `"secrets"`, or `"clinical-custom-ids"`).
    pub name: String,
    /// Semantic version of the rule pack.
    pub version: String,
    /// Human-readable pack description.
    pub description: String,
    /// Ordered list of column classification rules in this pack.
    pub rules: Vec<ColumnRule>,
    /// Whether this rule pack is applied during worker discovery scans.
    pub enabled: bool,
    /// `true` for read-only built-in packs (`hipaa-18`, `secrets`); `false` for custom packs.
    pub built_in: bool,
    /// User ID that originally created this custom pack (`None` for built-in packs).
    pub created_by: Option<Uuid>,
    /// User ID that last updated this custom pack (`None` for built-in packs).
    pub updated_by: Option<Uuid>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Last modification timestamp.
    pub updated_at: Timestamp,
}

impl ClassificationRulePackRecord {
    /// Convert this record into a portable [`RulePack`] suitable for `unbak-classify`.
    #[must_use]
    pub fn to_rule_pack(&self) -> RulePack {
        RulePack {
            name: self.name.clone(),
            version: self.version.clone(),
            description: self.description.clone(),
            rules: self.rules.clone(),
        }
    }
}

/// Request body for `POST /api/classification-rules`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateClassificationRulePackRequest {
    /// Unique pack identifier (cannot collide with built-in packs `hipaa-18` or `secrets`).
    pub name: String,
    /// Semantic version string (for example `"1.0.0"`).
    pub version: String,
    /// Human-readable pack description.
    #[serde(default)]
    pub description: String,
    /// Ordered list of column classification rules (validated with `RulePack::compile`).
    pub rules: Vec<ColumnRule>,
    /// Whether the pack is immediately enabled for discovery scans (defaults to `true`).
    pub enabled: Option<bool>,
}

/// Request body for `PATCH /api/classification-rules/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateClassificationRulePackRequest {
    /// Updated pack identifier.
    pub name: Option<String>,
    /// Updated semantic version string.
    pub version: Option<String>,
    /// Updated pack description.
    pub description: Option<String>,
    /// Updated ordered list of column classification rules.
    pub rules: Option<Vec<ColumnRule>>,
    /// Updated enabled flag.
    pub enabled: Option<bool>,
}

/// Response returned by `DELETE /api/classification-rules/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteClassificationRulePackResponse {
    /// Deleted custom rule pack identifier.
    pub id: Uuid,
    /// Always `true` when deletion succeeds.
    pub deleted: bool,
}

/// Request body for `POST /api/samples/{id}/unmask` (Approver-only, audited).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnmaskSampleRequest {
    /// Mandatory business justification recorded in `sample_access` and `audit_log`.
    pub reason: String,
}

/// Response returned by `POST /api/samples/{id}/unmask` (Approver-only, audited).
///
/// Custom [`fmt::Debug`] redacts `unmasked_samples`.
#[derive(Clone, Serialize, Deserialize)]
pub struct UnmaskSampleResponse {
    /// Sample / suggestion identifier.
    pub sample_id: Uuid,
    /// Audit entry identifier linking this access to the hash-chained audit log.
    pub audit_entry_id: Uuid,
    /// Unmasked synthetic/sampled values visible only to the requesting Approver.
    pub unmasked_samples: Vec<String>,
    /// Access timestamp.
    pub accessed_at: Timestamp,
}

impl fmt::Debug for UnmaskSampleResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UnmaskSampleResponse")
            .field("sample_id", &self.sample_id)
            .field("audit_entry_id", &self.audit_entry_id)
            .field("unmasked_samples", &"<redacted>")
            .field("accessed_at", &self.accessed_at)
            .finish()
    }
}

/// Target environment tag governing validation rules (`docs/plan/03-governance-deid.md` §3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PolicyEnvironment {
    /// Production analytics environment.
    #[serde(rename = "prod-analytics")]
    ProdAnalytics,
    /// Lower/non-production environment (forbids `keep` on `phi.direct`).
    #[serde(rename = "lower-env")]
    LowerEnv,
}

/// Sink target write mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetMode {
    /// Raw mode (mirrors source nullability).
    Raw,
    /// Lake/analytics mode.
    Lake,
}

/// Column transformation action allowed in a policy version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ColumnAction {
    /// Keep value unchanged (forbidden for `phi.direct` in `lower-env`).
    Keep,
    /// Exclude column from output.
    Drop,
    /// Emit `NULL`.
    Null,
    /// Partial or full mask redaction.
    Redact,
    /// Deterministic tokenization (HMAC-SHA256 / 8-round mixed-radix Feistel FPE).
    Tokenize,
    /// Deterministic, bijective cycle-walking Feistel FPE over a configurable `[min_int, max_int]` integer domain.
    IntegerKey,
    /// Seeded entity-consistent fake value.
    Fake,
    /// Entity-consistent date shift.
    DateShift,
    /// Generalization (ZIP3, age bucket, timestamp truncation).
    Generalize,
    /// Type cast.
    Cast,
    /// Path-targeted JSON document masking (`JSONPath` sub-rules).
    JsonMask,
    /// Path-targeted XML document masking (`XPath` sub-rules).
    XmlMask,
    /// Path-targeted HTML5 fragment/document masking (lenient HTML parser + `XPath` sub-rules).
    HtmlMask,
    /// Index-targeted RFC 4180 CSV/delimited cell masking.
    CsvMask,
    /// In-place character-class scrambling (letters to letters, digits to digits, preserving punctuation).
    CharacterScramble,
    /// Keyed monoalphabetic character substitution within each character class and Unicode block,
    /// preserving punctuation, spaces, and uniqueness on primary keys and unique columns.
    CharacterSubstitution,
    /// Ordered regular expression masking with per-capture-group leaf sub-generators.
    RegexMask,
    /// Substring or linear-time regex find-and-replace leaving unmatched rows and `NULL`s intact.
    FindAndReplace,
    /// Numeric perturbation (`additive` or `multiplicative`) with optional bounds and keyed consistency.
    Noise,
    /// Fixed typed constant literal replacement with optional null preservation.
    Constant,
    /// Two-pass frequency-preserving categorical resampling over observed column values.
    Categorical,
    /// Single-pass deterministic weighted sampling from a steward-configured list of synthetic values.
    CustomCategorical,
    /// Monotonically increasing sequential integer generator (`start`, `step`, `preserve_nulls`).
    SequentialInteger,
    /// Data-free bounded uniform random number generator (`min`, `max`, optional keyed consistency).
    RandomNumber,
    /// Data-free random boolean generator (`percent_true`, optional keyed consistency).
    RandomBoolean,
    /// Data-free bounded uniform random timestamp generator (`start_timestamp`, `end_timestamp`, optional keyed consistency).
    RandomTimestamp,
    /// DAG-ordered Liquid-subset text template generator referencing already-transformed sibling columns.
    Template,
    /// Checked Arrow-native arithmetic formula referencing already-transformed numeric sibling columns.
    Algebraic,
    /// Multi-wave cross-table sum aggregating a masked numeric child column into a parent column.
    CrossTableSum,
    /// Two-pass partitioned multivariate Gaussian continuous numeric generator with optional Differential Privacy.
    Continuous,
    /// Two-pass empirical temporal generator with optional linked sequences and sibling-column partitioning.
    EventTimestamps,
    /// Two-pass density-aware geographic coordinate generator over paired `(lat, lon)` columns.
    Geo,
    /// Element-wise transformation over a 1D array/list column (`LogicalType::List`).
    ArrayMap,
}

impl ColumnAction {
    /// Exhaustive, canonical ordering of all [`ColumnAction`] variants.
    pub const ALL: [Self; 33] = [
        Self::Keep,
        Self::Drop,
        Self::Null,
        Self::Redact,
        Self::Tokenize,
        Self::IntegerKey,
        Self::Fake,
        Self::DateShift,
        Self::Generalize,
        Self::Cast,
        Self::JsonMask,
        Self::XmlMask,
        Self::HtmlMask,
        Self::CsvMask,
        Self::CharacterScramble,
        Self::CharacterSubstitution,
        Self::RegexMask,
        Self::FindAndReplace,
        Self::Noise,
        Self::Constant,
        Self::Categorical,
        Self::CustomCategorical,
        Self::SequentialInteger,
        Self::RandomNumber,
        Self::RandomBoolean,
        Self::RandomTimestamp,
        Self::Template,
        Self::Algebraic,
        Self::CrossTableSum,
        Self::Continuous,
        Self::EventTimestamps,
        Self::Geo,
        Self::ArrayMap,
    ];

    /// Canonical snake_case wire representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Keep => "keep",
            Self::Drop => "drop",
            Self::Null => "null",
            Self::Redact => "redact",
            Self::Tokenize => "tokenize",
            Self::IntegerKey => "integer_key",
            Self::Fake => "fake",
            Self::DateShift => "date_shift",
            Self::Generalize => "generalize",
            Self::Cast => "cast",
            Self::JsonMask => "json_mask",
            Self::XmlMask => "xml_mask",
            Self::HtmlMask => "html_mask",
            Self::CsvMask => "csv_mask",
            Self::CharacterScramble => "character_scramble",
            Self::CharacterSubstitution => "character_substitution",
            Self::RegexMask => "regex_mask",
            Self::FindAndReplace => "find_and_replace",
            Self::Noise => "noise",
            Self::Constant => "constant",
            Self::Categorical => "categorical",
            Self::CustomCategorical => "custom_categorical",
            Self::SequentialInteger => "sequential_integer",
            Self::RandomNumber => "random_number",
            Self::RandomBoolean => "random_boolean",
            Self::RandomTimestamp => "random_timestamp",
            Self::Template => "template",
            Self::Algebraic => "algebraic",
            Self::CrossTableSum => "cross_table_sum",
            Self::Continuous => "continuous",
            Self::EventTimestamps => "event_timestamps",
            Self::Geo => "geo",
            Self::ArrayMap => "array_map",
        }
    }
}

/// Canonical logical type parameter for [`ColumnAction::Cast`] rules.
///
/// Mirrors `unbak_policy::model::logical_type_serde` so policy definitions and presets serialize
/// identically to the policy compiler's `LogicalType` representation.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogicalTypeParam {
    /// Boolean (`true` / `false`).
    Boolean,
    /// Signed 8-bit integer.
    Int8,
    /// Signed 16-bit integer.
    Int16,
    /// Signed 32-bit integer.
    Int32,
    /// Signed 64-bit integer.
    Int64,
    /// Unsigned 8-bit integer.
    UInt8,
    /// 32-bit IEEE 754 floating-point number.
    Float32,
    /// 64-bit IEEE 754 floating-point number.
    Float64,
    /// Exact fixed-point decimal with precision (`1..=38`) and scale (`0..=precision`).
    Decimal {
        /// Total decimal digits (`1..=38`).
        precision: u8,
        /// Fractional decimal digits (`0..=precision`).
        scale: i8,
    },
    /// UTF-8 string.
    Utf8,
    /// Large UTF-8 string (64-bit offsets).
    LargeUtf8,
    /// Variable-length binary.
    Binary,
    /// Large variable-length binary (64-bit offsets).
    LargeBinary,
    /// Fixed-length binary array (`> 0` bytes).
    FixedSizeBinary(i32),
    /// Calendar date (days since Unix epoch).
    Date32,
    /// Time of day with nanosecond precision.
    Time64Nanosecond,
    /// UTC timestamp with microsecond precision.
    TimestampMicrosecond,
    /// UTC timestamp with nanosecond precision.
    TimestampNanosecond,
    /// 128-bit UUID.
    Uuid,
}

impl LogicalTypeParam {
    /// Convert and validate this parameter into a canonical [`LogicalType`].
    ///
    /// # Errors
    /// Returns an error message when `decimal` precision/scale or `fixed_size_binary` byte width
    /// is out of bounds.
    pub fn to_logical_type(&self) -> std::result::Result<LogicalType, String> {
        match *self {
            Self::Boolean => Ok(LogicalType::Boolean),
            Self::Int8 => Ok(LogicalType::Int8),
            Self::Int16 => Ok(LogicalType::Int16),
            Self::Int32 => Ok(LogicalType::Int32),
            Self::Int64 => Ok(LogicalType::Int64),
            Self::UInt8 => Ok(LogicalType::UInt8),
            Self::Float32 => Ok(LogicalType::Float32),
            Self::Float64 => Ok(LogicalType::Float64),
            Self::Decimal { precision, scale } => {
                LogicalType::decimal(precision, scale).map_err(|e| e.to_string())
            }
            Self::Utf8 => Ok(LogicalType::Utf8),
            Self::LargeUtf8 => Ok(LogicalType::LargeUtf8),
            Self::Binary => Ok(LogicalType::Binary),
            Self::LargeBinary => Ok(LogicalType::LargeBinary),
            Self::FixedSizeBinary(len) => {
                LogicalType::fixed_size_binary(len).map_err(|e| e.to_string())
            }
            Self::Date32 => Ok(LogicalType::Date32),
            Self::Time64Nanosecond => Ok(LogicalType::Time64Nanosecond),
            Self::TimestampMicrosecond => Ok(LogicalType::TimestampMicrosecond),
            Self::TimestampNanosecond => Ok(LogicalType::TimestampNanosecond),
            Self::Uuid => Ok(LogicalType::Uuid),
        }
    }
}

/// Single ordered path-targeted sub-rule inside [`TransformParams::path_rules`] for
/// [`ColumnAction::JsonMask`] (`JSONPath`) or [`ColumnAction::XmlMask`] (`XPath`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct PathRuleParam {
    /// `JSONPath` (for `json_mask`, e.g. `$.patient.ssn`) or `XPath` (for `xml_mask`, e.g. `/record/patient/ssn`).
    pub path: String,
    /// Leaf scalar transformation action (`json_mask`, `xml_mask`, and `regex_mask` cannot be nested).
    pub action: ColumnAction,
    /// Optional logical key reference name for keyed leaf actions (`tokenize`, `fake`, `date_shift`, or `character_scramble` with `consistent: true`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Optional typed transform parameters for the leaf `action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<Box<TransformParams>>,
}

/// Leaf transform configuration for a single top-level unnamed capture group inside
/// [`RegexRuleParam::groups`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct RegexCaptureGroupParam {
    /// Leaf scalar transformation action (`regex_mask`, `json_mask`, and `xml_mask` cannot be nested).
    pub action: ColumnAction,
    /// Optional logical key reference name for keyed leaf actions (`tokenize`, `fake`, `date_shift`, or `character_scramble` with `consistent: true`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Optional typed transform parameters for the leaf `action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<Box<TransformParams>>,
}

/// Single ordered zero-based field index sub-rule inside [`TransformParams::index_rules`] for
/// [`ColumnAction::CsvMask`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct CsvIndexRuleParam {
    /// Zero-based field index (`0..1024`).
    pub index: usize,
    /// Leaf scalar transformation action (`json_mask`, `xml_mask`, `html_mask`, `csv_mask`, `regex_mask`, `categorical`, and `template` cannot be nested).
    pub action: ColumnAction,
    /// Optional logical key reference name for keyed leaf actions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Optional typed transform parameters for the leaf `action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<Box<TransformParams>>,
}

/// Optional fallback leaf rule applied to unmapped CSV fields in [`ColumnAction::CsvMask`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct CsvDefaultRuleParam {
    /// Leaf scalar transformation action.
    pub action: ColumnAction,
    /// Optional logical key reference name for keyed leaf actions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Optional typed transform parameters for the leaf `action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<Box<TransformParams>>,
}

/// Inner element transformation rule for [`ColumnAction::ArrayMap`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct ArrayElementRuleParam {
    /// Element-wise transformation action (nested `array_map` and cross-element/two-pass actions are forbidden).
    pub action: ColumnAction,
    /// Optional logical key reference name for keyed element actions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Optional typed transform parameters for the element `action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<Box<TransformParams>>,
}

/// Single ordered regex masking rule inside [`TransformParams::regex_rules`] for
/// [`ColumnAction::RegexMask`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct RegexRuleParam {
    /// Linear-time Rust `regex` pattern string containing zero or more top-level unnamed capture groups.
    pub pattern: String,
    /// Ordered leaf transforms corresponding 1-to-1 with each top-level unnamed capture group in `pattern`.
    pub groups: Vec<RegexCaptureGroupParam>,
}

/// Typed transform parameters for a [`PolicyColumnRule`] or [`TransformPresetRecord`].
///
/// Only the fields matching the column's [`ColumnAction`] may be populated:
/// - `redact`: `mask_char`, `keep_last`
/// - `tokenize`: `format_preserving`
/// - `fake`: `kind`, `link_group`
/// - `date_shift`: `max_days`, `generalize_over_89`
/// - `generalize`: `mode`
/// - `cast`: `target_type`
/// - `json_mask` / `xml_mask`: `path_rules`, `on_parse_error`
/// - `character_scramble`: `preserve_case`, `consistent`
/// - `regex_mask`: `regex_rules`, `replace_all`, `on_no_match`
/// - `noise`: `noise_mode`, `scale`, `min`, `max`, `consistent`, `preserve_nulls`
/// - `constant`: `value`, `preserve_nulls`
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct TransformParams {
    /// Masking character for `redact` (single non-control character, default `'*'`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_char: Option<String>,
    /// Number of trailing characters left unmasked for `redact` (`0..=8`; `<= 4` on `phi.direct`
    /// and `free_text_possible_phi` in `lower-env`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_last: Option<usize>,
    /// Preserve punctuation/length using Feistel FPE for `tokenize`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format_preserving: Option<bool>,
    /// Optional inclusive lower bound for `integer_key` (exact `i64`; defaults to `1` when omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_int: Option<i64>,
    /// Optional inclusive upper bound for `integer_key` (exact `i64`; defaults to native integer max when omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_int: Option<i64>,
    /// Synthetic value generator category for `fake`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<FakeKind>,
    /// Optional intra-table column link group name for `fake` so correlated columns share an entity seed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_group: Option<String>,
    /// Optional custom DNS email domain for `fake` with `kind: "email"` or `"unique_email"`
    /// (defaults to `synthetic.invalid` when omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email_domain: Option<String>,
    /// Maximum absolute shift in days for `date_shift` (`>= 1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_days: Option<u16>,
    /// Apply HIPAA Safe Harbor age > 89 top-coding for `date_shift`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generalize_over_89: Option<bool>,
    /// Generalization strategy for `generalize`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<GeneralizeMode>,
    /// Destination canonical logical type for `cast`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_type: Option<LogicalTypeParam>,
    /// Ordered path-targeted leaf masking rules for `json_mask` / `xml_mask`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_rules: Option<Vec<PathRuleParam>>,
    /// Fallback behavior when a non-null JSON or XML cell fails to parse (default: `null`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_parse_error: Option<ParseErrorFallback>,
    /// Preserve letter casing for `character_scramble` (default: `true`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_case: Option<bool>,
    /// Enable keyed deterministic HMAC-SHA256 mode for `character_scramble`, `noise`, `categorical`, and `custom_categorical` (default: `false`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consistent: Option<bool>,
    /// Optional reference column name in the same table whose value seeds deterministic output for
    /// `character_scramble`, `noise`, `categorical`, `custom_categorical`, `date_shift`, and `fake`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consistent_with: Option<String>,
    /// Ordered regex masking rules with per-capture-group leaf sub-generators for `regex_mask`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub regex_rules: Option<Vec<RegexRuleParam>>,
    /// Replace all non-overlapping matches (`true`, default) or only the first match (`false`) for `regex_mask`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replace_all: Option<bool>,
    /// Fallback behavior when no ordered rule in `regex_rules` matches a non-null cell (default: `null`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_no_match: Option<NoMatchFallback>,
    /// Non-empty literal substring or regular expression pattern to search for in `find_and_replace`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub find: Option<String>,
    /// Replacement string for `find_and_replace` (defaults to `""` to delete matches; literal even in regex mode).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replace: Option<String>,
    /// Interpret `find` as a linear-time Rust `regex` pattern when `true` (default: `false`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_regex: Option<bool>,
    /// Perturbation mode for `noise` (`additive` or `multiplicative`, default: `additive`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noise_mode: Option<NoiseMode>,
    /// Strictly positive perturbation magnitude (`> 0.0`) for `noise`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<FiniteF64>,
    /// Optional lower clamp bound for `noise`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<FiniteF64>,
    /// Optional upper clamp bound for `noise`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<FiniteF64>,
    /// Percentage probability (`0.0..=100.0`, default: `50.0`) of emitting `true` for `random_boolean`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent_true: Option<FiniteF64>,
    /// Fixed typed literal value for `constant`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Preserve existing `NULL` values (`true`, default) or overwrite/perturb them (`false`) for `noise` and `constant`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_nulls: Option<bool>,
    /// Ordered list of custom synthetic category values with optional positive integer weights for `custom_categorical`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<Vec<CustomCategoryValue>>,
    /// Optional upper bound on distinct categories tracked during Pass 1 for `categorical` (default: `10_000`, max: `100_000`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_categories: Option<usize>,
    /// Starting integer offset for `sequential_integer` (default: `0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<i64>,
    /// Strictly positive increment for `sequential_integer` (default: `1`, must be `>= 1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<i64>,
    /// Optional sibling column names used to partition `categorical` profiling into independent
    /// conditional frequency distributions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partition_by: Option<Vec<String>>,
    /// Optional upper bound on distinct partition tuples tracked during Pass 1 for partitioned
    /// `categorical` profiling (default: `1_024`, allowed range: `1..=10_000`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_partitions: Option<usize>,
    /// Enable differential privacy (Laplace noise and rare-category / small-partition suppression)
    /// for `categorical` or `continuous` (default: `false`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub differential_privacy: Option<bool>,
    /// Optional differential privacy budget `epsilon` (`0.1..=10.0`, default: `1.0`) for `categorical`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dp_epsilon: Option<FiniteF64>,
    /// Optional minimum observed category count before suppression (`2..=10_000`, default: `15`) for `categorical`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dp_min_category_count: Option<usize>,
    /// Liquid-subset template expression for `template` (referencing sibling columns via `{{ col }}`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    /// Behavior when a referenced sibling column value is `NULL` for `template` (`empty` or `propagate_null`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_null_reference: Option<NullReferenceBehavior>,
    /// Privacy budget `epsilon` (`0.1..=10.0`, default `1.0`) for DP-enabled `continuous`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epsilon: Option<FiniteF64>,
    /// Minimum partition size threshold (`2..=10_000`, default `25`) for DP-enabled `continuous`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_partition_size: Option<usize>,
    /// Arithmetic expression for `algebraic` (e.g. `"subtotal + tax - discount"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    /// Behavior when a referenced sibling numeric column is `NULL` for `algebraic` (`propagate_null` or `zero`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub algebraic_on_null: Option<unbak_policy::AlgebraicNullPolicy>,
    /// Behavior when dividing by zero in `algebraic` (`null` or `error`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_divide_by_zero: Option<unbak_policy::DivisionByZeroBehavior>,
    /// Child table (`schema.table` or `table`) aggregated by `cross_table_sum`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_table: Option<String>,
    /// Numeric child column summed by `cross_table_sum`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_column: Option<String>,
    /// Optional explicit child foreign-key columns for `cross_table_sum`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_key_columns: Option<Vec<String>>,
    /// Optional explicit parent key columns for `cross_table_sum`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_key_columns: Option<Vec<String>>,
    /// Optional explicit foreign-key constraint or virtual FK name for `cross_table_sum`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreign_key_name: Option<String>,
    /// Fallback value when a parent row has zero matching child rows in `cross_table_sum` (`zero` or `null`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_empty_group: Option<unbak_policy::EmptyGroupFallback>,
    /// Single-character field delimiter for `csv_mask` (default: `","`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delimiter: Option<String>,
    /// Single-character quote delimiter for `csv_mask` (default: `"\""`; empty string `""` disables quoting).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote_char: Option<String>,
    /// Preserve original quoting style on fields that were quoted in input for `csv_mask` (default: `true`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_quotes: Option<bool>,
    /// Ordered zero-based field index leaf masking rules for `csv_mask`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_rules: Option<Vec<CsvIndexRuleParam>>,
    /// Optional default leaf rule applied to unmapped CSV fields for `csv_mask` (`None` keeps unmapped fields verbatim).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_rule: Option<Box<CsvDefaultRuleParam>>,
    /// Optional sequence group name linking multiple `event_timestamps` columns in chronological order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence_group: Option<String>,
    /// 1-based chronological stage position within `sequence_group` for `event_timestamps`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence_order: Option<u16>,
    /// Coordinate role (`latitude` or `longitude`) for `geo`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<unbak_policy::GeoRole>,
    /// Intra-table coordinate pair group name linking one `latitude` and one `longitude` column for `geo`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub geo_group: Option<String>,
    /// Spatial grid cell size in kilometers for `geo` (default: `4.9`, range: `0.01..=1000.0`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_size_km: Option<FiniteF64>,
    /// Minimum observed row count required for a grid cell to qualify in `geo` (default: `15`, range: `1..=100_000`; `>= 15` on `phi.direct` / `free_text_possible_phi` in `lower-env`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_cell_count: Option<usize>,
    /// Inclusive lower bound ISO 8601 date, time, or timestamp literal for `random_timestamp`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_timestamp: Option<String>,
    /// Exclusive upper bound ISO 8601 date, time, or timestamp literal for `random_timestamp`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_timestamp: Option<String>,
    /// Inner element transformation rule for `array_map`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element_rule: Option<Box<ArrayElementRuleParam>>,
    /// Preserve `NULL` elements inside arrays as `NULL` for `array_map` (default: `true`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_null_elements: Option<bool>,
    /// Fallback behavior when an element fails parsing or transformation in `array_map` (default: `null`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_element_error: Option<ParseErrorFallback>,
}

impl TransformParams {
    /// Returns `true` when no transform parameter fields are set.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.mask_char.is_none()
            && self.keep_last.is_none()
            && self.format_preserving.is_none()
            && self.min_int.is_none()
            && self.max_int.is_none()
            && self.kind.is_none()
            && self.link_group.is_none()
            && self.max_days.is_none()
            && self.generalize_over_89.is_none()
            && self.mode.is_none()
            && self.target_type.is_none()
            && self.path_rules.is_none()
            && self.on_parse_error.is_none()
            && self.preserve_case.is_none()
            && self.consistent.is_none()
            && self.consistent_with.is_none()
            && self.regex_rules.is_none()
            && self.replace_all.is_none()
            && self.on_no_match.is_none()
            && self.find.is_none()
            && self.replace.is_none()
            && self.use_regex.is_none()
            && self.noise_mode.is_none()
            && self.scale.is_none()
            && self.min.is_none()
            && self.max.is_none()
            && self.percent_true.is_none()
            && self.value.is_none()
            && self.preserve_nulls.is_none()
            && self.values.is_none()
            && self.max_categories.is_none()
            && self.start.is_none()
            && self.step.is_none()
            && self.partition_by.is_none()
            && self.max_partitions.is_none()
            && self.differential_privacy.is_none()
            && self.dp_epsilon.is_none()
            && self.dp_min_category_count.is_none()
            && self.template.is_none()
            && self.on_null_reference.is_none()
            && self.differential_privacy.is_none()
            && self.epsilon.is_none()
            && self.min_partition_size.is_none()
            && self.expression.is_none()
            && self.algebraic_on_null.is_none()
            && self.on_divide_by_zero.is_none()
            && self.child_table.is_none()
            && self.child_column.is_none()
            && self.child_key_columns.is_none()
            && self.parent_key_columns.is_none()
            && self.foreign_key_name.is_none()
            && self.on_empty_group.is_none()
            && self.delimiter.is_none()
            && self.quote_char.is_none()
            && self.preserve_quotes.is_none()
            && self.index_rules.is_none()
            && self.default_rule.is_none()
            && self.sequence_group.is_none()
            && self.sequence_order.is_none()
            && self.role.is_none()
            && self.geo_group.is_none()
            && self.grid_size_km.is_none()
            && self.min_cell_count.is_none()
            && self.start_timestamp.is_none()
            && self.end_timestamp.is_none()
            && self.element_rule.is_none()
            && self.preserve_null_elements.is_none()
            && self.on_element_error.is_none()
    }
}

/// Workspace-scoped reusable transform preset (built-in read-only or custom).
///
/// Presets are authoring templates: applying a preset snapshots its `action`, optional `key_name`,
/// and `transform_params` into each [`PolicyColumnRule`] so immutable policy versions are never
/// retroactively mutated if a preset is later edited or deleted.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TransformPresetRecord {
    /// Unique preset identifier (deterministic UUID for built-in presets).
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Unique preset name (case-insensitive within the workspace).
    pub name: String,
    /// Human-readable description of when to use this preset.
    pub description: String,
    /// Column transformation action configured by this preset.
    pub action: ColumnAction,
    /// Optional logical key reference name (only for `tokenize`, `fake`, `date_shift`; never raw key bytes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Typed transform parameters for `action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<TransformParams>,
    /// `true` for read-only built-in presets; `false` for custom workspace presets.
    pub built_in: bool,
    /// User ID that originally created this custom preset (`None` for built-in presets).
    pub created_by: Option<Uuid>,
    /// User ID that last updated this custom preset (`None` for built-in presets).
    pub updated_by: Option<Uuid>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Last modification timestamp.
    pub updated_at: Timestamp,
}

/// Request body for `POST /api/transform-presets`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateTransformPresetRequest {
    /// Unique preset name (cannot collide with built-in presets).
    pub name: String,
    /// Human-readable preset description.
    #[serde(default)]
    pub description: String,
    /// Column transformation action configured by this preset.
    pub action: ColumnAction,
    /// Optional logical key reference name (never raw key material).
    #[serde(default)]
    pub key_name: Option<String>,
    /// Optional typed transform parameters matching `action`.
    #[serde(default)]
    pub transform_params: Option<TransformParams>,
}

/// Request body for `PATCH /api/transform-presets/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateTransformPresetRequest {
    /// Updated preset name.
    pub name: Option<String>,
    /// Updated preset description.
    pub description: Option<String>,
    /// Updated column transformation action.
    pub action: Option<ColumnAction>,
    /// Updated logical key reference name (empty string clears `key_name`).
    pub key_name: Option<String>,
    /// Updated typed transform parameters (must match the resulting `action`).
    pub transform_params: Option<TransformParams>,
}

/// Response returned by `DELETE /api/transform-presets/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeleteTransformPresetResponse {
    /// Deleted custom preset identifier.
    pub id: Uuid,
    /// Always `true` when deletion succeeds.
    pub deleted: bool,
}

/// Single reference to a transform preset found in a policy's latest version.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TransformPresetOccurrence {
    /// Owning policy ID.
    pub policy_id: Uuid,
    /// Owning policy display name.
    pub policy_name: String,
    /// Latest policy version number scanned.
    pub policy_version: u32,
    /// Lifecycle state of the latest policy version.
    pub policy_version_state: PolicyVersionState,
    /// Source table schema name.
    pub schema: String,
    /// Source table name.
    pub table: String,
    /// Source column name.
    pub column: String,
    /// `true` when the reference comes from a conditional [`RowColumnOverrideSpec`] rather than a
    /// top-level [`PolicyColumnRule`].
    pub is_row_override: bool,
    /// Optional row-rule predicate expression when `is_row_override` is `true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_rule_when: Option<String>,
    /// `true` when the column's `action`, `key_name`, or `transform_params` diverged from the
    /// preset baseline.
    pub is_override: bool,
    /// Effective column action currently configured on the rule.
    pub action: ColumnAction,
    /// Effective logical key reference name currently configured on the rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Effective transform parameters currently configured on the rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<TransformParams>,
}

/// Usage audit summary for a single transform preset across all active policies' latest versions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TransformPresetUsage {
    /// Transform preset identifier.
    pub preset_id: Uuid,
    /// Number of column / row-override occurrences matching the preset baseline configuration.
    pub baseline_count: usize,
    /// Number of column / row-override occurrences whose configuration drifted from the preset.
    pub override_count: usize,
    /// Number of distinct active policies referencing this preset in their latest version.
    pub affected_policy_count: usize,
    /// Detailed list of occurrences ordered by policy name, schema, table, and column.
    pub occurrences: Vec<TransformPresetOccurrence>,
}

/// Request body for `POST /api/transform-presets/{id}/propagate`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PropagateTransformPresetRequest {
    /// Selected policy IDs whose latest versions should receive the preset update.
    pub policy_ids: Vec<Uuid>,
    /// When `true`, also overwrite columns that drifted from the preset baseline. When `false`,
    /// only baseline occurrences are updated.
    #[serde(default)]
    pub include_overrides: bool,
}

/// Outcome of propagating a preset update to a single policy.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PropagatePolicyDraftOutcome {
    /// A new draft policy version was created from the latest non-draft version.
    CreatedDraft,
    /// An existing open draft policy version was updated in place.
    UpdatedDraft,
    /// No matching columns changed in this policy, so no draft was created or modified.
    Skipped,
}

/// Per-policy summary entry returned by `POST /api/transform-presets/{id}/propagate`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PropagatePolicyDraftResult {
    /// Target policy ID.
    pub policy_id: Uuid,
    /// Target policy display name.
    pub policy_name: String,
    /// Whether a draft was created, updated, or skipped.
    pub outcome: PropagatePolicyDraftOutcome,
    /// Resulting draft version number (`None` when skipped).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u32>,
    /// Resulting draft policy version ID (`None` when skipped).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_id: Option<Uuid>,
    /// Number of column / row-override entries updated in this policy.
    pub updated_columns: usize,
}

/// Response returned by `POST /api/transform-presets/{id}/propagate`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PropagateTransformPresetResponse {
    /// Propagated preset identifier.
    pub preset_id: Uuid,
    /// Propagated preset name.
    pub preset_name: String,
    /// Whether overridden columns were included in this propagation.
    pub include_overrides: bool,
    /// Count of policies where a brand-new draft version was created.
    pub drafts_created: usize,
    /// Count of policies where an existing open draft version was updated.
    pub drafts_updated: usize,
    /// Total number of column / row-override rules updated across all selected policies.
    pub total_columns_updated: usize,
    /// Per-policy propagation outcomes.
    pub policies: Vec<PropagatePolicyDraftResult>,
}

/// Portable JSON representation of a custom transform preset (never contains raw key material).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ExportedTransformPreset {
    /// Preset display name.
    pub name: String,
    /// Human-readable description of when to use this preset.
    #[serde(default)]
    pub description: String,
    /// Column transformation action configured by this preset.
    pub action: ColumnAction,
    /// Optional logical key reference name (never raw key bytes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Optional typed transform parameters matching `action`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<TransformParams>,
}

/// JSON export bundle returned by `GET /api/transform-presets/export`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TransformPresetExportBundle {
    /// Export format schema version (currently `1`).
    pub schema_version: u32,
    /// Timestamp when the export bundle was generated.
    pub exported_at: Timestamp,
    /// Exported custom transform presets.
    pub presets: Vec<ExportedTransformPreset>,
}

/// Conflict resolution strategy for `POST /api/transform-presets/import`.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PresetImportConflictMode {
    /// Skip incoming presets whose name collides with an existing preset.
    #[default]
    Skip,
    /// Import colliding presets under a unique suffixed name (e.g. `Name (imported)`).
    Rename,
}

/// Request body for `POST /api/transform-presets/import`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ImportTransformPresetsRequest {
    /// Export format schema version (must be `1`).
    pub schema_version: u32,
    /// Conflict resolution strategy when an incoming preset name already exists.
    #[serde(default)]
    pub on_conflict: PresetImportConflictMode,
    /// Custom presets to validate and import.
    pub presets: Vec<ExportedTransformPreset>,
}

/// Per-item import outcome status.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ImportTransformPresetStatus {
    /// Preset was created with its original name.
    Created,
    /// Preset collided with an existing name and was created under a unique renamed title.
    Renamed,
    /// Preset collided with an existing name and was skipped.
    Skipped,
    /// Preset failed validation or workspace capacity checks.
    Error,
}

/// Per-preset outcome entry returned by `POST /api/transform-presets/import`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportTransformPresetItemResult {
    /// Zero-based index of the preset in the request `presets` array.
    pub index: usize,
    /// Original preset name supplied in the import payload.
    pub original_name: String,
    /// Final persisted preset name (`None` when skipped or errored).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub final_name: Option<String>,
    /// Outcome status for this item.
    pub status: ImportTransformPresetStatus,
    /// Created preset ID (`None` when skipped or errored).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<Uuid>,
    /// Validation or capacity error message when `status` is `error`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Response returned by `POST /api/transform-presets/import`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportTransformPresetsResponse {
    /// Newly created custom transform preset records.
    pub imported: Vec<TransformPresetRecord>,
    /// Per-preset import outcomes including validation errors and conflict resolutions.
    pub results: Vec<ImportTransformPresetItemResult>,
    /// Count of presets created with their original name.
    pub created_count: usize,
    /// Count of presets created under a renamed title.
    pub renamed_count: usize,
    /// Count of colliding presets skipped.
    pub skipped_count: usize,
    /// Count of presets that failed validation or capacity checks.
    pub error_count: usize,
}

#[expect(clippy::trivially_copy_pass_by_ref)]
const fn is_false(value: &bool) -> bool {
    !*value
}

/// Per-column policy rule entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyColumnRule {
    /// Source column name.
    pub column: String,
    /// Optional destination column name alias emitted in output schemas and column lineage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_name: Option<String>,
    /// Classification label asserted for this column (validated against catalog classifications).
    pub classification: Option<ClassificationLabel>,
    /// Transformation action.
    pub action: ColumnAction,
    /// Optional entity type name (`"patient"`, `"member"`, etc.).
    pub entity_type: Option<String>,
    /// Optional key reference name (never key bytes).
    pub key_name: Option<String>,
    /// Optional typed transform parameters overriding heuristic defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<TransformParams>,
    /// Optional informational metadata recording which workspace preset was applied as a template.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<Uuid>,
    /// Optional steward or reviewer comment documenting the masking rationale for this column.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    /// Explicit operator opt-out from automatic parent primary-key generator propagation across
    /// referencing foreign keys.
    #[serde(default, skip_serializing_if = "is_false")]
    pub fk_override: bool,
    /// When `true` on a parent policy, linked child policies cannot override or remove this column's rule.
    #[serde(default, skip_serializing_if = "is_false")]
    pub locked_for_children: bool,
}

/// Parameterized conditional column override specification within a [`PolicyRowRule`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct RowColumnOverrideSpec {
    /// Replacement transformation action applied when the row predicate matches.
    pub action: ColumnAction,
    /// Optional logical key reference name (only for `tokenize`, `fake`, `date_shift`; never key bytes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_name: Option<String>,
    /// Optional typed transform parameters overriding heuristic defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform_params: Option<TransformParams>,
    /// Optional informational metadata recording which workspace preset was applied as a template.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<Uuid>,
}

/// Conditional column override value in [`PolicyRowRule::column_overrides`].
///
/// Untagged union supporting both legacy bare [`ColumnAction`] strings (e.g. `"redact"`) and
/// structured [`RowColumnOverrideSpec`] objects carrying `key_name`, `transform_params`, and
/// `preset_id`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(untagged)]
pub enum RowColumnOverride {
    /// Legacy bare action string without explicit key or transform parameters.
    Action(ColumnAction),
    /// Structured override with optional `key_name`, `transform_params`, and `preset_id`.
    Detailed(Box<RowColumnOverrideSpec>),
}

impl RowColumnOverride {
    /// Returns the replacement [`ColumnAction`] for this override.
    #[must_use]
    pub const fn action(&self) -> ColumnAction {
        match self {
            Self::Action(action) => *action,
            Self::Detailed(spec) => spec.action,
        }
    }

    /// Returns the optional logical key reference name, if configured.
    #[must_use]
    pub fn key_name(&self) -> Option<&str> {
        match self {
            Self::Action(_) => None,
            Self::Detailed(spec) => spec.key_name.as_deref(),
        }
    }

    /// Returns the optional typed [`TransformParams`], if configured.
    #[must_use]
    pub fn transform_params(&self) -> Option<&TransformParams> {
        match self {
            Self::Action(_) => None,
            Self::Detailed(spec) => spec.transform_params.as_ref(),
        }
    }

    /// Returns the optional workspace preset ID applied as a template, if recorded.
    #[must_use]
    pub fn preset_id(&self) -> Option<Uuid> {
        match self {
            Self::Action(_) => None,
            Self::Detailed(spec) => spec.preset_id,
        }
    }
}

impl From<ColumnAction> for RowColumnOverride {
    fn from(action: ColumnAction) -> Self {
        Self::Action(action)
    }
}

impl From<RowColumnOverrideSpec> for RowColumnOverride {
    fn from(spec: RowColumnOverrideSpec) -> Self {
        Self::Detailed(Box::new(spec))
    }
}

/// Row exclusion or conditional column rule.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct PolicyRowRule {
    /// Optional predicate excluding matching rows.
    pub exclude_when: Option<String>,
    /// Optional conditional predicate triggering column overrides.
    pub when: Option<String>,
    /// Optional column action or parameterized overrides when `when` matches.
    #[serde(default)]
    pub column_overrides: BTreeMap<String, RowColumnOverride>,
}

/// Table execution mode within a [`PolicyTableRule`].
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TableMode {
    /// Read, filter, and de-identify rows according to column and row rules (default).
    #[default]
    DeIdentify,
    /// Read the full source table on every run and append de-identified snapshot rows
    /// with run metadata columns without overwriting prior snapshots.
    FullRefreshAppend,
    /// Skip source row scanning and emit an empty table matching the allow-listed output schema.
    Truncate,
    /// Skip source row scanning and sink writes, leaving existing destination rows untouched.
    PreserveDestination,
    /// Incrementally sync new or updated rows after the pipeline's last committed watermark.
    Incremental,
}

impl TableMode {
    /// Returns `true` when this table mode reads and emits source rows
    /// ([`Self::DeIdentify`], [`Self::FullRefreshAppend`], or [`Self::Incremental`]).
    #[must_use]
    pub const fn emits_source_rows(self) -> bool {
        match self {
            Self::DeIdentify | Self::FullRefreshAppend | Self::Incremental => true,
            Self::Truncate | Self::PreserveDestination => false,
        }
    }
}

/// Incremental synchronization configuration on a [`PolicyTableRule`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyIncrementalConfig {
    /// Incremental capture method (`watermark` column or PostgreSQL `wal_cdc`).
    #[serde(default)]
    pub replication_method: IncrementalReplicationMethod,
    /// Monotonic source column tracked as the incremental watermark (required for `watermark`,
    /// optional/empty for `wal_cdc`).
    #[serde(default)]
    pub watermark_column: String,
    /// Destination write strategy (`upsert` by primary key or `append_only`).
    #[serde(default)]
    pub write_strategy: IncrementalWriteStrategy,
    /// Delete propagation mode when `replication_method == wal_cdc` (`tombstone` or `hard_delete`).
    #[serde(default)]
    pub delete_mode: WalDeleteMode,
    /// Optional overlap lookback window in seconds subtracted from timestamp/date watermarks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lookback_seconds: Option<u64>,
}

/// Strategy for upstream lookup tables referenced by subsetted tables.
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LookupTableMode {
    /// Retain all rows in upstream lookup tables (default reference mode).
    #[default]
    Full,
    /// Retain only rows whose referenced key is matched by kept child rows.
    ReferencedOnly,
}

/// Strategy for active `DeIdentify` tables outside the subsetting graph.
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OutOfSubsetTableMode {
    /// Copy all rows from unconnected active tables (default, preserving legacy behavior).
    #[default]
    Full,
    /// Emit zero rows while preserving destination table schemas for unconnected active tables.
    Truncate,
}

/// Steward-confirmed foreign-key edge ignored to break a cycle during subsetting.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyCycleBreakEdge {
    /// Referencing (child) schema name.
    pub from_schema: String,
    /// Referencing (child) table name.
    pub from_table: String,
    /// Foreign-key constraint name on `from_schema.from_table`.
    pub constraint_name: String,
}

/// Policy-scoped virtual foreign-key relationship declared when source schemas omit physical
/// database foreign-key constraints.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyVirtualForeignKey {
    /// Unique edge name identifying this virtual foreign key within the policy.
    pub name: String,
    /// Referencing (child) schema name.
    pub child_schema: String,
    /// Referencing (child) table name.
    pub child_table: String,
    /// Ordered referencing column names on `child_schema.child_table`.
    pub child_columns: Vec<String>,
    /// Referenced (parent) schema name.
    pub parent_schema: String,
    /// Referenced (parent) table name.
    pub parent_table: String,
    /// Ordered referenced column names on `parent_schema.parent_table`.
    pub parent_columns: Vec<String>,
}

/// A single target root table within a multi-target [`PolicySubsettingConfig`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicySubsetTarget {
    /// Target root table schema name.
    pub target_schema: String,
    /// Target root table name.
    pub target_table: String,
    /// Deterministic sample percentage in `0.01..=100.0`.
    pub sample_percent: f64,
    /// Optional root filter predicate applied before percentage sampling.
    #[serde(default)]
    pub root_predicate: Option<String>,
}

/// Policy-level FK-graph percentage subsetting configuration.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PolicySubsettingConfig {
    /// Ordered list of target root tables (must be non-empty).
    pub targets: Vec<PolicySubsetTarget>,
    /// Deterministic seed reference controlling row-hash membership across retries and workers.
    pub seed_ref: String,
    /// Strategy for upstream lookup tables referenced by subsetted tables.
    #[serde(default)]
    pub lookup_mode: LookupTableMode,
    /// Strategy for active `DeIdentify` tables outside the subset graph.
    #[serde(default)]
    pub out_of_subset_mode: OutOfSubsetTableMode,
    /// Steward-confirmed foreign-key edges excluded to break cyclic foreign-key references.
    #[serde(default)]
    pub cycle_break_edges: Vec<PolicyCycleBreakEdge>,
    /// Policy-scoped virtual foreign-key relationships merged with physical catalog constraints.
    #[serde(default)]
    pub virtual_foreign_keys: Vec<PolicyVirtualForeignKey>,
}

impl<'de> Deserialize<'de> for PolicySubsettingConfig {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct PolicySubsettingConfigWire {
            #[serde(default)]
            targets: Option<Vec<PolicySubsetTarget>>,
            #[serde(default)]
            target_schema: Option<String>,
            #[serde(default)]
            target_table: Option<String>,
            #[serde(default)]
            sample_percent: Option<f64>,
            #[serde(default)]
            root_predicate: Option<String>,
            seed_ref: String,
            #[serde(default)]
            lookup_mode: LookupTableMode,
            #[serde(default)]
            out_of_subset_mode: OutOfSubsetTableMode,
            #[serde(default)]
            cycle_break_edges: Vec<PolicyCycleBreakEdge>,
            #[serde(default)]
            virtual_foreign_keys: Vec<PolicyVirtualForeignKey>,
        }

        let wire = PolicySubsettingConfigWire::deserialize(deserializer)?;
        let targets = if let Some(targets) = wire.targets {
            if wire.target_schema.is_some()
                || wire.target_table.is_some()
                || wire.sample_percent.is_some()
                || wire.root_predicate.is_some()
            {
                return Err(serde::de::Error::custom(
                    "subsetting config cannot specify both `targets` and legacy scalar `target_schema`/`target_table`/`sample_percent`/`root_predicate` fields",
                ));
            }
            targets
        } else {
            let target_schema = wire
                .target_schema
                .ok_or_else(|| serde::de::Error::missing_field("targets"))?;
            let target_table = wire
                .target_table
                .ok_or_else(|| serde::de::Error::missing_field("target_table"))?;
            let sample_percent = wire
                .sample_percent
                .ok_or_else(|| serde::de::Error::missing_field("sample_percent"))?;
            vec![PolicySubsetTarget {
                target_schema,
                target_table,
                sample_percent,
                root_predicate: wire.root_predicate,
            }]
        };

        Ok(Self {
            targets,
            seed_ref: wire.seed_ref,
            lookup_mode: wire.lookup_mode,
            out_of_subset_mode: wire.out_of_subset_mode,
            cycle_break_edges: wire.cycle_break_edges,
            virtual_foreign_keys: wire.virtual_foreign_keys,
        })
    }
}

/// Table selection and transformation rules within a policy definition.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyTableRule {
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Table execution mode (`de_identify` by default, `truncate` for schema-only zero rows, `preserve_destination` to leave destination rows untouched, or `incremental` for watermark-based delta sync).
    #[serde(default)]
    pub mode: TableMode,
    /// Incremental watermark sync configuration (required when `mode == TableMode::Incremental`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incremental: Option<PolicyIncrementalConfig>,
    /// Optional primary entity type name.
    pub entity_type: Option<String>,
    /// Optional entity key column name.
    pub entity_key_column: Option<String>,
    /// Explicit column allow-list (deny-by-default: unlisted columns are excluded).
    pub columns: Vec<PolicyColumnRule>,
    /// Optional row rules.
    #[serde(default)]
    pub rows: Vec<PolicyRowRule>,
    /// Optional per-table SQL `WHERE` inclusion filter (`RowPredicate` syntax).
    /// Allowed only on row-emitting table modes (`de_identify` and `incremental`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub where_filter: Option<String>,
}

/// Complete declarative policy definition persisted inside an immutable [`PolicyVersion`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyDefinition {
    /// Selected tables and column/row rules (must be non-empty).
    pub tables: Vec<PolicyTableRule>,
    /// Optional policy-level FK-graph percentage subsetting configuration.
    #[serde(default)]
    pub subsetting: Option<PolicySubsettingConfig>,
    /// Policy-level virtual foreign-key relationships used for primary-key generator propagation
    /// and FK-graph subsetting even when `subsetting` is not configured.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub virtual_foreign_keys: Vec<PolicyVirtualForeignKey>,
}

impl PolicyDefinition {
    /// Return all effective virtual foreign keys declared at the policy level plus any legacy
    /// entries nested under `subsetting.virtual_foreign_keys`.
    #[must_use]
    pub fn effective_virtual_foreign_keys(&self) -> Vec<&PolicyVirtualForeignKey> {
        let mut combined: Vec<&PolicyVirtualForeignKey> =
            self.virtual_foreign_keys.iter().collect();
        if let Some(sub) = self.subsetting.as_ref() {
            combined.extend(sub.virtual_foreign_keys.iter());
        }
        combined
    }
}

/// Lifecycle state of an immutable [`PolicyVersion`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyVersionState {
    /// Editable draft prior to submission.
    Draft,
    /// Submitted for four-eyes approval.
    InReview,
    /// Approved by a distinct Approver (`author_id != approver_id`); immutable forever.
    Approved,
    /// Superseded by a newer approved version.
    Retired,
    /// Rejected during review.
    Rejected,
}

/// Policy header record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Policy {
    /// Unique policy ID.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Unique policy name.
    pub name: String,
    /// Human-readable description.
    pub description: String,
    /// Source connection ID.
    pub connection_id: Uuid,
    /// Target sink ID.
    pub sink_id: Uuid,
    /// Environment tag (`prod-analytics` or `lower-env`).
    pub environment: PolicyEnvironment,
    /// Target mode (`raw` or `lake`).
    pub target_mode: TargetMode,
    /// Creator user ID.
    pub created_by: Uuid,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Latest policy version number (0 if no version yet).
    pub latest_version: u32,
    /// Lifecycle state of the latest policy version (`None` if `latest_version == 0`).
    #[serde(default)]
    pub latest_version_state: Option<PolicyVersionState>,
    /// Highest approved policy version number (`None` if no version has been approved yet).
    #[serde(default)]
    pub latest_approved_version: Option<u32>,
    /// Timestamp when the policy was soft-archived (`None` if active).
    #[serde(default)]
    pub archived_at: Option<Timestamp>,
    /// User ID that archived the policy (`None` if active).
    #[serde(default)]
    pub archived_by: Option<Uuid>,
    /// Optional parent policy ID when this policy is a linked child inheriting rules from a parent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_policy_id: Option<Uuid>,
    /// Approved parent policy version number currently inherited by this child policy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherited_parent_version: Option<u32>,
    /// Server-enriched parent policy name for linked child policies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_policy_name: Option<String>,
    /// Server-enriched highest approved version number on the parent policy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_latest_approved_version: Option<u32>,
    /// Server-enriched flag indicating whether a newer approved parent policy version is available to sync.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_update_available: Option<bool>,
}

/// Request body for `POST /api/policies`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatePolicyRequest {
    /// Unique policy name.
    pub name: String,
    /// Optional description.
    #[serde(default)]
    pub description: String,
    /// Source connection ID.
    pub connection_id: Uuid,
    /// Target sink ID.
    pub sink_id: Uuid,
    /// Target environment tag.
    pub environment: PolicyEnvironment,
    /// Target write mode.
    pub target_mode: TargetMode,
}

/// Request body for `PATCH /api/policies/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdatePolicyRequest {
    /// Optional updated policy name (must be non-empty and unique among active policies).
    #[serde(default)]
    pub name: Option<String>,
    /// Optional updated human-readable description.
    #[serde(default)]
    pub description: Option<String>,
    /// Optional updated source connection ID (allowed only when `latest_version == 0` and unbound).
    #[serde(default)]
    pub connection_id: Option<Uuid>,
    /// Optional updated target sink ID (allowed only when `latest_version == 0` and unbound).
    #[serde(default)]
    pub sink_id: Option<Uuid>,
    /// Optional updated environment tag (allowed only when `latest_version == 0` and unbound).
    #[serde(default)]
    pub environment: Option<PolicyEnvironment>,
    /// Optional updated target mode (allowed only when `latest_version == 0` and unbound).
    #[serde(default)]
    pub target_mode: Option<TargetMode>,
}

const fn default_copy_rules() -> bool {
    true
}

/// Inheritance link mode when cloning an existing policy via `POST /api/policies/{id}/clone`.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyInheritanceMode {
    /// Standalone copy with no ongoing link to the source policy (default).
    #[default]
    Detached,
    /// Linked child policy that inherits approved parent rules and stores targeted override patches.
    LinkedChild,
}

/// Request body for `POST /api/policies/{id}/clone`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClonePolicyRequest {
    /// Unique policy name for the clone (among active policies).
    pub name: String,
    /// Optional description (defaults to source policy's description when omitted).
    #[serde(default)]
    pub description: Option<String>,
    /// Optional target environment (defaults to source policy's environment when omitted).
    #[serde(default)]
    pub environment: Option<PolicyEnvironment>,
    /// Optional target sink ID (defaults to source policy's sink when omitted).
    #[serde(default)]
    pub sink_id: Option<Uuid>,
    /// Optional target mode (defaults to source policy's target mode when omitted).
    #[serde(default)]
    pub target_mode: Option<TargetMode>,
    /// When `true` (default), copies rules from `source_version` (or latest version) into a new `v1` draft.
    #[serde(default = "default_copy_rules")]
    pub copy_rules: bool,
    /// Optional explicit source version to copy when `copy_rules` is `true` (defaults to latest version).
    #[serde(default)]
    pub source_version: Option<u32>,
    /// Inheritance link mode (`detached` by default, or `linked_child` to derive a linked child policy).
    #[serde(default)]
    pub inheritance_mode: PolicyInheritanceMode,
}

/// Child table-level override entry stored inside a [`PolicyOverridePatch`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyTableOverride {
    /// Source schema name.
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// When `true`, removes a non-locked parent table from the child policy.
    #[serde(default, skip_serializing_if = "is_false")]
    pub excluded: bool,
    /// Optional overridden table execution mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<TableMode>,
    /// Optional overridden incremental watermark configuration (`Some(None)` clears, `Some(Some(cfg))` sets).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incremental: Option<Option<PolicyIncrementalConfig>>,
    /// Optional overridden primary entity type (`Some(None)` clears, `Some(Some(val))` sets).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_type: Option<Option<String>>,
    /// Optional overridden entity key column (`Some(None)` clears, `Some(Some(val))` sets).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_key_column: Option<Option<String>>,
}

/// Child column-level override entry stored inside a [`PolicyOverridePatch`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyColumnOverride {
    /// Source schema name.
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Source column name.
    pub column: String,
    /// Replacement column rule (`None` removes a non-locked inherited column from the child allow-list).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<PolicyColumnRule>,
}

/// Child row-rule override entry stored inside a [`PolicyOverridePatch`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyRowOverride {
    /// Source schema name.
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Replacement row rules for this table in the child policy.
    #[serde(default)]
    pub rows: Vec<PolicyRowRule>,
}

/// Child subsetting configuration override stored inside a [`PolicyOverridePatch`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicySubsettingOverride {
    /// Replacement subsetting config (`None` disables inherited subsetting in the child).
    #[serde(default)]
    pub config: Option<PolicySubsettingConfig>,
}

/// Structured child override patch layered deterministically onto an approved parent [`PolicyDefinition`].
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyOverridePatch {
    /// Table-level additions, exclusions, or mode/entity overrides.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub table_overrides: Vec<PolicyTableOverride>,
    /// Column-level rule overrides, additions, or exclusions.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub column_overrides: Vec<PolicyColumnOverride>,
    /// Per-table row-rule overrides.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub row_overrides: Vec<PolicyRowOverride>,
    /// Optional policy-level subsetting override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subsetting_override: Option<PolicySubsettingOverride>,
    /// Optional replacement virtual foreign keys list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub virtual_foreign_keys_override: Option<Vec<PolicyVirtualForeignKey>>,
}

impl PolicyOverridePatch {
    /// Returns `true` when this patch contains no table, column, row, subsetting, or VFK overrides.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.table_overrides.is_empty()
            && self.column_overrides.is_empty()
            && self.row_overrides.is_empty()
            && self.subsetting_override.is_none()
            && self.virtual_foreign_keys_override.is_none()
    }
}

/// Category of inheritance conflict reported when resolving or syncing a child policy with its parent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyInheritanceConflictKind {
    /// Child override attempted to modify or remove a parent-locked sensitivity rule.
    LockedByParent,
    /// Parent policy removed a table that the child policy had overridden.
    ParentRemovedTable,
    /// Parent policy removed a column that the child policy had overridden.
    ParentRemovedColumn,
    /// Parent policy updated a column rule that the child policy also overrides (child override kept for review).
    ParentModifiedOverriddenColumn,
    /// Newly inherited parent column was auto-hardened to satisfy child `lower-env` guardrails.
    LowerEnvGuardrailAdjusted,
}

/// Structured conflict entry returned during parent-child sync or validation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyInheritanceConflict {
    /// Conflict category.
    pub kind: PolicyInheritanceConflictKind,
    /// Affected source schema name, if applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_name: Option<String>,
    /// Affected source table name, if applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_name: Option<String>,
    /// Affected source column name, if applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<String>,
    /// Human-readable explanation of the conflict and resolution taken.
    pub message: String,
}

/// Per-column rule origin label for linked child policies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyColumnOriginKind {
    /// Rule is inherited unchanged from the referenced parent policy version.
    Inherited,
    /// Rule is newly added in the parent policy version relative to the previous inherited version.
    InheritedNew,
    /// Rule is locally overridden in the child policy.
    Overridden,
    /// Rule is locked by the parent policy and cannot be overridden or removed in the child.
    LockedByParent,
    /// Column exists only in the child policy (not present in the parent policy).
    ChildOnly,
}

/// Per-column origin metadata returned by `GET /api/policies/{id}/inheritance`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyColumnOrigin {
    /// Source schema name.
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Source column name.
    pub column: String,
    /// Origin classification of this column rule.
    pub origin: PolicyColumnOriginKind,
    /// Parent policy's column rule when present in the referenced parent version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_rule: Option<PolicyColumnRule>,
    /// Parent version number where this column first appeared (populated for `inherited_new`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub introduced_in_parent_version: Option<u32>,
}

/// Request body for `POST /api/policies/{id}/sync-parent`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncPolicyWithParentRequest {
    /// Optional explicit approved parent version to sync to (defaults to parent's `latest_approved_version`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_version: Option<u32>,
}

/// Response returned by `POST /api/policies/{id}/sync-parent`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncPolicyWithParentResponse {
    /// Updated child policy header (with updated `inherited_parent_version` and `latest_version`).
    pub policy: Policy,
    /// Newly staged child draft [`PolicyVersion`] containing the merged definition and updated override patch.
    pub version: PolicyVersion,
    /// Previously inherited parent version number (`None` if initial sync).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_parent_version: Option<u32>,
    /// Target approved parent version number synced into the new child draft.
    pub to_parent_version: u32,
    /// Count of newly added parent column rules included in this sync.
    pub added_parent_rules: usize,
    /// Count of updated parent column rules propagated in this sync.
    pub updated_parent_rules: usize,
    /// Count of local child overrides preserved across the sync.
    pub kept_overrides: usize,
    /// Conflicts or adjustments flagged for author review before four-eyes submission.
    #[serde(default)]
    pub conflicts: Vec<PolicyInheritanceConflict>,
}

/// Response returned by `GET /api/policies/{id}/inheritance`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyInheritanceStatusResponse {
    /// Child policy ID.
    pub policy_id: Uuid,
    /// Linked parent policy ID (`None` if standalone/detached).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_policy_id: Option<Uuid>,
    /// Linked parent policy name (`None` if standalone/detached).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_policy_name: Option<String>,
    /// Approved parent version currently inherited by the child policy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherited_parent_version: Option<u32>,
    /// Highest approved version currently available on the parent policy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_latest_approved_version: Option<u32>,
    /// Whether a newer approved parent version exists beyond `inherited_parent_version`.
    pub parent_update_available: bool,
    /// Count of new parent column rules in `parent_latest_approved_version` relative to `inherited_parent_version`.
    pub pending_new_parent_rules: usize,
    /// Count of modified parent column rules in `parent_latest_approved_version` relative to `inherited_parent_version`.
    pub pending_updated_parent_rules: usize,
    /// Count of active local overrides on the child policy's latest version.
    pub local_override_count: usize,
    /// Approved parent definition at `inherited_parent_version` (used by the UI for `Revert to parent`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_definition: Option<PolicyDefinition>,
    /// Per-column rule origins for the child policy's latest version.
    #[serde(default)]
    pub column_origins: Vec<PolicyColumnOrigin>,
}

/// Immutable policy version row.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyVersion {
    /// Unique policy version ID.
    pub id: Uuid,
    /// Owning policy ID.
    pub policy_id: Uuid,
    /// Monotonic version number (`>= 1`).
    pub version: u32,
    /// Lifecycle state.
    pub state: PolicyVersionState,
    /// Author user ID (enforced `author_id != approver_id` during approval).
    pub author_id: Uuid,
    /// Server-resolved author display name (`None` if the user account was deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_display_name: Option<String>,
    /// Server-resolved author username (`None` if the user account was deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_username: Option<String>,
    /// Policy table/column/row definition.
    pub definition: PolicyDefinition,
    /// SHA-256 hex digest of canonical serialized `definition`.
    pub definition_hash: String,
    /// Approved parent policy version number this child version inherited from (`None` for standalone policies).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherited_parent_version: Option<u32>,
    /// Structured child override patch layered onto the referenced parent version (`None` for standalone policies).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_patch: Option<PolicyOverridePatch>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Timestamp when submitted for review.
    pub submitted_at: Option<Timestamp>,
    /// Timestamp when approved or rejected.
    pub finalized_at: Option<Timestamp>,
}

/// Policy version item returned by `GET /api/policies/{id}/versions`.
///
/// When `include_definition=true` (the default), `definition` is populated and the serialized
/// JSON matches [`PolicyVersion`]. When `include_definition=false`, `definition` is `None`
/// and omitted from JSON so version selectors avoid transferring full rule sets.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyVersionSummary {
    /// Unique policy version ID.
    pub id: Uuid,
    /// Owning policy ID.
    pub policy_id: Uuid,
    /// Monotonic version number (`>= 1`).
    pub version: u32,
    /// Lifecycle state.
    pub state: PolicyVersionState,
    /// Author user ID (enforced `author_id != approver_id` during approval).
    pub author_id: Uuid,
    /// Server-resolved author display name (`None` if the user account was deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_display_name: Option<String>,
    /// Server-resolved author username (`None` if the user account was deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_username: Option<String>,
    /// Policy table/column/row definition (omitted when `include_definition=false`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<PolicyDefinition>,
    /// SHA-256 hex digest of canonical serialized `definition`.
    pub definition_hash: String,
    /// Approved parent policy version number this child version inherited from (`None` for standalone policies).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherited_parent_version: Option<u32>,
    /// Structured child override patch layered onto the referenced parent version (`None` for standalone policies).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_patch: Option<PolicyOverridePatch>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Timestamp when submitted for review.
    pub submitted_at: Option<Timestamp>,
    /// Timestamp when approved or rejected.
    pub finalized_at: Option<Timestamp>,
}

/// Request body for `POST /api/policies/{id}/versions`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatePolicyVersionRequest {
    /// Declarative table/column/row rules.
    pub definition: PolicyDefinition,
    /// Optional explicit structured child override patch (computed automatically from `definition` when omitted on a linked child policy).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_patch: Option<PolicyOverridePatch>,
}

/// Approval decision recorded in `approvals`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    /// Policy version approved.
    Approved,
    /// Policy version rejected.
    Rejected,
}

/// Request body for `POST /api/policies/{id}/versions/{v}/approve` and `.../reject`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalDecisionRequest {
    /// Review comment recorded in `approvals` and `audit_log`.
    #[serde(default)]
    pub comment: String,
}

/// Immutable approval/rejection record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApprovalRecord {
    /// Unique approval ID.
    pub id: Uuid,
    /// Target policy version ID.
    pub policy_version_id: Uuid,
    /// Approver user ID.
    pub approver_id: Uuid,
    /// Server-resolved approver display name (`None` if the user account was deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approver_display_name: Option<String>,
    /// Server-resolved approver username (`None` if the user account was deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approver_username: Option<String>,
    /// Decision (`approved` or `rejected`).
    pub decision: ApprovalDecision,
    /// Review comment.
    pub comment: String,
    /// Decision timestamp.
    pub created_at: Timestamp,
}

/// Response returned by approve/reject endpoints.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyDecisionResponse {
    /// Updated policy version.
    pub policy_version: PolicyVersion,
    /// Recorded approval/rejection row.
    pub approval: ApprovalRecord,
}

/// Export bundle returned by `GET /api/policies/{id}/export`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyExport {
    /// Schema version of the export envelope (`"1"`).
    pub export_version: String,
    /// Policy metadata.
    pub policy: Policy,
    /// Exported policy version.
    pub version: PolicyVersion,
    /// Associated approval records.
    pub approvals: Vec<ApprovalRecord>,
}

/// Export bundle embedded in [`ApprovalQueueEntry`] returned by `GET /api/approvals/queue`.
///
/// When `include_definitions=true` (the default), `version.definition` is populated and
/// `table_count` is omitted so the serialized JSON matches [`PolicyExport`] byte-for-byte.
/// When `include_definitions=false`, `version.definition` is `None` (omitted from JSON) and
/// `table_count` reports the number of tables in the version's definition for compact UI headers.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyExportSummary {
    /// Schema version of the export envelope (`"1"`).
    pub export_version: String,
    /// Policy metadata (populated when `include_definitions=true`; omitted in summary mode since
    /// the parent [`ApprovalQueueEntry::policy`] already carries the same metadata).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<Policy>,
    /// Exported policy version metadata (and full definition when `include_definitions=true`).
    pub version: PolicyVersionSummary,
    /// Associated approval records.
    pub approvals: Vec<ApprovalRecord>,
    /// Number of allowed tables in this policy version's definition (populated when
    /// `include_definitions=false`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_count: Option<usize>,
}

/// Aggregated approval queue entry returned by `GET /api/approvals/queue`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ApprovalQueueEntry {
    /// Policy metadata.
    pub policy: Policy,
    /// Export bundle for the policy version under review (or requested version).
    pub current: PolicyExportSummary,
    /// Export bundle for the latest approved baseline (or immediately preceding version), if any.
    pub previous: Option<PolicyExportSummary>,
}

/// Maximum number of sample values evaluated per column in `POST /api/policies/{id}/preview`.
pub const MAX_PREVIEW_SAMPLES: usize = 10;

/// Maximum number of row-aligned sample tuples cached per table and returned by `POST /api/policies/{id}/preview`.
pub const MAX_PREVIEW_ROWS: usize = 25;

/// Maximum UTF-8 byte length for a single sampled text cell captured during worker discovery
/// or accepted by `POST /api/worker/discovery/{job_id}/complete`.
pub const MAX_SAMPLE_CELL_BYTES: usize = 256;

/// Maximum estimated serialized JSON byte budget for a single table's [`ReportedTableSampleRows`].
pub const MAX_TABLE_SAMPLE_BYTES: usize = 64 * 1024;

/// Maximum total estimated serialized JSON byte budget across all `table_samples` in a
/// [`CompleteDiscoveryJobRequest`], leaving ample headroom for catalog metadata and suggestions
/// under `DISCOVERY_COMPLETE_MAX_BODY_BYTES`.
pub const MAX_DISCOVERY_TABLE_SAMPLES_BYTES: usize = 1024 * 1024;

/// Maximum JSON nesting depth traversed during worker discovery schema extraction.
pub const MAX_JSON_SCHEMA_DEPTH: usize = 16;

/// Maximum unique normalized JSONPath nodes retained per discovered JSON column.
pub const MAX_JSON_SCHEMA_PATHS_PER_COLUMN: usize = 256;

/// Maximum leaf-masked JSON sample documents captured per JSON column for Single view and preview.
pub const MAX_JSON_SCHEMA_SAMPLE_ROWS: usize = 100;

/// Maximum masked leaf sample previews retained per discovered JSON schema node.
pub const MAX_JSON_SCHEMA_LEAF_SAMPLES: usize = 3;

/// Maximum UTF-8 byte length for a single masked leaf sample value in JSON schema metadata.
pub const MAX_JSON_SCHEMA_LEAF_BYTES: usize = 128;

/// Maximum serialized JSON byte budget for a single column's [`JsonColumnSchemaDto`].
pub const MAX_JSON_SCHEMA_COLUMN_BYTES: usize = 64 * 1024;

/// Maximum total serialized JSON byte budget across all `json_schemas` in a
/// [`CompleteDiscoveryJobRequest`].
pub const MAX_DISCOVERY_JSON_SCHEMAS_BYTES: usize = 256 * 1024;

/// Maximum number of columns allowed in a single `POST /api/policies/{id}/preview` request.
pub const MAX_PREVIEW_COLUMNS: usize = 64;

/// Maximum byte length of `PolicyPreviewRequest.reason` to bound hash-chained audit metadata.
pub const MAX_PREVIEW_REASON_BYTES: usize = 1024;

/// Maximum byte length of `PolicyPreviewRequest.row_filter` predicate expression.
pub const MAX_PREVIEW_ROW_FILTER_BYTES: usize = 1024;

/// Maximum byte length of identifier and key reference fields in `PolicyPreviewRequest`.
pub const MAX_PREVIEW_IDENTIFIER_BYTES: usize = 256;

/// Origin of sample inputs evaluated by `POST /api/policies/{id}/preview`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreviewSampleSource {
    /// Masked samples cached from classification discovery (default; zero raw PHI).
    CatalogMasked,
    /// Audited unmasked catalog samples (requires `samples:unmask` and a business reason).
    CatalogUnmasked,
    /// Deterministic type- and classification-matched synthetic samples (when no catalog samples exist).
    Synthetic,
}

/// Request body for `POST /api/policies/{id}/preview`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyPreviewRequest {
    /// Optional snapshot ID to load catalog metadata and cached samples from.
    /// When omitted, the server selects the latest discovered snapshot for the policy's connection.
    #[serde(default)]
    pub snapshot_id: Option<Uuid>,
    /// Unsaved table rule (allow-listed columns and optional entity binding) to preview.
    pub table_rule: PolicyTableRule,
    /// Optional column name to restrict preview evaluation to a single column in `table_rule.columns`.
    #[serde(default)]
    pub column: Option<String>,
    /// Optional 0-based index into `table_rule.rows` selecting a conditional row override to
    /// evaluate against sample values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_rule_index: Option<usize>,
    /// Optional `unbak-policy` `RowPredicate` expression applied to cached source rows before
    /// transformations (for example, `state = 'CA'`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_filter: Option<String>,
    /// Opt in to transforming stored unmasked catalog samples (requires `samples:unmask` and `reason`).
    #[serde(default)]
    pub use_unmasked: bool,
    /// Mandatory non-empty business justification when `use_unmasked` is `true`.
    #[serde(default)]
    pub reason: Option<String>,
}

/// A single side-by-side input/output sample pair in a column preview.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PreviewSamplePair {
    /// Sample input value (masked catalog sample, synthetic value, or audited unmasked sample).
    pub input: String,
    /// Protected output value produced by `unbak-deid`, or `None` for `NULL` / dropped columns.
    pub output: Option<String>,
}

impl fmt::Debug for PreviewSamplePair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreviewSamplePair")
            .field("input", &"<redacted>")
            .field("output", &"<redacted>")
            .finish()
    }
}

/// Scrubbed partition cardinality summary for a partitioned `categorical` column preview.
///
/// Contains only numeric counts so raw cell or partition key values never appear in preview
/// responses or logs.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct CategoricalPartitionPreviewSummary {
    /// Number of distinct partition key tuples observed in the preview sample.
    pub observed_partitions: usize,
    /// Effective `max_partitions` cap configured for the column.
    pub max_partitions: usize,
    /// Row count of the largest observed partition group.
    pub largest_group_size: usize,
    /// Row count of the smallest observed partition group.
    pub smallest_group_size: usize,
}

/// Scrubbed pairwise Pearson correlation summary between two linked `continuous` columns.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContinuousCorrelationSummary {
    /// First column name in the linked pair.
    pub column_a: String,
    /// Second column name in the linked pair.
    pub column_b: String,
    /// Fitted Pearson correlation coefficient in `[-1.0, 1.0]`.
    pub correlation: FiniteF64,
}

/// Scrubbed distribution summary for a `continuous` column preview.
///
/// Contains only aggregate fitted moments, partition counts, and pairwise correlations — never
/// raw source rows or raw partition keys.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContinuousDistributionPreviewSummary {
    /// Number of distinct partitions observed in the preview sample.
    pub observed_partitions: usize,
    /// Effective `max_partitions` cap configured for the column.
    pub max_partitions: usize,
    /// Number of partitions suppressed due to Differential Privacy `min_partition_size`.
    pub suppressed_partitions: usize,
    /// Fitted mean of the column (or `None` if all partitions were empty or suppressed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mean: Option<FiniteF64>,
    /// Fitted standard deviation of the column (or `None` if all partitions were empty or suppressed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub std_dev: Option<FiniteF64>,
    /// Whether Differential Privacy was enabled when fitting the distribution.
    pub differential_privacy: bool,
    /// Privacy budget `epsilon` used when `differential_privacy` is enabled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epsilon: Option<FiniteF64>,
    /// Pairwise Pearson correlations with linked columns in the same `link_group`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub correlations: Vec<ContinuousCorrelationSummary>,
}

/// Scrubbed differential privacy summary for a differentially private `categorical` column preview.
///
/// Contains only post-noise / public values (never exact pre-noise category counts or raw cell
/// values) so preview responses and logs cannot leak exact histogram cardinality.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct CategoricalDpPreviewSummary {
    /// Number of distinct categories surviving post-noise DP thresholding across partitions.
    pub surviving_categories: usize,
    /// Configured `dp_min_category_count` threshold floor.
    pub min_category_count: usize,
    /// Effective calibrated threshold (`ceil(max(min_category_count, tau_dp))`) applied to noisy
    /// counts.
    pub effective_threshold: usize,
    /// `true` when 0 or 1 categories survive post-noise DP thresholding (output is NULL or
    /// collapses to a single value).
    pub unsuitable: bool,
}

/// Side-by-side preview result for a single column rule.
///
/// Custom [`fmt::Debug`] redacts sample inputs and outputs so sample values never appear in logs.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ColumnPreviewResult {
    /// Column name.
    pub column: String,
    /// Configured transformation action.
    pub action: ColumnAction,
    /// Effective classification label evaluated by `PolicyCompiler`.
    pub classification: Option<ClassificationLabel>,
    /// Canonical `unbak-types` logical type string resolved from the catalog (or `"utf8"` fallback).
    pub logical_type: String,
    /// Effective ephemeral preview key reference name used for keyed transforms, if applicable.
    pub key_name: Option<String>,
    /// Origin of the input samples (`catalog_masked`, `catalog_unmasked`, or `synthetic`).
    pub sample_source: PreviewSampleSource,
    /// Side-by-side input and protected output values (capped at [`MAX_PREVIEW_SAMPLES`]).
    pub samples: Vec<PreviewSamplePair>,
    /// `true` when `action == ColumnAction::Drop` (column omitted from output).
    pub dropped: bool,
    /// Validation warnings emitted by `PolicyCompiler` (for example, forbidden `keep` on `phi.direct` in `lower-env`).
    pub warnings: Vec<String>,
    /// Observed partition cardinality summary when `action == ColumnAction::Categorical` and
    /// `partition_by` is non-empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partition_summary: Option<CategoricalPartitionPreviewSummary>,
    /// Scrubbed distribution summary when `action == ColumnAction::Continuous`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuous_summary: Option<ContinuousDistributionPreviewSummary>,
    /// Differential privacy rare-category suppression summary when `action == ColumnAction::Categorical`
    /// and `differential_privacy` is `true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dp_summary: Option<CategoricalDpPreviewSummary>,
}

impl fmt::Debug for ColumnPreviewResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ColumnPreviewResult")
            .field("column", &self.column)
            .field("action", &self.action)
            .field("classification", &self.classification)
            .field("logical_type", &self.logical_type)
            .field("key_name", &self.key_name)
            .field("sample_source", &self.sample_source)
            .field("sample_count", &self.samples.len())
            .field("dropped", &self.dropped)
            .field("warnings", &self.warnings)
            .field("partition_summary", &self.partition_summary)
            .field("continuous_summary", &self.continuous_summary)
            .field("dp_summary", &self.dp_summary)
            .finish()
    }
}

/// A single cell in a row-aligned multi-column preview record.
///
/// Custom [`fmt::Debug`] redacts both source and transformed values so sample data never leaks to logs.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PreviewRowCell {
    /// Source sample value prior to transformation (`None` for SQL `NULL`).
    pub input: Option<String>,
    /// Protected output value produced by `unbak-deid`, or `None` for `NULL` / dropped columns.
    pub output: Option<String>,
    /// `true` when a conditional `table_rule.rows` `when` override modified this cell's transform.
    #[serde(default)]
    pub overridden: bool,
    /// `true` when the effective action for this cell is `drop`.
    #[serde(default)]
    pub dropped: bool,
}

impl fmt::Debug for PreviewRowCell {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreviewRowCell")
            .field("input", &"<redacted>")
            .field("output", &"<redacted>")
            .field("overridden", &self.overridden)
            .field("dropped", &self.dropped)
            .finish()
    }
}

/// A single row-aligned multi-column preview record.
///
/// Custom [`fmt::Debug`] redacts cell values so sample data never leaks to logs.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PreviewRow {
    /// 0-based index in the underlying cached/synthetic source row table prior to filtering.
    pub row_index: usize,
    /// `true` when a `table_rule.rows` `exclude_when` predicate matched this source row.
    #[serde(default)]
    pub excluded: bool,
    /// Cell values keyed by column name.
    pub cells: BTreeMap<String, PreviewRowCell>,
}

impl fmt::Debug for PreviewRow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PreviewRow")
            .field("row_index", &self.row_index)
            .field("excluded", &self.excluded)
            .field("column_count", &self.cells.len())
            .finish()
    }
}

/// Paired geographic coordinate preview row returned for `geo` rules.
///
/// Custom [`fmt::Debug`] redacts coordinate values so sample data never leaks to logs.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GeoPreviewRow {
    /// Coordinate pair group name.
    pub geo_group: String,
    /// Latitude column name.
    pub lat_column: String,
    /// Longitude column name.
    pub lon_column: String,
    /// Original latitude value formatted as string (`None` for SQL `NULL`).
    pub original_lat: Option<String>,
    /// Original longitude value formatted as string (`None` for SQL `NULL`).
    pub original_lon: Option<String>,
    /// Masked latitude value formatted as string (`None` for SQL `NULL`).
    pub masked_lat: Option<String>,
    /// Masked longitude value formatted as string (`None` for SQL `NULL`).
    pub masked_lon: Option<String>,
    /// Observed row count in the source coordinate's own grid cell.
    pub source_cell_count: usize,
    /// Observed row count in the qualifying target grid cell used for resampling.
    pub target_cell_count: usize,
    /// `true` when the source cell fell below `min_cell_count` and fell back to the nearest qualifying cell.
    pub is_fallback: bool,
    /// Human-readable cell density status label (e.g. `"Qualifying cell (142 rows)"` or `"Nearest grid fallback (4 rows → 38 rows)"`).
    pub cell_status: String,
}

impl fmt::Debug for GeoPreviewRow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GeoPreviewRow")
            .field("geo_group", &self.geo_group)
            .field("lat_column", &self.lat_column)
            .field("lon_column", &self.lon_column)
            .field("original_lat", &"<redacted>")
            .field("original_lon", &"<redacted>")
            .field("masked_lat", &"<redacted>")
            .field("masked_lon", &"<redacted>")
            .field("source_cell_count", &self.source_cell_count)
            .field("target_cell_count", &self.target_cell_count)
            .field("is_fallback", &self.is_fallback)
            .field("cell_status", &self.cell_status)
            .finish()
    }
}

/// Response returned by `POST /api/policies/{id}/preview`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyPreviewResponse {
    /// Target policy ID.
    pub policy_id: Uuid,
    /// Resolved snapshot ID used for catalog metadata and cached samples, if any.
    pub snapshot_id: Option<Uuid>,
    /// Source schema name.
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Origin of the table-level row samples (`catalog_masked`, `catalog_unmasked`, or `synthetic`).
    pub sample_source: PreviewSampleSource,
    /// Total number of cached (or synthesized) source rows available prior to `row_filter`.
    pub total_cached_rows: usize,
    /// Number of source rows matching `row_filter` (equals `total_cached_rows` when unfiltered).
    pub matched_rows: usize,
    /// Row-aligned multi-column preview records (capped at [`MAX_PREVIEW_ROWS`]).
    #[serde(default)]
    pub rows: Vec<PreviewRow>,
    /// Preview results for each evaluated column.
    pub columns: Vec<ColumnPreviewResult>,
    /// Paired geographic coordinate preview rows with spatial cell density status for `geo` rules.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub geo_previews: Vec<GeoPreviewRow>,
    /// Hash-chained audit entry ID recorded when `use_unmasked` accessed stored unmasked samples.
    pub audit_entry_id: Option<Uuid>,
}

/// Request body for `POST /api/policies/{id}/privacy-summary`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct PolicyPrivacySummaryRequest {
    /// Optional unsaved draft policy definition to evaluate instead of a saved policy version.
    #[serde(default)]
    pub definition: Option<PolicyDefinition>,
    /// Optional snapshot ID override (defaults to the latest discovered snapshot for the policy connection).
    #[serde(default)]
    pub snapshot_id: Option<Uuid>,
    /// Optional saved policy version number to evaluate when `definition` is omitted (defaults to latest version).
    #[serde(default)]
    pub version: Option<u32>,
}

/// Per-table protection coverage breakdown returned by `POST /api/policies/{id}/privacy-summary`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TablePrivacySummary {
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Schema-qualified table reference (`"schema.table"`).
    pub table_ref: String,
    /// Whether the table is currently included in the policy allow-list.
    pub included: bool,
    /// Total catalog columns in the table.
    pub total_columns: u32,
    /// Number of sensitive columns left on `keep` or missing in this included table.
    pub at_risk_columns: u32,
    /// Number of sensitive columns protected by a non-`keep` action (or excluded table).
    pub protected_columns: u32,
    /// Number of public or unclassified columns.
    pub not_sensitive_columns: u32,
    /// Column names currently At-Risk in this table.
    pub at_risk_column_names: Vec<String>,
}

/// A single recommended column rule for an unprotected sensitive column.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecommendedColumnRule {
    /// Source schema name.
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Schema-qualified table reference (`"schema.table"`).
    pub table_ref: String,
    /// Column name.
    pub column_name: String,
    /// Canonical `unbak-types` logical type string.
    pub logical_type: String,
    /// Effective sensitivity classification label.
    pub label: ClassificationLabel,
    /// Provenance of the effective label (`"approved"`, `"suggested"`, or `"policy"`).
    pub label_source: String,
    /// Current active policy action (`None` if column rule is missing, `Some(ColumnAction::Keep)` if kept).
    pub current_action: Option<ColumnAction>,
    /// Canonical v1 recommendation category from `unbak_classify::recommended_v1_action`.
    pub v1_action: String,
    /// Concrete proposed [`ColumnAction`] resolved for this column's type and policy environment.
    pub recommended_action: ColumnAction,
    /// Optional logical key reference name proposed by a bound transform preset (never raw key bytes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_key_name: Option<String>,
    /// Optional typed transform parameters proposed by a bound transform preset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_transform_params: Option<TransformParams>,
    /// Optional workspace transform preset ID resolved from a matching custom classification rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_preset_id: Option<Uuid>,
    /// Optional human-readable name of the bound workspace transform preset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_preset_name: Option<String>,
    /// Detector or profiler identifier when backed by a classification suggestion.
    pub detector: Option<String>,
    /// Detector confidence score in `[0.0, 1.0]`, if backed by a classification suggestion.
    pub confidence_score: Option<f64>,
    /// Non-sensitive human-readable rationale explaining the proposed action.
    pub rationale: String,
}

/// Group of recommended column rules sharing a sensitivity label.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SensitivityRecommendationGroup {
    /// Sensitivity label shared by all items in this group.
    pub label: ClassificationLabel,
    /// Canonical v1 recommendation category from `unbak_classify::recommended_v1_action`.
    pub v1_action: String,
    /// Default concrete [`ColumnAction`] for this group.
    pub recommended_action: ColumnAction,
    /// Number of recommended columns in this group.
    pub column_count: u32,
    /// Individual recommended column rules sorted by `(table_ref, column_name)`.
    pub items: Vec<RecommendedColumnRule>,
}

/// Privacy coverage status assigned to an evaluated catalog column.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrivacyStatus {
    /// Sensitive column in an included table with action `keep` or missing rule.
    AtRisk,
    /// Sensitive column protected by a non-`keep` action or excluded table.
    Protected,
    /// Public or unclassified column.
    NotSensitive,
}

impl PrivacyStatus {
    /// Canonical snake_case wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AtRisk => "at_risk",
            Self::Protected => "protected",
            Self::NotSensitive => "not_sensitive",
        }
    }
}

/// Resolution status of foreign-key primary-key generator propagation on a child column.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FkInheritanceStatus {
    /// Child FK column automatically inherits its parent PK's deterministic generator.
    Inherited,
    /// Child FK column explicitly opted out via `fk_override: true` and uses a custom rule.
    Overridden,
    /// Child FK column has an unflagged rule conflict or diamond FK parent conflict.
    Conflict,
}

/// Resolved foreign-key inheritance provenance attached to a child column in
/// [`ColumnPrivacyStatus`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ColumnFkInheritanceDto {
    /// Inheritance status (`inherited`, `overridden`, or `conflict`).
    pub status: FkInheritanceStatus,
    /// Root parent schema name where the propagated generator originates.
    pub source_schema: String,
    /// Root parent table name where the propagated generator originates.
    pub source_table: String,
    /// Schema-qualified parent table reference (`"schema.table"`).
    pub source_table_ref: String,
    /// Root parent column name where the propagated generator originates.
    pub source_column: String,
    /// Physical or virtual foreign-key constraint name.
    pub constraint_name: String,
    /// Whether the incoming foreign-key edge is a policy-level virtual foreign key.
    pub is_virtual: bool,
    /// Deterministic action propagated from the parent primary key.
    pub inherited_action: ColumnAction,
    /// Optional logical key reference propagated from the parent primary key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherited_key_name: Option<String>,
    /// Optional transform parameters propagated from the parent primary key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inherited_transform_params: Option<TransformParams>,
    /// Value-free explanation when `status` is `conflict`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_reason: Option<String>,
}

/// Per-column protection inventory entry returned by `POST /api/policies/{id}/privacy-summary`.
///
/// Never contains raw or unmasked sample cell values.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ColumnPrivacyStatus {
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Schema-qualified table reference (`"schema.table"`).
    pub table_ref: String,
    /// Column name.
    pub column_name: String,
    /// Canonical `unbak-types` logical type string.
    pub logical_type: String,
    /// Whether the column's table is currently included in the policy allow-list.
    pub table_included: bool,
    /// Evaluated privacy coverage status (`at_risk`, `protected`, or `not_sensitive`).
    pub status: PrivacyStatus,
    /// Effective sensitivity classification label, if classified.
    pub label: Option<ClassificationLabel>,
    /// Provenance of the effective label (`"approved"`, `"suggested"`, `"policy"`, or `"none"`).
    pub label_source: String,
    /// Current active policy action (`None` if table is excluded or column rule is missing).
    pub current_action: Option<ColumnAction>,
    /// Concrete recommended [`ColumnAction`] when the column is `at_risk`; `None` otherwise.
    pub recommended_action: Option<ColumnAction>,
    /// Detector or profiler identifier when backed by a classification suggestion.
    pub detector: Option<String>,
    /// Detector confidence score in `[0.0, 1.0]`, if backed by a classification suggestion.
    pub confidence_score: Option<f64>,
    /// Optional steward or reviewer comment attached to the column's active policy rule.
    #[serde(default)]
    pub policy_comment: Option<String>,
    /// Resolved foreign-key primary-key generator inheritance provenance, if this column
    /// references a parent column with a propagatable generator.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fk_inheritance: Option<ColumnFkInheritanceDto>,
}

/// A single column belonging to a server-computed cross-table similarity group.
///
/// Never contains raw or unmasked sample cell values.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SimilarColumnMember {
    /// Source schema name (for example `"dbo"` or `"public"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Schema-qualified table reference (`"schema.table"`).
    pub table_ref: String,
    /// Column name.
    pub column_name: String,
    /// Canonical `unbak-types` logical type string.
    pub logical_type: String,
    /// Whether the column's table is currently included in the policy allow-list.
    pub table_included: bool,
    /// Effective sensitivity classification label, if classified.
    pub label: Option<ClassificationLabel>,
    /// Current active policy action (`None` if table is excluded or column rule is missing).
    pub current_action: Option<ColumnAction>,
    /// Winning detector or profiler identifier when backed by a classification suggestion.
    pub detector: Option<String>,
    /// Deterministic pairwise similarity score in `[0.0, 1.0]` relative to other cross-table members.
    pub similarity_score: f64,
    /// Short deterministic reason tokens explaining why this column matched the group.
    pub match_reasons: Vec<String>,
}

/// Deterministic cross-table group of similar columns computed from catalog and detector metadata.
///
/// Never contains raw or unmasked sample cell values.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SimilarColumnGroup {
    /// Stable deterministic group identifier derived from sorted member references.
    pub group_id: String,
    /// Short human-readable summary explaining why the group's columns matched.
    pub match_reason: String,
    /// Ordered member column references sorted deterministically by `(table_ref, column_name)`.
    pub members: Vec<SimilarColumnMember>,
}

/// Policy-wide Privacy Hub coverage summary and grouped rule recommendations returned by
/// `POST /api/policies/{id}/privacy-summary`.
///
/// Never contains raw or unmasked sample cell values.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicyPrivacySummaryResponse {
    /// Target policy ID.
    pub policy_id: Uuid,
    /// Resolved snapshot ID used for catalog metadata and classifications, if any.
    pub snapshot_id: Option<Uuid>,
    /// Policy environment governing action recommendations.
    pub environment: PolicyEnvironment,
    /// Total catalog columns evaluated across the resolved snapshot.
    pub total_columns: u32,
    /// Sensitive columns in included tables with action `keep` or missing rule.
    pub at_risk_columns: u32,
    /// Sensitive columns protected by a non-`keep` action or excluded table.
    pub protected_columns: u32,
    /// Public or unclassified columns.
    pub not_sensitive_columns: u32,
    /// Percentage of total columns currently At-Risk (`0.0..=100.0`).
    pub at_risk_pct: f64,
    /// Percentage of total columns currently Protected (`0.0..=100.0`).
    pub protected_pct: f64,
    /// Percentage of total columns that are Not Sensitive (`0.0..=100.0`).
    pub not_sensitive_pct: f64,
    /// Per-table protection coverage breakdown.
    pub tables: Vec<TablePrivacySummary>,
    /// Complete per-column protection inventory sorted deterministically by `(table_ref, column_name)`.
    pub columns: Vec<ColumnPrivacyStatus>,
    /// Unprotected sensitive column recommendations grouped by sensitivity label.
    pub recommendation_groups: Vec<SensitivityRecommendationGroup>,
    /// Total count of recommended column rules across all groups.
    pub total_recommendations: u32,
    /// Deterministic cross-table similar column groups computed from metadata and detector signals.
    #[serde(default)]
    pub similar_column_groups: Vec<SimilarColumnGroup>,
}

/// Provenance of a subset volume estimate.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubsetEstimateProvenance {
    /// Derived purely from catalog table row/byte metadata and proportional subsetting heuristics.
    #[default]
    CatalogHeuristic,
    /// Downstream and/or upstream-lookup retention ratios calibrated from the latest completed run
    /// manifest for the same policy and connection.
    RunCalibrated,
}

/// Canonical subsetting role assigned to a table in a subset estimate (mirrors `SubsetTableRole`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubsetEstimateRole {
    /// Target root table sampled deterministically by percentage and optional root predicate.
    Root,
    /// Downstream dependent table filtered by kept parent foreign keys.
    Downstream,
    /// Upstream lookup table filtered by referenced keys from subsetted tables.
    UpstreamLookup,
    /// Full copy table (all rows retained, subject to table-level row rules).
    Full,
    /// Truncated table (schema-only, zero output rows).
    Truncate,
    /// Preserved destination table (source reads and sink writes skipped, zero output rows).
    PreserveDestination,
    /// Incremental watermark-synced table (excluded from FK subsetting traversal).
    Incremental,
}

/// Persisted committed watermark state for a single table within a pipeline.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TableWatermark {
    /// Owning pipeline identifier.
    pub pipeline_id: Uuid,
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Watermark column name tracked for incremental deltas.
    pub watermark_column: String,
    /// Last committed source watermark value in canonical string form.
    pub watermark_value: String,
    /// Logical type tag of the watermark column (for example `"timestamp_microsecond"`).
    pub watermark_type: String,
    /// Run identifier that committed this watermark, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_id: Option<Uuid>,
    /// Number of delta rows committed in the run that produced this watermark.
    pub last_delta_rows: u64,
    /// Timestamp when this watermark was last committed.
    pub updated_at: Timestamp,
    /// Timestamp when this watermark was last reset, if applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<Timestamp>,
    /// Actor subject that reset this watermark, if applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_by: Option<String>,
    /// Incremental replication method associated with this checkpoint (`watermark` or `wal_cdc`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replication_method: Option<IncrementalReplicationMethod>,
    /// Last committed PostgreSQL WAL LSN in canonical `X/Y` format (value-free, ADR 0006/0008).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub committed_lsn: Option<String>,
    /// Observed PostgreSQL logical replication slot lag in bytes at the last run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_lag_bytes: Option<u64>,
    /// PostgreSQL logical replication slot name associated with this checkpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replication_slot: Option<String>,
    /// PostgreSQL logical replication publication name associated with this checkpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publication_name: Option<String>,
}

/// Response envelope for `GET /api/pipelines/{id}/watermarks`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TableWatermarkListResponse {
    /// Owning pipeline identifier.
    pub pipeline_id: Uuid,
    /// Persisted committed watermarks ordered by `schema_name`, `table_name`.
    pub items: Vec<TableWatermark>,
}

/// Response envelope for `DELETE /api/pipelines/{id}/watermarks/{schema}/{table}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResetTableWatermarkResponse {
    /// Owning pipeline identifier.
    pub pipeline_id: Uuid,
    /// Source schema name.
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Whether an existing watermark row was removed (false if already unset).
    pub cleared: bool,
    /// Timestamp when the reset occurred.
    pub reset_at: Timestamp,
}

/// Request body for `PUT /api/pipelines/{id}/watermarks/{schema}/{table}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SetTableWatermarkRequest {
    /// New source watermark cursor value (validated and canonicalized for the column's logical type).
    pub watermark_value: String,
    /// Optional operator-supplied reason recorded in the audit log.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Request body for `POST /api/policies/{id}/subset-estimate`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PolicySubsetEstimateRequest {
    /// Optional unsaved draft policy definition to evaluate instead of a saved policy version.
    #[serde(default)]
    pub definition: Option<PolicyDefinition>,
    /// Optional unsaved draft subsetting config override applied to the resolved policy definition.
    #[serde(default)]
    pub subsetting: Option<PolicySubsettingConfig>,
    /// Optional snapshot ID override (defaults to the latest discovered snapshot for the policy connection).
    #[serde(default)]
    pub snapshot_id: Option<Uuid>,
    /// Optional saved policy version number to evaluate when `definition` is omitted (defaults to latest version).
    #[serde(default)]
    pub version: Option<u32>,
}

/// Per-table source and estimated output row/byte breakdown returned by
/// `POST /api/policies/{id}/subset-estimate`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TableSubsetEstimate {
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Schema-qualified table reference (`"schema.table"`).
    pub table_ref: String,
    /// Zero-based topological execution wave index.
    pub wave_index: u32,
    /// Table execution mode (`de_identify`, `truncate`, or `preserve_destination`).
    pub mode: TableMode,
    /// Canonical subsetting role for this table.
    pub role: SubsetEstimateRole,
    /// Catalog-reported pre-subset row count (`None` when missing from catalog stats).
    pub source_rows: Option<u64>,
    /// Catalog-reported pre-subset byte volume (`None` when missing from catalog stats).
    pub source_bytes: Option<u64>,
    /// Estimated post-subset output row count (`None` when source rows are unknown for non-truncate tables).
    pub estimated_output_rows: Option<u64>,
    /// Estimated post-subset output byte volume (`None` when source bytes are unknown for non-truncate tables).
    pub estimated_output_bytes: Option<u64>,
    /// Estimated row retention percentage in `[0.0, 100.0]`, rounded to 1 decimal place.
    pub row_retention_pct: f64,
    /// Whether this table's retention ratio was calibrated from a prior completed run manifest.
    pub calibrated: bool,
}

/// Server-authoritative subset row and data-volume estimate returned by
/// `POST /api/policies/{id}/subset-estimate`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PolicySubsetEstimateResponse {
    /// Target policy ID.
    pub policy_id: Uuid,
    /// Resolved snapshot ID used for catalog metadata, if any.
    pub snapshot_id: Option<Uuid>,
    /// Whether retention ratios were calibrated from a completed run or derived from catalog heuristics.
    pub provenance: SubsetEstimateProvenance,
    /// Latest completed run ID used for calibration when `provenance == run_calibrated`.
    pub calibrated_run_id: Option<Uuid>,
    /// Whether percentage subsetting is enabled on the evaluated policy definition.
    pub subsetting_enabled: bool,
    /// Sum of known pre-subset source rows across included tables (`None` if all tables lack row stats).
    pub total_source_rows: Option<u64>,
    /// Sum of known estimated output rows across included tables (`None` if all tables lack row stats).
    pub total_estimated_output_rows: Option<u64>,
    /// Sum of known pre-subset source bytes across included tables (`None` if all tables lack byte stats).
    pub total_source_bytes: Option<u64>,
    /// Sum of known estimated output bytes across included tables (`None` if all tables lack byte stats).
    pub total_estimated_output_bytes: Option<u64>,
    /// Overall row reduction percentage in `[0.0, 100.0]` (`None` when row totals are unknown).
    pub row_reduction_pct: Option<f64>,
    /// Overall byte volume reduction percentage in `[0.0, 100.0]` (`None` when byte totals are unknown).
    pub byte_reduction_pct: Option<f64>,
    /// Count of included tables missing `estimated_rows` or `estimated_bytes` in catalog metadata.
    pub tables_with_missing_stats: u32,
    /// Number of topological execution waves in the compiled plan.
    pub wave_count: u32,
    /// Per-table estimates ordered by `(wave_index, table_ref)`.
    pub tables: Vec<TableSubsetEstimate>,
    /// Human-readable caveats describing estimation approximations or missing catalog coverage.
    pub caveats: Vec<String>,
}

/// Pipeline schema-drift execution gate policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriftPolicy {
    /// Emit drift warnings in dry-run output without blocking `start_run`.
    Warn,
    /// Block `start_run` with HTTP 409 when unresolved breaking drift impacts the bound policy.
    BlockBreaking,
    /// Block `start_run` with HTTP 409 when any unresolved drift (breaking or non-breaking) exists.
    BlockAll,
}

impl DriftPolicy {
    /// Canonical snake_case string representation matching SQL `CHECK` constraints.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Warn => "warn",
            Self::BlockBreaking => "block_breaking",
            Self::BlockAll => "block_all",
        }
    }
}

/// Default consecutive failures required before emitting a `PipelineFailureWarning` alert (Airbyte default).
pub const DEFAULT_FAILURE_WARNING_COUNT: u32 = 20;

/// Default minimum streak window (in hours) before emitting a `PipelineFailureWarning` alert (4 days).
pub const DEFAULT_FAILURE_WARNING_WINDOW_HOURS: u32 = 96;

/// Default consecutive failures required before auto-pausing a scheduled pipeline (Airbyte default).
pub const DEFAULT_FAILURE_AUTO_DISABLE_COUNT: u32 = 30;

/// Default minimum streak window (in hours) before auto-pausing a scheduled pipeline (7 days).
pub const DEFAULT_FAILURE_AUTO_DISABLE_WINDOW_HOURS: u32 = 168;

/// Default maximum partition attempts per run (initial attempt + 4 retries).
pub const DEFAULT_RETRY_MAX_ATTEMPTS: u32 = 5;

/// Minimum allowed `retry_max_attempts`.
pub const MIN_RETRY_MAX_ATTEMPTS: u32 = 1;

/// Maximum allowed `retry_max_attempts`.
pub const MAX_RETRY_MAX_ATTEMPTS: u32 = 20;

/// Default initial exponential backoff delay in seconds before the first retry.
pub const DEFAULT_RETRY_INITIAL_DELAY_SECS: u32 = 10;

/// Minimum allowed `retry_initial_delay_secs`.
pub const MIN_RETRY_INITIAL_DELAY_SECS: u32 = 1;

/// Maximum allowed `retry_initial_delay_secs`.
pub const MAX_RETRY_INITIAL_DELAY_SECS: u32 = 3600;

/// Default maximum exponential backoff cap in seconds.
pub const DEFAULT_RETRY_MAX_DELAY_SECS: u32 = 300;

/// Maximum allowed `retry_max_delay_secs` (24 hours).
pub const MAX_RETRY_MAX_DELAY_SECS: u32 = 86_400;

/// Default exponential backoff multiplier.
pub const DEFAULT_RETRY_BACKOFF_MULTIPLIER: f64 = 2.0;

/// Minimum allowed `retry_backoff_multiplier`.
pub const MIN_RETRY_BACKOFF_MULTIPLIER: f64 = 1.0;

/// Maximum allowed `retry_backoff_multiplier`.
pub const MAX_RETRY_BACKOFF_MULTIPLIER: f64 = 10.0;

const fn default_failure_warning_count() -> Option<u32> {
    Some(DEFAULT_FAILURE_WARNING_COUNT)
}

const fn default_failure_warning_window_hours() -> u32 {
    DEFAULT_FAILURE_WARNING_WINDOW_HOURS
}

const fn default_failure_auto_disable_count() -> Option<u32> {
    Some(DEFAULT_FAILURE_AUTO_DISABLE_COUNT)
}

const fn default_failure_auto_disable_window_hours() -> u32 {
    DEFAULT_FAILURE_AUTO_DISABLE_WINDOW_HOURS
}

/// Failure handling policy for a post-job SQL script.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PostJobFailurePolicy {
    /// Fail the run when the script errors or times out (committed data is preserved).
    #[default]
    FailRun,
    /// Log a sanitized warning and continue executing subsequent post-job scripts.
    WarnContinue,
}

impl PostJobFailurePolicy {
    /// Return the canonical snake_case representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FailRun => "fail_run",
            Self::WarnContinue => "warn_continue",
        }
    }
}

/// Default execution timeout for a post-job SQL script (60 seconds).
pub const DEFAULT_POST_JOB_SCRIPT_TIMEOUT_SECS: u32 = 60;

/// Maximum permitted timeout for a post-job SQL script (1 hour).
pub const MAX_POST_JOB_SCRIPT_TIMEOUT_SECS: u32 = 3600;

/// Maximum number of post-job SQL scripts permitted on a single pipeline.
pub const MAX_POST_JOB_SCRIPTS_PER_PIPELINE: usize = 32;

/// Maximum UTF-8 byte length of a single post-job SQL script body (64 KiB).
pub const MAX_POST_JOB_SCRIPT_SQL_BYTES: usize = 64 * 1024;

const fn default_post_job_timeout_secs() -> u32 {
    DEFAULT_POST_JOB_SCRIPT_TIMEOUT_SECS
}

/// Named post-commit SQL script attached to a [`Pipeline`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PostJobScript {
    /// Stable script identifier.
    pub id: Uuid,
    /// Human-readable script name (unique within the pipeline).
    pub name: String,
    /// SQL text executed against the destination after `sink.commit` succeeds.
    pub sql: String,
    /// Whether this script runs during the post-job stage.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Per-script execution timeout in seconds (`1..=3600`).
    #[serde(default = "default_post_job_timeout_secs")]
    pub timeout_secs: u32,
    /// Failure handling policy (`fail_run` or `warn_continue`).
    #[serde(default)]
    pub on_failure: PostJobFailurePolicy,
}

/// Input payload for creating or updating a [`PostJobScript`] on a pipeline.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PostJobScriptInput {
    /// Optional existing script ID (preserved on edit; generated if omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Uuid>,
    /// Human-readable script name (unique within the pipeline).
    pub name: String,
    /// SQL text executed against the destination after `sink.commit` succeeds.
    pub sql: String,
    /// Whether this script runs during the post-job stage (defaults to `true`).
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Per-script execution timeout in seconds (`1..=3600`, defaults to `60`).
    #[serde(default = "default_post_job_timeout_secs")]
    pub timeout_secs: u32,
    /// Failure handling policy (`fail_run` or `warn_continue`, defaults to `fail_run`).
    #[serde(default)]
    pub on_failure: PostJobFailurePolicy,
}

/// Execution status of a single post-job SQL script within a [`Run`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PostJobScriptStatus {
    /// Queued to run after data commit.
    Pending,
    /// Currently executing against the destination.
    Running,
    /// Completed without error.
    Succeeded,
    /// Failed with `warn_continue`; warning recorded and execution continued.
    Warned,
    /// Failed with `fail_run`; data commit was preserved.
    Failed,
    /// Disabled or skipped after a preceding `fail_run` failure.
    Skipped,
}

impl PostJobScriptStatus {
    /// Return the canonical snake_case representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Warned => "warned",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }
}

/// Recorded execution result for a single post-job SQL script on a [`Run`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PostJobScriptExecution {
    /// Script identifier.
    pub script_id: Uuid,
    /// Script name at execution time.
    pub script_name: String,
    /// Destination sink kind (for example `"clickhouse"` or `"iceberg"`).
    pub destination_kind: String,
    /// Final execution status.
    pub status: PostJobScriptStatus,
    /// Failure handling policy active for this execution.
    pub on_failure: PostJobFailurePolicy,
    /// Execution duration in milliseconds.
    pub duration_ms: u64,
    /// Value-free output summary when the script succeeded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_summary: Option<String>,
    /// Sanitized SQL error summary when the script failed or warned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_summary: Option<String>,
    /// Optional execution start timestamp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<Timestamp>,
    /// Optional execution completion timestamp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<Timestamp>,
}

const fn default_retry_max_attempts() -> u32 {
    DEFAULT_RETRY_MAX_ATTEMPTS
}

const fn default_retry_initial_delay_secs() -> u32 {
    DEFAULT_RETRY_INITIAL_DELAY_SECS
}

const fn default_retry_max_delay_secs() -> u32 {
    DEFAULT_RETRY_MAX_DELAY_SECS
}

const fn default_retry_backoff_multiplier() -> f64 {
    DEFAULT_RETRY_BACKOFF_MULTIPLIER
}

/// Default pre-run schema freshness limit in seconds (`900` = 15 minutes).
pub const DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS: u32 = 900;

/// Minimum allowed pre-run schema freshness limit in seconds (`60` = 1 minute).
pub const MIN_PRE_RUN_FRESHNESS_LIMIT_SECS: u32 = 60;

/// Maximum allowed pre-run schema freshness limit in seconds (`86_400` = 24 hours).
pub const MAX_PRE_RUN_FRESHNESS_LIMIT_SECS: u32 = 86_400;

const fn default_pre_run_freshness_limit_secs() -> u32 {
    DEFAULT_PRE_RUN_FRESHNESS_LIMIT_SECS
}

/// Maximum allowed character length of a workspace pipeline tag name.
pub const MAX_PIPELINE_TAG_NAME_LEN: usize = 40;

/// Maximum number of tags that may be assigned to a single pipeline.
pub const MAX_TAGS_PER_PIPELINE: usize = 10;

/// Preset accessible color token for workspace pipeline tags.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum PipelineTagColor {
    /// Blue accent palette.
    Blue,
    /// Purple accent palette.
    Purple,
    /// Emerald green palette.
    Emerald,
    /// Amber warning/warm palette.
    Amber,
    /// Rose red palette.
    Rose,
    /// Neutral slate palette.
    Slate,
}

impl PipelineTagColor {
    /// Canonical lowercase token name for serialization and SQL storage.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Blue => "blue",
            Self::Purple => "purple",
            Self::Emerald => "emerald",
            Self::Amber => "amber",
            Self::Rose => "rose",
            Self::Slate => "slate",
        }
    }
}

/// Workspace-managed color-coded tag assignable to pipelines.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineTag {
    /// Unique tag ID.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Trimmed workspace-unique (case-insensitive) tag name (`1..=40` chars).
    pub name: String,
    /// Preset accessible color token.
    pub color: PipelineTagColor,
    /// Creator user ID.
    pub created_by: Uuid,
    /// Creation timestamp.
    pub created_at: Timestamp,
}

/// Request body for `POST /api/pipeline-tags`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CreatePipelineTagRequest {
    /// Workspace-unique (case-insensitive) tag name (`1..=40` chars after trimming).
    pub name: String,
    /// Preset accessible color token.
    pub color: PipelineTagColor,
}

/// Request body for `PATCH /api/pipeline-tags/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct UpdatePipelineTagRequest {
    /// Optional updated tag name (`1..=40` chars after trimming; omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional updated color token (omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<PipelineTagColor>,
}

/// Response returned by `DELETE /api/pipeline-tags/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeletePipelineTagResponse {
    /// Deleted tag ID.
    pub tag_id: Uuid,
    /// Always `true`.
    pub deleted: bool,
}

/// Maximum number of schedule configurations allowed on a single pipeline.
pub const MAX_PIPELINE_SCHEDULES: usize = 10;

/// Maximum length in bytes of a schedule configuration label.
pub const MAX_SCHEDULE_LABEL_LEN: usize = 120;

/// A single schedule configuration embedded on a [`Pipeline`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineScheduleEntry {
    /// Stable identifier for this schedule entry.
    pub id: Uuid,
    /// Optional human-readable label (for example, `"Weekday business hours"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// 5-field cron expression evaluated in `timezone` (or UTC when `None`).
    pub cron: String,
    /// Optional IANA timezone identifier (defaults to `UTC` when `None`).
    #[serde(default)]
    pub timezone: Option<String>,
    /// Whether this schedule entry is currently active.
    #[serde(default)]
    pub enabled: bool,
    /// Next scheduled UTC run timestamp when `enabled` is `true`.
    #[serde(default)]
    pub next_run_at: Option<Timestamp>,
    /// UTC timestamp of the most recent run triggered while this entry was due.
    #[serde(default)]
    pub last_scheduled_at: Option<Timestamp>,
}

/// Input payload for a single schedule configuration in [`UpdatePipelineScheduleRequest`].
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineScheduleEntryInput {
    /// Optional existing schedule entry ID (preserved when present; generated when omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Uuid>,
    /// Optional human-readable label (trimmed; empty becomes `None`; max 120 chars).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// 5-field cron expression.
    pub cron: String,
    /// Optional IANA timezone identifier (`None` or empty defaults to `UTC`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    /// Whether this schedule entry is active (defaults to `true` when omitted).
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// Default per-partition rejected-row threshold when `quarantine_continue` mode is active.
pub const DEFAULT_MAX_REJECTED_ROWS_PER_PARTITION: u64 = 500;

/// Maximum configurable per-partition rejected-row limit.
pub const MAX_REJECTED_ROWS_PER_PARTITION_LIMIT: u64 = 1_000_000;

/// Dead-letter handling mode for non-retryable row-level data errors during partition execution.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeadLetterMode {
    /// Fail the entire partition on the first non-retryable data error (strict default).
    #[default]
    FailPartition,
    /// Isolate malformed rows into an object-store dead-letter artifact and continue writing valid rows
    /// up to `max_rejected_rows_per_partition`.
    QuarantineContinue,
}

impl DeadLetterMode {
    /// Canonical lowercase wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FailPartition => "fail_partition",
            Self::QuarantineContinue => "quarantine_continue",
        }
    }
}

/// Opt-in pipeline dead-letter capture policy for isolating malformed rows to object storage.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeadLetterPolicy {
    /// Failure handling mode (`fail_partition` by default or `quarantine_continue`).
    #[serde(default)]
    pub mode: DeadLetterMode,
    /// Maximum rejected rows permitted per partition before failing the partition (`1..=1_000_000`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_rejected_rows_per_partition: Option<u64>,
    /// Object-store URI prefix where dead-letter artifacts are written (for example `s3://bucket/prefix/`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri_prefix: Option<String>,
    /// Optional workspace KEK / envelope-encryption key identifier used to encrypt dead-letter payloads.
    /// Required when `mode` is `quarantine_continue` (ADR 0008).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encryption_key_id: Option<String>,
    /// Optional encryption key version recorded for governance and compliance reporting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encryption_key_version: Option<u32>,
    /// Explicit policy-governed allowlist of source columns permitted in dead-letter artifacts
    /// (ADR 0006 deny-by-default). When empty, dead-letter artifacts contain only value-free
    /// error metadata columns and zero source columns.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_columns: Vec<String>,
}

/// Value-free metadata for an object-store dead-letter artifact written for a partition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeadLetterArtifact {
    /// Object-store URI of the dead-letter artifact.
    pub uri: String,
    /// Number of rejected rows contained in this artifact.
    pub row_count: u64,
    /// Encoded payload size in bytes.
    pub byte_size: u64,
    /// Optional KEK or envelope-encryption key identifier used to encrypt this artifact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    /// Optional encryption key version used to encrypt this artifact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_version: Option<u32>,
}

/// Pipeline binding a connection, sink, and approved policy version.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Pipeline {
    /// Unique pipeline ID.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Unique pipeline name.
    pub name: String,
    /// Source connection ID.
    pub connection_id: Uuid,
    /// Target sink ID.
    pub sink_id: Uuid,
    /// Policy ID.
    pub policy_id: Uuid,
    /// Policy version number.
    pub policy_version: u32,
    /// Target write mode.
    pub target_mode: TargetMode,
    /// Schema-drift gate enforced before starting runs (`warn`, `block_breaking`, or `block_all`).
    pub drift_policy: DriftPolicy,
    /// Whether the scheduler verifies source schema freshness before starting scheduled runs.
    /// Defaults to `true` when `drift_policy` is `block_breaking` or `block_all`.
    #[serde(default)]
    pub pre_run_freshness_check_enabled: bool,
    /// Maximum allowed age (in seconds) of the latest completed snapshot before a scheduled run
    /// queues a pre-run discovery scan (`60..=86400`, default: `900` / 15 minutes).
    #[serde(default = "default_pre_run_freshness_limit_secs")]
    pub pre_run_freshness_limit_secs: u32,
    /// Whether advancing `policy_version` automatically resets watermarks for incremental tables
    /// that gained or renamed output columns so the next run performs a one-time full backfill.
    #[serde(default)]
    pub backfill_new_columns: bool,
    /// Active discovery job ID currently blocking a deferred scheduled run, if any.
    #[serde(default)]
    pub pending_freshness_discovery_job_id: Option<Uuid>,
    /// Scheduled slot timestamp waiting on `pending_freshness_discovery_job_id`, if any.
    #[serde(default)]
    pub pending_freshness_scheduled_for: Option<Timestamp>,
    /// Discovery timestamp of the stale snapshot observed when deferring the scheduled run (`None` if no snapshot existed yet).
    #[serde(default)]
    pub pending_freshness_snapshot_at: Option<Timestamp>,
    /// Optional 5-field cron schedule (read projection of the earliest enabled schedule entry, or first entry when all are paused).
    pub schedule_cron: Option<String>,
    /// Optional IANA timezone identifier for evaluating `schedule_cron` (read projection; defaults to `UTC` when `None`).
    #[serde(default)]
    pub schedule_timezone: Option<String>,
    /// Whether automated recurring runs are currently active for this pipeline (true when any schedule entry is enabled).
    #[serde(default)]
    pub schedule_enabled: bool,
    /// Next scheduled UTC run timestamp across all enabled schedule entries when `schedule_enabled` is `true`.
    #[serde(default)]
    pub next_run_at: Option<Timestamp>,
    /// UTC timestamp of the most recent run triggered by the scheduler.
    #[serde(default)]
    pub last_scheduled_at: Option<Timestamp>,
    /// Embedded schedule configurations for this pipeline (max 10).
    #[serde(default)]
    pub schedules: Vec<PipelineScheduleEntry>,
    /// Count of consecutive terminal run failures since the last committed run or manual resume.
    #[serde(default)]
    pub consecutive_failures: u32,
    /// UTC timestamp of the first terminal failure in the current consecutive failure streak.
    #[serde(default)]
    pub first_failure_at: Option<Timestamp>,
    /// UTC timestamp when `PipelineFailureWarning` was emitted for the current failure streak.
    #[serde(default)]
    pub failure_warning_sent_at: Option<Timestamp>,
    /// UTC timestamp when the pipeline schedule was automatically paused due to repeated failures.
    #[serde(default)]
    pub auto_disabled_at: Option<Timestamp>,
    /// Safe metadata-only summary explaining why the schedule was automatically paused.
    #[serde(default)]
    pub auto_disable_reason: Option<String>,
    /// Consecutive terminal failures required before emitting a warning (`None` disables warnings).
    #[serde(default = "default_failure_warning_count")]
    pub failure_warning_count: Option<u32>,
    /// Minimum hours spanned by the failure streak before emitting a warning (default: 96 / 4 days).
    #[serde(default = "default_failure_warning_window_hours")]
    pub failure_warning_window_hours: u32,
    /// Consecutive terminal failures required before auto-pausing the schedule (`None` disables auto-pause).
    #[serde(default = "default_failure_auto_disable_count")]
    pub failure_auto_disable_count: Option<u32>,
    /// Minimum hours spanned by the failure streak before auto-pausing (default: 168 / 7 days).
    #[serde(default = "default_failure_auto_disable_window_hours")]
    pub failure_auto_disable_window_hours: u32,
    /// Ordered post-commit SQL scripts executed sequentially after `sink.commit` succeeds.
    #[serde(default)]
    pub post_job_scripts: Vec<PostJobScript>,
    /// Maximum execution attempts per partition for transient failures (`1..=20`, default: `5`).
    #[serde(default = "default_retry_max_attempts")]
    pub retry_max_attempts: u32,
    /// Initial exponential backoff delay in seconds before the first retry (`1..=3600`, default: `10`).
    #[serde(default = "default_retry_initial_delay_secs")]
    pub retry_initial_delay_secs: u32,
    /// Maximum exponential backoff cap in seconds (`>= retry_initial_delay_secs`, default: `300`).
    #[serde(default = "default_retry_max_delay_secs")]
    pub retry_max_delay_secs: u32,
    /// Exponential backoff multiplier (`1.0..=10.0`, default: `2.0`).
    #[serde(default = "default_retry_backoff_multiplier")]
    pub retry_backoff_multiplier: f64,
    /// Optional per-pipeline cap on concurrently leased partitions (`1..=1000`, `None` = unlimited).
    #[serde(default)]
    pub max_concurrent_partitions: Option<u32>,
    /// Optional overall run execution timeout in seconds (`60..=604800`, `None` = unlimited).
    #[serde(default)]
    pub run_timeout_secs: Option<u32>,
    /// Optional per-partition lease execution timeout in seconds (`30..=86400`, `None` = unlimited).
    #[serde(default)]
    pub partition_timeout_secs: Option<u32>,
    /// Optional per-partition data-plane progress stall timeout in seconds (`30..=86400`, `None` = worker default or disabled).
    #[serde(default)]
    pub stall_timeout_secs: Option<u32>,
    /// Optional per-pipeline worker memory budget override in bytes (`1_048_576..=u32::MAX`, `None` = worker default).
    #[serde(default)]
    pub memory_limit_bytes: Option<u64>,
    /// Optional worker zone label restricting which workers may lease partitions for runs of this pipeline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
    /// Destination namespace resolution strategy (`destination_defined`, `source_defined`, or `custom`).
    #[serde(default)]
    pub destination_namespace_mode: DestinationNamespaceMode,
    /// Optional namespace format or template used when `destination_namespace_mode` is `custom`
    /// (plain identifier or `${SOURCE_NAMESPACE}` interpolation).
    #[serde(default)]
    pub destination_namespace_format: Option<String>,
    /// Optional prefix prepended to every destination table name written by this pipeline.
    #[serde(default)]
    pub destination_table_prefix: Option<String>,
    /// Whether to append `_unbak_run_id` and `_unbak_extracted_at` metadata columns to destination tables.
    #[serde(default)]
    pub include_destination_metadata_columns: bool,
    /// Optional governed dead-letter capture policy (defaults to `fail_partition` when `None`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dead_letter_policy: Option<DeadLetterPolicy>,
    /// Workspace-managed tags assigned to this pipeline.
    #[serde(default)]
    pub tags: Vec<PipelineTag>,
    /// Optional parent pipeline ID when cloned as a linked child pipeline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_pipeline_id: Option<Uuid>,
    /// Server-enriched indicator that this pipeline's bound linked child policy has a newer approved parent policy version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_policy_update_available: Option<bool>,
    /// Creator user ID.
    pub created_by: Uuid,
    /// Creation timestamp.
    pub created_at: Timestamp,
}

/// Request body for `POST /api/pipelines`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatePipelineRequest {
    /// Unique pipeline name.
    pub name: String,
    /// Source connection ID.
    pub connection_id: Uuid,
    /// Target sink ID.
    pub sink_id: Uuid,
    /// Policy ID.
    pub policy_id: Uuid,
    /// Approved policy version number.
    pub policy_version: u32,
    /// Target write mode.
    pub target_mode: TargetMode,
    /// Optional schema-drift gate (`warn`, `block_breaking`, or `block_all`).
    /// Defaults to `block_breaking` for `lower-env` policies and `warn` otherwise.
    #[serde(default)]
    pub drift_policy: Option<DriftPolicy>,
    /// Optional pre-run schema freshness check toggle.
    /// Defaults to `true` when effective `drift_policy` is `block_breaking` or `block_all`, and `false` otherwise.
    #[serde(default)]
    pub pre_run_freshness_check_enabled: Option<bool>,
    /// Optional pre-run schema freshness limit in seconds (`60..=86400`, defaults to `900` / 15 minutes).
    #[serde(default)]
    pub pre_run_freshness_limit_secs: Option<u32>,
    /// Whether advancing `policy_version` automatically resets watermarks for incremental tables
    /// that gained or renamed output columns (defaults to `false`).
    #[serde(default)]
    pub backfill_new_columns: bool,
    /// Optional 5-field cron schedule.
    pub schedule_cron: Option<String>,
    /// Optional IANA timezone identifier for evaluating `schedule_cron` (defaults to `UTC` when `None`).
    #[serde(default)]
    pub schedule_timezone: Option<String>,
    /// Optional list of schedule configurations (max 10).
    ///
    /// When provided, persists all schedule entries and projects legacy scalar fields
    /// (`schedule_cron`, `schedule_timezone`, `schedule_enabled`, `next_run_at`) from the
    /// earliest enabled entry. When omitted, falls back to scalar `schedule_cron` and
    /// `schedule_timezone`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedules: Option<Vec<PipelineScheduleEntryInput>>,
    /// Optional ordered post-commit SQL scripts to attach to this pipeline.
    #[serde(default)]
    pub post_job_scripts: Vec<PostJobScriptInput>,
    /// Optional maximum partition attempts (`1..=20`, defaults to `5`).
    #[serde(default)]
    pub retry_max_attempts: Option<u32>,
    /// Optional initial backoff delay in seconds (`1..=3600`, defaults to `10`).
    #[serde(default)]
    pub retry_initial_delay_secs: Option<u32>,
    /// Optional maximum backoff cap in seconds (`>= retry_initial_delay_secs`, defaults to `300`).
    #[serde(default)]
    pub retry_max_delay_secs: Option<u32>,
    /// Optional exponential backoff multiplier (`1.0..=10.0`, defaults to `2.0`).
    #[serde(default)]
    pub retry_backoff_multiplier: Option<f64>,
    /// Optional per-pipeline cap on concurrently leased partitions (`1..=1000`, `None` = unlimited).
    #[serde(default)]
    pub max_concurrent_partitions: Option<u32>,
    /// Optional overall run execution timeout in seconds (`60..=604800`, `None` = unlimited).
    #[serde(default)]
    pub run_timeout_secs: Option<u32>,
    /// Optional per-partition lease execution timeout in seconds (`30..=86400`, `None` = unlimited).
    #[serde(default)]
    pub partition_timeout_secs: Option<u32>,
    /// Optional per-partition data-plane progress stall timeout in seconds (`30..=86400`, `None` = worker default or disabled).
    #[serde(default)]
    pub stall_timeout_secs: Option<u32>,
    /// Optional per-pipeline worker memory budget override in bytes (`1_048_576..=u32::MAX`, `None` = worker default).
    #[serde(default)]
    pub memory_limit_bytes: Option<u64>,
    /// Optional worker zone label restricting which workers may lease partitions for runs of this pipeline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
    /// Optional destination namespace mode (`destination_defined`, `source_defined`, or `custom`).
    /// Defaults to `destination_defined` for ClickHouse sinks and `source_defined` for Iceberg sinks.
    #[serde(default)]
    pub destination_namespace_mode: Option<DestinationNamespaceMode>,
    /// Optional custom destination namespace format (required when `destination_namespace_mode` is `custom`).
    #[serde(default)]
    pub destination_namespace_format: Option<String>,
    /// Optional destination table name prefix.
    #[serde(default)]
    pub destination_table_prefix: Option<String>,
    /// Whether to append `_unbak_run_id` and `_unbak_extracted_at` metadata columns to destination tables.
    #[serde(default)]
    pub include_destination_metadata_columns: bool,
    /// Optional governed dead-letter capture policy (defaults to `fail_partition` when omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dead_letter_policy: Option<DeadLetterPolicy>,
    /// Optional workspace tag IDs to assign to this pipeline (max 10).
    #[serde(default)]
    pub tag_ids: Vec<Uuid>,
}

/// Request body for `PATCH /api/pipelines/{id}`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdatePipelineRequest {
    /// Optional updated pipeline name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional updated source connection ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<Uuid>,
    /// Optional updated target sink ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sink_id: Option<Uuid>,
    /// Optional updated policy ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_id: Option<Uuid>,
    /// Optional updated approved policy version number.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_version: Option<u32>,
    /// Optional updated target write mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_mode: Option<TargetMode>,
    /// Optional updated schema-drift gate policy (omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drift_policy: Option<DriftPolicy>,
    /// Optional updated pre-run schema freshness check toggle (omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_run_freshness_check_enabled: Option<bool>,
    /// Optional updated pre-run schema freshness limit in seconds (`60..=86400`, omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_run_freshness_limit_secs: Option<u32>,
    /// Optional updated automatic new-column backfill toggle (omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backfill_new_columns: Option<bool>,
    /// Optional updated 5-field cron schedule (`null` clears; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub schedule_cron: Option<Option<String>>,
    /// Optional updated IANA timezone identifier (`null` resets to UTC; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub schedule_timezone: Option<Option<String>>,
    /// Optional replacement list of schedule configurations (max 10).
    ///
    /// When provided, replaces the pipeline's `schedules` list atomically and updates
    /// legacy scalar projections (`schedule_cron`, `schedule_timezone`, `schedule_enabled`,
    /// `next_run_at`) from the earliest enabled entry. An empty array clears all schedules
    /// to manual-only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedules: Option<Vec<PipelineScheduleEntryInput>>,
    /// Optional updated ordered list of post-commit SQL scripts (omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_job_scripts: Option<Vec<PostJobScriptInput>>,
    /// Optional updated maximum partition attempts (`1..=20`, omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_max_attempts: Option<u32>,
    /// Optional updated initial backoff delay in seconds (`1..=3600`, omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_initial_delay_secs: Option<u32>,
    /// Optional updated maximum backoff cap in seconds (`>= retry_initial_delay_secs`, omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_max_delay_secs: Option<u32>,
    /// Optional updated exponential backoff multiplier (`1.0..=10.0`, omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_backoff_multiplier: Option<f64>,
    /// Optional updated per-pipeline concurrency cap (`1..=1000`; `null` clears to unlimited; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub max_concurrent_partitions: Option<Option<u32>>,
    /// Optional updated overall run timeout in seconds (`60..=604800`; `null` clears to unlimited; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub run_timeout_secs: Option<Option<u32>>,
    /// Optional updated per-partition timeout in seconds (`30..=86400`; `null` clears to unlimited; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub partition_timeout_secs: Option<Option<u32>>,
    /// Optional updated per-partition data-plane progress stall timeout in seconds (`30..=86400`; `null` clears to worker default/disabled; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub stall_timeout_secs: Option<Option<u32>>,
    /// Optional updated per-pipeline worker memory budget override in bytes (`1_048_576..=u32::MAX`; `null` clears to worker default; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub memory_limit_bytes: Option<Option<u64>>,
    /// Optional updated worker zone label (`null` clears to default unzoned; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub worker_zone: Option<Option<String>>,
    /// Optional updated destination namespace mode (omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_namespace_mode: Option<DestinationNamespaceMode>,
    /// Optional updated custom destination namespace format (`null` clears; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub destination_namespace_format: Option<Option<String>>,
    /// Optional updated destination table prefix (`null` clears; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub destination_table_prefix: Option<Option<String>>,
    /// Optional updated flag controlling whether `_unbak_run_id` and `_unbak_extracted_at` are appended (omitted leaves unchanged).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_destination_metadata_columns: Option<bool>,
    /// Optional updated dead-letter capture policy (`null` clears to default `fail_partition`; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub dead_letter_policy: Option<Option<DeadLetterPolicy>>,
    /// Optional updated list of workspace tag IDs assigned to this pipeline (omitted leaves unchanged; max 10).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_ids: Option<Vec<Uuid>>,
}

/// Response returned by `DELETE /api/pipelines/{id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeletePipelineResponse {
    /// Deleted pipeline ID.
    pub pipeline_id: Uuid,
    /// Always `true`.
    pub deleted: bool,
}

/// Current schema version for [`PipelineExport`] JSON bundles.
pub const PIPELINE_EXPORT_VERSION: &str = "1";

/// Human-readable tag reference embedded in [`PipelineExportReferences`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PipelineExportTagRef {
    /// Workspace tag ID.
    pub id: Uuid,
    /// Workspace tag name.
    pub name: String,
    /// Workspace tag color.
    pub color: PipelineTagColor,
}

/// Human-readable reference names accompanying a [`PipelineExport`].
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PipelineExportReferences {
    /// Source connection display name, if resolvable at export time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_name: Option<String>,
    /// Target sink display name, if resolvable at export time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sink_name: Option<String>,
    /// Policy display name, if resolvable at export time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_name: Option<String>,
    /// Human-readable tag metadata for tags assigned to the exported pipeline.
    #[serde(default)]
    pub tags: Vec<PipelineExportTagRef>,
}

/// Portable pipeline configuration serialized inside [`PipelineExport`].
///
/// Omits ephemeral runtime counters, failure streaks, pending discovery state, and timestamps.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PipelineExportConfig {
    /// Pipeline name.
    pub name: String,
    /// Source connection ID.
    pub connection_id: Uuid,
    /// Target sink ID.
    pub sink_id: Uuid,
    /// Policy ID.
    pub policy_id: Uuid,
    /// Approved policy version number.
    pub policy_version: u32,
    /// Target write mode.
    pub target_mode: TargetMode,
    /// Schema-drift gate policy.
    pub drift_policy: DriftPolicy,
    /// Whether pre-run schema freshness checks are enabled before scheduled runs.
    #[serde(default)]
    pub pre_run_freshness_check_enabled: bool,
    /// Maximum allowed age (in seconds) of the latest completed snapshot (`60..=86400`).
    #[serde(default = "default_pre_run_freshness_limit_secs")]
    pub pre_run_freshness_limit_secs: u32,
    /// Optional 5-field cron schedule.
    #[serde(default)]
    pub schedule_cron: Option<String>,
    /// Optional IANA timezone identifier for evaluating `schedule_cron` (`None` = UTC).
    #[serde(default)]
    pub schedule_timezone: Option<String>,
    /// Whether the exported pipeline had automated recurring runs enabled at export time.
    /// Imported pipelines stay paused by default unless `activate_schedule: true` is passed.
    #[serde(default)]
    pub schedule_enabled: bool,
    /// Full list of schedule entries exported from the pipeline (optional for backward compatibility
    /// with legacy v1 bundles that only carry scalar schedule fields).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedules: Option<Vec<PipelineScheduleEntryInput>>,
    /// Consecutive terminal failures required before emitting a warning (`None` disables warnings).
    #[serde(default = "default_failure_warning_count")]
    pub failure_warning_count: Option<u32>,
    /// Minimum hours spanned by the failure streak before emitting a warning.
    #[serde(default = "default_failure_warning_window_hours")]
    pub failure_warning_window_hours: u32,
    /// Consecutive terminal failures required before auto-pausing (`None` disables auto-pause).
    #[serde(default = "default_failure_auto_disable_count")]
    pub failure_auto_disable_count: Option<u32>,
    /// Minimum hours spanned by the failure streak before auto-pausing.
    #[serde(default = "default_failure_auto_disable_window_hours")]
    pub failure_auto_disable_window_hours: u32,
    /// Ordered post-commit SQL scripts attached to the pipeline.
    #[serde(default)]
    pub post_job_scripts: Vec<PostJobScriptInput>,
    /// Maximum execution attempts per partition for transient failures (`1..=20`).
    #[serde(default = "default_retry_max_attempts")]
    pub retry_max_attempts: u32,
    /// Initial exponential backoff delay in seconds before the first retry (`1..=3600`).
    #[serde(default = "default_retry_initial_delay_secs")]
    pub retry_initial_delay_secs: u32,
    /// Maximum exponential backoff cap in seconds (`>= retry_initial_delay_secs`).
    #[serde(default = "default_retry_max_delay_secs")]
    pub retry_max_delay_secs: u32,
    /// Exponential backoff multiplier (`1.0..=10.0`).
    #[serde(default = "default_retry_backoff_multiplier")]
    pub retry_backoff_multiplier: f64,
    /// Optional per-pipeline cap on concurrently leased partitions (`1..=1000`, `None` = unlimited).
    #[serde(default)]
    pub max_concurrent_partitions: Option<u32>,
    /// Optional overall run execution timeout in seconds (`60..=604800`, `None` = unlimited).
    #[serde(default)]
    pub run_timeout_secs: Option<u32>,
    /// Optional per-partition lease execution timeout in seconds (`30..=86400`, `None` = unlimited).
    #[serde(default)]
    pub partition_timeout_secs: Option<u32>,
    /// Optional per-partition data-plane progress stall timeout in seconds (`30..=86400`, `None` = worker default or disabled).
    #[serde(default)]
    pub stall_timeout_secs: Option<u32>,
    /// Optional per-pipeline worker memory budget override in bytes (`1_048_576..=u32::MAX`, `None` = worker default).
    #[serde(default)]
    pub memory_limit_bytes: Option<u64>,
    /// Optional worker zone label restricting execution to workers serving this exact zone (`None` = unzoned default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
    /// Destination namespace resolution strategy.
    #[serde(default)]
    pub destination_namespace_mode: DestinationNamespaceMode,
    /// Optional custom destination namespace format or template.
    #[serde(default)]
    pub destination_namespace_format: Option<String>,
    /// Optional destination table name prefix.
    #[serde(default)]
    pub destination_table_prefix: Option<String>,
    /// Whether to append `_unbak_run_id` and `_unbak_extracted_at` metadata columns to destination tables.
    #[serde(default)]
    pub include_destination_metadata_columns: bool,
    /// Optional dead-letter capture policy (`None` when omitted in legacy v1 bundles;
    /// `Some(None)` when explicitly `null`; `Some(Some(policy))` when configured).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub dead_letter_policy: Option<Option<DeadLetterPolicy>>,
    /// Whether advancing `policy_version` automatically resets watermarks for incremental tables
    /// that gained or renamed output columns (defaults to `false`).
    #[serde(default)]
    pub backfill_new_columns: bool,
    /// Workspace tag IDs assigned to the pipeline.
    #[serde(default)]
    pub tag_ids: Vec<Uuid>,
}

/// Versioned JSON export bundle returned by `GET /api/pipelines/{id}/export`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PipelineExport {
    /// Schema version of the export envelope (`"1"`).
    pub export_version: String,
    /// Portable pipeline configuration.
    pub pipeline: PipelineExportConfig,
    /// Human-readable reference names for connection, sink, policy, and tags.
    #[serde(default)]
    pub references: PipelineExportReferences,
}

/// Import target mode for `POST /api/pipelines/import`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PipelineImportMode {
    /// Create a brand-new pipeline from the imported configuration.
    #[default]
    Create,
    /// Update an existing idle pipeline identified by `target_pipeline_id`.
    Update,
}

/// Optional explicit binding and metadata overrides applied during `POST /api/pipelines/import`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ImportPipelineOverrides {
    /// Optional replacement pipeline name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional remapped source connection ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<Uuid>,
    /// Optional remapped target sink ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sink_id: Option<Uuid>,
    /// Optional remapped policy ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_id: Option<Uuid>,
    /// Optional remapped approved policy version number.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_version: Option<u32>,
    /// Optional remapped list of workspace tag IDs (max 10).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_ids: Option<Vec<Uuid>>,
}

/// Request body for `POST /api/pipelines/import`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ImportPipelineRequest {
    /// Whether to create a new pipeline or update an existing pipeline (defaults to `create`).
    #[serde(default)]
    pub mode: PipelineImportMode,
    /// Target pipeline ID to update (required when `mode` is `update`, forbidden when `create`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_pipeline_id: Option<Uuid>,
    /// Versioned pipeline export bundle (`export_version: "1"`).
    pub export: PipelineExport,
    /// Optional explicit reference remapping and name override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overrides: Option<ImportPipelineOverrides>,
    /// Whether to activate the imported cron schedule immediately (defaults to `false`, keeping schedules paused).
    #[serde(default)]
    pub activate_schedule: bool,
}

/// Request body for `PATCH /api/pipelines/{id}/schedule`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct UpdatePipelineScheduleRequest {
    /// Optional 5-field cron expression.
    ///
    /// - Omitted: preserve the pipeline's existing `schedule_cron`.
    /// - `null` or empty string: clear the schedule to manual-only (`schedule_enabled = false`, `next_run_at = null`, `schedule_timezone = null`).
    /// - Non-empty string: validate 5-field cron syntax and update `schedule_cron`.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub schedule_cron: Option<Option<String>>,
    /// Optional IANA timezone identifier (`null` or empty resets to UTC; omitted preserves existing).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub schedule_timezone: Option<Option<String>>,
    /// Whether automated recurring runs are active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule_enabled: Option<bool>,
    /// Optional replacement list of schedule configurations (max 10).
    ///
    /// When provided, replaces the pipeline's `schedules` list atomically and updates
    /// legacy scalar projections (`schedule_cron`, `schedule_timezone`, `schedule_enabled`,
    /// `next_run_at`) from the earliest enabled entry. An empty array clears all schedules
    /// to manual-only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedules: Option<Vec<PipelineScheduleEntryInput>>,
    /// Optional warning failure count threshold.
    ///
    /// - Omitted: preserve the pipeline's existing `failure_warning_count`.
    /// - `null`: explicitly disable failure warning alerts.
    /// - Integer (`>= 1`, strictly less than `failure_auto_disable_count` when both enabled): update threshold.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub failure_warning_count: Option<Option<u32>>,
    /// Optional warning window duration in hours (`>= 1`). Omitted preserves the existing value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_warning_window_hours: Option<u32>,
    /// Optional auto-disable failure count threshold.
    ///
    /// - Omitted: preserve the pipeline's existing `failure_auto_disable_count` (never silently disabled).
    /// - `null`: explicitly disable automatic schedule pausing.
    /// - Integer (`>= 1`, strictly greater than `failure_warning_count` when both enabled): update threshold.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub failure_auto_disable_count: Option<Option<u32>>,
    /// Optional auto-disable window duration in hours (`>= 1`). Omitted preserves the existing value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_auto_disable_window_hours: Option<u32>,
    /// Optional maximum partition attempts (`1..=20`). Omitted preserves the existing value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_max_attempts: Option<u32>,
    /// Optional initial backoff delay in seconds (`1..=3600`). Omitted preserves the existing value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_initial_delay_secs: Option<u32>,
    /// Optional maximum backoff cap in seconds (`>= retry_initial_delay_secs`). Omitted preserves the existing value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_max_delay_secs: Option<u32>,
    /// Optional exponential backoff multiplier (`1.0..=10.0`). Omitted preserves the existing value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_backoff_multiplier: Option<f64>,
    /// Optional per-pipeline concurrency cap (`1..=1000`; `null` clears to unlimited; omitted preserves existing).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub max_concurrent_partitions: Option<Option<u32>>,
    /// Optional overall run timeout in seconds (`60..=604800`; `null` clears to unlimited; omitted preserves existing).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub run_timeout_secs: Option<Option<u32>>,
    /// Optional per-partition timeout in seconds (`30..=86400`; `null` clears to unlimited; omitted preserves existing).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub partition_timeout_secs: Option<Option<u32>>,
    /// Optional per-partition data-plane progress stall timeout in seconds (`30..=86400`; `null` clears to worker default/disabled; omitted preserves existing).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub stall_timeout_secs: Option<Option<u32>>,
    /// Optional per-pipeline worker memory budget override in bytes (`1_048_576..=u32::MAX`; `null` clears to worker default; omitted preserves existing).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub memory_limit_bytes: Option<Option<u64>>,
}

/// Outcome recorded by the scheduler timeout watchdog when an active run or leased partition
/// exceeds its configured pipeline timeout.
///
/// Both variants carry lightweight top-level [`Run`] snapshots with `run.partitions` left empty
/// (matching the unhydrated representation stored in the metadata store), because watchdog
/// consumers only read top-level run metadata and the affected partition is provided directly in
/// [`TimeoutWatchdogOutcome::PartitionTimedOut::partition`].
#[derive(Debug, Clone)]
pub enum TimeoutWatchdogOutcome {
    /// An active run exceeded its pipeline's `run_timeout_secs` and transitioned to `Failed`.
    RunTimedOut {
        /// Updated top-level run snapshot (`status == RunStatus::Failed`, `failure_reason`
        /// populated, `partitions` intentionally empty).
        run: Run,
        /// Owning pipeline snapshot, if still present.
        pipeline: Option<Pipeline>,
        /// Optional repeated-failure alert triggered by this terminal run failure.
        pipeline_alert: Option<PipelineFailureAlert>,
        /// Configured run timeout in seconds that was exceeded.
        timeout_secs: u32,
        /// Safe metadata-only timeout reason recorded on the run.
        reason: String,
    },
    /// A leased partition exceeded its pipeline's `partition_timeout_secs` and lost its lease.
    PartitionTimedOut {
        /// Updated partition snapshot (`Pending` if retrying, `Failed` if attempts exhausted).
        partition: Box<RunPartition>,
        /// Updated top-level parent run snapshot (`partitions` intentionally empty).
        run: Run,
        /// Owning pipeline snapshot, if still present.
        pipeline: Option<Pipeline>,
        /// Optional repeated-failure alert if exhausting attempts failed the run.
        pipeline_alert: Option<PipelineFailureAlert>,
        /// Configured partition timeout in seconds that was exceeded.
        timeout_secs: u32,
        /// Whether another retry attempt was scheduled (`true`) or attempts were exhausted (`false`).
        will_retry: bool,
        /// Safe metadata-only timeout reason recorded on the partition (and run if terminal).
        reason: String,
    },
}

/// Repeated-failure alert triggered on a pipeline when a partition fails terminally.
#[derive(Debug, Clone, PartialEq)]
pub enum PipelineFailureAlert {
    /// The pipeline reached its consecutive failure warning threshold for the first time in this streak.
    Warning {
        /// Snapshot of the updated pipeline after recording the warning.
        pipeline: Pipeline,
    },
    /// The pipeline reached its consecutive failure auto-disable threshold and was paused.
    AutoDisabled {
        /// Snapshot of the updated pipeline after pausing its schedule.
        pipeline: Pipeline,
    },
}

/// Result returned by [`crate::store::MetadataStore::fail_partition_at`].
#[derive(Debug, Clone)]
pub struct FailPartitionOutcome {
    /// Updated partition record.
    pub partition: RunPartition,
    /// Optional repeated-failure alert triggered on the parent pipeline.
    pub pipeline_alert: Option<PipelineFailureAlert>,
}

/// Schedule status filter for `GET /api/pipelines`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PipelineScheduleStatus {
    /// Pipelines with a cron schedule that is currently active.
    Active,
    /// Pipelines with a cron schedule that is currently paused.
    Paused,
    /// Manual-only pipelines without a cron schedule.
    Manual,
}

/// Workspace health status classification for a pipeline.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum PipelineHealthStatus {
    /// Latest run failed or schedule was auto-disabled due to repeated failures.
    Failing,
    /// At least one active (non-terminal) run is currently executing.
    Running,
    /// Latest run completed without failure and the schedule is not paused.
    Healthy,
    /// Cron schedule is configured but currently paused (and not running or failing).
    Paused,
    /// No runs have been recorded for this pipeline yet.
    NeverRun,
}

/// Aggregate workspace health counts across matching pipelines.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineHealthCounts {
    /// Total number of matching pipelines.
    pub total: u32,
    /// Number of matching pipelines classified as `failing`.
    pub failing: u32,
    /// Number of matching pipelines classified as `running`.
    pub running: u32,
    /// Number of matching pipelines classified as `healthy`.
    pub healthy: u32,
    /// Number of matching pipelines classified as `paused`.
    pub paused: u32,
    /// Number of matching pipelines classified as `never_run`.
    pub never_run: u32,
}

/// Compact outcome point for one recent run in a pipeline sparkline.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineHealthRunOutcome {
    /// Unique run identifier.
    pub run_id: Uuid,
    /// Run execution status.
    pub status: RunStatus,
    /// UTC timestamp when the run started.
    pub started_at: Timestamp,
    /// UTC timestamp when the run finished, if terminal.
    pub finished_at: Option<Timestamp>,
}

/// Per-pipeline health status and chronological recent run sparkline data.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineHealthItem {
    /// Owning pipeline UUID.
    pub pipeline_id: Uuid,
    /// Derived health status for this pipeline.
    pub health_status: PipelineHealthStatus,
    /// Up to 8 most recent run outcomes ordered chronologically (oldest to newest).
    pub recent_runs: Vec<PipelineHealthRunOutcome>,
    /// Timestamp of the latest run (`finished_at` if terminal, otherwise `started_at`).
    pub latest_run_at: Option<Timestamp>,
    /// Status of the latest run, if any run exists.
    pub latest_run_status: Option<RunStatus>,
    /// Current consecutive failure count recorded on the pipeline.
    pub consecutive_failures: u32,
}

/// Response returned by `GET /api/pipelines/health-summary`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspacePipelineHealthSummaryResponse {
    /// Aggregate health status counts across all matching pipelines.
    pub counts: PipelineHealthCounts,
    /// Per-pipeline health classifications and 8-run sparklines.
    pub pipelines: Vec<PipelineHealthItem>,
}

/// Request body for `POST /api/pipelines/{id}/clone`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClonePipelineRequest {
    /// Unique pipeline name for the clone.
    pub name: String,
    /// Optional source connection ID override (defaults to source pipeline's connection).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<Uuid>,
    /// Optional target sink ID override (defaults to source pipeline's sink).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sink_id: Option<Uuid>,
    /// Optional policy ID override (defaults to source pipeline's policy).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_id: Option<Uuid>,
    /// Optional approved policy version override (defaults to source pipeline's version).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_version: Option<u32>,
    /// Optional target write mode override (defaults to source pipeline's target mode).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_mode: Option<TargetMode>,
    /// Optional schema-drift gate override (defaults to source pipeline's drift policy).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drift_policy: Option<DriftPolicy>,
    /// Optional pre-run schema freshness check toggle override (defaults to source pipeline's setting).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_run_freshness_check_enabled: Option<bool>,
    /// Optional pre-run schema freshness limit override in seconds (`60..=86400`, defaults to source pipeline's setting).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_run_freshness_limit_secs: Option<u32>,
    /// Optional 5-field cron schedule override (`null` or empty clears to manual-only; omitted inherits source).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub schedule_cron: Option<Option<String>>,
    /// Optional IANA timezone override (`null` or empty resets to UTC; omitted inherits source).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub schedule_timezone: Option<Option<String>>,
    /// Whether automated recurring runs are active on the clone (defaults to `false`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule_enabled: Option<bool>,
    /// Optional replacement list of schedule configurations for the clone (max 10).
    ///
    /// When provided, replaces the source pipeline's schedules with fresh UUIDs and preserves
    /// labels and timezones. Entries start paused unless `schedule_enabled` is `true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedules: Option<Vec<PipelineScheduleEntryInput>>,
    /// Optional destination namespace mode override (defaults to source pipeline's mode).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination_namespace_mode: Option<DestinationNamespaceMode>,
    /// Optional custom destination namespace format override (`null` clears; omitted inherits source).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub destination_namespace_format: Option<Option<String>>,
    /// Optional destination table prefix override (`null` clears; omitted inherits source).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub destination_table_prefix: Option<Option<String>>,
    /// Optional override controlling whether `_unbak_run_id` and `_unbak_extracted_at` are appended (omitted inherits source).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_destination_metadata_columns: Option<bool>,
    /// Optional dead-letter capture policy override (`null` clears to default `fail_partition`; omitted inherits source).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub dead_letter_policy: Option<Option<DeadLetterPolicy>>,
    /// Optional override controlling automatic new-column backfill on policy promotion (omitted inherits source).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backfill_new_columns: Option<bool>,
    /// Optional workspace tag IDs override (omitted inherits source pipeline tags; max 10).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_ids: Option<Vec<Uuid>>,
    /// When `true`, links the cloned pipeline to the source pipeline via `parent_pipeline_id`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub link_to_parent: bool,
}

/// Request body for `POST /api/pipelines/bulk-schedule`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BulkPipelineScheduleRequest {
    /// Pipeline UUIDs to pause or resume.
    pub pipeline_ids: Vec<Uuid>,
    /// Target active (`true`) or paused (`false`) schedule state.
    pub schedule_enabled: bool,
}

/// A pipeline skipped during `POST /api/pipelines/bulk-schedule`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BulkPipelineScheduleSkipped {
    /// Skipped pipeline UUID.
    pub pipeline_id: Uuid,
    /// Human-readable reason the pipeline was skipped.
    pub reason: String,
}

/// A pipeline error recorded during `POST /api/pipelines/bulk-schedule`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BulkPipelineScheduleError {
    /// Failed pipeline UUID.
    pub pipeline_id: Uuid,
    /// Machine-readable error code (e.g. `not_found`, `bad_request`).
    pub code: String,
    /// Human-readable error message.
    pub message: String,
}

/// Response returned by `POST /api/pipelines/bulk-schedule`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BulkPipelineScheduleResponse {
    /// Pipelines whose schedule state was updated.
    pub updated: Vec<Pipeline>,
    /// Pipelines skipped (for example, manual-only pipelines or pipelines already in the requested state).
    pub skipped: Vec<BulkPipelineScheduleSkipped>,
    /// Pipelines that could not be processed (for example, unknown pipeline IDs).
    pub errors: Vec<BulkPipelineScheduleError>,
}

/// Outcome recorded by the in-process cron scheduler for a single due pipeline.
#[derive(Debug, Clone)]
#[expect(
    clippy::large_enum_variant,
    reason = "Deferred carries unboxed Pipeline + DiscoveryJob to preserve existing enum API"
)]
pub enum ScheduledTickOutcome {
    /// The scheduler started a new run in `Planned` status and advanced `next_run_at`.
    Started {
        /// Updated pipeline with refreshed `last_scheduled_at` and `next_run_at`.
        pipeline: Pipeline,
        /// Newly started run with emitted partitions.
        run: Box<Run>,
    },
    /// The scheduler skipped the due slot and advanced `next_run_at`.
    Skipped {
        /// Updated pipeline with refreshed `next_run_at`.
        pipeline: Pipeline,
        /// Stable machine-readable skip reason (e.g. `"active_run_overlap"`, `"policy_not_approved"`,
        /// `"schema_drift_blocked"`, `"freshness_check_timed_out"`, `"freshness_check_failed"`,
        /// `"freshness_check_cancelled"`, or `"discovery_queue_full"`).
        reason: &'static str,
        /// Active run ID that caused an overlap skip, if applicable.
        active_run_id: Option<Uuid>,
    },
    /// The scheduler deferred run startup while waiting for a pre-run schema freshness discovery job.
    Deferred {
        /// Updated pipeline with `pending_freshness_discovery_job_id` set.
        pipeline: Pipeline,
        /// Active discovery job (newly queued or deduplicated onto an existing scan).
        discovery_job: DiscoveryJob,
        /// `true` if this tick enqueued a new scheduler-initiated discovery job; `false` if it
        /// deduplicated onto an already-active scan for the connection.
        queued_new_job: bool,
    },
}

/// Planned read mode (mirrors `unbak_core::ReadMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlannedReadMode {
    /// Streaming stripe/block scan.
    Streaming,
    /// Selective extent reads.
    Selective,
    /// Columnstore rowgroup reads.
    Columnstore,
}

impl PlannedReadMode {
    /// Canonical lowercase wire string for this read mode.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Streaming => "streaming",
            Self::Selective => "selective",
            Self::Columnstore => "columnstore",
        }
    }
}

/// Dry-run response returned by `POST /api/pipelines/{id}/dry-run`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DryRunResponse {
    /// Pipeline ID.
    pub pipeline_id: Uuid,
    /// Selected read mode.
    pub read_mode: PlannedReadMode,
    /// Number of deterministic partitions planned.
    pub partition_count: usize,
    /// Estimated total output bytes.
    pub estimated_bytes: u64,
    /// Estimated total output rows.
    pub estimated_rows: u64,
    /// Deterministic partition IDs (hex SHA-256).
    pub partition_ids: Vec<String>,
    /// Non-fatal planning warnings (such as unresolved schema drift).
    pub warnings: Vec<String>,
    /// Provenance of the row and byte estimates (`catalog_heuristic` or `run_calibrated`).
    #[serde(default)]
    pub provenance: SubsetEstimateProvenance,
    /// Estimation caveats (for example active `root_predicate` approximation or missing catalog stats).
    #[serde(default)]
    pub caveats: Vec<String>,
}

/// Execution status of a pipeline run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    /// Partitions emitted and ready for worker leases.
    Planned,
    /// At least one partition has been leased.
    Running,
    /// All partitions completed; coordinator is committing.
    Committing,
    /// Data committed to sink; executing post-job SQL scripts.
    PostJob,
    /// Atomically committed to sink (and all enabled post-job scripts completed without `fail_run` failure).
    Committed,
    /// Terminated due to unrecoverable partition failure.
    Failed,
    /// Explicitly aborted before commit.
    Aborted,
}

impl RunStatus {
    /// Canonical lowercase wire string for this run status.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::Running => "running",
            Self::Committing => "committing",
            Self::PostJob => "post_job",
            Self::Committed => "committed",
            Self::Failed => "failed",
            Self::Aborted => "aborted",
        }
    }
}

/// Execution status of a single `run_partitions` queue row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartitionStatus {
    /// Ready to be leased by a worker.
    Pending,
    /// Currently leased by a worker (`lease_expires_at` enforced).
    Leased,
    /// Completed with stored write manifest.
    Completed,
    /// Permanently failed after exhausting retries or hitting non-retryable data error.
    Failed,
}

/// Partition write manifest persisted on partition completion (mirrors `unbak_core::PartitionWrite`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PartitionWriteManifest {
    /// Deterministic hex partition ID.
    pub partition_id: String,
    /// Rows read from the source for this partition.
    pub rows_in: u64,
    /// Rows written to the sink for this partition.
    pub rows_out: u64,
    /// Encoded bytes written to the sink.
    pub bytes_written: u64,
    /// Sink artifact identifiers (block dedup tokens or Iceberg data-file paths).
    pub artifact_ids: Vec<String>,
    /// Malformed rows quarantined to dead-letter storage for this partition.
    #[serde(default)]
    pub rows_rejected: u64,
    /// Value-free per-reason rejection counts (`reason_category -> rejected_row_count`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub rejection_reasons: BTreeMap<String, u64>,
    /// Value-free dead-letter artifact references written for this partition.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dead_letter_artifacts: Vec<DeadLetterArtifact>,
}

/// Maximum number of per-attempt execution intervals retained on a [`RunPartition`].
pub const MAX_PARTITION_ATTEMPT_HISTORY: usize = 32;

/// Execution outcome of a single partition lease attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartitionAttemptOutcome {
    /// Attempt is currently leased by a worker.
    Running,
    /// Attempt completed and persisted its write manifest.
    Completed,
    /// Attempt failed with a retryable or terminal error.
    Failed,
    /// Attempt lease expired before completion and was reclaimed by another worker.
    LeaseExpired,
}

/// Bounded per-attempt execution interval recorded on a [`RunPartition`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PartitionAttemptInterval {
    /// 1-based attempt number.
    pub attempt: u32,
    /// Worker identifier that leased this attempt.
    pub worker_id: String,
    /// UTC timestamp when the worker leased this attempt.
    pub started_at: Timestamp,
    /// UTC timestamp when this attempt completed, failed, or expired (`None` while running).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<Timestamp>,
    /// Current or final outcome of this attempt.
    pub outcome: PartitionAttemptOutcome,
    /// Optional value-free error classification (`"data"`, `"transient"`, `"bug"`, `"aborted"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
}

/// Single leaseable partition row in the distributed queue (ADR 0010).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunPartition {
    /// Row UUID.
    pub id: Uuid,
    /// Parent run UUID.
    pub run_id: Uuid,
    /// Deterministic hex SHA-256 partition ID.
    pub partition_id: String,
    /// Source schema name.
    pub table_schema: String,
    /// Source table name.
    pub table_name: String,
    /// Deterministic data-only partition bounds JSON.
    pub spec: serde_json::Value,
    /// Queue status.
    pub status: PartitionStatus,
    /// Worker identifier holding the current lease, if leased.
    pub lease_owner: Option<String>,
    /// Lease expiration timestamp in UTC.
    pub lease_expires_at: Option<Timestamp>,
    /// Scheduled UTC timestamp when a backed-off pending partition becomes eligible for re-lease.
    #[serde(default)]
    pub next_attempt_at: Option<Timestamp>,
    /// Number of execution attempts so far.
    pub attempts: u32,
    /// Maximum allowed attempts for transient failures.
    pub max_attempts: u32,
    /// Optional worker checkpoint JSON.
    pub checkpoint: Option<serde_json::Value>,
    /// Stored write manifest once completed.
    pub write_manifest: Option<PartitionWriteManifest>,
    /// Error classification (`"data"`, `"transient"`, `"bug"`, `"auth"`, `"config"`, `"rate_limit"`, `"lease_lost"`) on failure.
    pub error_kind: Option<String>,
    /// Value-free error detail on failure.
    pub error_detail: Option<String>,
    /// Structured failure origin (`"source"`, `"sink"`, `"policy"`, `"worker"`, or `"control_plane"`) on failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_origin: Option<String>,
    /// Refined error category (`"auth"`, `"config"`, `"rate_limit"`, `"transient"`, `"data"`, `"lease_lost"`, or `"bug"`) on failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_category: Option<String>,
    /// UTC timestamp when a worker first leased this partition.
    #[serde(default)]
    pub started_at: Option<Timestamp>,
    /// UTC timestamp when this partition completed or permanently failed.
    #[serde(default)]
    pub finished_at: Option<Timestamp>,
    /// Zero-based topological execution wave index planned for this partition's table.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wave_index: Option<u32>,
    /// Bounded history of per-attempt lease intervals recorded for this partition.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attempt_history: Vec<PartitionAttemptInterval>,
    /// Optional per-pipeline worker memory budget override in bytes propagated on partition lease.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_limit_bytes: Option<u64>,
    /// Optional per-partition data-plane progress stall timeout in seconds propagated on partition lease.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stall_timeout_secs: Option<u32>,
    /// Optional dead-letter capture policy snapshotted from the run and propagated on partition lease.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dead_letter_policy: Option<DeadLetterPolicy>,
    /// Malformed rows quarantined for this partition (populated on completion or threshold-exceeded failure).
    #[serde(default)]
    pub rows_rejected: u64,
    /// Value-free per-reason rejection counts recorded for this partition.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub rejection_reasons: BTreeMap<String, u64>,
    /// Value-free dead-letter artifact references recorded for this partition (including partial artifacts on threshold failure).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dead_letter_artifacts: Vec<DeadLetterArtifact>,
}

/// Resolved destination namespace and table name snapshotted at run start.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunDestinationTarget {
    /// Source table schema name.
    pub source_schema: String,
    /// Source table name.
    pub source_table: String,
    /// Resolved destination namespace / ClickHouse database / Iceberg namespace.
    pub destination_namespace: String,
    /// Resolved destination table name (including any configured prefix).
    pub destination_table: String,
}

/// Pipeline run record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Run {
    /// Unique run identifier.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Owning pipeline ID (`None` if the parent pipeline was subsequently deleted).
    pub pipeline_id: Option<Uuid>,
    /// Snapshotted pipeline name captured at run start so history stays readable after deletion.
    #[serde(default)]
    pub pipeline_name: Option<String>,
    /// Source connection ID resolved from the parent pipeline for failure remediation links.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<Uuid>,
    /// Target sink ID resolved from the parent pipeline for failure remediation links.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sink_id: Option<Uuid>,
    /// Policy ID resolved from the parent pipeline for failure remediation links.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_id: Option<Uuid>,
    /// Optional source snapshot ID.
    pub snapshot_id: Option<Uuid>,
    /// Approved policy version ID used for this run.
    pub policy_version_id: Uuid,
    /// Current run status.
    pub status: RunStatus,
    /// Planned read mode.
    pub read_mode: PlannedReadMode,
    /// Sink staging handle identifier.
    pub stage_id: Option<String>,
    /// Sink commit identifier once committed.
    pub commit_id: Option<String>,
    /// Key IDs and versions referenced (IDs/versions only, never key material).
    pub key_versions: BTreeMap<String, u32>,
    /// Total rows read across completed partitions.
    pub rows_in: u64,
    /// Total rows written across completed partitions.
    pub rows_out: u64,
    /// Total malformed rows quarantined to dead-letter storage across partitions.
    #[serde(default)]
    pub rows_rejected: u64,
    /// Aggregated value-free rejection reason counts across partitions.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub rejection_reasons: BTreeMap<String, u64>,
    /// Total bytes written across completed partitions.
    pub bytes_written: u64,
    /// Triggering operator/admin user ID.
    pub triggered_by: Uuid,
    /// Run start timestamp.
    pub started_at: Timestamp,
    /// Run completion timestamp.
    pub finished_at: Option<Timestamp>,
    /// UTC timestamp when sink commit started (recorded during commit or post-job transition).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_started_at: Option<Timestamp>,
    /// UTC timestamp when sink data commit completed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_finished_at: Option<Timestamp>,
    /// UTC timestamp when post-job SQL script execution started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_job_started_at: Option<Timestamp>,
    /// Ordered topological table execution waves (`wave_order[wave_index]` lists qualified `schema.table` names).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub wave_order: Vec<Vec<String>>,
    /// Total number of partitions planned for this run.
    #[serde(default)]
    pub partitions_total: u32,
    /// Number of partitions that have completed for this run.
    #[serde(default)]
    pub partitions_completed: u32,
    /// Whether destination data commit succeeded (remains `true` even if a `fail_run` post-job script later fails).
    #[serde(default)]
    pub data_committed: bool,
    /// Ordered post-job SQL script execution outcomes for this run.
    #[serde(default)]
    pub post_job_results: Vec<PostJobScriptExecution>,
    /// Destination namespace mode snapshotted from the pipeline at run start.
    #[serde(default)]
    pub destination_namespace_mode: Option<DestinationNamespaceMode>,
    /// Destination namespace format snapshotted from the pipeline at run start.
    #[serde(default)]
    pub destination_namespace_format: Option<String>,
    /// Destination table prefix snapshotted from the pipeline at run start.
    #[serde(default)]
    pub destination_table_prefix: Option<String>,
    /// Whether destination metadata columns (`_unbak_run_id`, `_unbak_extracted_at`) were enabled at run start.
    #[serde(default)]
    pub include_destination_metadata_columns: bool,
    /// Dead-letter capture policy snapshotted from the pipeline at run start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dead_letter_policy: Option<DeadLetterPolicy>,
    /// Resolved per-table destination namespaces and table names snapshotted at run start
    /// so historical audit trails remain accurate even if the pipeline is edited later.
    #[serde(default)]
    pub destination_targets: Vec<RunDestinationTarget>,
    /// Optional subset of qualified `schema.table` identifiers requested for a selective run
    /// (`None` for full-pipeline runs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_tables: Option<Vec<String>>,
    /// Total number of tables in the approved policy version snapshotted at run start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_tables_total: Option<u32>,
    /// Whether this run clears destination tables without reading source data.
    #[serde(default)]
    pub clear_only: bool,
    /// Optional value-free terminal failure reason (for example, scheduler run or partition timeout).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    /// Whether opt-in diagnostic logging was enabled when this run started (always `false` by default).
    #[serde(default)]
    pub diagnostic_logging: bool,
    /// UTC timestamp when envelope-encrypted diagnostic logs expire and are purged (24h after start).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_expires_at: Option<Timestamp>,
    /// Optional operator-supplied troubleshooting reason recorded when diagnostic logging was enabled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_reason: Option<String>,
    /// Optional worker zone label snapshotted from the pipeline at run start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
    /// Partition rows belonging to this run.
    pub partitions: Vec<RunPartition>,
}

/// Paginated response returned by `GET /api/runs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunListResponse {
    /// Runs for the requested page, ordered newest first (`started_at DESC, id DESC`).
    pub runs: Vec<Run>,
    /// Total number of runs matching the active filters prior to pagination.
    #[serde(default)]
    pub total: u64,
    /// Effective page size limit applied to this response.
    #[serde(default)]
    pub limit: u64,
    /// Zero-based starting offset applied to this response.
    #[serde(default)]
    pub offset: u64,
    /// Whether additional matching runs exist beyond `offset + runs.len()`.
    #[serde(default)]
    pub has_more: bool,
}

/// Latest cross-run sync state of a single table in a pipeline sync summary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TableSyncStatus {
    /// All partitions for the table completed and the run committed to the destination.
    Committed,
    /// One or more partitions for the table failed (or the run failed before commit).
    Failed,
    /// The table is actively being processed in an in-progress run.
    Running,
    /// The table is planned and waiting for worker partition leases.
    Pending,
    /// The latest run touching this table was aborted before commit.
    Aborted,
}

/// Chronological trend point for a single run returned by `GET /api/pipelines/{id}/sync-summary`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineSyncRunPoint {
    /// Unique run identifier.
    pub run_id: Uuid,
    /// Run execution status.
    pub status: RunStatus,
    /// UTC timestamp when the run started.
    pub started_at: Timestamp,
    /// UTC timestamp when the run finished, if terminal.
    pub finished_at: Option<Timestamp>,
    /// Elapsed wall-clock duration in seconds when `finished_at` is present.
    pub duration_secs: Option<u64>,
    /// Total rows read across completed partitions.
    pub rows_in: u64,
    /// Total rows written across completed partitions.
    pub rows_out: u64,
    /// Total encoded bytes written across completed partitions.
    pub bytes_written: u64,
    /// Total distinct source tables represented in this run's partitions.
    pub tables_total: u32,
    /// Number of distinct source tables whose partitions all completed.
    pub tables_synced: u32,
    /// Number of distinct source tables with at least one failed partition.
    pub tables_failed: u32,
}

/// Deduplicated per-table freshness summary derived from recent pipeline run partitions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineTableFreshness {
    /// Source schema name.
    pub table_schema: String,
    /// Source table name.
    pub table_name: String,
    /// Latest sync state observed for this table across recent runs.
    pub latest_status: TableSyncStatus,
    /// Most recent UTC timestamp when this table successfully committed, if any in the window.
    pub last_committed_at: Option<Timestamp>,
    /// Rows written for this table during `latest_run_id`.
    pub rows_out: u64,
    /// Encoded bytes written for this table during `latest_run_id`.
    pub bytes_written: u64,
    /// Error classification (`"data"`, `"transient"`, `"bug"`) when `latest_status` is `failed`.
    pub error_kind: Option<String>,
    /// Most recent run UUID that included partitions for this table.
    pub latest_run_id: Uuid,
    /// Whether this incremental table has a cleared watermark and is queued for a one-time full backfill on the next run.
    #[serde(default)]
    pub backfill_queued: bool,
}

/// Response returned by `GET /api/pipelines/{id}/sync-summary`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineSyncSummaryResponse {
    /// Owning pipeline UUID.
    pub pipeline_id: Uuid,
    /// Effective maximum number of recent runs included in this summary (`1..=30`).
    pub limit: u32,
    /// Recent run trend points ordered chronologically (oldest to newest).
    pub runs: Vec<PipelineSyncRunPoint>,
    /// Deduplicated per-table freshness entries sorted by `(table_schema, table_name)`.
    pub tables: Vec<PipelineTableFreshness>,
}

/// High-level event category for entries returned by `GET /api/pipelines/{id}/timeline`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum PipelineTimelineCategory {
    /// Pipeline execution run lifecycle events.
    Run,
    /// Pipeline configuration, schedule, and post-job script updates.
    ConfigSchedule,
    /// Automatic schedule pause events triggered by consecutive failure thresholds.
    AutoPause,
    /// Policy-scoped schema drift detections and draft policy applications.
    SchemaChange,
}

impl PipelineTimelineCategory {
    /// Canonical lowercase snake_case wire representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Run => "run",
            Self::ConfigSchedule => "config_schedule",
            Self::AutoPause => "auto_pause",
            Self::SchemaChange => "schema_change",
        }
    }

    /// Parse a category token from a query parameter.
    #[must_use]
    pub fn parse_query_token(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "run" => Some(Self::Run),
            "config_schedule" => Some(Self::ConfigSchedule),
            "auto_pause" => Some(Self::AutoPause),
            "schema_change" => Some(Self::SchemaChange),
            _ => None,
        }
    }
}

/// Sanitized, pipeline-scoped timeline entry returned by `GET /api/pipelines/{id}/timeline`.
///
/// Omits raw audit hash-chain fields (`prev_hash`, `entry_hash`, `pqc_signature_b64`) and any
/// internal secrets or raw data samples.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineTimelineItem {
    /// Stable deterministic entry identifier (for example `audit:<uuid>`, `run:<uuid>`, or `schema_change:<uuid>`).
    pub id: String,
    /// UTC timestamp when the event occurred.
    pub occurred_at: Timestamp,
    /// Normalized timeline category.
    pub category: PipelineTimelineCategory,
    /// Specific action identifier (for example `run.commit`, `pipeline.schedule.update`, `pipeline.schedule.auto_disabled`, `schema_change.detected`).
    pub action: String,
    /// Human-readable, metadata-only summary of the event.
    pub summary: String,
    /// Actor display label (username or `"System"`).
    pub actor_display: String,
    /// Optional primary actor role label (for example `"operator"`, `"admin"`, `"system:scheduler"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor_role: Option<String>,
    /// Associated run UUID when this entry relates to a pipeline run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<Uuid>,
    /// Associated schema change UUID when this entry relates to a schema change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_change_id: Option<Uuid>,
    /// Safe, sanitized summary metadata for UI rendering.
    pub metadata: serde_json::Value,
}

/// Paginated response returned by `GET /api/pipelines/{id}/timeline`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineTimelineResponse {
    /// Owning pipeline UUID.
    pub pipeline_id: Uuid,
    /// Matching timeline entries for the requested page, ordered newest first (`occurred_at DESC, id DESC`).
    pub items: Vec<PipelineTimelineItem>,
    /// Total number of matching timeline entries prior to pagination.
    pub total: u64,
    /// Effective page size limit applied to this response (`1..=100`).
    pub limit: u64,
    /// Zero-based starting offset applied to this response.
    pub offset: u64,
    /// Whether additional matching entries exist beyond `offset + items.len()`.
    pub has_more: bool,
}

/// Request body for `POST /api/pipelines/{id}/runs`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StartRunRequest {
    /// Optional source snapshot ID to bind this run to.
    pub snapshot_id: Option<Uuid>,
    /// Optional partition count override for deterministic planning (default: 4).
    pub partition_count: Option<u32>,
    /// Optional subset of qualified `schema.table` identifiers to process (omit for all policy tables).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_tables: Option<Vec<String>>,
    /// Opt-in flag enabling envelope-encrypted diagnostic run logs for 24 hours (requires `runs:diagnostic_logs`; default `false`).
    #[serde(default)]
    pub diagnostic_logging: bool,
    /// Optional short troubleshooting reason recorded in the audit log when `diagnostic_logging` is `true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_reason: Option<String>,
}

/// Request body for `POST /api/pipelines/{id}/clear`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClearPipelineRequest {
    /// Optional subset of qualified `schema.table` identifiers to clear (omit for all policy tables).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_tables: Option<Vec<String>>,
}

/// Request body for `POST /api/runs/{id}/commit`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitRunRequest {
    /// Sink commit / snapshot / swap identifier.
    pub commit_id: String,
    /// Whether the post-write canary/leak scan passed (required; fail-closed).
    pub leak_scan_passed: bool,
    /// Number of fuzzy/changed backup pages measured.
    #[serde(default)]
    pub fuzzy_pages_measured: u64,
    /// Optional ordered post-job SQL script outcomes executed after `sink.commit`.
    #[serde(default)]
    pub post_job_results: Vec<RecordPostJobResultRequest>,
}

/// Request body for `POST /api/runs/{id}/post-job` transitioning a run into [`RunStatus::PostJob`]
/// after `sink.commit` succeeds.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartPostJobRequest {
    /// Sink commit / snapshot / swap identifier returned by `sink.commit`.
    pub commit_id: String,
}

/// Request body for `POST /api/runs/{id}/post-job/results` recording one post-job SQL script
/// execution outcome.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct RecordPostJobResultRequest {
    /// Script identifier.
    pub script_id: Uuid,
    /// Script name at execution time.
    pub script_name: String,
    /// Destination sink kind (for example `"clickhouse"` or `"iceberg"`).
    pub destination_kind: String,
    /// Final script status.
    pub status: PostJobScriptStatus,
    /// Failure handling policy active for this script.
    #[serde(default)]
    pub on_failure: PostJobFailurePolicy,
    /// Wall-clock execution duration in milliseconds.
    #[serde(default)]
    pub duration_ms: u64,
    /// Optional value-free output summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_summary: Option<String>,
    /// Optional raw or sanitized SQL error summary (always re-sanitized server-side).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_summary: Option<String>,
}

const fn default_true() -> bool {
    true
}

/// Request body for `POST /api/runs/{id}/abort`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AbortRunRequest {
    /// Value-free operational reason for aborting the run.
    pub reason: String,
}

/// Request body for `POST /api/runs/{id}/retry-failed`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RetryFailedPartitionsRequest {
    /// Optional list of failed partition IDs (either `partition_id` or row UUID) to retry.
    /// When omitted, all failed partitions in the run are retried.
    #[serde(default)]
    pub partition_ids: Option<Vec<String>>,
    /// Optional additional attempts to grant each retried partition (default: 3, range: 1..=100).
    #[serde(default)]
    pub additional_attempts: Option<u32>,
    /// When `true`, clears any persisted checkpoint cursor on the retried partition(s) so they
    /// restart from row 0 instead of resuming from their last flushed cursor. Defaults to `false`.
    #[serde(default)]
    pub reset_checkpoint: bool,
}

/// Request body for `POST /api/worker/lease`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeasePartitionRequest {
    /// Unique worker instance identifier.
    pub worker_id: String,
    /// Optional run ID filter (if omitted, leases from any active run).
    pub run_id: Option<Uuid>,
    /// Lease duration in seconds (clamped to `[5, 3600]`, default `60`).
    pub lease_ttl_secs: Option<i64>,
    /// Optional worker default ByteBudget memory limit in bytes (`--memory-limit-bytes`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_memory_limit_bytes: Option<u64>,
    /// Optional worker effective memory ceiling in bytes for per-pipeline overrides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_memory_ceiling_bytes: Option<u64>,
    /// Optional worker zone label for strict zone-isolated partition leasing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
}

/// Response returned by `POST /api/worker/lease`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LeasePartitionResponse {
    /// Leased partition, or `null` when no leaseable work is currently available.
    pub partition: Option<RunPartition>,
}

/// Request body for `POST /api/worker/work/lease`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeaseWorkRequest {
    /// Unique worker instance identifier.
    pub worker_id: String,
    /// Optional run ID filter applied when leasing run partitions (if omitted, leases from any active run).
    pub run_id: Option<Uuid>,
    /// Lease duration in seconds (clamped per work kind: `[5, 3600]` for partitions/discovery,
    /// `[5, 300]` for probes).
    pub lease_ttl_secs: Option<i64>,
    /// Optional worker default ByteBudget memory limit in bytes (`--memory-limit-bytes`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_memory_limit_bytes: Option<u64>,
    /// Optional worker effective memory ceiling in bytes for per-pipeline overrides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_memory_ceiling_bytes: Option<u64>,
    /// Optional worker zone label for strict zone-isolated leasing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
}

/// Tagged work item returned by `POST /api/worker/work/lease` in strict priority order
/// (`probe` > `discovery` > `partition` > `none`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LeasedWork {
    /// A leased connection or sink verification probe job (highest priority).
    Probe {
        /// Leased probe job with target metadata and optional KEK-wrapped secret.
        lease: Box<LeasedProbeJob>,
    },
    /// A leased asynchronous snapshot discovery job (second priority).
    Discovery {
        /// Leased discovery job with connection metadata and enabled custom rule packs.
        lease: Box<LeasedDiscoveryJob>,
    },
    /// A leased run partition (third priority).
    Partition {
        /// Leased run partition.
        partition: Box<RunPartition>,
    },
    /// No leaseable work is currently available across any queue.
    None,
}

/// Request body for `POST /api/worker/partitions/{id}/heartbeat`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeartbeatRequest {
    /// Worker ID that currently owns the lease.
    pub worker_id: String,
    /// Lease extension duration in seconds (clamped to `[5, 3600]`, default `60`).
    pub lease_ttl_secs: Option<i64>,
    /// Optional opaque checkpoint JSON (must never contain row values).
    pub checkpoint: Option<serde_json::Value>,
}

/// Request body for `POST /api/worker/partitions/{id}/complete`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletePartitionRequest {
    /// Worker ID completing the partition.
    pub worker_id: String,
    /// Partition write manifest returned by the sink.
    pub write_manifest: PartitionWriteManifest,
    /// Optional lineage edges reported by the worker.
    #[serde(default)]
    pub lineage_edges: Vec<ReportedLineageEdge>,
    /// Optional bounded batch of structured, redacted execution logs to ingest before completing.
    #[serde(default)]
    pub log_entries: Vec<PushPartitionLogItem>,
}

/// Lineage edge reported by a worker upon partition completion.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReportedLineageEdge {
    /// Source table (`schema.table`).
    pub source_table: String,
    /// Source column name.
    pub source_column: String,
    /// Applied transformation rule name.
    pub rule: String,
    /// Destination table (`schema.table`).
    pub dest_table: String,
    /// Destination column name.
    pub dest_column: String,
}

/// Request body for `POST /api/worker/partitions/{id}/fail`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FailPartitionRequest {
    /// Worker ID reporting the failure.
    pub worker_id: String,
    /// Error classification (`"data"`, `"transient"`, `"bug"`, `"auth"`, `"config"`, `"rate_limit"`, or `"lease_lost"`).
    pub error_kind: String,
    /// Value-free error detail.
    pub error_detail: String,
    /// Whether the failure is retryable (transient I/O/network error).
    pub retryable: bool,
    /// Optional structured failure origin (`"source"`, `"sink"`, `"policy"`, `"worker"`, or `"control_plane"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_origin: Option<String>,
    /// Optional refined error category (`"auth"`, `"config"`, `"rate_limit"`, `"transient"`, `"data"`, `"lease_lost"`, or `"bug"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_category: Option<String>,
    /// Optional bounded batch of structured, redacted execution logs to ingest before failing.
    #[serde(default)]
    pub log_entries: Vec<PushPartitionLogItem>,
    /// Optional count of rejected rows quarantined prior to failure (for example on threshold exceeded).
    #[serde(default)]
    pub rows_rejected: u64,
    /// Optional value-free per-reason rejection counts recorded prior to failure.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub rejection_reasons: BTreeMap<String, u64>,
    /// Optional partial dead-letter artifact references written prior to failure for operator triage.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dead_letter_artifacts: Vec<DeadLetterArtifact>,
}

/// Severity level for structured partition execution logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunLogLevel {
    /// Informational lifecycle or progress milestone.
    Info,
    /// Recoverable warning, retry notice, or synthetic truncation marker.
    Warn,
    /// Error encountered during partition execution.
    Error,
}

impl RunLogLevel {
    /// Canonical lowercase label for storage and API responses.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }

    /// Uppercase display label for plain-text log downloads.
    #[must_use]
    pub const fn as_upper_str(self) -> &'static str {
        match self {
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
        }
    }

    /// Parse a case-insensitive log level label (`info`, `warn`, `error`).
    #[must_use]
    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "info" => Some(Self::Info),
            "warn" | "warning" => Some(Self::Warn),
            "error" => Some(Self::Error),
            _ => None,
        }
    }
}

/// Run log retrieval tier (`redacted` default or RBAC-gated `diagnostic`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunLogMode {
    /// Default value-redacted and credential-scrubbed stream (`catalog:read`).
    #[default]
    Redacted,
    /// Opt-in credential-scrubbed diagnostic stream with 24-hour TTL (`runs:diagnostic_logs`; audited).
    Diagnostic,
}

impl RunLogMode {
    /// Canonical lowercase wire string (`"redacted"` or `"diagnostic"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Redacted => "redacted",
            Self::Diagnostic => "diagnostic",
        }
    }

    /// Parse a case-insensitive log mode query parameter (`redacted` or `diagnostic`).
    #[must_use]
    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "redacted" => Some(Self::Redacted),
            "diagnostic" => Some(Self::Diagnostic),
            _ => None,
        }
    }
}

/// Single value-free, redacted structured log entry persisted for a pipeline run.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunLogEntry {
    /// Monotonically increasing per-run sequence number (1-based).
    pub seq: u64,
    /// UTC timestamp when the log event was emitted.
    pub timestamp: Timestamp,
    /// Parent pipeline run UUID.
    pub run_id: Uuid,
    /// Deterministic partition identifier (e.g. `dbo.Patients#0` or SHA-256 hex ID).
    pub partition_id: String,
    /// 1-based partition execution attempt number.
    pub attempt: u32,
    /// Worker instance identifier that emitted the log entry.
    pub worker_id: String,
    /// Severity level (`info`, `warn`, or `error`).
    pub level: RunLogLevel,
    /// Execution stage name (e.g. `lease`, `execute`, `complete`, `fail`).
    pub stage: String,
    /// Value-free, credential-scrubbed log message (capped at 1,024 characters).
    pub message: String,
}

/// Single structured log item submitted by a worker in `POST /api/worker/partitions/{id}/logs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushPartitionLogItem {
    /// Optional UTC emission timestamp (defaults to control-plane receipt time when omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<Timestamp>,
    /// Severity level (`info`, `warn`, or `error`).
    pub level: RunLogLevel,
    /// Execution stage name (e.g. `lease`, `execute`, `complete`, `fail`).
    pub stage: String,
    /// Value-free log message (scrubbed and bounded by both worker and server).
    pub message: String,
}

/// Request body for `POST /api/worker/partitions/{id}/logs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushPartitionLogsRequest {
    /// Worker ID that currently owns the active partition lease.
    pub worker_id: String,
    /// Bounded batch of structured log items (at most 200 entries and 64 KiB).
    pub entries: Vec<PushPartitionLogItem>,
}

/// Response returned by `POST /api/worker/partitions/{id}/logs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushPartitionLogsResponse {
    /// Number of log entries accepted into the run's bounded ring buffer.
    pub accepted: u32,
    /// Whether the per-run ring buffer cap (5,000 entries or 1 MiB) has been exceeded.
    pub truncated: bool,
    /// Total number of log entries currently retained for this run.
    pub total_retained: u32,
}

/// Paginated, filtered response returned by `GET /api/runs/{id}/logs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunLogsResponse {
    /// Parent pipeline run UUID.
    pub run_id: Uuid,
    /// Active log stream tier (`redacted` or `diagnostic`).
    #[serde(default)]
    pub mode: RunLogMode,
    /// Whether diagnostic logging was enabled for this run.
    #[serde(default)]
    pub diagnostic_enabled: bool,
    /// Whether the 24-hour diagnostic retention window has expired and diagnostic logs were purged.
    #[serde(default)]
    pub diagnostic_expired: bool,
    /// UTC timestamp when diagnostic logs expire (present when `diagnostic_enabled` is `true`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_expires_at: Option<Timestamp>,
    /// Filtered log entries in ascending `seq` order.
    pub entries: Vec<RunLogEntry>,
    /// Total number of log entries currently retained in the run's ring buffer.
    pub total_retained: u32,
    /// Total number of retained log entries matching the active filters.
    pub total_matching: u32,
    /// Whether older entries were evicted because the per-run cap (5,000 entries or 1 MiB) was exceeded.
    pub truncated: bool,
    /// Number of oldest entries evicted by the per-run ring buffer cap.
    pub dropped_count: u64,
    /// Cursor (`seq` of the last returned entry) to fetch the next page, if more matching entries exist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<u64>,
    /// Distinct partition IDs present in retained logs for filter dropdowns.
    pub available_partitions: Vec<String>,
    /// Distinct attempt numbers present in retained logs for filter dropdowns.
    pub available_attempts: Vec<u32>,
}

/// Lifecycle state of an asynchronous worker-driven snapshot discovery job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveryJobStatus {
    /// Queued and waiting for an active worker to claim the lease.
    Pending,
    /// Claimed by a worker that is actively scanning the source.
    Leased,
    /// Completed with snapshot metadata and masked classification suggestions registered.
    Completed,
    /// Failed with a sanitized, value-free error diagnostic.
    Failed,
    /// Explicitly cancelled by an operator or during connection cleanup before completion.
    Cancelled,
}

/// Origin that initiated an asynchronous snapshot discovery job.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveryJobTrigger {
    /// Manually triggered by an authenticated operator via `POST /api/connections/{id}/discover`.
    #[default]
    Manual,
    /// Automatically queued by the in-process scheduler for a pre-run schema freshness check.
    Scheduler,
}

impl DiscoveryJobTrigger {
    /// Canonical snake_case string representation matching SQL `CHECK` constraints.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Scheduler => "scheduler",
        }
    }
}

/// Asynchronous snapshot discovery job queued for a registered source connection.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscoveryJob {
    /// Unique discovery job identifier.
    pub id: Uuid,
    /// Owning source connection ID.
    pub connection_id: Uuid,
    /// Current lifecycle status.
    pub status: DiscoveryJobStatus,
    /// Origin that initiated the scan (`manual` operator request or `scheduler` pre-run freshness check).
    #[serde(default)]
    pub trigger_source: DiscoveryJobTrigger,
    /// User ID that requested the scan (`None` for scheduler-initiated scans).
    pub requested_by: Option<Uuid>,
    /// Worker ID that currently holds or last held the lease.
    pub lease_owner: Option<String>,
    /// Lease expiration timestamp while `status == Leased`.
    pub lease_expires_at: Option<Timestamp>,
    /// Registered snapshot ID once `status == Completed`.
    pub snapshot_id: Option<Uuid>,
    /// Number of catalog tables registered by this job.
    pub tables_discovered: u32,
    /// Number of masked classification suggestions registered by this job.
    pub suggestions_registered: u32,
    /// Sanitized, value-free error diagnostic when `status == Failed`.
    pub error_detail: Option<String>,
    /// Job enqueue timestamp.
    pub created_at: Timestamp,
    /// Timestamp when a worker first leased the job.
    pub started_at: Option<Timestamp>,
    /// Completion or failure timestamp.
    pub finished_at: Option<Timestamp>,
    /// Optional worker zone label snapshotted from the source connection at enqueue time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
}

/// Request body for `POST /api/worker/discovery/lease`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeaseDiscoveryJobRequest {
    /// Unique worker instance identifier.
    pub worker_id: String,
    /// Lease duration in seconds (clamped to `[5, 3600]`, default `60`).
    pub lease_ttl_secs: Option<i64>,
    /// Optional worker zone label for strict zone-isolated discovery leasing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
}

/// Request body for `POST /api/worker/discovery/{job_id}/heartbeat`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeartbeatDiscoveryJobRequest {
    /// Worker ID that owns the active discovery lease.
    pub worker_id: String,
    /// Renewed lease duration in seconds (clamped to `[5, 3600]`, default `60`).
    pub lease_ttl_secs: Option<i64>,
}

/// A leased discovery job paired with its non-secret source connection descriptor and enabled
/// custom classification rule packs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LeasedDiscoveryJob {
    /// Leased discovery job metadata.
    pub job: DiscoveryJob,
    /// Non-secret source connection descriptor (`secret_id` reference only, never plaintext).
    pub connection: Connection,
    /// Enabled organization-defined classification rule packs to apply alongside built-in packs.
    #[serde(default)]
    pub custom_rule_packs: Vec<RulePack>,
}

/// Response returned by `POST /api/worker/discovery/lease`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LeaseDiscoveryJobResponse {
    /// Leased discovery job and connection metadata, or `null` if the queue is empty.
    pub lease: Option<LeasedDiscoveryJob>,
}

/// Masked classification suggestion reported by a worker upon discovery completion.
///
/// Never carries raw sample values or credentials.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ReportedClassificationSuggestion {
    /// Schema-qualified table name (`schema.table`).
    pub table_ref: String,
    /// Column name within `table_ref`.
    pub column_name: String,
    /// Suggested sensitivity label.
    pub suggested_label: ClassificationLabel,
    /// Detector or value profiler identifier.
    pub detector: String,
    /// Calibrated confidence score in `[0.0, 1.0]`.
    pub score: f64,
    /// Optional sample match rate in `[0.0, 1.0]`.
    pub match_rate: Option<f64>,
    /// Steward-safe masked sample previews (never raw values).
    #[serde(default)]
    pub masked_samples: Vec<String>,
}

/// Row-aligned masked sample tuples reported by a worker for a discovered table.
///
/// Never carries raw unmasked PHI/PII. Custom [`fmt::Debug`] redacts cell contents.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReportedTableSampleRows {
    /// Schema-qualified table name (`schema.table`).
    pub table_ref: String,
    /// Ordered column names corresponding to each tuple position in `masked_rows`.
    pub columns: Vec<String>,
    /// Up to [`MAX_PREVIEW_ROWS`] row-aligned masked sample tuples (`None` for SQL `NULL`).
    #[serde(default)]
    pub masked_rows: Vec<Vec<Option<String>>>,
}

impl fmt::Debug for ReportedTableSampleRows {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReportedTableSampleRows")
            .field("table_ref", &self.table_ref)
            .field("columns", &self.columns)
            .field("row_count", &self.masked_rows.len())
            .finish()
    }
}

/// Truncate `value` to at most `max_bytes` bytes strictly on a valid UTF-8 code-point boundary.
///
/// Never panics on multi-byte UTF-8 characters.
#[must_use]
pub fn truncate_utf8_bytes(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let end = value.floor_char_boundary(max_bytes);
    &value[..end]
}

/// Exact serialized JSON byte length of a UTF-8 string (including enclosing quotes and escapes).
#[must_use]
pub fn estimated_json_string_bytes(value: &str) -> usize {
    let mut bytes = 2usize; // enclosing quotes
    for b in value.bytes() {
        let char_bytes = match b {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 2,
            0x00..=0x1f => 6, // \u00XX
            _ => 1,
        };
        bytes = bytes.saturating_add(char_bytes);
    }
    bytes
}

/// Exact serialized JSON byte length of one sample row array (`[cell0,cell1,...]`).
#[must_use]
pub fn estimated_sample_row_json_bytes(row: &[Option<String>]) -> usize {
    let mut bytes = 2usize; // `[]`
    for (idx, cell) in row.iter().enumerate() {
        if idx > 0 {
            bytes = bytes.saturating_add(1); // `,`
        }
        let cell_bytes = cell.as_deref().map_or(4, estimated_json_string_bytes); // `null` is 4 bytes
        bytes = bytes.saturating_add(cell_bytes);
    }
    bytes
}

/// Exact serialized JSON framing byte length of [`ReportedTableSampleRows`] excluding row entries.
#[must_use]
pub fn estimated_table_sample_header_json_bytes(table_ref: &str, columns: &[String]) -> usize {
    // `{"table_ref":,"columns":[],"masked_rows":[]}` = 43 bytes
    let mut bytes = 43usize.saturating_add(estimated_json_string_bytes(table_ref));
    for (idx, col) in columns.iter().enumerate() {
        if idx > 0 {
            bytes = bytes.saturating_add(1);
        }
        bytes = bytes.saturating_add(estimated_json_string_bytes(col));
    }
    bytes
}

/// Apply per-cell UTF-8 byte truncation, row count cap, and per-table JSON byte budget to a
/// [`ReportedTableSampleRows`] payload.
///
/// Returns `None` if `columns` is empty or no rows fit within `max_table_bytes`.
#[must_use]
pub fn bound_reported_table_sample_rows(
    reported: ReportedTableSampleRows,
    max_rows: usize,
    max_cell_bytes: usize,
    max_table_bytes: usize,
) -> Option<ReportedTableSampleRows> {
    if reported.columns.is_empty() || reported.masked_rows.is_empty() || max_rows == 0 {
        return None;
    }
    let mut used_bytes =
        estimated_table_sample_header_json_bytes(&reported.table_ref, &reported.columns);
    if used_bytes > max_table_bytes {
        return None;
    }
    let mut bounded_rows: Vec<Vec<Option<String>>> = Vec::new();
    for row in reported.masked_rows.into_iter().take(max_rows) {
        let truncated_row: Vec<Option<String>> = row
            .into_iter()
            .map(|cell| {
                cell.map(|s| {
                    if s.len() <= max_cell_bytes {
                        s
                    } else {
                        truncate_utf8_bytes(&s, max_cell_bytes).to_owned()
                    }
                })
            })
            .collect();
        let row_bytes = estimated_sample_row_json_bytes(&truncated_row)
            .saturating_add(usize::from(!bounded_rows.is_empty()));
        if used_bytes.saturating_add(row_bytes) > max_table_bytes {
            break;
        }
        used_bytes = used_bytes.saturating_add(row_bytes);
        bounded_rows.push(truncated_row);
    }
    if bounded_rows.is_empty() {
        None
    } else {
        Some(ReportedTableSampleRows {
            table_ref: reported.table_ref,
            columns: reported.columns,
            masked_rows: bounded_rows,
        })
    }
}

/// Enforce a total serialized JSON byte budget across a list of [`ReportedTableSampleRows`].
///
/// If the input already fits within `max_total_bytes`, it is returned unchanged. Otherwise, rows
/// are retained in deterministic round-robin order across tables (row 0 of every table, then row 1,
/// etc.) so every table receives bounded sample rows while total serialized bytes stay within
/// `max_total_bytes`.
#[must_use]
pub fn bound_discovery_table_samples(
    table_samples: Vec<ReportedTableSampleRows>,
    max_total_bytes: usize,
) -> Vec<ReportedTableSampleRows> {
    if table_samples.is_empty() || max_total_bytes < 2 {
        return Vec::new();
    }

    let headers: Vec<usize> = table_samples
        .iter()
        .map(|t| estimated_table_sample_header_json_bytes(&t.table_ref, &t.columns))
        .collect();

    let mut total_bytes = 2usize; // outer `[]`
    for (idx, table) in table_samples.iter().enumerate() {
        if idx > 0 {
            total_bytes = total_bytes.saturating_add(1);
        }
        total_bytes = total_bytes.saturating_add(headers[idx]);
        for (r_idx, row) in table.masked_rows.iter().enumerate() {
            if r_idx > 0 {
                total_bytes = total_bytes.saturating_add(1);
            }
            total_bytes = total_bytes.saturating_add(estimated_sample_row_json_bytes(row));
        }
    }

    if total_bytes <= max_total_bytes {
        return table_samples;
    }

    let n = table_samples.len();
    let mut table_meta: Vec<(String, Vec<String>)> = Vec::with_capacity(n);
    let mut queues: Vec<std::collections::VecDeque<Vec<Option<String>>>> = Vec::with_capacity(n);
    for t in table_samples {
        table_meta.push((t.table_ref, t.columns));
        queues.push(std::collections::VecDeque::from(t.masked_rows));
    }

    let mut kept_rows: Vec<Vec<Vec<Option<String>>>> = vec![Vec::new(); n];
    let mut used_bytes = 2usize; // outer `[]`
    let mut included_tables = 0usize;

    loop {
        let mut added_any = false;
        for i in 0..n {
            let Some(next_row) = queues[i].front() else {
                continue;
            };
            let row_bytes = estimated_sample_row_json_bytes(next_row);
            let additional_bytes = if kept_rows[i].is_empty() {
                headers[i]
                    .saturating_add(row_bytes)
                    .saturating_add(usize::from(included_tables > 0))
            } else {
                row_bytes.saturating_add(1)
            };
            if used_bytes.saturating_add(additional_bytes) <= max_total_bytes
                && let Some(row) = queues[i].pop_front()
            {
                if kept_rows[i].is_empty() {
                    included_tables = included_tables.saturating_add(1);
                }
                kept_rows[i].push(row);
                used_bytes = used_bytes.saturating_add(additional_bytes);
                added_any = true;
            }
        }
        if !added_any {
            break;
        }
    }

    table_meta
        .into_iter()
        .zip(kept_rows)
        .filter_map(|((table_ref, columns), masked_rows)| {
            if masked_rows.is_empty() {
                None
            } else {
                Some(ReportedTableSampleRows {
                    table_ref,
                    columns,
                    masked_rows,
                })
            }
        })
        .collect()
}

/// Inferred JSON value kind observed at a discovered JSONPath node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JsonValueKind {
    /// JSON object (`{ ... }`).
    Object,
    /// JSON array (`[ ... ]`).
    Array,
    /// JSON string.
    String,
    /// JSON number.
    Number,
    /// JSON boolean.
    Boolean,
    /// JSON `null`.
    Null,
}

/// A single discovered path node in a semi-structured JSON column schema.
///
/// Never carries raw unmasked leaf values. Custom [`fmt::Debug`] redacts `masked_samples`.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonSchemaNodeDto {
    /// Normalized JSONPath expression (for example `$.patient.ssn` or `$.items[*].code`).
    pub path: String,
    /// Display segment name (for example `$`, `patient`, `ssn`, or `[*]`).
    pub key: String,
    /// Parent normalized JSONPath, or `None` for the root `$` node.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_path: Option<String>,
    /// Zero-based nesting depth (`0` for `$`).
    pub depth: u32,
    /// Distinct value kinds observed at this path across sampled rows.
    #[serde(default)]
    pub value_types: Vec<JsonValueKind>,
    /// Number of parsed JSON rows containing this path.
    pub present_count: u32,
    /// Presence frequency in `[0.0, 1.0]` (`present_count / sampled_rows`).
    pub frequency: f64,
    /// Whether this path carries leaf values (primitives or `null`) rather than only containers.
    pub is_leaf: bool,
    /// Up to [`MAX_JSON_SCHEMA_LEAF_SAMPLES`] steward-safe masked leaf previews.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub masked_samples: Vec<String>,
    /// Optional heuristic sensitivity label hint (e.g. `"phi.direct"`, `"phi.quasi"`, `"secret"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sensitivity_hint: Option<String>,
}

impl fmt::Debug for JsonSchemaNodeDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JsonSchemaNodeDto")
            .field("path", &self.path)
            .field("key", &self.key)
            .field("depth", &self.depth)
            .field("value_types", &self.value_types)
            .field("present_count", &self.present_count)
            .field("frequency", &self.frequency)
            .field("is_leaf", &self.is_leaf)
            .field("masked_sample_count", &self.masked_samples.len())
            .field("sensitivity_hint", &self.sensitivity_hint)
            .finish()
    }
}

/// Bounded JSON schema tree and leaf-masked per-row document snapshots discovered for a single
/// semi-structured JSON column.
///
/// Never carries raw unmasked leaf values. Custom [`fmt::Debug`] redacts `sample_documents`.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct JsonColumnSchemaDto {
    /// Schema-qualified table name (`schema.table`).
    pub table_ref: String,
    /// Column name within `table_ref`.
    pub column_name: String,
    /// Number of non-null sampled rows that parsed as JSON objects or arrays.
    pub sampled_rows: u32,
    /// Number of non-null sampled rows that failed to parse as JSON objects or arrays.
    #[serde(default)]
    pub parse_error_rows: u32,
    /// Whether extraction truncated paths or sample documents due to depth, path, or byte limits.
    #[serde(default)]
    pub truncated: bool,
    /// Discovered schema nodes in deterministic path order.
    #[serde(default)]
    pub nodes: Vec<JsonSchemaNodeDto>,
    /// Bounded, leaf-masked per-row JSON documents (up to [`MAX_JSON_SCHEMA_SAMPLE_ROWS`]) for
    /// Single view inspection and live masked preview.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sample_documents: Vec<Value>,
}

impl fmt::Debug for JsonColumnSchemaDto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JsonColumnSchemaDto")
            .field("table_ref", &self.table_ref)
            .field("column_name", &self.column_name)
            .field("sampled_rows", &self.sampled_rows)
            .field("parse_error_rows", &self.parse_error_rows)
            .field("truncated", &self.truncated)
            .field("node_count", &self.nodes.len())
            .field("sample_document_count", &self.sample_documents.len())
            .finish()
    }
}

fn bound_masked_json_value(
    value: Value,
    depth: usize,
    max_depth: usize,
    max_leaf_bytes: usize,
) -> Value {
    match value {
        Value::Null => Value::Null,
        Value::String(s) => {
            if s.len() <= max_leaf_bytes {
                Value::String(s)
            } else {
                Value::String(truncate_utf8_bytes(&s, max_leaf_bytes).to_owned())
            }
        }
        Value::Bool(_) | Value::Number(_) => {
            // Worker always masks non-null leaves to strings; enforce defensive redaction if a
            // raw primitive ever reaches the server boundary.
            Value::String("<redacted>".to_owned())
        }
        Value::Object(map) => {
            if depth >= max_depth {
                return Value::Object(serde_json::Map::new());
            }
            let mut out = serde_json::Map::new();
            for (k, v) in map.into_iter().take(MAX_JSON_SCHEMA_PATHS_PER_COLUMN) {
                let bounded_key = if k.len() <= max_leaf_bytes {
                    k
                } else {
                    truncate_utf8_bytes(&k, max_leaf_bytes).to_owned()
                };
                out.insert(
                    bounded_key,
                    bound_masked_json_value(v, depth.saturating_add(1), max_depth, max_leaf_bytes),
                );
            }
            Value::Object(out)
        }
        Value::Array(items) => {
            if depth >= max_depth {
                return Value::Array(Vec::new());
            }
            let bounded = items
                .into_iter()
                .take(16)
                .map(|v| {
                    bound_masked_json_value(v, depth.saturating_add(1), max_depth, max_leaf_bytes)
                })
                .collect();
            Value::Array(bounded)
        }
    }
}

/// Enforce depth, unique-path, sample-row, leaf-byte, and serialized byte-budget bounds on a
/// single [`JsonColumnSchemaDto`].
#[must_use]
pub fn bound_json_column_schema(
    mut schema: JsonColumnSchemaDto,
    max_column_bytes: usize,
) -> Option<JsonColumnSchemaDto> {
    if schema.table_ref.trim().is_empty()
        || schema.column_name.trim().is_empty()
        || schema.nodes.is_empty()
        || max_column_bytes < 64
    {
        return None;
    }

    let max_depth_u32 = u32::try_from(MAX_JSON_SCHEMA_DEPTH).unwrap_or(u32::MAX);
    let mut truncated = schema.truncated;

    // 1. Bound nodes by depth, path count, and masked leaf sample count/length.
    let mut bounded_nodes =
        Vec::with_capacity(schema.nodes.len().min(MAX_JSON_SCHEMA_PATHS_PER_COLUMN));
    for mut node in schema.nodes {
        if node.depth > max_depth_u32 {
            truncated = true;
            continue;
        }
        if bounded_nodes.len() >= MAX_JSON_SCHEMA_PATHS_PER_COLUMN {
            truncated = true;
            break;
        }
        if node.key.len() > MAX_JSON_SCHEMA_LEAF_BYTES {
            node.key = truncate_utf8_bytes(&node.key, MAX_JSON_SCHEMA_LEAF_BYTES).to_owned();
            truncated = true;
        }
        if node.path.len() > unbak_policy::MAX_PATH_EXPRESSION_BYTES {
            node.path =
                truncate_utf8_bytes(&node.path, unbak_policy::MAX_PATH_EXPRESSION_BYTES).to_owned();
            truncated = true;
        }
        if let Some(parent) = node.parent_path.as_mut()
            && parent.len() > unbak_policy::MAX_PATH_EXPRESSION_BYTES
        {
            *parent =
                truncate_utf8_bytes(parent, unbak_policy::MAX_PATH_EXPRESSION_BYTES).to_owned();
            truncated = true;
        }
        node.frequency = if node.frequency.is_finite() {
            node.frequency.clamp(0.0, 1.0)
        } else {
            0.0
        };
        if node.masked_samples.len() > MAX_JSON_SCHEMA_LEAF_SAMPLES {
            node.masked_samples.truncate(MAX_JSON_SCHEMA_LEAF_SAMPLES);
        }
        for sample in &mut node.masked_samples {
            if sample.len() > MAX_JSON_SCHEMA_LEAF_BYTES {
                *sample = truncate_utf8_bytes(sample, MAX_JSON_SCHEMA_LEAF_BYTES).to_owned();
            }
        }
        bounded_nodes.push(node);
    }
    if bounded_nodes.is_empty() {
        return None;
    }
    schema.nodes = bounded_nodes;

    // 2. Bound per-row sample documents by row count, depth, and leaf byte length.
    if schema.sample_documents.len() > MAX_JSON_SCHEMA_SAMPLE_ROWS {
        schema
            .sample_documents
            .truncate(MAX_JSON_SCHEMA_SAMPLE_ROWS);
        truncated = true;
    }
    schema.sample_documents = schema
        .sample_documents
        .into_iter()
        .map(|doc| {
            bound_masked_json_value(doc, 0, MAX_JSON_SCHEMA_DEPTH, MAX_JSON_SCHEMA_LEAF_BYTES)
        })
        .collect();
    schema.truncated = truncated;

    // 3. Enforce per-column serialized byte budget: trim sample documents first, then nodes.
    let serialized_len =
        |s: &JsonColumnSchemaDto| serde_json::to_vec(s).map_or(usize::MAX, |v| v.len());
    if serialized_len(&schema) > max_column_bytes {
        schema.truncated = true;
        while !schema.sample_documents.is_empty() && serialized_len(&schema) > max_column_bytes {
            let new_len = schema.sample_documents.len() / 2;
            schema.sample_documents.truncate(new_len);
        }
        while schema.nodes.len() > 1 && serialized_len(&schema) > max_column_bytes {
            let new_len = (schema.nodes.len() / 2).max(1);
            schema.nodes.truncate(new_len);
        }
        if serialized_len(&schema) > max_column_bytes {
            return None;
        }
    }

    Some(schema)
}

/// Enforce per-column and total serialized JSON byte budgets across all discovered
/// [`JsonColumnSchemaDto`] entries in a [`CompleteDiscoveryJobRequest`].
#[must_use]
pub fn bound_discovery_json_schemas(
    schemas: Vec<JsonColumnSchemaDto>,
    max_total_bytes: usize,
) -> Vec<JsonColumnSchemaDto> {
    if schemas.is_empty() || max_total_bytes < 2 {
        return Vec::new();
    }
    let mut kept = Vec::new();
    let mut used_bytes = 2usize; // outer `[]`
    for schema in schemas {
        let Some(bounded) = bound_json_column_schema(schema, MAX_JSON_SCHEMA_COLUMN_BYTES) else {
            continue;
        };
        let entry_bytes = serde_json::to_vec(&bounded).map_or(usize::MAX, |v| v.len());
        let additional = entry_bytes.saturating_add(usize::from(!kept.is_empty()));
        if used_bytes.saturating_add(additional) <= max_total_bytes {
            used_bytes = used_bytes.saturating_add(additional);
            kept.push(bounded);
        } else {
            let remaining = max_total_bytes
                .saturating_sub(used_bytes)
                .saturating_sub(usize::from(!kept.is_empty()));
            if let Some(shrunk) = bound_json_column_schema(bounded, remaining) {
                let shrunk_bytes = serde_json::to_vec(&shrunk).map_or(usize::MAX, |v| v.len());
                let shrunk_add = shrunk_bytes.saturating_add(usize::from(!kept.is_empty()));
                if used_bytes.saturating_add(shrunk_add) <= max_total_bytes {
                    used_bytes = used_bytes.saturating_add(shrunk_add);
                    kept.push(shrunk);
                }
            }
        }
    }
    kept
}

/// Request body for `POST /api/worker/discovery/{job_id}/complete`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompleteDiscoveryJobRequest {
    /// Worker ID that owns the active discovery lease.
    pub worker_id: String,
    /// Deterministic snapshot key within the connection.
    pub snapshot_key: String,
    /// Optional discovered source database name.
    pub database_name: Option<String>,
    /// Optional discovered backup LSN or point-in-time marker.
    pub backup_lsn: Option<String>,
    /// Discovered catalog tables, columns, and foreign keys.
    pub tables: Vec<CatalogTableDto>,
    /// Masked classification suggestions derived from bounded worker sampling.
    #[serde(default)]
    pub suggestions: Vec<ReportedClassificationSuggestion>,
    /// Row-aligned masked sample tuples captured per discovered table (capped at [`MAX_PREVIEW_ROWS`]).
    #[serde(default)]
    pub table_samples: Vec<ReportedTableSampleRows>,
    /// Optional bounded JSON column schemas and leaf-masked sample documents for semi-structured columns.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub json_schemas: Vec<JsonColumnSchemaDto>,
}

/// Response returned by `POST /api/worker/discovery/{job_id}/complete`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompleteDiscoveryJobResponse {
    /// Completed discovery job record.
    pub job: DiscoveryJob,
    /// Newly registered source snapshot.
    pub snapshot: SourceSnapshot,
    /// Number of schema drift records persisted against the prior snapshot (0 for first snapshot).
    #[serde(default)]
    pub schema_changes_detected: u32,
    /// Number of breaking schema drift records detected in this snapshot.
    #[serde(default)]
    pub breaking_changes_detected: u32,
    /// Internal flag set when returning an idempotent retry response (not serialized on the wire).
    #[serde(skip)]
    pub idempotent_retry: bool,
}

/// Request body for `POST /api/worker/discovery/{job_id}/fail`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FailDiscoveryJobRequest {
    /// Worker ID that owns the active discovery lease.
    pub worker_id: String,
    /// Sanitized, value-free failure diagnostic.
    pub error_detail: String,
}

/// Whether a worker-dispatched probe job targets a source connection or a target sink.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeJobTargetKind {
    /// Source connection probe (`mssql-bak` or `postgres`).
    Connection,
    /// Target sink probe (`clickhouse` or `iceberg`).
    Sink,
}

/// Lifecycle state of a worker-dispatched connection or sink probe job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeJobStatus {
    /// Queued and waiting for an active worker to claim the lease.
    Pending,
    /// Claimed by a worker actively running TLS, credential, and storage checks.
    Leased,
    /// Completed by a worker with per-stage verification results.
    Completed,
    /// Failed with a sanitized diagnostic or worker execution error.
    Failed,
}

/// Non-secret target specification carried by a leased worker probe job.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProbeJobTargetSpec {
    /// Whether this probe targets a source connection or a target sink.
    pub target_kind: ProbeJobTargetKind,
    /// Saved connection or sink ID, or `None` for an unsaved draft probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<Uuid>,
    /// Connector kind (`"postgres"`, `"mssql-bak"`, `"clickhouse"`, or `"iceberg"`).
    pub connector_kind: String,
    /// Non-secret connector configuration JSON.
    pub config: serde_json::Value,
    /// Optional object-store warehouse URL (for Iceberg sinks).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object_store_url: Option<String>,
    /// Optional envelope-encrypted secret reference ID (ADR 0008).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_id: Option<Uuid>,
    /// Optional envelope-encrypted SSH tunnel secret reference ID (ADR 0008).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_tunnel_secret_id: Option<Uuid>,
    /// Optional worker zone label restricting which workers may execute this probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
}

/// Worker-dispatched connection or sink probe job record returned by `GET /api/probe-jobs/{job_id}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProbeJob {
    /// Unique probe job identifier.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Whether this probe targets a source connection or a target sink.
    pub target_kind: ProbeJobTargetKind,
    /// Saved connection or sink ID, or `None` for a draft probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<Uuid>,
    /// Connector kind (`"postgres"`, `"mssql-bak"`, `"clickhouse"`, or `"iceberg"`).
    pub connector_kind: String,
    /// Current lifecycle status.
    pub status: ProbeJobStatus,
    /// User ID that requested the probe.
    pub requested_by: Option<Uuid>,
    /// Worker ID that currently holds or last held the lease.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_owner: Option<String>,
    /// Lease expiration timestamp while `status == Leased`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_expires_at: Option<Timestamp>,
    /// Latest ordered per-stage probe steps reported so far.
    #[serde(default)]
    pub steps: Vec<ProbeStepResult>,
    /// Final aggregated test response once `status` is `Completed` or `Failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<ConnectionTestResponse>,
    /// Sanitized, value-free error diagnostic when `status == Failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    /// Job enqueue timestamp.
    pub created_at: Timestamp,
    /// Timestamp when a worker leased the job.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<Timestamp>,
    /// Completion or failure timestamp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<Timestamp>,
    /// Optional worker zone label restricting which workers may execute this probe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_zone: Option<String>,
}

/// Request body for `POST /api/worker/probes/lease`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeaseProbeJobRequest {
    /// Unique worker instance identifier.
    pub worker_id: String,
    /// Lease duration in seconds (clamped to `[5, 120]`, default `30`).
    pub lease_ttl_secs: Option<i64>,
    /// Optional worker zone label for strict zone-isolated probe leasing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<String>,
}

/// Non-sensitive external secret pointer delivered to `unbak-worker` inside a [`LeasedProbeJob`]
/// so the worker resolves credentials directly from the external secret store into zeroizing memory.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExternalSecretLeaseRef {
    /// Logical secret ID.
    pub secret_id: Uuid,
    /// Secret purpose tag enforced by the worker before resolution.
    pub purpose: String,
    /// External secret store backend.
    pub storage_backend: SecretStorageBackend,
    /// External secret reference pointer (ARN, GCP resource name, Azure URL, or Vault path).
    pub external_ref: String,
}

/// A leased probe job paired with its non-secret target specification and optional KEK-wrapped
/// secret envelope or external secret reference pointer (never plaintext; ADR 0008).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LeasedProbeJob {
    /// Leased probe job metadata.
    pub job: ProbeJob,
    /// Non-secret connector configuration for the target under test.
    pub target: ProbeJobTargetSpec,
    /// Optional KEK-wrapped secret payload required for this probe job.
    /// Workers unwrap this envelope into zeroizing `SecretBytes` and drop it immediately after use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_secret: Option<unbak_keys::WrappedSecret>,
    /// Optional external secret reference pointer required for this probe job.
    /// Workers resolve this pointer directly from the external secret store into zeroizing `SecretBytes`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_secret: Option<ExternalSecretLeaseRef>,
    /// Optional KEK-wrapped SSH tunnel credential envelope required when SSH tunneling is enabled.
    /// Workers unwrap this envelope into zeroizing `SecretBytes` and drop it immediately after use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_ssh_tunnel_secret: Option<unbak_keys::WrappedSecret>,
    /// Optional external secret reference pointer for SSH tunnel credentials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_ssh_tunnel_secret: Option<ExternalSecretLeaseRef>,
    /// Optional KEK-wrapped TLS client certificate and private key payload (`tls_client_cert`
    /// purpose) for PostgreSQL mTLS probes. Workers unwrap into zeroizing `SecretBytes` and drop
    /// immediately after building the per-probe TLS client configuration (ADR 0008).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_tls_secret: Option<unbak_keys::WrappedSecret>,
    /// Optional external secret reference pointer for PostgreSQL mTLS client certificates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_tls_secret: Option<ExternalSecretLeaseRef>,
}

/// Response returned by `POST /api/worker/probes/lease`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LeaseProbeJobResponse {
    /// Leased probe job and target metadata, or `null` if the probe queue is empty.
    pub lease: Option<LeasedProbeJob>,
}

/// Request body for `POST /api/worker/probes/{job_id}/progress`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReportProbeProgressRequest {
    /// Worker ID that owns the active probe lease.
    pub worker_id: String,
    /// Ordered step-by-step probe progress snapshot.
    pub steps: Vec<ProbeStepResult>,
}

/// Request body for `POST /api/worker/probes/{job_id}/complete`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompleteProbeJobRequest {
    /// Worker ID that owns the active probe lease.
    pub worker_id: String,
    /// Ordered step-by-step verification results produced by the worker.
    pub steps: Vec<ProbeStepResult>,
    /// Total elapsed wall-clock latency in milliseconds measured by the worker.
    pub total_latency_ms: u64,
}

/// Request body for `POST /api/worker/probes/{job_id}/fail`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FailProbeJobRequest {
    /// Worker ID that owns the active probe lease.
    pub worker_id: String,
    /// Sanitized, value-free failure diagnostic.
    pub error_detail: String,
    /// Optional partial step results recorded before the failure.
    #[serde(default)]
    pub steps: Vec<ProbeStepResult>,
    /// Optional total elapsed latency in milliseconds.
    #[serde(default)]
    pub total_latency_ms: u64,
}

/// Column compliance summary inside a [`ComplianceReport`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComplianceColumnSummary {
    /// Schema-qualified table name.
    pub table: String,
    /// Column name.
    pub column: String,
    /// Classification label applied.
    pub classification: String,
    /// Policy action applied.
    pub rule: ColumnAction,
}

/// Immutable compliance report produced for a committed run (`docs/plan/03-governance-deid.md` §3.5).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ComplianceReport {
    /// Compliance report ID.
    pub id: Uuid,
    /// Associated run ID.
    pub run_id: Uuid,
    /// Digest of source snapshot.
    pub snapshot_hash: String,
    /// Approved policy version ID.
    pub policy_version_id: Uuid,
    /// Approver user IDs who approved the policy version.
    pub approver_ids: Vec<Uuid>,
    /// Key versions used (IDs/versions only, never key material).
    pub key_versions: BTreeMap<String, u32>,
    /// Classification and rule summary for 100% of exported columns.
    pub column_summary: Vec<ComplianceColumnSummary>,
    /// Row-rule hit counts by rule label.
    pub row_rule_hits: BTreeMap<String, u64>,
    /// Whether leak scan passed with zero hits.
    pub leak_scan_passed: bool,
    /// Number of fuzzy/changed pages measured.
    pub fuzzy_pages_measured: u64,
    /// Total rows read.
    pub rows_in: u64,
    /// Total rows written.
    pub rows_out: u64,
    /// Total malformed rows quarantined to dead-letter storage.
    #[serde(default)]
    pub rows_rejected: u64,
    /// Aggregated value-free rejection reason counts (`reason_category -> rejected_row_count`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub rejection_reasons: BTreeMap<String, u64>,
    /// Value-free dead-letter artifact references produced across all partitions in this run.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dead_letter_artifacts: Vec<DeadLetterArtifact>,
    /// SHA-256 integrity digest of this compliance report.
    pub report_hash: String,
    /// Creation timestamp.
    pub created_at: Timestamp,
}

/// Column counts grouped by 1-to-6 privacy protection strength rank (1 = strongest, 6 = weakest).
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct PrivacyRankCounts {
    /// Columns assigned rank 1 (strongest: dropped, nulled, constant, or differentially private).
    pub rank_1: u32,
    /// Columns assigned rank 2 (data-free non-consistent synthetic generators).
    pub rank_2: u32,
    /// Columns assigned rank 3 (consistent full-column synthetic or tokenized generators).
    pub rank_3: u32,
    /// Columns assigned rank 4 (distribution-preserving or perturbation generators).
    pub rank_4: u32,
    /// Columns assigned rank 5 (partial-field masking generators).
    pub rank_5: u32,
    /// Columns assigned rank 6 (weakest: kept or cast columns).
    pub rank_6: u32,
}

/// Per-column entry inside an immutable [`RunPrivacyReport`].
///
/// Never contains raw or unmasked cell values.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunPrivacyReportColumn {
    /// Schema-qualified table name (`"schema.table"`).
    pub table: String,
    /// Column name.
    pub column: String,
    /// Effective sensitivity classification label applied at run commit (`"unclassified"` if none).
    pub classification: String,
    /// Evaluated privacy coverage status (`at_risk`, `protected`, or `not_sensitive`).
    pub privacy_status: PrivacyStatus,
    /// Policy transformation action applied during the run.
    pub action: ColumnAction,
    /// Deterministic protection strength rank from `1` (strongest) to `6` (weakest).
    pub privacy_rank: u8,
    /// Concise value-free rationale explaining the assigned rank.
    pub rationale: String,
}

/// Immutable per-run privacy report persisted at `commit_run` with 1-to-6 column protection
/// strength rankings and a SHA-256 integrity hash.
///
/// Never contains raw or unmasked cell values.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunPrivacyReport {
    /// Unique privacy report identifier.
    pub id: Uuid,
    /// Associated committed run ID.
    pub run_id: Uuid,
    /// Owning policy ID.
    pub policy_id: Uuid,
    /// Approved policy version ID used by the run.
    pub policy_version_id: Uuid,
    /// Monotonic policy version number (`>= 1`).
    pub policy_version: u32,
    /// Target policy environment (`lower-env` or `prod-analytics`).
    pub environment: PolicyEnvironment,
    /// Digest of source snapshot (or policy definition hash fallback).
    pub snapshot_hash: String,
    /// Total columns evaluated (exported and dropped) in the run policy.
    pub total_columns: u32,
    /// Count of sensitive columns with `at_risk` privacy status.
    pub at_risk_columns: u32,
    /// Count of sensitive columns with `protected` privacy status.
    pub protected_columns: u32,
    /// Count of public or unclassified columns with `not_sensitive` privacy status.
    pub not_sensitive_columns: u32,
    /// Aggregate column counts per 1-to-6 protection strength rank.
    pub rank_counts: PrivacyRankCounts,
    /// Deterministic per-column privacy rankings sorted by `(table, column)`.
    pub columns: Vec<RunPrivacyReportColumn>,
    /// Hex-encoded SHA-256 integrity digest of this immutable privacy report.
    pub report_hash: String,
    /// Timestamp when the report snapshot was persisted at run commit.
    pub created_at: Timestamp,
}

/// Stored column lineage edge (`source column -> rule -> destination column`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LineageEdge {
    /// Edge identifier.
    pub id: Uuid,
    /// Associated run ID.
    pub run_id: Uuid,
    /// Policy version ID.
    pub policy_version_id: Uuid,
    /// Source table (`schema.table`).
    pub source_table: String,
    /// Source column name.
    pub source_column: String,
    /// Applied transformation rule.
    pub rule: String,
    /// Destination table (`schema.table`).
    pub dest_table: String,
    /// Destination column name.
    pub dest_column: String,
    /// Timestamp recorded.
    pub created_at: Timestamp,
}

/// Structured operation outcome recorded on every [`AuditEntry`].
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum AuditStatus {
    /// Operation completed without failure.
    #[default]
    Succeeded,
    /// Operation failed, was rejected, or was aborted.
    Failed,
}

impl AuditStatus {
    /// Canonical lowercase wire and database representation (`"succeeded"` or `"failed"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
        }
    }

    /// Parse a case-insensitive status query value (`"succeeded"` or `"failed"`).
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// Append-only, SHA-256 hash-chained & NIST FIPS 204 `ML-DSA-65` signed audit log entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditEntry {
    /// Monotonic sequence number (`1, 2, 3, ...`).
    pub seq: u64,
    /// Unique entry UUID.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Event timestamp in UTC.
    pub occurred_at: Timestamp,
    /// Actor user ID, if authenticated.
    pub actor_id: Option<Uuid>,
    /// Primary actor role string (or `"anonymous"` for unauthenticated login failures).
    pub actor_role: String,
    /// Action identifier (for example `"policy.approve"`, `"sample.unmask"`, `"run.start"`).
    pub action: String,
    /// Operation outcome (`"succeeded"` or `"failed"`).
    #[serde(default)]
    pub status: AuditStatus,
    /// Optional sanitized failure reason when `status == AuditStatus::Failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    /// Target resource kind.
    pub resource_kind: String,
    /// Target resource identifier.
    pub resource_id: String,
    /// Value-free structured metadata JSON.
    pub metadata: serde_json::Value,
    /// Previous entry's SHA-256 hex digest (64 zeroes for `seq == 1`).
    pub prev_hash: String,
    /// This entry's SHA-256 hex digest over all canonical fields including `prev_hash`.
    pub entry_hash: String,
    /// Identifier of the `ML-DSA-65` key that signed `entry_hash`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pqc_key_id: Option<String>,
    /// Post-quantum signature algorithm (`"ML-DSA-65"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pqc_algorithm: Option<String>,
    /// Standard base64-encoded FIPS 204 `ML-DSA-65` detached signature over `entry_hash`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pqc_signature_b64: Option<String>,
}

/// Response returned by `GET /api/audit`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditListResponse {
    /// Whether the entire SHA-256 hash chain verified cleanly.
    pub chain_valid: bool,
    /// Whether every `ML-DSA-65` signature across the log verified cleanly.
    #[serde(default)]
    pub pqc_verified: bool,
    /// Ordered audit entries (`seq` ascending) for the requested page.
    pub entries: Vec<AuditEntry>,
    /// Total number of audit entries in the log.
    #[serde(default)]
    pub total: u64,
    /// Effective page size limit applied to this response.
    #[serde(default)]
    pub limit: u64,
    /// Zero-based starting offset applied to this response.
    #[serde(default)]
    pub offset: u64,
    /// Whether additional entries exist beyond `offset + entries.len()`.
    #[serde(default)]
    pub has_more: bool,
}

/// Entity type record (`patient`, `member`, or custom).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EntityType {
    /// Unique entity type ID.
    pub id: Uuid,
    /// Entity type name (for example `"patient"`, `"member"`).
    pub name: String,
    /// Description.
    pub description: String,
    /// Whether this is a built-in entity type.
    pub built_in: bool,
}

/// Outbound notification target transport format.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationChannelKind {
    /// Generic JSON HTTPS webhook with optional HMAC-SHA256 signing (`X-Unbak-Signature-256`).
    GenericWebhook,
    /// Native Slack Incoming Webhook formatted with Slack Block Kit payloads.
    SlackWebhook,
    /// Native metadata-only email alert delivered via the workspace SMTP relay.
    Email,
}

impl NotificationChannelKind {
    /// Canonical lowercase snake_case representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::GenericWebhook => "generic_webhook",
            Self::SlackWebhook => "slack_webhook",
            Self::Email => "email",
        }
    }
}

impl fmt::Display for NotificationChannelKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// TLS transport security mode for the workspace SMTP relay.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SmtpTlsMode {
    /// Upgrade plaintext connection via STARTTLS (typically port 587).
    #[default]
    #[serde(rename = "starttls")]
    StartTls,
    /// Implicit TLS / SMTPS from connection open (typically port 465).
    Tls,
}

impl SmtpTlsMode {
    /// Canonical lowercase representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::StartTls => "starttls",
            Self::Tls => "tls",
        }
    }
}

impl fmt::Display for SmtpTlsMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Workspace-level SMTP relay configuration returned by `GET /api/notifications/smtp`,
/// `PUT /api/notifications/smtp`, and `DELETE /api/notifications/smtp`.
///
/// Never contains raw SMTP passwords; credentials are stored envelope-encrypted in `unbak-keys`
/// under the `smtp_credential` purpose and referenced via `secret_id`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceSmtpSettings {
    /// Whether a workspace SMTP relay is currently configured.
    pub configured: bool,
    /// SMTP relay hostname (never an unverified SSRF-blocked target).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// SMTP relay TCP port (typically `587` for STARTTLS or `465` for implicit TLS).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// TLS transport security mode (`starttls` or `tls`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls_mode: Option<SmtpTlsMode>,
    /// Validated RFC 5322 sender email address used in the `From:` header.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_address: Option<String>,
    /// Optional SMTP AUTH username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Optional envelope-encrypted `smtp_credential` secret reference ID in `unbak-keys`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_id: Option<Uuid>,
    /// UTC timestamp when the workspace SMTP relay settings were last updated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<Timestamp>,
}

/// Request body for `PUT /api/notifications/smtp`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateWorkspaceSmtpSettingsRequest {
    /// SMTP relay hostname (validated against `ProbePolicy` before any outbound connection).
    pub host: String,
    /// SMTP relay TCP port (`1..=65535`, typically `587` or `465`).
    pub port: u16,
    /// TLS transport security mode (`starttls` or `tls`).
    #[serde(default)]
    pub tls_mode: SmtpTlsMode,
    /// Validated RFC 5322 sender email address used in the `From:` header.
    pub from_address: String,
    /// Optional SMTP AUTH username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Optional envelope-encrypted `smtp_credential` secret reference ID (`keys:manage` required to
    /// attach or change, or to redirect host/port while a secret is bound).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_id: Option<Uuid>,
}

/// Execution mode performed by `POST /api/notifications/smtp/test`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SmtpTestMode {
    /// Verified TCP connect, TLS/STARTTLS handshake, optional SMTP AUTH, and `NOOP` without
    /// sending an email message.
    ConnectionCheck,
    /// Sent a synthetic metadata-only test email to `test_recipient`.
    TestEmail,
}

/// Request body for `POST /api/notifications/smtp/test`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestWorkspaceSmtpSettingsRequest {
    /// Draft or saved SMTP relay hostname (validated against `ProbePolicy` before any socket opens).
    pub host: String,
    /// Draft or saved SMTP relay TCP port (`1..=65535`).
    pub port: u16,
    /// TLS transport security mode (`starttls` or `tls`).
    #[serde(default)]
    pub tls_mode: SmtpTlsMode,
    /// Validated RFC 5322 sender email address used in the `From:` header.
    pub from_address: String,
    /// Optional SMTP AUTH username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Optional envelope-encrypted `smtp_credential` secret reference ID (`keys:manage` required to
    /// attach/change or redirect host/port while a secret is bound).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_id: Option<Uuid>,
    /// Optional RFC 5322 recipient email address. When provided, sends a synthetic metadata-only
    /// test email; when omitted, performs a TLS/STARTTLS handshake and SMTP AUTH check only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_recipient: Option<String>,
}

/// Diagnostic response body for `POST /api/notifications/smtp/test`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestWorkspaceSmtpSettingsResponse {
    /// Outcome status (`delivered`, `failed`, or `blocked`).
    pub status: NotificationDeliveryStatus,
    /// Whether the probe ran a connection/AUTH check or sent a synthetic test email.
    pub mode: SmtpTestMode,
    /// TLS transport mode verified during the test.
    pub tls_mode: SmtpTlsMode,
    /// Whether SMTP AUTH credentials were presented during the test.
    pub authenticated: bool,
    /// Wall-clock duration of the SMTP probe in milliseconds.
    pub latency_ms: u64,
    /// SMTP reply code observed from the relay (for example `250` or `535`), if received.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smtp_status: Option<u16>,
    /// Human-readable sanitized diagnostic summary (never contains credentials or secrets).
    pub detail: String,
    /// Sanitized, bounded SMTP server response snippet, if received.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_snippet: Option<String>,
    /// UTC timestamp when the SMTP test completed.
    pub tested_at: Timestamp,
}

/// Custom HTTP header attached to outbound `generic_webhook` requests.
///
/// Exactly one of `value` (plain text) or `secret_id` (envelope-encrypted `webhook_signing` secret
/// reference) must be set. When `secret_id` is set, an optional `value_prefix` (for example
/// `"Bearer "`) is prepended to the unwrapped secret at dispatch time.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebhookCustomHeader {
    /// HTTP header name (RFC 7230 token; reserved headers such as `Host`, `Content-Length`,
    /// `Content-Type`, and `X-Unbak-*` are rejected).
    pub name: String,
    /// Optional plain-text header value (mutually exclusive with `secret_id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Optional envelope-encrypted `webhook_signing` secret UUID whose unwrapped value is sent in
    /// this header (mutually exclusive with `value`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_id: Option<Uuid>,
    /// Optional prefix prepended to the unwrapped secret value (for example `"Bearer "`). Only
    /// permitted when `secret_id` is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_prefix: Option<String>,
}

impl fmt::Debug for WebhookCustomHeader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebhookCustomHeader")
            .field("name", &self.name)
            .field("value", &self.value.as_ref().map(|_| "<redacted>"))
            .field("secret_id", &self.secret_id)
            .field("value_prefix", &self.value_prefix)
            .finish()
    }
}

/// Top-level JSON property template for `generic_webhook` custom message bodies.
///
/// `value_template` supports `{variable}` substitution over the 14 metadata-only event fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebhookPayloadProperty {
    /// Non-empty, unique top-level JSON object key.
    pub key: String,
    /// String template with optional `{variable}` placeholders.
    pub value_template: String,
}

/// Request body for `POST /api/notifications/channels/test` (pre-save draft channel test).
#[derive(Clone, Serialize, Deserialize)]
pub struct TestNotificationChannelDraftRequest {
    /// Optional channel display name (defaults to `"Draft alert channel"` when blank).
    #[serde(default)]
    pub name: String,
    /// Target format (`generic_webhook`, `slack_webhook`, or `email`).
    pub kind: NotificationChannelKind,
    /// Target HTTPS endpoint URL (required for webhook channels; omit or leave empty for `email`).
    #[serde(default)]
    pub url: String,
    /// Validated RFC 5322 recipient email addresses (required 1..=20 for `email`; omit for webhooks).
    #[serde(default)]
    pub recipients: Vec<String>,
    /// Optional subscribed event kinds (first event is used for the synthetic test; defaults to
    /// `run_failed` when omitted).
    #[serde(default)]
    pub events: Vec<crate::events::RealtimeEventKind>,
    /// Optional envelope-encrypted `webhook_signing` secret ID for `generic_webhook` channels
    /// (`keys:manage` required to attach/change or redirect URL while signed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_id: Option<Uuid>,
    /// Optional existing channel UUID when testing in-place edits so RBAC secret-binding checks
    /// compare against the saved channel's `(url, secret_id, custom_headers)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<Uuid>,
    /// Optional custom HTTP headers for `generic_webhook` channels (0..=16).
    #[serde(default)]
    pub custom_headers: Vec<WebhookCustomHeader>,
    /// Optional custom top-level JSON body properties for `generic_webhook` channels (0..=32).
    #[serde(default)]
    pub payload_properties: Vec<WebhookPayloadProperty>,
}

impl fmt::Debug for TestNotificationChannelDraftRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TestNotificationChannelDraftRequest")
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("url", &redact_webhook_url_for_debug(&self.url))
            .field("recipients", &self.recipients)
            .field("events", &self.events)
            .field("secret_id", &self.secret_id)
            .field("channel_id", &self.channel_id)
            .field("custom_headers", &self.custom_headers)
            .field("payload_properties", &self.payload_properties)
            .finish()
    }
}

/// Diagnostic response body for `POST /api/notifications/channels/test`.
///
/// Draft tests never persist the channel or write to `notification_deliveries`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestNotificationChannelDraftResponse {
    /// Delivery outcome (`delivered`, `failed`, or `blocked`).
    pub status: NotificationDeliveryStatus,
    /// Target transport format tested.
    pub channel_kind: NotificationChannelKind,
    /// Synthetic domain event kind used for the test payload.
    pub event_kind: crate::events::RealtimeEventKind,
    /// Last HTTP or SMTP status code observed from the remote endpoint, if received.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    /// Wall-clock duration of the single delivery attempt in milliseconds.
    pub latency_ms: u64,
    /// Sanitized error or policy message when `status != delivered`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    /// Redacted, metadata-only JSON preview of the outbound request payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_payload_preview: Option<String>,
    /// Sanitized, bounded snippet of the remote receiver's response body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_body_snippet: Option<String>,
    /// UTC timestamp when the draft test completed.
    pub tested_at: Timestamp,
}

fn default_notification_enabled() -> bool {
    true
}

fn redact_webhook_url_for_debug(raw: &str) -> String {
    if raw.trim().is_empty() {
        return String::new();
    }
    match reqwest::Url::parse(raw.trim()) {
        Ok(parsed) => match parsed.host_str() {
            Some(host) => match parsed.port() {
                Some(port) => format!("{}://{host}:{port}/<redacted>", parsed.scheme()),
                None => format!("{}://{host}/<redacted>", parsed.scheme()),
            },
            None => "<redacted-url>".to_owned(),
        },
        Err(_) => "<redacted-url>".to_owned(),
    }
}

/// Persisted outbound notification channel configuration.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationChannel {
    /// Unique channel UUID.
    pub id: Uuid,
    /// Owning workspace identifier.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Operator-chosen display name (for example `"Prod Ops Slack"`).
    pub name: String,
    /// Outbound payload/transport format (`generic_webhook`, `slack_webhook`, or `email`).
    pub kind: NotificationChannelKind,
    /// Target HTTPS webhook URL for webhook channels (empty string for `email` channels; never
    /// contains embedded credentials).
    #[serde(default)]
    pub url: String,
    /// Validated RFC 5322 recipient email addresses for `email` channels (1..=20; empty for
    /// webhook channels).
    #[serde(default)]
    pub recipients: Vec<String>,
    /// Subscribed real-time event kinds that trigger outbound delivery on this channel.
    pub events: Vec<crate::events::RealtimeEventKind>,
    /// Optional pipeline ID scope filter (empty means all pipelines).
    #[serde(default)]
    pub pipeline_ids: Vec<Uuid>,
    /// Optional policy environment scope filter (empty means all environments).
    #[serde(default)]
    pub environments: Vec<PolicyEnvironment>,
    /// Whether outbound delivery is currently enabled for this channel.
    pub enabled: bool,
    /// Safe metadata-only reason explaining why the channel was automatically paused (for example
    /// `"scoped_pipeline_deleted"` when its last scoped pipeline was deleted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_paused_reason: Option<String>,
    /// Optional envelope-encrypted secret reference used for HMAC-SHA256 signing of generic webhooks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_id: Option<Uuid>,
    /// Optional custom HTTP headers for `generic_webhook` channels (0..=16).
    #[serde(default)]
    pub custom_headers: Vec<WebhookCustomHeader>,
    /// Optional custom top-level JSON payload properties for `generic_webhook` channels (0..=32).
    #[serde(default)]
    pub payload_properties: Vec<WebhookPayloadProperty>,
    /// UTC creation timestamp.
    pub created_at: Timestamp,
    /// UTC last-modification timestamp.
    pub updated_at: Timestamp,
}

impl fmt::Debug for NotificationChannel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NotificationChannel")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("url", &redact_webhook_url_for_debug(&self.url))
            .field("recipients", &self.recipients)
            .field("events", &self.events)
            .field("pipeline_ids", &self.pipeline_ids)
            .field("environments", &self.environments)
            .field("enabled", &self.enabled)
            .field("auto_paused_reason", &self.auto_paused_reason)
            .field("secret_id", &self.secret_id)
            .field("custom_headers", &self.custom_headers)
            .field("payload_properties", &self.payload_properties)
            .field("created_at", &self.created_at)
            .field("updated_at", &self.updated_at)
            .finish()
    }
}

/// Request body for `POST /api/notifications/channels`.
#[derive(Clone, Serialize, Deserialize)]
pub struct CreateNotificationChannelRequest {
    /// Operator-chosen display name.
    pub name: String,
    /// Target format (`generic_webhook`, `slack_webhook`, or `email`).
    pub kind: NotificationChannelKind,
    /// Target HTTPS endpoint URL (required for webhook channels; omit or leave empty for `email`).
    #[serde(default)]
    pub url: String,
    /// Validated RFC 5322 recipient email addresses (required 1..=20 for `email`; omit for webhooks).
    #[serde(default)]
    pub recipients: Vec<String>,
    /// Subscribed real-time event kinds (must be non-empty).
    pub events: Vec<crate::events::RealtimeEventKind>,
    /// Optional pipeline ID scope filter (empty means all pipelines).
    #[serde(default)]
    pub pipeline_ids: Vec<Uuid>,
    /// Optional policy environment scope filter (empty means all environments).
    #[serde(default)]
    pub environments: Vec<PolicyEnvironment>,
    /// Whether the channel starts enabled (defaults to `true`).
    #[serde(default = "default_notification_enabled")]
    pub enabled: bool,
    /// Optional envelope-encrypted signing secret ID (`keys:read` / `unbak-keys`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_id: Option<Uuid>,
    /// Optional custom HTTP headers for `generic_webhook` channels (0..=16).
    #[serde(default)]
    pub custom_headers: Vec<WebhookCustomHeader>,
    /// Optional custom top-level JSON payload properties for `generic_webhook` channels (0..=32).
    #[serde(default)]
    pub payload_properties: Vec<WebhookPayloadProperty>,
}

impl fmt::Debug for CreateNotificationChannelRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateNotificationChannelRequest")
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("url", &redact_webhook_url_for_debug(&self.url))
            .field("recipients", &self.recipients)
            .field("events", &self.events)
            .field("pipeline_ids", &self.pipeline_ids)
            .field("environments", &self.environments)
            .field("enabled", &self.enabled)
            .field("secret_id", &self.secret_id)
            .field("custom_headers", &self.custom_headers)
            .field("payload_properties", &self.payload_properties)
            .finish()
    }
}

/// Request body for `PATCH /api/notifications/channels/{id}`.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct UpdateNotificationChannelRequest {
    /// Optional updated display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional updated target kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<NotificationChannelKind>,
    /// Optional updated target HTTPS URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Optional replacement list of validated RFC 5322 recipient email addresses (for `email` channels).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipients: Option<Vec<String>>,
    /// Optional replacement list of subscribed event kinds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<crate::events::RealtimeEventKind>>,
    /// Optional replacement list of scoped pipeline IDs (empty clears to workspace-wide).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pipeline_ids: Option<Vec<Uuid>>,
    /// Optional replacement list of scoped policy environments (empty clears to workspace-wide).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environments: Option<Vec<PolicyEnvironment>>,
    /// Optional updated enabled toggle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// Optional updated signing secret reference (`null` clears; omitted leaves unchanged).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub secret_id: Option<Option<Uuid>>,
    /// Optional replacement list of custom HTTP headers for `generic_webhook` channels (empty clears).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_headers: Option<Vec<WebhookCustomHeader>>,
    /// Optional replacement list of custom top-level JSON payload properties (empty reverts to default payload).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_properties: Option<Vec<WebhookPayloadProperty>>,
}

impl fmt::Debug for UpdateNotificationChannelRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let redacted_url = self.url.as_deref().map(redact_webhook_url_for_debug);
        f.debug_struct("UpdateNotificationChannelRequest")
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("url", &redacted_url)
            .field("recipients", &self.recipients)
            .field("events", &self.events)
            .field("pipeline_ids", &self.pipeline_ids)
            .field("environments", &self.environments)
            .field("enabled", &self.enabled)
            .field("secret_id", &self.secret_id)
            .field("custom_headers", &self.custom_headers)
            .field("payload_properties", &self.payload_properties)
            .finish()
    }
}

/// Response body for `DELETE /api/notifications/channels/{id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteNotificationChannelResponse {
    /// Deleted channel UUID.
    pub id: Uuid,
    /// Always `true` when deletion succeeded.
    pub deleted: bool,
}

/// Outcome status of an outbound notification delivery attempt sequence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationDeliveryStatus {
    /// Remote endpoint returned a 2xx HTTP status code.
    Delivered,
    /// Delivery failed after exhausting retries or receiving a non-2xx error response.
    Failed,
    /// Delivery was rejected prior to opening a socket (or on redirect) by SSRF/security policy.
    Blocked,
}

/// Recent outbound notification delivery record returned by `GET /api/notifications/deliveries`,
/// `POST /api/notifications/channels/{id}/test`, and `POST /api/notifications/deliveries/{id}/retry`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationDelivery {
    /// Unique delivery UUID (also sent in `X-Unbak-Delivery`).
    pub id: Uuid,
    /// Owning workspace identifier captured from the target channel at delivery time.
    #[serde(default = "default_workspace_id")]
    pub workspace_id: Uuid,
    /// Target notification channel UUID.
    pub channel_id: Uuid,
    /// Channel display name captured at delivery time.
    pub channel_name: String,
    /// Channel transport format captured at delivery time.
    pub channel_kind: NotificationChannelKind,
    /// Source [`crate::events::RealtimeEvent`] UUID (or synthetic test event UUID).
    pub event_id: Uuid,
    /// Domain event kind that triggered this delivery.
    pub event_kind: crate::events::RealtimeEventKind,
    /// Whether this delivery was triggered manually via `POST /api/notifications/channels/{id}/test`.
    pub is_test: bool,
    /// Final delivery outcome (`delivered`, `failed`, or `blocked`).
    pub status: NotificationDeliveryStatus,
    /// Last HTTP status code observed from the remote endpoint, if a response was received.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    /// Total number of attempts performed (`1..=4`, or `1` when blocked before connect).
    pub attempts: u32,
    /// Sanitized error or policy message when `status != delivered` (never contains secrets/PHI).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    /// Redacted, metadata-only JSON preview of the outbound request payload (bounded to 4 KiB UTF-8;
    /// never contains raw PHI, secrets, or HMAC signatures).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_payload_preview: Option<String>,
    /// Sanitized, size-bounded snippet of the remote receiver's HTTP response body (bounded to
    /// 1 KiB UTF-8; never contains raw credentials or control characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_body_snippet: Option<String>,
    /// Original delivery UUID when this record was created via manual replay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replayed_from_delivery_id: Option<Uuid>,
    /// Internal metadata-only event context persisted in the store so manual retries can rebuild
    /// the outbound payload without re-running the underlying pipeline.
    #[serde(skip_serializing, default)]
    pub replay_event: Option<crate::events::RealtimeEvent>,
    /// UTC timestamp when the final delivery attempt completed.
    pub attempted_at: Timestamp,
}

/// Per-pipeline usage rollup aggregated on demand from run counters.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PipelineUsageRollup {
    /// Active pipeline UUID (`None` when the pipeline was deleted after runs completed).
    pub pipeline_id: Option<Uuid>,
    /// Pipeline display name (snapshotted at run start so deleted pipelines remain attributed).
    pub pipeline_name: String,
    /// Whether the underlying pipeline has been deleted.
    pub deleted: bool,
    /// Source connection UUID associated with the pipeline's runs, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<Uuid>,
    /// Target sink UUID associated with the pipeline's runs, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sink_id: Option<Uuid>,
    /// Planned read mode of the most recent matching run.
    pub read_mode: PlannedReadMode,
    /// Number of matching runs included in this rollup.
    pub run_count: u64,
    /// Total rows read across matching runs.
    pub rows_in: u64,
    /// Total rows written across matching runs.
    pub rows_out: u64,
    /// Total bytes written across matching runs.
    pub bytes_written: u64,
    /// UTC timestamp of the most recent matching run.
    pub last_run_at: Option<Timestamp>,
}

/// Per-table usage rollup aggregated on demand from partition write manifests.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TableUsageRollup {
    /// Source table schema name.
    pub table_schema: String,
    /// Source table name.
    pub table_name: String,
    /// Planned read mode for matching runs.
    pub read_mode: PlannedReadMode,
    /// Number of distinct matching runs that processed this table.
    pub run_count: u64,
    /// Total rows read for this table across matching runs.
    pub rows_in: u64,
    /// Total rows written for this table across matching runs.
    pub rows_out: u64,
    /// Total bytes written for this table across matching runs.
    pub bytes_written: u64,
    /// UTC timestamp of the most recent matching run that processed this table.
    pub last_run_at: Option<Timestamp>,
}

/// Workspace usage summary returned by `GET /api/usage/summary`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UsageSummaryResponse {
    /// Inclusive UTC start timestamp of the aggregated window.
    pub from: Timestamp,
    /// Inclusive UTC end timestamp of the aggregated window.
    pub to: Timestamp,
    /// Whether non-committed runs were included in the aggregation.
    pub include_non_committed: bool,
    /// Total number of matching runs in the window.
    pub total_runs: u64,
    /// Total rows read across all matching runs.
    pub rows_in: u64,
    /// Total rows written across all matching runs.
    pub rows_out: u64,
    /// Total bytes written across all matching runs.
    pub bytes_written: u64,
    /// Per-pipeline usage rollups sorted by bytes written descending.
    pub pipelines: Vec<PipelineUsageRollup>,
    /// Per-table usage rollups sorted by bytes written descending.
    pub tables: Vec<TableUsageRollup>,
}

/// Single flat row emitted by `GET /api/usage/export`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UsageExportRow {
    /// Run UUID.
    pub run_id: Uuid,
    /// Snapshotted pipeline name.
    pub pipeline_name: String,
    /// Planned read mode for this run.
    pub read_mode: PlannedReadMode,
    /// Source table schema name (empty for runs without partition manifests).
    pub table_schema: String,
    /// Source table name (empty for runs without partition manifests).
    pub table_name: String,
    /// Run execution status.
    pub status: RunStatus,
    /// Run start timestamp in UTC.
    pub started_at: Timestamp,
    /// Run completion timestamp in UTC, if finished.
    pub finished_at: Option<Timestamp>,
    /// Total rows read for this run/table entry.
    pub rows_in: u64,
    /// Total rows written for this run/table entry.
    pub rows_out: u64,
    /// Total bytes written for this run/table entry.
    pub bytes_written: u64,
}

/// Bounded usage export result returned by [`crate::store::MetadataStore::list_usage_export`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageExportResult {
    /// Export rows capped at the requested row limit.
    pub rows: Vec<UsageExportRow>,
    /// Total number of matching export rows before capping.
    pub total_matching: usize,
    /// Whether `rows` was truncated by the row cap.
    pub truncated: bool,
    /// Effective normalized inclusive start timestamp.
    pub from: Timestamp,
    /// Effective normalized inclusive end timestamp.
    pub to: Timestamp,
}

/// Functional category for grouping runtime environment settings in the API and System UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeEnvironmentSettingCategory {
    /// Network endpoints, timeouts, and worker/control-plane probe settings.
    Network,
    /// Security boundaries, CORS allow-list, and local backup path guardrails.
    Security,
    /// Audit and usage export payload limits.
    Audit,
}

/// Effective value provenance for a runtime environment setting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeEnvironmentSettingSource {
    /// Built-in compiled default value.
    Default,
    /// Explicitly configured at server startup via CLI flag or environment variable.
    Startup,
    /// Overridden live via `PUT /api/system/settings/{key}`.
    Override,
}

/// Whether a setting can be updated live without restarting `unbak-server`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeEnvironmentSettingReloadMode {
    /// Takes effect immediately on subsequent requests without restart.
    Live,
    /// Bound at startup (listener or middleware layer); requires a server restart to change.
    RestartOnly,
}

/// Primitive JSON value type for a runtime environment setting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeEnvironmentSettingValueType {
    /// UTF-8 string (or `null` when optional and unset).
    String,
    /// Strict JSON boolean.
    Boolean,
    /// Positive integer (bytes or seconds).
    Integer,
    /// Array of UTF-8 strings (e.g. `cors_origins`).
    StringList,
}

/// Default interactive session inactivity timeout in seconds (`0` disables idle logoff).
pub const DEFAULT_SESSION_INACTIVITY_TIMEOUT_SECS: u64 = 0;

/// Maximum allowed interactive session inactivity timeout in seconds (24 hours).
pub const MAX_SESSION_INACTIVITY_TIMEOUT_SECS: u64 = 86_400;

/// Default maximum interactive session lifetime in hours.
pub const DEFAULT_SESSION_MAX_LENGTH_HOURS: u64 = 12;

/// Maximum allowed interactive session lifetime in hours (7 days).
pub const MAX_SESSION_MAX_LENGTH_HOURS: u64 = 168;

/// Shared live-reloadable operational settings snapshot held behind an `RwLock` on `AppState`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeEnvironmentSettings {
    /// Canonical public console origin used for transactional email links (invitations, password resets).
    pub public_url: Option<String>,
    /// Allow control-plane pre-flight checks and outbound webhooks to target private networks.
    pub probe_allow_private_networks: bool,
    /// DEV-ONLY: allow control-plane pre-flight checks and outbound webhooks to target loopback addresses.
    pub probe_allow_loopback: bool,
    /// Maximum serialized payload size (bytes) returned by `GET /api/audit/export`.
    pub audit_export_max_bytes: usize,
    /// Maximum serialized payload size (bytes) returned by `GET /api/usage/export`.
    pub usage_export_max_bytes: usize,
    /// Bounded long-poll duration waiting for a worker to finish a dispatched probe job.
    pub probe_long_poll_timeout: std::time::Duration,
    /// Idle timeout in seconds before interactive user sessions expire automatically (`0` disables idle logoff).
    pub session_inactivity_timeout_secs: u64,
    /// Maximum absolute lifetime in hours for newly minted interactive user sessions.
    pub session_max_length_hours: u64,
}

/// Immutable startup configuration baseline captured when `unbak-server` starts.
///
/// Used to compute `Default` vs `Startup` provenance, restore startup values on override reset,
/// and expose restart-only parameters transparently in `GET /api/system/settings`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeEnvironmentStartupConfig {
    /// Startup `public_url` value (from `--public-url` or `UNBAK_PUBLIC_URL`), if configured.
    pub public_url: Option<String>,
    /// Startup value for `probe_allow_private_networks`.
    pub probe_allow_private_networks: bool,
    /// Whether `probe_allow_private_networks` was explicitly configured at startup.
    pub probe_allow_private_networks_from_startup: bool,
    /// Startup value for `probe_allow_loopback`.
    pub probe_allow_loopback: bool,
    /// Whether `probe_allow_loopback` was explicitly configured at startup.
    pub probe_allow_loopback_from_startup: bool,
    /// Startup value for `audit_export_max_bytes`.
    pub audit_export_max_bytes: usize,
    /// Whether `audit_export_max_bytes` was explicitly configured at startup.
    pub audit_export_max_bytes_from_startup: bool,
    /// Startup value for `usage_export_max_bytes`.
    pub usage_export_max_bytes: usize,
    /// Whether `usage_export_max_bytes` was explicitly configured at startup.
    pub usage_export_max_bytes_from_startup: bool,
    /// Startup value for `probe_long_poll_timeout`.
    pub probe_long_poll_timeout: std::time::Duration,
    /// Whether `probe_long_poll_timeout` was explicitly configured at startup.
    pub probe_long_poll_timeout_from_startup: bool,
    /// Startup value for `session_inactivity_timeout_secs`.
    pub session_inactivity_timeout_secs: u64,
    /// Whether `session_inactivity_timeout_secs` was explicitly configured at startup.
    pub session_inactivity_timeout_secs_from_startup: bool,
    /// Startup value for `session_max_length_hours`.
    pub session_max_length_hours: u64,
    /// Whether `session_max_length_hours` was explicitly configured at startup.
    pub session_max_length_hours_from_startup: bool,
    /// Read-only startup socket address (`--bind`).
    pub bind: String,
    /// Whether `--bind` was explicitly configured (always shown as startup in the catalog).
    pub bind_from_startup: bool,
    /// Read-only startup CORS origin allow-list (`--cors-origin`).
    pub cors_origins: Vec<String>,
    /// Read-only startup local backup directory guardrail (`--allowed-backup-dir`).
    pub allowed_backup_dir: Option<String>,
    /// Read-only startup HTTP request timeout in seconds.
    pub request_timeout_secs: u64,
    /// Read-only startup login/PQC request timeout in seconds.
    pub login_request_timeout_secs: u64,
}

/// Persisted live override record stored in `MetadataStore`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeEnvironmentSettingOverride {
    /// Canonical setting key (for example `"public_url"`).
    pub key: String,
    /// Validated override value.
    pub value: serde_json::Value,
    /// Timestamp when this override was last written.
    pub updated_at: Timestamp,
    /// Actor user ID that last updated this override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<Uuid>,
}

/// Single effective runtime environment setting returned by `/api/system/settings`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeEnvironmentSettingEntry {
    /// Canonical setting key.
    pub key: String,
    /// Functional grouping category.
    pub category: RuntimeEnvironmentSettingCategory,
    /// Human-readable operational description.
    pub description: String,
    /// Value primitive type.
    pub value_type: RuntimeEnvironmentSettingValueType,
    /// Current effective value active in the server.
    pub effective_value: serde_json::Value,
    /// Built-in default value when neither startup nor override is set.
    pub default_value: serde_json::Value,
    /// Startup baseline value (either built-in default or CLI/env value).
    pub startup_value: serde_json::Value,
    /// Provenance of `effective_value` (`default`, `startup`, or `override`).
    pub source: RuntimeEnvironmentSettingSource,
    /// Whether this setting can be changed live or requires a restart.
    pub reload_mode: RuntimeEnvironmentSettingReloadMode,
    /// Whether this setting is flagged as development-only (requires confirmation before enabling).
    pub dev_only: bool,
    /// Optional unit hint for numeric values (`"bytes"` or `"seconds"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    /// Timestamp when an active live override was last updated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<Timestamp>,
    /// User ID that applied the active live override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<Uuid>,
}

/// Response body returned by `GET /api/system/settings`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuntimeEnvironmentSettingsResponse {
    /// Ordered catalog of live-reloadable and restart-only runtime environment settings.
    pub settings: Vec<RuntimeEnvironmentSettingEntry>,
}

/// Request body accepted by `PUT /api/system/settings/{key}`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateRuntimeEnvironmentSettingRequest {
    /// New value for the target live-reloadable setting.
    pub value: serde_json::Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_display_classification_labels_redacted_debug_and_serde_defaults() {
        for (role, expected) in [
            (Role::Viewer, "viewer"),
            (Role::DataSteward, "data_steward"),
            (Role::Approver, "approver"),
            (Role::Operator, "operator"),
            (Role::Admin, "admin"),
        ] {
            assert_eq!(role.to_string(), expected);
            assert!(!role.display_name().is_empty());
            assert!(!role.description().is_empty());
            assert!(!role.default_permissions().is_empty());
        }

        // All 21 permissions serialize with colon namespace and expose rich metadata.
        assert_eq!(Permission::ALL.len(), 21);
        for perm in Permission::ALL {
            let info = perm.info();
            assert_eq!(info.permission, perm);
            assert_eq!(perm.to_string(), perm.as_str());
            assert!(perm.as_str().contains(':'));
            assert!(!info.category.is_empty());
            assert!(!info.label.is_empty());
            assert!(!info.description.is_empty());
        }
        assert!(Permission::UsersManage.is_high_risk());
        assert!(Permission::RolesManage.is_high_risk());
        assert!(Permission::SamplesUnmask.is_high_risk());
        assert!(Permission::RunsDiagnosticLogs.is_high_risk());
        assert!(Permission::WorkerExecute.is_high_risk());
        assert!(Permission::WorkerExecute.is_platform_only());
        assert!(!Permission::RunsExecute.is_platform_only());
        assert!(Permission::UsersManage.is_global_only());
        assert!(Permission::RolesManage.is_global_only());
        assert!(Permission::SystemSettingsManage.is_global_only());
        assert!(Permission::WorkerExecute.is_global_only());
        assert!(!Permission::KeysManage.is_global_only());
        assert!(!Permission::NotificationsManage.is_global_only());
        assert!(!Permission::RunsExecute.is_global_only());
        assert!(!Permission::UsersManage.requires_platform_admin());
        assert!(!Permission::RolesManage.requires_platform_admin());
        assert!(Permission::SystemSettingsManage.requires_platform_admin());
        assert!(Permission::WorkerExecute.requires_platform_admin());
        assert!(!Permission::KeysManage.requires_platform_admin());
        assert!(!Permission::NotificationsManage.requires_platform_admin());
        assert!(!Permission::RunsExecute.requires_platform_admin());
        assert!(Permission::SystemSettingsManage.is_high_risk());
        assert!(!Permission::CatalogRead.is_high_risk());
        assert!(
            !Role::Operator
                .default_permissions()
                .contains(&Permission::WorkerExecute)
        );
        assert!(
            !Role::Admin
                .default_permissions()
                .contains(&Permission::WorkerExecute)
        );

        for (label, expected) in [
            (ClassificationLabel::PhiDirect, "phi.direct"),
            (ClassificationLabel::PhiQuasi, "phi.quasi"),
            (ClassificationLabel::Pii, "pii"),
            (ClassificationLabel::Secret, "secret"),
            (ClassificationLabel::Confidential, "confidential"),
            (ClassificationLabel::Public, "public"),
            (
                ClassificationLabel::FreeTextPossiblePhi,
                "free_text_possible_phi",
            ),
        ] {
            assert_eq!(label.as_str(), expected);
        }

        let login_req = LoginRequest {
            username: "op".to_owned(),
            password: Some("CANARY_PASSWORD_123".to_owned()),
            pqc_encrypted_password: None,
        };
        let req_dbg = format!("{login_req:?}");
        assert!(req_dbg.contains("<redacted>"));
        assert!(!req_dbg.contains("CANARY_PASSWORD_123"));

        let create_user_req = CreateUserRequest {
            username: "new_u".to_owned(),
            display_name: "New User".to_owned(),
            email: None,
            password: Some("CANARY_CREATE_PW_456".to_owned()),
            pqc_encrypted_password: None,
            roles: vec!["viewer".to_owned()],
            permission_overrides: vec![],
        };
        let cu_dbg = format!("{create_user_req:?}");
        assert!(cu_dbg.contains("<redacted>"));
        assert!(!cu_dbg.contains("CANARY_CREATE_PW_456"));

        let reset_req = ResetPasswordRequest {
            password: Some("CANARY_RESET_PW_789".to_owned()),
            pqc_encrypted_password: None,
        };
        let rr_dbg = format!("{reset_req:?}");
        assert!(rr_dbg.contains("<redacted>"));
        assert!(!rr_dbg.contains("CANARY_RESET_PW_789"));

        let now = Timestamp::now();
        let login_resp = LoginResponse {
            access_token: "unbak_pqt_CANARY_999".to_owned(),
            token_type: "Bearer".to_owned(),
            expires_at: now,
            pqc_transport: "ML-KEM-768+AES-256-GCM".to_owned(),
            token_signature_algorithm: "ML-DSA-65".to_owned(),
            user: UserProfile {
                active_workspace_id: None,
                is_platform_admin: false,
                id: Uuid::new_v4(),
                username: "op".to_owned(),
                display_name: "Op".to_owned(),
                email: None,
                roles: vec!["operator".to_owned()],
                groups: vec![],
                permissions: Role::Operator.default_permissions().to_vec(),
                permission_overrides: vec![],
                active: true,
                active_sessions: 1,
                auth_source: AuthSource::Local,
                sso_issuer: None,
                provisioning_source: ProvisioningSource::Local,
                scim_external_id: None,
                created_at: now,
            },
        };
        let resp_dbg = format!("{login_resp:?}");
        assert!(resp_dbg.contains("<redacted>"));
        assert!(!resp_dbg.contains("unbak_pqt_CANARY_999"));

        let secret_req = CreateSecretRequest {
            storage_backend: crate::models::SecretStorageBackend::InternalEnvelope,
            external_ref: None,
            name: "k1".to_owned(),
            purpose: "tokenization".to_owned(),
            kek_id: Some("kek-1".to_owned()),
            ciphertext_hex: Some("deadbeef".to_owned()),
            wrapped_dek_hex: Some("cafebabe".to_owned()),
            pqc_encrypted_secret: None,
        };
        let sec_dbg = format!("{secret_req:?}");
        assert!(sec_dbg.contains("<redacted>"));
        assert!(!sec_dbg.contains("deadbeef"));
        assert!(!sec_dbg.contains("cafebabe"));

        let unmask = UnmaskSampleResponse {
            sample_id: Uuid::new_v4(),
            audit_entry_id: Uuid::new_v4(),
            unmasked_samples: vec!["900-00-0001".to_owned()],
            accessed_at: now,
        };
        let unmask_dbg = format!("{unmask:?}");
        assert!(unmask_dbg.contains("<redacted>"));
        assert!(!unmask_dbg.contains("900-00-0001"));

        assert!(
            serde_json::from_str::<CommitRunRequest>(r#"{"commit_id":"c1"}"#).is_err(),
            "leak_scan_passed must be required (fail-closed)"
        );
        let commit_req_ok: CommitRunRequest =
            serde_json::from_str(r#"{"commit_id":"c1","leak_scan_passed":true}"#)
                .expect("commit req with leak_scan_passed=true");
        assert!(commit_req_ok.leak_scan_passed);
        let commit_req_fail: CommitRunRequest =
            serde_json::from_str(r#"{"commit_id":"c1","leak_scan_passed":false}"#)
                .expect("commit req with leak_scan_passed=false");
        assert!(!commit_req_fail.leak_scan_passed);

        let rot_req: RotatePqcKeysRequest =
            serde_json::from_str(r#"{"reason":"quarterly"}"#).expect("rotate pqc req");
        assert!(rot_req.rotate_kem);
        assert!(rot_req.rotate_signing);
    }

    #[test]
    fn run_and_partition_timeline_fields_are_backwards_compatible() {
        let now = Timestamp::now();
        let run_id = Uuid::new_v4();
        let part_id = Uuid::new_v4();
        let pvid = Uuid::new_v4();
        let actor_id = Uuid::new_v4();

        // Historical JSON lacking commit timestamps, wave_order, wave_index, and attempt_history.
        let legacy_json = serde_json::json!({
            "id": run_id,
            "pipeline_id": null,
            "snapshot_id": null,
            "policy_version_id": pvid,
            "status": "committed",
            "read_mode": "selective",
            "stage_id": "stage_legacy",
            "commit_id": "commit_legacy",
            "key_versions": {},
            "rows_in": 100,
            "rows_out": 100,
            "bytes_written": 2048,
            "triggered_by": actor_id,
            "started_at": now,
            "finished_at": now,
            "partitions": [{
                "id": part_id,
                "run_id": run_id,
                "partition_id": "p0",
                "table_schema": "dbo",
                "table_name": "patients",
                "spec": {},
                "status": "completed",
                "lease_owner": null,
                "lease_expires_at": null,
                "attempts": 1,
                "max_attempts": 3,
                "checkpoint": null,
                "write_manifest": null,
                "error_kind": null,
                "error_detail": null
            }]
        });

        let parsed: Run =
            serde_json::from_value(legacy_json).expect("legacy Run JSON must deserialize cleanly");
        assert!(parsed.commit_started_at.is_none());
        assert!(parsed.commit_finished_at.is_none());
        assert!(parsed.post_job_started_at.is_none());
        assert!(parsed.wave_order.is_empty());
        assert_eq!(parsed.partitions.len(), 1);
        assert!(parsed.partitions[0].wave_index.is_none());
        assert!(parsed.partitions[0].attempt_history.is_empty());

        // Serializing populated timeline fields round-trips accurately.
        let mut instrumented = parsed;
        instrumented.commit_started_at = Some(now);
        instrumented.commit_finished_at = Some(now);
        instrumented.post_job_started_at = Some(now);
        instrumented.wave_order = vec![
            vec!["dbo.patients".to_owned()],
            vec!["dbo.encounters".to_owned()],
        ];
        instrumented.partitions[0].wave_index = Some(0);
        instrumented.partitions[0].attempt_history = vec![PartitionAttemptInterval {
            attempt: 1,
            worker_id: "worker-1".to_owned(),
            started_at: now,
            finished_at: Some(now),
            outcome: PartitionAttemptOutcome::Completed,
            error_kind: None,
        }];

        let serialized = serde_json::to_value(&instrumented).expect("serialize instrumented Run");
        assert_eq!(serialized["wave_order"][0][0], "dbo.patients");
        assert_eq!(serialized["wave_order"][1][0], "dbo.encounters");
        assert_eq!(serialized["partitions"][0]["wave_index"], 0);
        assert_eq!(
            serialized["partitions"][0]["attempt_history"][0]["outcome"],
            "completed"
        );
        let round_trip: Run = serde_json::from_value(serialized).expect("round-trip Run");
        assert_eq!(round_trip, instrumented);
    }

    #[test]
    fn column_action_all_is_exhaustive_and_unique() {
        // Exhaustive match without `_` so adding a new `ColumnAction` variant fails to compile
        // until it is registered here and in `ColumnAction::ALL`.
        const fn canonical_index(action: ColumnAction) -> usize {
            match action {
                ColumnAction::Keep => 0,
                ColumnAction::Drop => 1,
                ColumnAction::Null => 2,
                ColumnAction::Redact => 3,
                ColumnAction::Tokenize => 4,
                ColumnAction::IntegerKey => 5,
                ColumnAction::Fake => 6,
                ColumnAction::DateShift => 7,
                ColumnAction::Generalize => 8,
                ColumnAction::Cast => 9,
                ColumnAction::JsonMask => 10,
                ColumnAction::XmlMask => 11,
                ColumnAction::HtmlMask => 12,
                ColumnAction::CsvMask => 13,
                ColumnAction::CharacterScramble => 14,
                ColumnAction::CharacterSubstitution => 15,
                ColumnAction::RegexMask => 16,
                ColumnAction::FindAndReplace => 17,
                ColumnAction::Noise => 18,
                ColumnAction::Constant => 19,
                ColumnAction::Categorical => 20,
                ColumnAction::CustomCategorical => 21,
                ColumnAction::SequentialInteger => 22,
                ColumnAction::RandomNumber => 23,
                ColumnAction::RandomBoolean => 24,
                ColumnAction::RandomTimestamp => 25,
                ColumnAction::Template => 26,
                ColumnAction::Algebraic => 27,
                ColumnAction::CrossTableSum => 28,
                ColumnAction::Continuous => 29,
                ColumnAction::EventTimestamps => 30,
                ColumnAction::Geo => 31,
                ColumnAction::ArrayMap => 32,
            }
        }

        let mut seen = [false; ColumnAction::ALL.len()];
        for (pos, &action) in ColumnAction::ALL.iter().enumerate() {
            let idx = canonical_index(action);
            assert_eq!(
                pos, idx,
                "ColumnAction::ALL position mismatch for {:?}",
                action
            );
            assert!(
                !seen[idx],
                "duplicate variant {:?} in ColumnAction::ALL",
                action
            );
            seen[idx] = true;
        }
        assert!(
            seen.into_iter().all(|present| present),
            "every ColumnAction variant must appear in ColumnAction::ALL"
        );
    }

    #[test]
    fn user_profile_auth_source_serialization_and_backward_compat_default() {
        let now = Timestamp::now();
        let id = Uuid::new_v4();

        let local_profile = UserProfile {
            active_workspace_id: None,
            is_platform_admin: false,
            id,
            username: "local.user".to_owned(),
            display_name: "Local User".to_owned(),
            email: Some("local@example.com".to_owned()),
            roles: vec!["viewer".to_owned()],
            groups: vec![],
            permissions: vec![Permission::CatalogRead],
            permission_overrides: vec![],
            active: true,
            active_sessions: 1,
            auth_source: AuthSource::Local,
            sso_issuer: None,
            provisioning_source: ProvisioningSource::Local,
            scim_external_id: None,
            created_at: now,
        };
        let local_json = serde_json::to_value(&local_profile).expect("serialize local profile");
        assert_eq!(local_json["auth_source"], "local");
        assert!(
            local_json.get("sso_issuer").is_none(),
            "local profile should omit sso_issuer when None"
        );

        let oidc_profile = UserProfile {
            auth_source: AuthSource::Oidc,
            sso_issuer: Some("https://idp.example.com/oauth2/default".to_owned()),
            ..local_profile.clone()
        };
        let oidc_json = serde_json::to_value(&oidc_profile).expect("serialize oidc profile");
        assert_eq!(oidc_json["auth_source"], "oidc");
        assert_eq!(
            oidc_json["sso_issuer"],
            "https://idp.example.com/oauth2/default"
        );
        let oidc_roundtrip: UserProfile =
            serde_json::from_value(oidc_json).expect("deserialize oidc profile");
        assert_eq!(oidc_roundtrip, oidc_profile);

        // Backward compatibility: legacy JSON missing auth_source and sso_issuer defaults to local.
        let mut legacy_json = local_json;
        legacy_json
            .as_object_mut()
            .expect("json object")
            .remove("auth_source");
        let parsed_legacy: UserProfile =
            serde_json::from_value(legacy_json).expect("deserialize legacy UserProfile");
        assert_eq!(parsed_legacy.auth_source, AuthSource::Local);
        assert_eq!(parsed_legacy.sso_issuer, None);
    }
}
