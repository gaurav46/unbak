//! Domain models and HTTP request/response DTOs for `unbak-server`.
//!
//! Sensitive inputs (passwords, tokens, secret plaintext, unmasked samples) are kept out of logs
//! and response envelopes unless explicitly authorized and audited (e.g. Approver sample unmask).

use std::collections::BTreeMap;
use std::fmt;

use jiff::Timestamp;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// RBAC roles defined in `docs/plan/01-goals.md`.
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
    /// Canonical lowercase snake_case representation persisted in Postgres `role_bindings`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::DataSteward => "data_steward",
            Self::Approver => "approver",
            Self::Operator => "operator",
            Self::Admin => "admin",
        }
    }
}

impl fmt::Display for Role {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Health-check response returned by `GET /healthz`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthResponse {
    /// Service status (`"ok"`).
    pub status: String,
    /// Crate version string.
    pub version: String,
}

/// Public user profile (never contains password hash or bearer token).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UserProfile {
    /// Unique user identifier.
    pub id: Uuid,
    /// Login username.
    pub username: String,
    /// Human-readable display name.
    pub display_name: String,
    /// Assigned RBAC roles.
    pub roles: Vec<Role>,
    /// Whether the account is active.
    pub active: bool,
    /// Account creation timestamp.
    pub created_at: Timestamp,
}

/// Login request body for `POST /api/auth/login`.
///
/// Custom [`fmt::Debug`] redacts `password`.
#[derive(Clone, Serialize, Deserialize)]
pub struct LoginRequest {
    /// Username to authenticate.
    pub username: String,
    /// Plaintext password (verified against Argon2id hash, never logged).
    pub password: String,
}

impl fmt::Debug for LoginRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginRequest")
            .field("username", &self.username)
            .field("password", &"<redacted>")
            .finish()
    }
}

/// Login response returned by `POST /api/auth/login`.
///
/// Custom [`fmt::Debug`] redacts `access_token`.
#[derive(Clone, Serialize, Deserialize)]
pub struct LoginResponse {
    /// Bearer token for subsequent `Authorization: Bearer <token>` requests.
    pub access_token: String,
    /// Token type (`"Bearer"`).
    pub token_type: String,
    /// Expiration timestamp in UTC.
    pub expires_at: Timestamp,
    /// Authenticated user profile.
    pub user: UserProfile,
}

impl fmt::Debug for LoginResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginResponse")
            .field("access_token", &"<redacted>")
            .field("token_type", &self.token_type)
            .field("expires_at", &self.expires_at)
            .field("user", &self.user)
            .finish()
    }
}

/// Envelope-encrypted secret reference returned by APIs (ADR 0008 — NEVER contains plaintext).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SecretRef {
    /// Unique secret identifier.
    pub id: Uuid,
    /// Unique logical secret name.
    pub name: String,
    /// Purpose tag (for example `"tokenization"`, `"date_shift"`, `"connection_credential"`).
    pub purpose: String,
    /// Key-encryption-key identifier that wrapped this secret's DEK.
    pub kek_id: String,
    /// Envelope algorithm (for example `"AES-256-GCM"`).
    pub algorithm: String,
    /// Monotonic key version (`>= 1`).
    pub version: u32,
    /// Creator user ID.
    pub created_by: Option<Uuid>,
    /// Creation timestamp.
    pub created_at: Timestamp,
    /// Last rotation timestamp, if rotated.
    pub rotated_at: Option<Timestamp>,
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
    /// Identifier of the external KEK used to wrap the DEK.
    pub kek_id: String,
    /// Optional hex-encoded ciphertext (when uploading an encrypted secret; omitted to generate a key).
    pub ciphertext_hex: Option<String>,
    /// Optional hex-encoded wrapped DEK.
    pub wrapped_dek_hex: Option<String>,
}

impl fmt::Debug for CreateSecretRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateSecretRequest")
            .field("name", &self.name)
            .field("purpose", &self.purpose)
            .field("kek_id", &self.kek_id)
            .field("ciphertext_hex", &"<redacted>")
            .field("wrapped_dek_hex", &"<redacted>")
            .finish()
    }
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
    /// Unique human-readable connection name.
    pub name: String,
    /// Source connector kind (for example `"mssql-bak"`, `"postgres"`).
    pub kind: String,
    /// Non-secret connector configuration JSON.
    pub config: serde_json::Value,
    /// Optional reference to an envelope-encrypted credential secret.
    pub secret_id: Option<Uuid>,
    /// Creator user ID.
    pub created_by: Option<Uuid>,
    /// Creation timestamp.
    pub created_at: Timestamp,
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
}

/// Registered target sink (for example `"clickhouse"` or `"iceberg"`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SinkRecord {
    /// Unique sink identifier.
    pub id: Uuid,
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
    /// Creator user ID.
    pub created_by: Option<Uuid>,
    /// Creation timestamp.
    pub created_at: Timestamp,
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
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CatalogResponse {
    /// Snapshot metadata.
    pub snapshot: SourceSnapshot,
    /// Tables discovered in this snapshot.
    pub tables: Vec<CatalogTableDto>,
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ClassificationLabel {
    /// HIPAA Safe Harbor direct identifier.
    #[serde(rename = "phi.direct")]
    PhiDirect,
    /// Quasi-identifier (ZIP, dates, age).
    #[serde(rename = "phi.quasi")]
    PhiQuasi,
    /// General personally identifiable information.
    #[serde(rename = "pii")]
    Pii,
    /// Credential, token, API key, or private key material.
    #[serde(rename = "secret")]
    Secret,
    /// Non-public confidential business field.
    #[serde(rename = "confidential")]
    Confidential,
    /// Public / non-sensitive attribute.
    #[serde(rename = "public")]
    Public,
    /// Free-text column flagged as possibly containing PHI (defaults to drop).
    #[serde(rename = "free_text_possible_phi")]
    FreeTextPossiblePhi,
}

impl ClassificationLabel {
    /// Canonical wire/database string representation.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PhiDirect => "phi.direct",
            Self::PhiQuasi => "phi.quasi",
            Self::Pii => "pii",
            Self::Secret => "secret",
            Self::Confidential => "confidential",
            Self::Public => "public",
            Self::FreeTextPossiblePhi => "free_text_possible_phi",
        }
    }
}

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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
    /// Deterministic tokenization (HMAC-SHA256 / FF3-1 FPE).
    Tokenize,
    /// Seeded entity-consistent fake value.
    Fake,
    /// Entity-consistent date shift.
    DateShift,
    /// Generalization (ZIP3, age bucket, timestamp truncation).
    Generalize,
    /// Type cast.
    Cast,
}

/// Per-column policy rule entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyColumnRule {
    /// Source column name.
    pub column: String,
    /// Classification label asserted for this column (validated against catalog classifications).
    pub classification: Option<ClassificationLabel>,
    /// Transformation action.
    pub action: ColumnAction,
    /// Optional entity type name (`"patient"`, `"member"`, etc.).
    pub entity_type: Option<String>,
    /// Optional key reference name (never key bytes).
    pub key_name: Option<String>,
}

/// Row exclusion or conditional column rule.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyRowRule {
    /// Optional predicate excluding matching rows.
    pub exclude_when: Option<String>,
    /// Optional conditional predicate triggering column overrides.
    pub when: Option<String>,
    /// Optional column action overrides when `when` matches.
    #[serde(default)]
    pub column_overrides: BTreeMap<String, ColumnAction>,
}

/// Table selection and transformation rules within a policy definition.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyTableRule {
    /// Source schema name (for example `"dbo"`).
    pub schema_name: String,
    /// Source table name.
    pub table_name: String,
    /// Optional primary entity type name.
    pub entity_type: Option<String>,
    /// Optional entity key column name.
    pub entity_key_column: Option<String>,
    /// Explicit column allow-list (deny-by-default: unlisted columns are excluded).
    pub columns: Vec<PolicyColumnRule>,
    /// Optional row rules.
    #[serde(default)]
    pub rows: Vec<PolicyRowRule>,
}

/// Complete declarative policy definition persisted inside an immutable [`PolicyVersion`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyDefinition {
    /// Selected tables and column/row rules (must be non-empty).
    pub tables: Vec<PolicyTableRule>,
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

/// Immutable policy version row.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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
    /// Policy table/column/row definition.
    pub definition: PolicyDefinition,
    /// SHA-256 hex digest of canonical serialized `definition`.
    pub definition_hash: String,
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
    /// Decision (`approved` or `rejected`).
    pub decision: ApprovalDecision,
    /// Review comment.
    pub comment: String,
    /// Decision timestamp.
    pub created_at: Timestamp,
}

/// Response returned by approve/reject endpoints.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyDecisionResponse {
    /// Updated policy version.
    pub policy_version: PolicyVersion,
    /// Recorded approval/rejection row.
    pub approval: ApprovalRecord,
}

/// Export bundle returned by `GET /api/policies/{id}/export`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

/// Pipeline binding a connection, sink, and approved policy version.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Pipeline {
    /// Unique pipeline ID.
    pub id: Uuid,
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
    /// Optional cron schedule.
    pub schedule_cron: Option<String>,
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
    /// Optional cron schedule.
    pub schedule_cron: Option<String>,
}

/// Planned read mode (mirrors `unbak_core::ReadMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlannedReadMode {
    /// Streaming stripe/block scan.
    Streaming,
    /// Selective extent reads.
    Selective,
    /// Columnstore rowgroup reads.
    Columnstore,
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
    /// Estimated total input bytes.
    pub estimated_bytes: u64,
    /// Estimated total output rows.
    pub estimated_rows: u64,
    /// Deterministic partition IDs (hex SHA-256).
    pub partition_ids: Vec<String>,
    /// Non-fatal planning warnings.
    pub warnings: Vec<String>,
}

/// Execution status of a pipeline run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    /// Partitions emitted and ready for worker leases.
    Planned,
    /// At least one partition has been leased.
    Running,
    /// All partitions completed; coordinator is committing.
    Committing,
    /// Atomically committed to sink.
    Committed,
    /// Terminated due to unrecoverable partition failure.
    Failed,
    /// Explicitly aborted before commit.
    Aborted,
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
    /// Number of execution attempts so far.
    pub attempts: u32,
    /// Maximum allowed attempts for transient failures.
    pub max_attempts: u32,
    /// Optional worker checkpoint JSON.
    pub checkpoint: Option<serde_json::Value>,
    /// Stored write manifest once completed.
    pub write_manifest: Option<PartitionWriteManifest>,
    /// Error classification (`"data"`, `"transient"`, `"bug"`) on failure.
    pub error_kind: Option<String>,
    /// Value-free error detail on failure.
    pub error_detail: Option<String>,
}

/// Pipeline run record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Run {
    /// Unique run identifier.
    pub id: Uuid,
    /// Owning pipeline ID.
    pub pipeline_id: Uuid,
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
    /// Total bytes written across completed partitions.
    pub bytes_written: u64,
    /// Triggering operator/admin user ID.
    pub triggered_by: Uuid,
    /// Run start timestamp.
    pub started_at: Timestamp,
    /// Run completion timestamp.
    pub finished_at: Option<Timestamp>,
    /// Partition rows belonging to this run.
    pub partitions: Vec<RunPartition>,
}

/// Request body for `POST /api/pipelines/{id}/runs`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StartRunRequest {
    /// Optional source snapshot ID to bind this run to.
    pub snapshot_id: Option<Uuid>,
    /// Optional partition count override for deterministic planning (default: 4).
    pub partition_count: Option<u32>,
}

/// Request body for `POST /api/runs/{id}/commit`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitRunRequest {
    /// Sink commit / snapshot / swap identifier.
    pub commit_id: String,
    /// Whether the post-write canary/leak scan passed.
    #[serde(default = "default_true")]
    pub leak_scan_passed: bool,
    /// Number of fuzzy/changed backup pages measured.
    #[serde(default)]
    pub fuzzy_pages_measured: u64,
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

/// Request body for `POST /api/worker/lease`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeasePartitionRequest {
    /// Unique worker instance identifier.
    pub worker_id: String,
    /// Optional run ID filter (if omitted, leases from any active run).
    pub run_id: Option<Uuid>,
    /// Lease duration in seconds (clamped to `[5, 3600]`, default `60`).
    pub lease_ttl_secs: Option<i64>,
}

/// Response returned by `POST /api/worker/lease`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LeasePartitionResponse {
    /// Leased partition, or `null` when no leaseable work is currently available.
    pub partition: Option<RunPartition>,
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
    /// Error classification (`"data"`, `"transient"`, or `"bug"`).
    pub error_kind: String,
    /// Value-free error detail.
    pub error_detail: String,
    /// Whether the failure is retryable (transient I/O/network error).
    pub retryable: bool,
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
    /// SHA-256 integrity digest of this compliance report.
    pub report_hash: String,
    /// Creation timestamp.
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

/// Append-only, SHA-256 hash-chained audit log entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditEntry {
    /// Monotonic sequence number (`1, 2, 3, ...`).
    pub seq: u64,
    /// Unique entry UUID.
    pub id: Uuid,
    /// Event timestamp in UTC.
    pub occurred_at: Timestamp,
    /// Actor user ID, if authenticated.
    pub actor_id: Option<Uuid>,
    /// Primary actor role string (or `"anonymous"` for unauthenticated login failures).
    pub actor_role: String,
    /// Action identifier (for example `"policy.approve"`, `"sample.unmask"`, `"run.start"`).
    pub action: String,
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
}

/// Response returned by `GET /api/audit`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditListResponse {
    /// Whether the entire hash chain verified cleanly.
    pub chain_valid: bool,
    /// Ordered audit entries (`seq` ascending).
    pub entries: Vec<AuditEntry>,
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
        }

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
            password: "CANARY_PASSWORD_123".to_owned(),
        };
        let req_dbg = format!("{login_req:?}");
        assert!(req_dbg.contains("<redacted>"));
        assert!(!req_dbg.contains("CANARY_PASSWORD_123"));

        let now = Timestamp::now();
        let login_resp = LoginResponse {
            access_token: "unbak_tok_CANARY_999".to_owned(),
            token_type: "Bearer".to_owned(),
            expires_at: now,
            user: UserProfile {
                id: Uuid::new_v4(),
                username: "op".to_owned(),
                display_name: "Op".to_owned(),
                roles: vec![Role::Operator],
                active: true,
                created_at: now,
            },
        };
        let resp_dbg = format!("{login_resp:?}");
        assert!(resp_dbg.contains("<redacted>"));
        assert!(!resp_dbg.contains("unbak_tok_CANARY_999"));

        let secret_req = CreateSecretRequest {
            name: "k1".to_owned(),
            purpose: "tokenization".to_owned(),
            kek_id: "kek-1".to_owned(),
            ciphertext_hex: Some("deadbeef".to_owned()),
            wrapped_dek_hex: Some("cafebabe".to_owned()),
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

        let commit_req: CommitRunRequest =
            serde_json::from_str(r#"{"commit_id":"c1"}"#).expect("commit req");
        assert!(commit_req.leak_scan_passed);
    }
}
