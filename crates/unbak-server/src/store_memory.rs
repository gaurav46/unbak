//! In-memory [`MetadataStore`] implementation with atomic partition leasing, four-eyes
//! governance enforcement, granular RBAC permissions, NIST PQC (`ML-KEM-768` + `ML-DSA-65`),
//! envelope-encrypted secret storage, and hash-chained + PQC-signed audit logging.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;

use async_trait::async_trait;
use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use unbak_core::{
    PartitionId, PartitionSpec, Projection, Selection, Sensitive, TableId, Zeroizing,
};
use unbak_keys::{
    MlDsa65Keypair, MlKem768Keypair, PQC_KEM_ALGORITHM, PQC_SIG_ALGORITHM, decapsulate_open,
};
use uuid::Uuid;

use crate::audit::{
    AuditEvent, GENESIS_PREV_HASH, build_signed_entry, verify_chain_segment_with_pqc,
    verify_chain_with_pqc,
};
use crate::auth::{
    Argon2Limiter, AuthUser, ZeroizingSecret, dummy_password_hash_async, enforce_four_eyes,
    hash_bearer_token, mint_pqc_bearer_token, resolve_effective_permissions, secret_string,
    token_hashes_equal, verify_pqc_bearer_token,
};
use crate::error::{Result, ServerError};
use crate::models::{
    AbortRunRequest, ApprovalDecision, ApprovalDecisionRequest, ApprovalRecord, AuditEntry,
    AuditListResponse, AuditVerifyResponse, CatalogResponse, CatalogTableDto, ClassificationLabel,
    ClassificationRecord, ClassificationSuggestion, ColumnAction, CommitRunRequest,
    CompletePartitionRequest, ComplianceColumnSummary, ComplianceReport, Connection,
    CreateConnectionRequest, CreatePipelineRequest, CreatePolicyRequest,
    CreatePolicyVersionRequest, CreateRoleRequest, CreateSecretRequest, CreateSinkRequest,
    DeleteRoleResponse, DeleteUserResponse, DocEntry, DocObjectKind, DryRunResponse, EntityType,
    FailPartitionRequest, HeartbeatRequest, LeasePartitionRequest, LineageEdge, PartitionStatus,
    Permission, PermissionEffect, PermissionOverride, Pipeline, PlannedReadMode, Policy,
    PolicyDecisionResponse, PolicyExport, PolicyVersion, PolicyVersionState, PqcEncryptedEnvelope,
    PqcKeyPurpose, PqcKeySummary, PqcPublicKeysResponse, ReviewClassificationRequest,
    ReviewDecision, RevokeSessionsResponse, Role, RoleRecord, RotatePqcKeysRequest,
    RotateSecretRequest, Run, RunPartition, RunStatus, SecretRef, SinkRecord, SourceSnapshot,
    StartRunRequest, SuggestionStatus, UnmaskSampleRequest, UnmaskSampleResponse,
    UpdateRoleRequest, UpdateUserRequest, UpsertDocRequest, UserProfile,
};
use crate::store::{
    AuditListParams, DEFAULT_AUDIT_PAGE_LIMIT, MAX_AUDIT_PAGE_LIMIT, MetadataStore,
    NewClassificationSuggestion, NewUser, has_full_admin_permissions, hash_policy_definition,
    reject_credential_keys_in_config, render_duckdb_views_sql, validate_object_store_url,
    validate_policy_definition_with_catalog, validate_role_slug, validate_username,
};

const DEFAULT_LEASE_TTL_SECS: i64 = 60;
const MIN_LEASE_TTL_SECS: i64 = 5;
const MAX_LEASE_TTL_SECS: i64 = 3600;
const DEFAULT_MAX_ATTEMPTS: u32 = 3;
const MAX_CONCURRENT_AUDIT_VERIFICATIONS: usize = 2;
const AUDIT_VERIFY_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(5);

struct StoredUser {
    id: Uuid,
    username: String,
    display_name: String,
    roles: Vec<String>,
    permission_overrides: Vec<PermissionOverride>,
    active: bool,
    created_at: Timestamp,
    password_hash: ZeroizingSecret,
}

struct StoredRole {
    id: Uuid,
    name: String,
    display_name: String,
    description: String,
    built_in: bool,
    permissions: Vec<Permission>,
    created_at: Timestamp,
    updated_at: Timestamp,
}

#[derive(Clone, Copy)]
struct TokenHashKey([u8; 32]);

impl PartialEq for TokenHashKey {
    fn eq(&self, other: &Self) -> bool {
        token_hashes_equal(&self.0, &other.0)
    }
}

impl Eq for TokenHashKey {}

impl Hash for TokenHashKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.hash(state);
    }
}

struct StoredToken {
    user_id: Uuid,
    expires_at: Timestamp,
}

struct StoredSecret {
    meta: SecretRef,
    _ciphertext: Sensitive<Zeroizing<Vec<u8>>>,
    _wrapped_dek: Sensitive<Zeroizing<Vec<u8>>>,
}

struct StoredSampleAccess {
    _id: Uuid,
    _suggestion_id: Uuid,
    _accessor_id: Uuid,
    _reason: String,
    _audit_entry_id: Uuid,
    _accessed_at: Timestamp,
}

struct PqcKeyState {
    kem_version: u32,
    sig_version: u32,
    credential_kem: MlKem768Keypair,
    credential_kem_created_at: Timestamp,
    audit_signing: MlDsa65Keypair,
    audit_signing_created_at: Timestamp,
    token_signing: MlDsa65Keypair,
    token_signing_created_at: Timestamp,
    retired_signing_keys: Vec<PqcKeySummary>,
}

impl PqcKeyState {
    fn initialize() -> Self {
        let now = Timestamp::now();
        // OS CSPRNG failure during store boot is unrecoverable; surface cleanly if it ever occurs.
        #[allow(clippy::expect_used)]
        let credential_kem =
            MlKem768Keypair::generate("pqc-kem-v1").expect("OS CSPRNG for ML-KEM-768");
        #[allow(clippy::expect_used)]
        let audit_signing =
            MlDsa65Keypair::generate("pqc-audit-v1").expect("OS CSPRNG for ML-DSA-65 audit key");
        #[allow(clippy::expect_used)]
        let token_signing =
            MlDsa65Keypair::generate("pqc-token-v1").expect("OS CSPRNG for ML-DSA-65 token key");

        Self {
            kem_version: 1,
            sig_version: 1,
            credential_kem,
            credential_kem_created_at: now,
            audit_signing,
            audit_signing_created_at: now,
            token_signing,
            token_signing_created_at: now,
            retired_signing_keys: Vec::new(),
        }
    }

    fn credential_kem_summary(&self) -> PqcKeySummary {
        PqcKeySummary {
            key_id: self.credential_kem.key_id().to_owned(),
            purpose: PqcKeyPurpose::CredentialKem,
            algorithm: PQC_KEM_ALGORITHM.to_owned(),
            standard: "NIST FIPS 203".to_owned(),
            public_key_b64: self.credential_kem.encapsulation_key_b64(),
            fingerprint_sha256: self.credential_kem.fingerprint_sha256().to_owned(),
            active: true,
            created_at: self.credential_kem_created_at,
            rotated_at: None,
        }
    }

    fn audit_signing_summary(&self) -> PqcKeySummary {
        PqcKeySummary {
            key_id: self.audit_signing.key_id().to_owned(),
            purpose: PqcKeyPurpose::AuditSigning,
            algorithm: PQC_SIG_ALGORITHM.to_owned(),
            standard: "NIST FIPS 204".to_owned(),
            public_key_b64: self.audit_signing.verifying_key_b64(),
            fingerprint_sha256: self.audit_signing.fingerprint_sha256().to_owned(),
            active: true,
            created_at: self.audit_signing_created_at,
            rotated_at: None,
        }
    }

    fn token_signing_summary(&self) -> PqcKeySummary {
        PqcKeySummary {
            key_id: self.token_signing.key_id().to_owned(),
            purpose: PqcKeyPurpose::TokenSigning,
            algorithm: PQC_SIG_ALGORITHM.to_owned(),
            standard: "NIST FIPS 204".to_owned(),
            public_key_b64: self.token_signing.verifying_key_b64(),
            fingerprint_sha256: self.token_signing.fingerprint_sha256().to_owned(),
            active: true,
            created_at: self.token_signing_created_at,
            rotated_at: None,
        }
    }

    fn public_keys_response(&self) -> PqcPublicKeysResponse {
        PqcPublicKeysResponse {
            credential_kem: self.credential_kem_summary(),
            audit_signing: self.audit_signing_summary(),
            token_signing: self.token_signing_summary(),
            retired_signing_keys: self.retired_signing_keys.clone(),
        }
    }

    fn audit_verifying_keys_map(&self) -> BTreeMap<String, String> {
        let mut map = BTreeMap::new();
        map.insert(
            self.audit_signing.key_id().to_owned(),
            self.audit_signing.verifying_key_b64(),
        );
        for key in &self.retired_signing_keys {
            if key.purpose == PqcKeyPurpose::AuditSigning {
                map.insert(key.key_id.clone(), key.public_key_b64.clone());
            }
        }
        map
    }

    fn token_verifying_keys(&self) -> Vec<PqcKeySummary> {
        let mut keys = vec![self.token_signing_summary()];
        for key in &self.retired_signing_keys {
            if key.purpose == PqcKeyPurpose::TokenSigning {
                keys.push(key.clone());
            }
        }
        keys
    }
}

#[derive(Debug, Clone)]
struct AuditVerifyCheckpoint {
    verified_len: usize,
    last_entry_hash: String,
    chain_valid: bool,
    pqc_verified: bool,
}

impl Default for AuditVerifyCheckpoint {
    fn default() -> Self {
        Self {
            verified_len: 0,
            last_entry_hash: GENESIS_PREV_HASH.to_owned(),
            chain_valid: true,
            pqc_verified: true,
        }
    }
}

struct StoreInner {
    roles: BTreeMap<Uuid, StoredRole>,
    users: BTreeMap<Uuid, StoredUser>,
    tokens_by_hash: HashMap<TokenHashKey, StoredToken>,
    user_tokens: HashMap<Uuid, HashSet<TokenHashKey>>,
    token_expiries: BTreeSet<(Timestamp, [u8; 32])>,
    pqc: PqcKeyState,
    secrets: BTreeMap<Uuid, StoredSecret>,
    connections: BTreeMap<Uuid, Connection>,
    sinks: BTreeMap<Uuid, SinkRecord>,
    snapshots: BTreeMap<Uuid, SourceSnapshot>,
    catalog_tables: BTreeMap<Uuid, Vec<CatalogTableDto>>,
    doc_entries: BTreeMap<String, DocEntry>,
    suggestions: BTreeMap<Uuid, ClassificationSuggestion>,
    unmasked_samples: BTreeMap<Uuid, Sensitive<Zeroizing<Vec<String>>>>,
    classifications: BTreeMap<Uuid, Vec<ClassificationRecord>>,
    sample_accesses: Vec<StoredSampleAccess>,
    entity_types: Vec<EntityType>,
    policies: BTreeMap<Uuid, Policy>,
    policy_versions: BTreeMap<(Uuid, u32), PolicyVersion>,
    approvals: BTreeMap<Uuid, Vec<ApprovalRecord>>,
    pipelines: BTreeMap<Uuid, Pipeline>,
    runs: BTreeMap<Uuid, Run>,
    partitions: BTreeMap<Uuid, RunPartition>,
    lineage: BTreeMap<Uuid, Vec<LineageEdge>>,
    compliance_reports: BTreeMap<Uuid, ComplianceReport>,
    audit_log: Vec<AuditEntry>,
    audit_checkpoint: AuditVerifyCheckpoint,
    audit_mutation_epoch: u64,
}

impl StoreInner {
    fn new() -> Self {
        let now = Timestamp::now();
        let mut roles = BTreeMap::new();
        for role in Role::ALL {
            let id = role.built_in_id();
            roles.insert(
                id,
                StoredRole {
                    id,
                    name: role.as_str().to_owned(),
                    display_name: role.display_name().to_owned(),
                    description: role.description().to_owned(),
                    built_in: true,
                    permissions: role.default_permissions().to_vec(),
                    created_at: now,
                    updated_at: now,
                },
            );
        }

        let entity_types = vec![
            EntityType {
                id: Uuid::from_u128(1),
                name: "patient".to_owned(),
                description: "Built-in clinical patient entity".to_owned(),
                built_in: true,
            },
            EntityType {
                id: Uuid::from_u128(2),
                name: "member".to_owned(),
                description: "Built-in plan member entity".to_owned(),
                built_in: true,
            },
        ];

        Self {
            roles,
            users: BTreeMap::new(),
            tokens_by_hash: HashMap::new(),
            user_tokens: HashMap::new(),
            token_expiries: BTreeSet::new(),
            pqc: PqcKeyState::initialize(),
            secrets: BTreeMap::new(),
            connections: BTreeMap::new(),
            sinks: BTreeMap::new(),
            snapshots: BTreeMap::new(),
            catalog_tables: BTreeMap::new(),
            doc_entries: BTreeMap::new(),
            suggestions: BTreeMap::new(),
            unmasked_samples: BTreeMap::new(),
            classifications: BTreeMap::new(),
            sample_accesses: Vec::new(),
            entity_types,
            policies: BTreeMap::new(),
            policy_versions: BTreeMap::new(),
            approvals: BTreeMap::new(),
            pipelines: BTreeMap::new(),
            runs: BTreeMap::new(),
            partitions: BTreeMap::new(),
            lineage: BTreeMap::new(),
            compliance_reports: BTreeMap::new(),
            audit_log: Vec::new(),
            audit_checkpoint: AuditVerifyCheckpoint::default(),
            audit_mutation_epoch: 0,
        }
    }

    fn effective_permissions_for(
        &self,
        role_names: &[String],
        overrides: &[PermissionOverride],
        override_role_perms: Option<(Uuid, &[Permission])>,
    ) -> Vec<Permission> {
        let mut role_perms = Vec::new();
        for role_name in role_names {
            if let Some(role) = self.roles.values().find(|r| r.name == *role_name) {
                if let Some((target_id, replacement)) = override_role_perms
                    && role.id == target_id
                {
                    role_perms.extend_from_slice(replacement);
                } else {
                    role_perms.extend_from_slice(&role.permissions);
                }
            }
        }
        resolve_effective_permissions(role_perms, overrides)
    }

    fn user_profile(&self, user: &StoredUser) -> UserProfile {
        let now = Timestamp::now();
        let active_sessions = self.user_tokens.get(&user.id).map_or(0, |hashes| {
            u32::try_from(
                hashes
                    .iter()
                    .filter(|key| {
                        self.tokens_by_hash
                            .get(key)
                            .is_some_and(|tok| tok.expires_at > now)
                    })
                    .count(),
            )
            .unwrap_or(u32::MAX)
        });

        UserProfile {
            id: user.id,
            username: user.username.clone(),
            display_name: user.display_name.clone(),
            roles: user.roles.clone(),
            permissions: self.effective_permissions_for(
                &user.roles,
                &user.permission_overrides,
                None,
            ),
            permission_overrides: user.permission_overrides.clone(),
            active: user.active,
            active_sessions,
            created_at: user.created_at,
        }
    }

    fn role_record(&self, role: &StoredRole) -> RoleRecord {
        let user_count = u32::try_from(
            self.users
                .values()
                .filter(|u| u.roles.iter().any(|rn| rn == &role.name))
                .count(),
        )
        .unwrap_or(u32::MAX);

        RoleRecord {
            id: role.id,
            name: role.name.clone(),
            display_name: role.display_name.clone(),
            description: role.description.clone(),
            built_in: role.built_in,
            permissions: role.permissions.clone(),
            user_count,
            created_at: role.created_at,
            updated_at: role.updated_at,
        }
    }

    fn validate_roles_exist(&self, role_names: &[String]) -> Result<Vec<String>> {
        if role_names.is_empty() {
            return Err(ServerError::Validation(
                "user must be assigned at least one role".to_owned(),
            ));
        }
        let mut deduped = Vec::new();
        let mut seen = BTreeSet::new();
        for name in role_names {
            if !self.roles.values().any(|r| r.name == *name) {
                return Err(ServerError::Validation(format!("unknown role `{name}`")));
            }
            if seen.insert(name.clone()) {
                deduped.push(name.clone());
            }
        }
        Ok(deduped)
    }

    fn count_active_full_admins(
        &self,
        exclude_user: Option<Uuid>,
        override_user: Option<(Uuid, bool, &[String], &[PermissionOverride])>,
        override_role: Option<(Uuid, &[Permission])>,
    ) -> usize {
        self.users
            .values()
            .filter(|u| Some(u.id) != exclude_user)
            .filter(|u| {
                let (active, roles, overrides) = match override_user {
                    Some((uid, a, r, ov)) if uid == u.id => (a, r, ov),
                    _ => (
                        u.active,
                        u.roles.as_slice(),
                        u.permission_overrides.as_slice(),
                    ),
                };
                if !active {
                    return false;
                }
                let perms = self.effective_permissions_for(roles, overrides, override_role);
                has_full_admin_permissions(&perms)
            })
            .count()
    }

    fn prune_expired_tokens_locked(&mut self, now: Timestamp) {
        while let Some(&(expires_at, _)) = self.token_expiries.first() {
            if expires_at > now {
                break;
            }
            if let Some((_, hash)) = self.token_expiries.pop_first() {
                let key = TokenHashKey(hash);
                if let Some(tok) = self.tokens_by_hash.remove(&key)
                    && let Some(user_set) = self.user_tokens.get_mut(&tok.user_id)
                {
                    user_set.remove(&key);
                    if user_set.is_empty() {
                        self.user_tokens.remove(&tok.user_id);
                    }
                }
            }
        }
    }

    fn insert_token_locked(&mut self, user_id: Uuid, token_hash: [u8; 32], expires_at: Timestamp) {
        self.prune_expired_tokens_locked(Timestamp::now());
        let key = TokenHashKey(token_hash);
        if let Some(prev) = self.tokens_by_hash.remove(&key) {
            self.token_expiries.remove(&(prev.expires_at, token_hash));
            if let Some(prev_set) = self.user_tokens.get_mut(&prev.user_id) {
                prev_set.remove(&key);
                if prev_set.is_empty() {
                    self.user_tokens.remove(&prev.user_id);
                }
            }
        }
        self.tokens_by_hash.insert(
            key,
            StoredToken {
                user_id,
                expires_at,
            },
        );
        self.user_tokens.entry(user_id).or_default().insert(key);
        self.token_expiries.insert((expires_at, token_hash));
    }

    fn revoke_user_tokens_locked(&mut self, user_id: Uuid) -> u32 {
        let now = Timestamp::now();
        let mut revoked_count: u32 = 0;
        if let Some(hashes) = self.user_tokens.remove(&user_id) {
            for key in hashes {
                if let Some(tok) = self.tokens_by_hash.remove(&key) {
                    self.token_expiries.remove(&(tok.expires_at, key.0));
                    if tok.expires_at > now {
                        revoked_count = revoked_count.saturating_add(1);
                    }
                }
            }
        }
        revoked_count
    }

    fn append_audit_locked(&mut self, event: AuditEvent) -> Result<AuditEntry> {
        let next_seq = u64::try_from(self.audit_log.len())
            .ok()
            .and_then(|n| n.checked_add(1))
            .ok_or_else(|| ServerError::Internal("audit sequence overflow".to_owned()))?;
        let prev_hash = self
            .audit_log
            .last()
            .map(|e| e.entry_hash.as_str())
            .unwrap_or(GENESIS_PREV_HASH);
        let entry = build_signed_entry(next_seq, prev_hash, event, &self.pqc.audit_signing)?;
        self.audit_log.push(entry.clone());
        Ok(entry)
    }

    fn run_partitions_for(&self, run_id: Uuid) -> Vec<RunPartition> {
        let mut parts: Vec<RunPartition> = self
            .partitions
            .values()
            .filter(|p| p.run_id == run_id)
            .cloned()
            .collect();
        parts.sort_by(|a, b| a.partition_id.cmp(&b.partition_id));
        parts
    }

    fn latest_classification_for_column(&self, column_id: Uuid) -> Option<ClassificationRecord> {
        self.classifications
            .get(&column_id)
            .and_then(|list| list.last())
            .cloned()
    }

    fn latest_reviewed_classifications_for_connection(
        &self,
        connection_id: Uuid,
    ) -> BTreeMap<(String, String, String), ClassificationLabel> {
        let mut map = BTreeMap::new();
        let mut snapshots: Vec<&SourceSnapshot> = self
            .snapshots
            .values()
            .filter(|s| s.connection_id == connection_id)
            .collect();
        snapshots.sort_by(|a, b| {
            a.discovered_at
                .cmp(&b.discovered_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        for snapshot in snapshots {
            let Some(tables) = self.catalog_tables.get(&snapshot.id) else {
                continue;
            };
            for table in tables {
                for col in &table.columns {
                    let label = self
                        .latest_classification_for_column(col.id)
                        .map(|rec| rec.label)
                        .or_else(|| {
                            col.classification_label
                                .as_deref()
                                .and_then(ClassificationLabel::from_wire_str)
                        });
                    if let Some(label) = label {
                        map.insert(
                            (
                                table.schema_name.clone(),
                                table.table_name.clone(),
                                col.name.clone(),
                            ),
                            label,
                        );
                    }
                }
            }
        }
        map
    }
}

#[cfg(test)]
#[derive(Default)]
struct AuditVerifyTestHook {
    entered: tokio::sync::Notify,
    released: (std::sync::Mutex<bool>, std::sync::Condvar),
}

#[cfg(test)]
impl AuditVerifyTestHook {
    fn pause_in_blocking(&self) {
        self.entered.notify_one();
        let (lock, cvar) = &self.released;
        if let Ok(mut guard) = lock.lock() {
            while !*guard {
                guard = match cvar.wait(guard) {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
            }
        }
    }

    async fn wait_until_entered(&self) {
        self.entered.notified().await;
    }

    fn release(&self) {
        let (lock, cvar) = &self.released;
        if let Ok(mut guard) = lock.lock() {
            *guard = true;
            cvar.notify_all();
        }
    }
}

/// Thread-safe in-memory implementation of [`MetadataStore`].
#[derive(Clone)]
pub struct InMemoryStore {
    inner: Arc<RwLock<StoreInner>>,
    audit_verify_semaphore: Arc<Semaphore>,
    audit_verify_timeout: Duration,
    #[cfg(test)]
    audit_verify_hook: Option<Arc<AuditVerifyTestHook>>,
    argon2_limiter: Argon2Limiter,
}

impl Default for InMemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl InMemoryStore {
    /// Create a fresh empty store seeded with built-in roles, permissions, entity types, and
    /// NIST FIPS 203 (`ML-KEM-768`) + FIPS 204 (`ML-DSA-65`) keypairs.
    pub fn new() -> Self {
        Self::with_argon2_limiter(Argon2Limiter::default())
    }

    /// Create a fresh empty store using an explicit per-instance [`Argon2Limiter`].
    pub fn with_argon2_limiter(argon2_limiter: Argon2Limiter) -> Self {
        Self {
            inner: Arc::new(RwLock::new(StoreInner::new())),
            audit_verify_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_AUDIT_VERIFICATIONS)),
            audit_verify_timeout: AUDIT_VERIFY_ACQUIRE_TIMEOUT,
            #[cfg(test)]
            audit_verify_hook: None,
            argon2_limiter,
        }
    }

    /// Test helper: create a store with custom audit verification concurrency limits.
    #[cfg(test)]
    pub(crate) fn with_audit_verify_limits_for_test(
        max_concurrent: usize,
        timeout: Duration,
    ) -> Self {
        Self {
            inner: Arc::new(RwLock::new(StoreInner::new())),
            audit_verify_semaphore: Arc::new(Semaphore::new(max_concurrent)),
            audit_verify_timeout: timeout,
            audit_verify_hook: None,
            argon2_limiter: Argon2Limiter::default(),
        }
    }

    /// Test helper: create a store that pauses inside blocking audit verification until released.
    #[cfg(test)]
    fn with_audit_verify_hook_for_test(hook: Arc<AuditVerifyTestHook>) -> Self {
        Self {
            inner: Arc::new(RwLock::new(StoreInner::new())),
            audit_verify_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_AUDIT_VERIFICATIONS)),
            audit_verify_timeout: AUDIT_VERIFY_ACQUIRE_TIMEOUT,
            audit_verify_hook: Some(hook),
            argon2_limiter: Argon2Limiter::default(),
        }
    }

    /// Return a cloned handle to this store's per-instance [`Argon2Limiter`] so [`crate::AppState`]
    /// can share the same Argon2id concurrency budget with authenticated admin password hashing.
    pub fn argon2_limiter(&self) -> Argon2Limiter {
        self.argon2_limiter.clone()
    }

    /// Return the built-in and custom entity types registered in this store.
    pub fn entity_types(&self) -> Result<Vec<EntityType>> {
        let guard = self.read()?;
        Ok(guard.entity_types.clone())
    }

    /// Test helper: tamper with an audit entry in-place to verify chain tamper detection.
    #[cfg(test)]
    pub(crate) fn tamper_audit_for_test(&self, index: usize, new_action: &str) {
        if let Ok(mut guard) = self.inner.write()
            && let Some(entry) = guard.audit_log.get_mut(index)
        {
            entry.action = new_action.to_owned();
            guard.audit_checkpoint = AuditVerifyCheckpoint::default();
            guard.audit_mutation_epoch = guard.audit_mutation_epoch.wrapping_add(1);
        }
    }

    async fn acquire_audit_verify_permit(&self) -> Result<OwnedSemaphorePermit> {
        match tokio::time::timeout(
            self.audit_verify_timeout,
            self.audit_verify_semaphore.clone().acquire_owned(),
        )
        .await
        {
            Ok(Ok(permit)) => Ok(permit),
            Ok(Err(_)) => Err(ServerError::Internal(
                "audit verification semaphore closed".to_owned(),
            )),
            Err(_) => Err(ServerError::TooManyRequests(
                "audit verification concurrency limit reached; retry shortly".to_owned(),
            )),
        }
    }

    fn read(&self) -> Result<RwLockReadGuard<'_, StoreInner>> {
        self.inner
            .read()
            .map_err(|_| ServerError::Internal("metadata store lock poisoned".to_owned()))
    }

    fn write(&self) -> Result<RwLockWriteGuard<'_, StoreInner>> {
        self.inner
            .write()
            .map_err(|_| ServerError::Internal("metadata store lock poisoned".to_owned()))
    }
}

fn clamp_lease_ttl(requested: Option<i64>) -> i64 {
    requested
        .unwrap_or(DEFAULT_LEASE_TTL_SECS)
        .clamp(MIN_LEASE_TTL_SECS, MAX_LEASE_TTL_SECS)
}

struct PlannedPartition {
    partition_id: String,
    schema_name: String,
    table_name: String,
    spec: serde_json::Value,
}

fn plan_deterministic_partitions(
    source_kind: &str,
    policy_version: &PolicyVersion,
    partition_count: u32,
) -> Result<(PlannedReadMode, Vec<PlannedPartition>)> {
    let count = partition_count.clamp(1, 1024);
    let mode = if policy_version.definition.tables.len() <= 3 {
        PlannedReadMode::Selective
    } else {
        PlannedReadMode::Streaming
    };

    let mut out = Vec::new();
    for table in &policy_version.definition.tables {
        let col_names: Vec<String> = table
            .columns
            .iter()
            .filter(|c| c.action != ColumnAction::Drop)
            .map(|c| c.column.clone())
            .collect();
        if col_names.is_empty() {
            return Err(ServerError::Validation(format!(
                "table `{}.{}` has no non-dropped columns to emit",
                table.schema_name, table.table_name
            )));
        }

        let table_id = TableId::new(table.schema_name.clone(), table.table_name.clone());
        let projection = Projection::for_table(&table_id, col_names)
            .map_err(|e| ServerError::Validation(e.to_string()))?;
        let selection = Selection::new(table_id, projection);

        for ordinal in 0..u64::from(count) {
            let start = ordinal.saturating_mul(1000);
            let end = start.saturating_add(1000);
            let spec = PartitionSpec::Range {
                ordinal,
                start_offset: start,
                end_offset: end,
            };
            let pid = PartitionId::compute(source_kind, &selection, &spec).to_hex();
            let spec_json = json!({
                "kind": "range",
                "ordinal": ordinal,
                "start_offset": start,
                "end_offset": end
            });
            out.push(PlannedPartition {
                partition_id: pid,
                schema_name: table.schema_name.clone(),
                table_name: table.table_name.clone(),
                spec: spec_json,
            });
        }
    }

    Ok((mode, out))
}

#[async_trait]
impl MetadataStore for InMemoryStore {
    async fn create_user(&self, user: NewUser) -> Result<UserProfile> {
        if user.username.trim().is_empty() {
            return Err(ServerError::Validation(
                "username must not be empty".to_owned(),
            ));
        }
        let mut guard = self.write()?;
        if guard.users.values().any(|u| u.username == user.username) {
            return Err(ServerError::Conflict(format!(
                "username `{}` already exists",
                user.username
            )));
        }
        let role_names: Vec<String> = user
            .roles
            .into_iter()
            .map(|r| r.as_str().to_owned())
            .collect();
        let stored = StoredUser {
            id: Uuid::new_v4(),
            username: user.username,
            display_name: user.display_name,
            roles: role_names,
            permission_overrides: Vec::new(),
            active: true,
            created_at: Timestamp::now(),
            password_hash: secret_string(user.password_hash),
        };
        let profile = guard.user_profile(&stored);
        guard.users.insert(stored.id, stored);
        Ok(profile)
    }

    async fn authenticate_password(
        &self,
        username: &str,
        password: ZeroizingSecret,
    ) -> Result<UserProfile> {
        let lookup = {
            let guard = self.read()?;
            guard
                .users
                .values()
                .find(|u| u.username == username)
                .map(|found| {
                    (
                        guard.user_profile(found),
                        secret_string(found.password_hash.expose_secret().as_str()),
                    )
                })
        };

        // Always perform Argon2id verification on the blocking pool (using a dummy hash for
        // missing or inactive users) and return a uniform error to prevent user enumeration.
        match lookup {
            Some((profile, hash_copy)) if profile.active => {
                self.argon2_limiter
                    .try_verify_password_async(password, hash_copy)
                    .await?;
                Ok(profile)
            }
            _ => {
                let dummy = dummy_password_hash_async().await?;
                match self
                    .argon2_limiter
                    .try_verify_password_async(password, dummy)
                    .await
                {
                    Err(err @ ServerError::TooManyRequests(_)) => Err(err),
                    _ => Err(ServerError::Unauthorized("invalid credentials".to_owned())),
                }
            }
        }
    }

    async fn store_token(
        &self,
        user_id: Uuid,
        _name: &str,
        token_hash: [u8; 32],
        expires_at: Timestamp,
    ) -> Result<()> {
        let mut guard = self.write()?;
        if !guard.users.contains_key(&user_id) {
            return Err(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            });
        }
        guard.insert_token_locked(user_id, token_hash, expires_at);
        Ok(())
    }

    async fn authenticate_token(&self, token_hash: &[u8; 32]) -> Result<UserProfile> {
        let guard = self.read()?;
        let now = Timestamp::now();
        let key = TokenHashKey(*token_hash);
        let tok = guard
            .tokens_by_hash
            .get(&key)
            .filter(|t| t.expires_at > now)
            .ok_or_else(|| {
                ServerError::Unauthorized("invalid or expired bearer token".to_owned())
            })?;
        guard
            .users
            .get(&tok.user_id)
            .map(|u| guard.user_profile(u))
            .ok_or_else(|| ServerError::Unauthorized("token owner not found".to_owned()))
    }

    async fn list_connections(&self) -> Result<Vec<Connection>> {
        let guard = self.read()?;
        Ok(guard.connections.values().cloned().collect())
    }

    async fn create_connection(
        &self,
        actor: &AuthUser,
        req: CreateConnectionRequest,
    ) -> Result<Connection> {
        if req.name.trim().is_empty() || req.kind.trim().is_empty() {
            return Err(ServerError::Validation(
                "connection name and kind must be non-empty".to_owned(),
            ));
        }
        reject_credential_keys_in_config(&req.config)?;
        let mut guard = self.write()?;
        if guard.connections.values().any(|c| c.name == req.name) {
            return Err(ServerError::Conflict(format!(
                "connection `{}` already exists",
                req.name
            )));
        }
        let conn = Connection {
            id: Uuid::new_v4(),
            name: req.name,
            kind: req.kind,
            config: req.config,
            secret_id: req.secret_id,
            created_by: Some(actor.id()),
            created_at: Timestamp::now(),
        };
        guard.connections.insert(conn.id, conn.clone());
        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "connection.create".to_owned(),
            resource_kind: "connection".to_owned(),
            resource_id: conn.id.to_string(),
            metadata: json!({"name": conn.name, "kind": conn.kind}),
        })?;
        Ok(conn)
    }

    async fn list_sinks(&self) -> Result<Vec<SinkRecord>> {
        let guard = self.read()?;
        Ok(guard.sinks.values().cloned().collect())
    }

    async fn create_sink(&self, actor: &AuthUser, req: CreateSinkRequest) -> Result<SinkRecord> {
        if req.name.trim().is_empty() || req.kind.trim().is_empty() {
            return Err(ServerError::Validation(
                "sink name and kind must be non-empty".to_owned(),
            ));
        }
        reject_credential_keys_in_config(&req.config)?;
        if let Some(ref url) = req.object_store_url {
            validate_object_store_url(url)?;
        }
        let mut guard = self.write()?;
        if guard.sinks.values().any(|s| s.name == req.name) {
            return Err(ServerError::Conflict(format!(
                "sink `{}` already exists",
                req.name
            )));
        }
        let sink = SinkRecord {
            id: Uuid::new_v4(),
            name: req.name,
            kind: req.kind,
            object_store_url: req.object_store_url,
            config: req.config,
            secret_id: req.secret_id,
            created_by: Some(actor.id()),
            created_at: Timestamp::now(),
        };
        guard.sinks.insert(sink.id, sink.clone());
        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "sink.create".to_owned(),
            resource_kind: "sink".to_owned(),
            resource_id: sink.id.to_string(),
            metadata: json!({"name": sink.name, "kind": sink.kind}),
        })?;
        Ok(sink)
    }

    async fn list_secrets(&self) -> Result<Vec<SecretRef>> {
        let guard = self.read()?;
        Ok(guard.secrets.values().map(|s| s.meta.clone()).collect())
    }

    async fn create_secret(&self, actor: &AuthUser, req: CreateSecretRequest) -> Result<SecretRef> {
        if req.name.trim().is_empty()
            || req.purpose.trim().is_empty()
            || req.kek_id.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "secret name, purpose, and kek_id must be non-empty".to_owned(),
            ));
        }
        let ciphertext = match req.ciphertext_hex {
            Some(hex_str) => hex::decode(hex_str)
                .map_err(|_| ServerError::Validation("invalid hex ciphertext".to_owned()))?,
            None => {
                let mut buf = vec![0u8; 32];
                getrandom::fill(&mut buf)
                    .map_err(|e| ServerError::Crypto(format!("CSPRNG failed: {e}")))?;
                buf
            }
        };
        let wrapped_dek = match req.wrapped_dek_hex {
            Some(hex_str) => hex::decode(hex_str)
                .map_err(|_| ServerError::Validation("invalid hex wrapped_dek".to_owned()))?,
            None => {
                let mut buf = vec![0u8; 48];
                getrandom::fill(&mut buf)
                    .map_err(|e| ServerError::Crypto(format!("CSPRNG failed: {e}")))?;
                buf
            }
        };

        let mut guard = self.write()?;
        if guard.secrets.values().any(|s| s.meta.name == req.name) {
            return Err(ServerError::Conflict(format!(
                "secret `{}` already exists",
                req.name
            )));
        }

        let meta = SecretRef {
            id: Uuid::new_v4(),
            name: req.name,
            purpose: req.purpose,
            kek_id: req.kek_id,
            algorithm: "AES-256-GCM".to_owned(),
            version: 1,
            created_by: Some(actor.id()),
            created_at: Timestamp::now(),
            rotated_at: None,
        };
        guard.secrets.insert(
            meta.id,
            StoredSecret {
                meta: meta.clone(),
                _ciphertext: Sensitive::new(Zeroizing::new(ciphertext)),
                _wrapped_dek: Sensitive::new(Zeroizing::new(wrapped_dek)),
            },
        );
        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "key.create".to_owned(),
            resource_kind: "secret".to_owned(),
            resource_id: meta.id.to_string(),
            metadata: json!({"name": meta.name, "purpose": meta.purpose, "kek_id": meta.kek_id, "version": meta.version}),
        })?;
        Ok(meta)
    }

    async fn rotate_secret(
        &self,
        actor: &AuthUser,
        secret_id: Uuid,
        req: RotateSecretRequest,
    ) -> Result<SecretRef> {
        if req.kek_id.trim().is_empty() || req.reason.trim().is_empty() {
            return Err(ServerError::Validation(
                "kek_id and reason must be non-empty".to_owned(),
            ));
        }
        let mut new_wrapped_dek = Zeroizing::new(vec![0u8; 48]);
        getrandom::fill(&mut new_wrapped_dek)
            .map_err(|e| ServerError::Crypto(format!("CSPRNG failed: {e}")))?;

        let mut guard = self.write()?;
        let stored = guard
            .secrets
            .get_mut(&secret_id)
            .ok_or(ServerError::NotFound {
                resource: "secret",
                id: secret_id.to_string(),
            })?;
        stored.meta.kek_id = req.kek_id;
        stored.meta.version = stored
            .meta
            .version
            .checked_add(1)
            .ok_or_else(|| ServerError::Internal("secret version overflow".to_owned()))?;
        stored.meta.rotated_at = Some(Timestamp::now());
        stored._wrapped_dek = Sensitive::new(new_wrapped_dek);
        let updated = stored.meta.clone();

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "key.rotate".to_owned(),
            resource_kind: "secret".to_owned(),
            resource_id: updated.id.to_string(),
            metadata: json!({"name": updated.name, "kek_id": updated.kek_id, "version": updated.version, "reason": req.reason}),
        })?;
        Ok(updated)
    }

    async fn register_snapshot(
        &self,
        connection_id: Uuid,
        snapshot_key: String,
        database_name: Option<String>,
        backup_lsn: Option<String>,
        tables: Vec<CatalogTableDto>,
    ) -> Result<SourceSnapshot> {
        let mut guard = self.write()?;
        if !guard.connections.contains_key(&connection_id) {
            return Err(ServerError::NotFound {
                resource: "connection",
                id: connection_id.to_string(),
            });
        }
        let mut hasher = Sha256::new();
        hasher.update(connection_id.as_bytes());
        hasher.update(snapshot_key.as_bytes());
        let content_hash = hex::encode(hasher.finalize());

        let snapshot = SourceSnapshot {
            id: Uuid::new_v4(),
            connection_id,
            snapshot_key,
            database_name,
            backup_lsn,
            content_hash: Some(content_hash),
            discovered_at: Timestamp::now(),
        };
        guard.snapshots.insert(snapshot.id, snapshot.clone());
        guard.catalog_tables.insert(snapshot.id, tables);
        Ok(snapshot)
    }

    async fn list_snapshots(&self, connection_id: Uuid) -> Result<Vec<SourceSnapshot>> {
        let guard = self.read()?;
        if !guard.connections.contains_key(&connection_id) {
            return Err(ServerError::NotFound {
                resource: "connection",
                id: connection_id.to_string(),
            });
        }
        Ok(guard
            .snapshots
            .values()
            .filter(|s| s.connection_id == connection_id)
            .cloned()
            .collect())
    }

    async fn get_catalog(&self, snapshot_id: Uuid) -> Result<CatalogResponse> {
        let guard = self.read()?;
        let snapshot = guard
            .snapshots
            .get(&snapshot_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "snapshot",
                id: snapshot_id.to_string(),
            })?;
        let mut tables = guard
            .catalog_tables
            .get(&snapshot_id)
            .cloned()
            .unwrap_or_default();

        // Hydrate live documentation descriptions and latest approved classifications.
        for table in &mut tables {
            let table_ref = format!("{}.{}", table.schema_name, table.table_name);
            if let Some(doc) = guard.doc_entries.get(&table_ref) {
                table.description = Some(doc.description.clone());
            }
            for col in &mut table.columns {
                let col_ref = format!("{table_ref}.{}", col.name);
                if let Some(doc) = guard.doc_entries.get(&col_ref) {
                    col.description = Some(doc.description.clone());
                }
                if let Some(cls) = guard.latest_classification_for_column(col.id) {
                    col.classification_label = Some(cls.label.as_str().to_owned());
                }
            }
        }

        Ok(CatalogResponse { snapshot, tables })
    }

    async fn upsert_doc(&self, actor: &AuthUser, req: UpsertDocRequest) -> Result<DocEntry> {
        if req.object_ref.trim().is_empty() || req.description.trim().is_empty() {
            return Err(ServerError::Validation(
                "object_ref and description must be non-empty".to_owned(),
            ));
        }
        let mut guard = self.write()?;
        let id = guard
            .doc_entries
            .get(&req.object_ref)
            .map(|e| e.id)
            .unwrap_or_else(Uuid::new_v4);
        let entry = DocEntry {
            id,
            object_kind: req.object_kind,
            object_ref: req.object_ref.clone(),
            description: req.description,
            owner: req.owner,
            tags: req.tags,
            updated_by: Some(actor.id()),
            updated_at: Timestamp::now(),
        };
        guard.doc_entries.insert(req.object_ref, entry.clone());
        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "catalog.doc.upsert".to_owned(),
            resource_kind: match entry.object_kind {
                DocObjectKind::Table => "table",
                DocObjectKind::Column => "column",
                DocObjectKind::Glossary => "glossary",
            }
            .to_owned(),
            resource_id: entry.object_ref.clone(),
            metadata: json!({"doc_id": entry.id, "tags": entry.tags}),
        })?;
        Ok(entry)
    }

    async fn register_classification_suggestion(
        &self,
        suggestion: NewClassificationSuggestion,
    ) -> Result<ClassificationSuggestion> {
        let mut guard = self.write()?;
        if !guard.snapshots.contains_key(&suggestion.snapshot_id) {
            return Err(ServerError::NotFound {
                resource: "snapshot",
                id: suggestion.snapshot_id.to_string(),
            });
        }
        let id = Uuid::new_v4();
        let mut hasher = Sha256::new();
        hasher.update(suggestion.snapshot_id.as_bytes());
        hasher.update(suggestion.column_id.as_bytes());
        hasher.update(suggestion.detector.as_bytes());
        hasher.update(suggestion.suggested_label.as_str().as_bytes());
        let evidence_hash = hex::encode(hasher.finalize());

        let record = ClassificationSuggestion {
            id,
            snapshot_id: suggestion.snapshot_id,
            column_id: suggestion.column_id,
            table_ref: suggestion.table_ref,
            column_name: suggestion.column_name,
            suggested_label: suggestion.suggested_label,
            detector: suggestion.detector,
            score: suggestion.score,
            match_rate: suggestion.match_rate,
            evidence_hash,
            masked_samples: suggestion.masked_samples,
            status: SuggestionStatus::Pending,
            approved_classification: None,
        };
        guard.suggestions.insert(id, record.clone());
        guard
            .unmasked_samples
            .insert(id, suggestion.unmasked_samples);
        Ok(record)
    }

    async fn list_classifications(
        &self,
        snapshot_id: Uuid,
        include_masked_samples: bool,
    ) -> Result<Vec<ClassificationSuggestion>> {
        let guard = self.read()?;
        if !guard.snapshots.contains_key(&snapshot_id) {
            return Err(ServerError::NotFound {
                resource: "snapshot",
                id: snapshot_id.to_string(),
            });
        }
        let mut items: Vec<ClassificationSuggestion> = guard
            .suggestions
            .values()
            .filter(|s| s.snapshot_id == snapshot_id)
            .cloned()
            .map(|mut s| {
                s.approved_classification = guard.latest_classification_for_column(s.column_id);
                if !include_masked_samples {
                    s.masked_samples.clear();
                }
                s
            })
            .collect();
        items.sort_by(|a, b| {
            a.table_ref
                .cmp(&b.table_ref)
                .then(a.column_name.cmp(&b.column_name))
        });
        Ok(items)
    }

    async fn review_classification(
        &self,
        actor: &AuthUser,
        suggestion_id: Uuid,
        req: ReviewClassificationRequest,
    ) -> Result<ClassificationRecord> {
        let mut guard = self.write()?;
        let (column_id, resolved_label, new_status) = {
            let suggestion =
                guard
                    .suggestions
                    .get(&suggestion_id)
                    .ok_or(ServerError::NotFound {
                        resource: "classification_suggestion",
                        id: suggestion_id.to_string(),
                    })?;
            match req.decision {
                ReviewDecision::Accept => (
                    suggestion.column_id,
                    suggestion.suggested_label,
                    SuggestionStatus::Accepted,
                ),
                ReviewDecision::Reject => (
                    suggestion.column_id,
                    req.label
                        .unwrap_or(crate::models::ClassificationLabel::Public),
                    SuggestionStatus::Rejected,
                ),
                ReviewDecision::Override => {
                    let label = req.label.ok_or_else(|| {
                        ServerError::Validation(
                            "override decision requires an explicit label".to_owned(),
                        )
                    })?;
                    (suggestion.column_id, label, SuggestionStatus::Overridden)
                }
            }
        };

        if let Some(s) = guard.suggestions.get_mut(&suggestion_id) {
            s.status = new_status;
        }

        let next_version = guard
            .classifications
            .get(&column_id)
            .and_then(|v| v.last().map(|r| r.version))
            .unwrap_or(0)
            .checked_add(1)
            .ok_or_else(|| ServerError::Internal("classification version overflow".to_owned()))?;

        let record = ClassificationRecord {
            id: Uuid::new_v4(),
            column_id,
            suggestion_id: Some(suggestion_id),
            label: resolved_label,
            version: next_version,
            reviewed_by: actor.id(),
            rationale: req.rationale,
            created_at: Timestamp::now(),
        };
        guard
            .classifications
            .entry(column_id)
            .or_default()
            .push(record.clone());

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "classification.review".to_owned(),
            resource_kind: "classification".to_owned(),
            resource_id: record.id.to_string(),
            metadata: json!({
                "suggestion_id": suggestion_id,
                "column_id": column_id,
                "label": record.label.as_str(),
                "version": record.version
            }),
        })?;

        Ok(record)
    }

    async fn unmask_sample(
        &self,
        actor: &AuthUser,
        suggestion_id: Uuid,
        req: UnmaskSampleRequest,
    ) -> Result<UnmaskSampleResponse> {
        if req.reason.trim().is_empty() {
            return Err(ServerError::Validation(
                "unmasking samples requires a non-empty reason".to_owned(),
            ));
        }
        let mut guard = self.write()?;
        let (table_ref, column_name) = {
            let suggestion =
                guard
                    .suggestions
                    .get(&suggestion_id)
                    .ok_or(ServerError::NotFound {
                        resource: "sample",
                        id: suggestion_id.to_string(),
                    })?;
            (suggestion.table_ref.clone(), suggestion.column_name.clone())
        };
        let samples = guard
            .unmasked_samples
            .get(&suggestion_id)
            .map(|s| s.expose_secret().as_slice().to_vec())
            .ok_or(ServerError::NotFound {
                resource: "sample",
                id: suggestion_id.to_string(),
            })?;

        // Audit metadata records identifiers, count, and reason — NEVER the sample values!
        let audit_entry = guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "sample.unmask".to_owned(),
            resource_kind: "sample".to_owned(),
            resource_id: suggestion_id.to_string(),
            metadata: json!({
                "table": table_ref,
                "column": column_name,
                "sample_count": samples.len(),
                "reason": req.reason
            }),
        })?;

        let accessed_at = Timestamp::now();
        guard.sample_accesses.push(StoredSampleAccess {
            _id: Uuid::new_v4(),
            _suggestion_id: suggestion_id,
            _accessor_id: actor.id(),
            _reason: req.reason,
            _audit_entry_id: audit_entry.id,
            _accessed_at: accessed_at,
        });

        Ok(UnmaskSampleResponse {
            sample_id: suggestion_id,
            audit_entry_id: audit_entry.id,
            unmasked_samples: samples,
            accessed_at,
        })
    }

    async fn list_policies(&self) -> Result<Vec<Policy>> {
        let guard = self.read()?;
        Ok(guard.policies.values().cloned().collect())
    }

    async fn create_policy(&self, actor: &AuthUser, req: CreatePolicyRequest) -> Result<Policy> {
        if req.name.trim().is_empty() {
            return Err(ServerError::Validation(
                "policy name must be non-empty".to_owned(),
            ));
        }
        let mut guard = self.write()?;
        if !guard.connections.contains_key(&req.connection_id) {
            return Err(ServerError::NotFound {
                resource: "connection",
                id: req.connection_id.to_string(),
            });
        }
        if !guard.sinks.contains_key(&req.sink_id) {
            return Err(ServerError::NotFound {
                resource: "sink",
                id: req.sink_id.to_string(),
            });
        }
        if guard.policies.values().any(|p| p.name == req.name) {
            return Err(ServerError::Conflict(format!(
                "policy `{}` already exists",
                req.name
            )));
        }

        let policy = Policy {
            id: Uuid::new_v4(),
            name: req.name,
            description: req.description,
            connection_id: req.connection_id,
            sink_id: req.sink_id,
            environment: req.environment,
            target_mode: req.target_mode,
            created_by: actor.id(),
            created_at: Timestamp::now(),
            latest_version: 0,
        };
        guard.policies.insert(policy.id, policy.clone());
        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "policy.create".to_owned(),
            resource_kind: "policy".to_owned(),
            resource_id: policy.id.to_string(),
            metadata: json!({"name": policy.name, "environment": policy.environment}),
        })?;
        Ok(policy)
    }

    async fn create_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        req: CreatePolicyVersionRequest,
    ) -> Result<PolicyVersion> {
        let mut guard = self.write()?;
        let (connection_id, environment) = {
            let policy = guard
                .policies
                .get(&policy_id)
                .ok_or(ServerError::NotFound {
                    resource: "policy",
                    id: policy_id.to_string(),
                })?;
            (policy.connection_id, policy.environment)
        };

        let catalog_classifications =
            guard.latest_reviewed_classifications_for_connection(connection_id);
        validate_policy_definition_with_catalog(
            environment,
            &req.definition,
            &catalog_classifications,
        )?;
        let definition_hash = hash_policy_definition(&req.definition)?;

        let policy = guard
            .policies
            .get_mut(&policy_id)
            .ok_or(ServerError::NotFound {
                resource: "policy",
                id: policy_id.to_string(),
            })?;
        let next_ver = policy
            .latest_version
            .checked_add(1)
            .ok_or_else(|| ServerError::Internal("policy version overflow".to_owned()))?;
        policy.latest_version = next_ver;

        let pv = PolicyVersion {
            id: Uuid::new_v4(),
            policy_id,
            version: next_ver,
            state: PolicyVersionState::Draft,
            author_id: actor.id(),
            definition: req.definition,
            definition_hash,
            created_at: Timestamp::now(),
            submitted_at: None,
            finalized_at: None,
        };
        guard
            .policy_versions
            .insert((policy_id, next_ver), pv.clone());

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "policy.version.draft".to_owned(),
            resource_kind: "policy_version".to_owned(),
            resource_id: pv.id.to_string(),
            metadata: json!({"policy_id": policy_id, "version": next_ver, "definition_hash": pv.definition_hash}),
        })?;

        Ok(pv)
    }

    async fn submit_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
    ) -> Result<PolicyVersion> {
        let mut guard = self.write()?;
        let pv =
            guard
                .policy_versions
                .get_mut(&(policy_id, version))
                .ok_or(ServerError::NotFound {
                    resource: "policy_version",
                    id: format!("{policy_id}:v{version}"),
                })?;
        if pv.state != PolicyVersionState::Draft {
            return Err(ServerError::Conflict(format!(
                "policy version v{version} cannot be submitted from state {:?}",
                pv.state
            )));
        }
        pv.state = PolicyVersionState::InReview;
        pv.submitted_at = Some(Timestamp::now());
        let updated = pv.clone();

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "policy.version.submit".to_owned(),
            resource_kind: "policy_version".to_owned(),
            resource_id: updated.id.to_string(),
            metadata: json!({"policy_id": policy_id, "version": version}),
        })?;
        Ok(updated)
    }

    async fn approve_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
        req: ApprovalDecisionRequest,
    ) -> Result<PolicyDecisionResponse> {
        let mut guard = self.write()?;
        let (connection_id, environment) = {
            let policy = guard
                .policies
                .get(&policy_id)
                .ok_or(ServerError::NotFound {
                    resource: "policy",
                    id: policy_id.to_string(),
                })?;
            (policy.connection_id, policy.environment)
        };

        let (author_id, pv_state, pv_def) =
            {
                let pv = guard.policy_versions.get(&(policy_id, version)).ok_or(
                    ServerError::NotFound {
                        resource: "policy_version",
                        id: format!("{policy_id}:v{version}"),
                    },
                )?;
                (pv.author_id, pv.state, pv.definition.clone())
            };

        // Four-eyes rule: author cannot approve their own policy version!
        enforce_four_eyes(author_id, actor.id())?;

        if pv_state != PolicyVersionState::InReview {
            return Err(ServerError::Conflict(format!(
                "policy version v{version} must be in_review before approval (current: {pv_state:?})"
            )));
        }

        // Re-validate governance rules right before approval against latest catalog classifications.
        let catalog_classifications =
            guard.latest_reviewed_classifications_for_connection(connection_id);
        validate_policy_definition_with_catalog(environment, &pv_def, &catalog_classifications)?;

        // Retire any previously approved version of the same policy.
        for ((pid, ver), existing) in &mut guard.policy_versions {
            if *pid == policy_id
                && *ver != version
                && existing.state == PolicyVersionState::Approved
            {
                existing.state = PolicyVersionState::Retired;
            }
        }

        let pv =
            guard
                .policy_versions
                .get_mut(&(policy_id, version))
                .ok_or(ServerError::NotFound {
                    resource: "policy_version",
                    id: format!("{policy_id}:v{version}"),
                })?;
        pv.state = PolicyVersionState::Approved;
        pv.finalized_at = Some(Timestamp::now());
        let updated = pv.clone();

        let approval = ApprovalRecord {
            id: Uuid::new_v4(),
            policy_version_id: updated.id,
            approver_id: actor.id(),
            decision: ApprovalDecision::Approved,
            comment: req.comment,
            created_at: Timestamp::now(),
        };
        guard
            .approvals
            .entry(updated.id)
            .or_default()
            .push(approval.clone());

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "policy.version.approve".to_owned(),
            resource_kind: "policy_version".to_owned(),
            resource_id: updated.id.to_string(),
            metadata: json!({
                "policy_id": policy_id,
                "version": version,
                "author_id": author_id,
                "approval_id": approval.id
            }),
        })?;

        Ok(PolicyDecisionResponse {
            policy_version: updated,
            approval,
        })
    }

    async fn reject_policy_version(
        &self,
        actor: &AuthUser,
        policy_id: Uuid,
        version: u32,
        req: ApprovalDecisionRequest,
    ) -> Result<PolicyDecisionResponse> {
        let mut guard = self.write()?;
        let pv =
            guard
                .policy_versions
                .get_mut(&(policy_id, version))
                .ok_or(ServerError::NotFound {
                    resource: "policy_version",
                    id: format!("{policy_id}:v{version}"),
                })?;

        if pv.state != PolicyVersionState::InReview {
            return Err(ServerError::Conflict(format!(
                "policy version v{version} must be in_review before rejection (current: {:?})",
                pv.state
            )));
        }

        pv.state = PolicyVersionState::Rejected;
        pv.finalized_at = Some(Timestamp::now());
        let updated = pv.clone();

        let approval = ApprovalRecord {
            id: Uuid::new_v4(),
            policy_version_id: updated.id,
            approver_id: actor.id(),
            decision: ApprovalDecision::Rejected,
            comment: req.comment,
            created_at: Timestamp::now(),
        };
        guard
            .approvals
            .entry(updated.id)
            .or_default()
            .push(approval.clone());

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "policy.version.reject".to_owned(),
            resource_kind: "policy_version".to_owned(),
            resource_id: updated.id.to_string(),
            metadata: json!({
                "policy_id": policy_id,
                "version": version,
                "approval_id": approval.id
            }),
        })?;

        Ok(PolicyDecisionResponse {
            policy_version: updated,
            approval,
        })
    }

    async fn export_policy(&self, policy_id: Uuid, version: Option<u32>) -> Result<PolicyExport> {
        let guard = self.read()?;
        let policy = guard
            .policies
            .get(&policy_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "policy",
                id: policy_id.to_string(),
            })?;
        let target_ver = match version {
            Some(v) => v,
            None => guard
                .policy_versions
                .iter()
                .filter(|((pid, _), pv)| {
                    *pid == policy_id && pv.state == PolicyVersionState::Approved
                })
                .map(|((_, v), _)| *v)
                .max()
                .unwrap_or(policy.latest_version),
        };
        let pv = guard
            .policy_versions
            .get(&(policy_id, target_ver))
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "policy_version",
                id: format!("{policy_id}:v{target_ver}"),
            })?;
        let approvals = guard.approvals.get(&pv.id).cloned().unwrap_or_default();
        Ok(PolicyExport {
            export_version: "1".to_owned(),
            policy,
            version: pv,
            approvals,
        })
    }

    async fn list_pipelines(&self) -> Result<Vec<Pipeline>> {
        let guard = self.read()?;
        Ok(guard.pipelines.values().cloned().collect())
    }

    async fn create_pipeline(
        &self,
        actor: &AuthUser,
        req: CreatePipelineRequest,
    ) -> Result<Pipeline> {
        if req.name.trim().is_empty() {
            return Err(ServerError::Validation(
                "pipeline name must be non-empty".to_owned(),
            ));
        }
        let mut guard = self.write()?;
        if !guard.connections.contains_key(&req.connection_id) {
            return Err(ServerError::NotFound {
                resource: "connection",
                id: req.connection_id.to_string(),
            });
        }
        if !guard.sinks.contains_key(&req.sink_id) {
            return Err(ServerError::NotFound {
                resource: "sink",
                id: req.sink_id.to_string(),
            });
        }
        let pv = guard
            .policy_versions
            .get(&(req.policy_id, req.policy_version))
            .ok_or(ServerError::NotFound {
                resource: "policy_version",
                id: format!("{}:v{}", req.policy_id, req.policy_version),
            })?;
        if pv.state != PolicyVersionState::Approved {
            return Err(ServerError::Validation(format!(
                "pipeline requires an approved policy version (v{} is {:?})",
                req.policy_version, pv.state
            )));
        }
        if guard.pipelines.values().any(|p| p.name == req.name) {
            return Err(ServerError::Conflict(format!(
                "pipeline `{}` already exists",
                req.name
            )));
        }

        let pipeline = Pipeline {
            id: Uuid::new_v4(),
            name: req.name,
            connection_id: req.connection_id,
            sink_id: req.sink_id,
            policy_id: req.policy_id,
            policy_version: req.policy_version,
            target_mode: req.target_mode,
            schedule_cron: req.schedule_cron,
            created_by: actor.id(),
            created_at: Timestamp::now(),
        };
        guard.pipelines.insert(pipeline.id, pipeline.clone());
        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "pipeline.create".to_owned(),
            resource_kind: "pipeline".to_owned(),
            resource_id: pipeline.id.to_string(),
            metadata: json!({"name": pipeline.name, "policy_id": pipeline.policy_id, "policy_version": pipeline.policy_version}),
        })?;
        Ok(pipeline)
    }

    async fn dry_run_pipeline(&self, pipeline_id: Uuid) -> Result<DryRunResponse> {
        let guard = self.read()?;
        let pipeline = guard
            .pipelines
            .get(&pipeline_id)
            .ok_or(ServerError::NotFound {
                resource: "pipeline",
                id: pipeline_id.to_string(),
            })?;
        let conn = guard
            .connections
            .get(&pipeline.connection_id)
            .ok_or(ServerError::NotFound {
                resource: "connection",
                id: pipeline.connection_id.to_string(),
            })?;
        let pv = guard
            .policy_versions
            .get(&(pipeline.policy_id, pipeline.policy_version))
            .ok_or(ServerError::NotFound {
                resource: "policy_version",
                id: format!("{}:v{}", pipeline.policy_id, pipeline.policy_version),
            })?;
        let (mode, planned) = plan_deterministic_partitions(&conn.kind, pv, 4)?;
        let partition_ids: Vec<String> = planned.into_iter().map(|p| p.partition_id).collect();
        let partition_count = partition_ids.len();
        let estimated_rows = u64::try_from(partition_count)
            .unwrap_or(0)
            .saturating_mul(1000);
        let estimated_bytes = estimated_rows.saturating_mul(256);

        Ok(DryRunResponse {
            pipeline_id,
            read_mode: mode,
            partition_count,
            estimated_bytes,
            estimated_rows,
            partition_ids,
            warnings: Vec::new(),
        })
    }

    async fn start_run(
        &self,
        actor: &AuthUser,
        pipeline_id: Uuid,
        req: StartRunRequest,
    ) -> Result<Run> {
        let mut guard = self.write()?;
        let pipeline = guard
            .pipelines
            .get(&pipeline_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "pipeline",
                id: pipeline_id.to_string(),
            })?;
        let conn = guard
            .connections
            .get(&pipeline.connection_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "connection",
                id: pipeline.connection_id.to_string(),
            })?;
        let pv = guard
            .policy_versions
            .get(&(pipeline.policy_id, pipeline.policy_version))
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "policy_version",
                id: format!("{}:v{}", pipeline.policy_id, pipeline.policy_version),
            })?;

        if pv.state != PolicyVersionState::Approved {
            return Err(ServerError::Validation(
                "cannot start a run with an unapproved policy version".to_owned(),
            ));
        }

        let (read_mode, planned) =
            plan_deterministic_partitions(&conn.kind, &pv, req.partition_count.unwrap_or(4))?;

        // Collect referenced key versions (IDs/versions only, never key material).
        let mut key_versions = BTreeMap::new();
        for table in &pv.definition.tables {
            for col in &table.columns {
                if let Some(key_name) = &col.key_name {
                    let version = guard
                        .secrets
                        .values()
                        .find(|s| s.meta.name == *key_name)
                        .map(|s| s.meta.version)
                        .unwrap_or(1);
                    key_versions.insert(key_name.clone(), version);
                }
            }
        }

        let run_id = Uuid::new_v4();
        let stage_id = format!("stage_{}", run_id.simple());
        let mut created_partitions = Vec::with_capacity(planned.len());
        for planned_part in planned {
            let part = RunPartition {
                id: Uuid::new_v4(),
                run_id,
                partition_id: planned_part.partition_id,
                table_schema: planned_part.schema_name,
                table_name: planned_part.table_name,
                spec: planned_part.spec,
                status: PartitionStatus::Pending,
                lease_owner: None,
                lease_expires_at: None,
                attempts: 0,
                max_attempts: DEFAULT_MAX_ATTEMPTS,
                checkpoint: None,
                write_manifest: None,
                error_kind: None,
                error_detail: None,
            };
            guard.partitions.insert(part.id, part.clone());
            created_partitions.push(part);
        }

        let run = Run {
            id: run_id,
            pipeline_id,
            snapshot_id: req.snapshot_id,
            policy_version_id: pv.id,
            status: RunStatus::Planned,
            read_mode,
            stage_id: Some(stage_id),
            commit_id: None,
            key_versions,
            rows_in: 0,
            rows_out: 0,
            bytes_written: 0,
            triggered_by: actor.id(),
            started_at: Timestamp::now(),
            finished_at: None,
            partitions: created_partitions,
        };
        guard.runs.insert(run_id, run.clone());

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "run.start".to_owned(),
            resource_kind: "run".to_owned(),
            resource_id: run_id.to_string(),
            metadata: json!({
                "pipeline_id": pipeline_id,
                "policy_version_id": pv.id,
                "partition_count": run.partitions.len()
            }),
        })?;

        Ok(run)
    }

    async fn get_run(&self, run_id: Uuid) -> Result<Run> {
        let guard = self.read()?;
        let mut run = guard
            .runs
            .get(&run_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            })?;
        run.partitions = guard.run_partitions_for(run_id);
        Ok(run)
    }

    async fn commit_run(
        &self,
        actor: &AuthUser,
        run_id: Uuid,
        req: CommitRunRequest,
    ) -> Result<Run> {
        if req.commit_id.trim().is_empty() {
            return Err(ServerError::Validation(
                "commit_id must be non-empty".to_owned(),
            ));
        }
        let mut guard = self.write()?;
        let parts = guard.run_partitions_for(run_id);
        if parts.is_empty() {
            return Err(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            });
        }
        if !parts.iter().all(|p| p.status == PartitionStatus::Completed) {
            return Err(ServerError::Conflict(
                "cannot commit run until all partitions are completed".to_owned(),
            ));
        }

        {
            let run = guard.runs.get(&run_id).ok_or(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            })?;
            if matches!(run.status, RunStatus::Committed | RunStatus::Aborted) {
                return Err(ServerError::Conflict(format!(
                    "run `{run_id}` is already in terminal state {:?}",
                    run.status
                )));
            }
        }

        if !req.leak_scan_passed {
            guard.append_audit_locked(AuditEvent {
                actor_id: Some(actor.id()),
                actor_role: actor.primary_role_label(),
                action: "run.commit_rejected".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: run_id.to_string(),
                metadata: json!({
                    "commit_id": req.commit_id,
                    "leak_scan_passed": false,
                    "reason": "canary leak scan failed"
                }),
            })?;
            return Err(ServerError::Validation(
                "cannot commit run: canary leak scan failed".to_owned(),
            ));
        }

        let (policy_version_id, snapshot_id, key_versions, rows_in, rows_out) = {
            let run = guard.runs.get_mut(&run_id).ok_or(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            })?;
            run.status = RunStatus::Committed;
            run.commit_id = Some(req.commit_id.clone());
            run.finished_at = Some(Timestamp::now());
            (
                run.policy_version_id,
                run.snapshot_id,
                run.key_versions.clone(),
                run.rows_in,
                run.rows_out,
            )
        };

        let pv = guard
            .policy_versions
            .values()
            .find(|v| v.id == policy_version_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "policy_version",
                id: policy_version_id.to_string(),
            })?;

        let snapshot_hash = snapshot_id
            .and_then(|sid| guard.snapshots.get(&sid))
            .and_then(|s| s.content_hash.clone())
            .unwrap_or_else(|| pv.definition_hash.clone());

        let approver_ids: Vec<Uuid> = guard
            .approvals
            .get(&policy_version_id)
            .map(|list| {
                list.iter()
                    .filter(|a| a.decision == ApprovalDecision::Approved)
                    .map(|a| a.approver_id)
                    .collect()
            })
            .unwrap_or_default();

        let mut column_summary = Vec::new();
        for table in &pv.definition.tables {
            let table_ref = format!("{}.{}", table.schema_name, table.table_name);
            for col in &table.columns {
                column_summary.push(ComplianceColumnSummary {
                    table: table_ref.clone(),
                    column: col.column.clone(),
                    classification: col
                        .classification
                        .map(|c| c.as_str().to_owned())
                        .unwrap_or_else(|| "unclassified".to_owned()),
                    rule: col.action,
                });
            }
        }

        // Ensure default lineage edges exist for every exported column if workers did not send them.
        let lineage_entries = guard.lineage.entry(run_id).or_default();
        if lineage_entries.is_empty() {
            for table in &pv.definition.tables {
                let table_ref = format!("{}.{}", table.schema_name, table.table_name);
                for col in &table.columns {
                    if col.action == ColumnAction::Drop {
                        continue;
                    }
                    lineage_entries.push(LineageEdge {
                        id: Uuid::new_v4(),
                        run_id,
                        policy_version_id,
                        source_table: table_ref.clone(),
                        source_column: col.column.clone(),
                        rule: format!("{:?}", col.action).to_lowercase(),
                        dest_table: table_ref.clone(),
                        dest_column: col.column.clone(),
                        created_at: Timestamp::now(),
                    });
                }
            }
        }

        let mut report_hasher = Sha256::new();
        report_hasher.update(run_id.as_bytes());
        report_hasher.update(snapshot_hash.as_bytes());
        report_hasher.update(policy_version_id.as_bytes());
        report_hasher.update(rows_in.to_be_bytes());
        report_hasher.update(rows_out.to_be_bytes());
        let report_hash = hex::encode(report_hasher.finalize());

        let report = ComplianceReport {
            id: Uuid::new_v4(),
            run_id,
            snapshot_hash,
            policy_version_id,
            approver_ids,
            key_versions,
            column_summary,
            row_rule_hits: BTreeMap::new(),
            leak_scan_passed: req.leak_scan_passed,
            fuzzy_pages_measured: req.fuzzy_pages_measured,
            rows_in,
            rows_out,
            report_hash,
            created_at: Timestamp::now(),
        };
        guard.compliance_reports.insert(run_id, report.clone());

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "run.commit".to_owned(),
            resource_kind: "run".to_owned(),
            resource_id: run_id.to_string(),
            metadata: json!({
                "commit_id": req.commit_id,
                "compliance_report_id": report.id,
                "rows_in": rows_in,
                "rows_out": rows_out
            }),
        })?;

        let mut final_run = guard
            .runs
            .get(&run_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            })?;
        final_run.partitions = guard.run_partitions_for(run_id);
        Ok(final_run)
    }

    async fn abort_run(&self, actor: &AuthUser, run_id: Uuid, req: AbortRunRequest) -> Result<Run> {
        if req.reason.trim().is_empty() {
            return Err(ServerError::Validation(
                "abort reason must be non-empty".to_owned(),
            ));
        }
        let mut guard = self.write()?;
        {
            let run = guard.runs.get_mut(&run_id).ok_or(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            })?;
            if run.status == RunStatus::Committed {
                return Err(ServerError::Conflict(
                    "cannot abort an already committed run".to_owned(),
                ));
            }
            run.status = RunStatus::Aborted;
            run.finished_at = Some(Timestamp::now());
        }
        for part in guard.partitions.values_mut() {
            if part.run_id == run_id && part.status != PartitionStatus::Completed {
                part.lease_owner = None;
                part.lease_expires_at = None;
            }
        }
        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "run.abort".to_owned(),
            resource_kind: "run".to_owned(),
            resource_id: run_id.to_string(),
            metadata: json!({"reason": req.reason}),
        })?;

        let mut run = guard
            .runs
            .get(&run_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            })?;
        run.partitions = guard.run_partitions_for(run_id);
        Ok(run)
    }

    async fn get_compliance_report(&self, run_id: Uuid) -> Result<ComplianceReport> {
        let guard = self.read()?;
        guard
            .compliance_reports
            .get(&run_id)
            .cloned()
            .ok_or(ServerError::NotFound {
                resource: "compliance_report",
                id: run_id.to_string(),
            })
    }

    async fn get_lineage(&self, run_id: Uuid) -> Result<Vec<LineageEdge>> {
        let guard = self.read()?;
        if !guard.runs.contains_key(&run_id) {
            return Err(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            });
        }
        Ok(guard.lineage.get(&run_id).cloned().unwrap_or_default())
    }

    async fn lease_next_partition(
        &self,
        req: LeasePartitionRequest,
        now: Timestamp,
    ) -> Result<Option<RunPartition>> {
        if req.worker_id.trim().is_empty() {
            return Err(ServerError::Validation(
                "worker_id must be non-empty".to_owned(),
            ));
        }
        let ttl_secs = clamp_lease_ttl(req.lease_ttl_secs);
        let mut guard = self.write()?;

        // Pick deterministic earliest leaseable partition (pending OR expired lease) for active run.
        let mut candidates: Vec<(String, Uuid)> = guard
            .partitions
            .values()
            .filter(|p| {
                let run_active = guard
                    .runs
                    .get(&p.run_id)
                    .map(|r| matches!(r.status, RunStatus::Planned | RunStatus::Running))
                    .unwrap_or(false);
                let run_match = req.run_id.is_none_or(|rid| p.run_id == rid);
                let leaseable = p.status == PartitionStatus::Pending
                    || (p.status == PartitionStatus::Leased
                        && p.lease_expires_at.is_some_and(|exp| exp <= now));
                run_active && run_match && leaseable && p.attempts < p.max_attempts
            })
            .map(|p| (p.partition_id.clone(), p.id))
            .collect();
        candidates.sort_by(|a, b| a.0.cmp(&b.0));

        let Some(part_row_id) = candidates.first().map(|(_, id)| *id) else {
            return Ok(None);
        };

        let leased = {
            let part = guard
                .partitions
                .get_mut(&part_row_id)
                .ok_or(ServerError::NotFound {
                    resource: "run_partition",
                    id: part_row_id.to_string(),
                })?;
            part.status = PartitionStatus::Leased;
            part.lease_owner = Some(req.worker_id);
            part.lease_expires_at = Some(now + SignedDuration::from_secs(ttl_secs));
            part.attempts = part.attempts.saturating_add(1);
            part.clone()
        };

        if let Some(run) = guard.runs.get_mut(&leased.run_id)
            && run.status == RunStatus::Planned
        {
            run.status = RunStatus::Running;
        }

        Ok(Some(leased))
    }

    async fn heartbeat_partition(
        &self,
        partition_row_id: Uuid,
        req: HeartbeatRequest,
        now: Timestamp,
    ) -> Result<RunPartition> {
        let ttl_secs = clamp_lease_ttl(req.lease_ttl_secs);
        let mut guard = self.write()?;
        let part = guard
            .partitions
            .get_mut(&partition_row_id)
            .ok_or(ServerError::NotFound {
                resource: "run_partition",
                id: partition_row_id.to_string(),
            })?;
        if part.status != PartitionStatus::Leased
            || part.lease_owner.as_deref() != Some(req.worker_id.as_str())
        {
            return Err(ServerError::Conflict(
                "partition lease is no longer owned by this worker".to_owned(),
            ));
        }
        part.lease_expires_at = Some(now + SignedDuration::from_secs(ttl_secs));
        if req.checkpoint.is_some() {
            part.checkpoint = req.checkpoint;
        }
        Ok(part.clone())
    }

    async fn complete_partition(
        &self,
        partition_row_id: Uuid,
        req: CompletePartitionRequest,
    ) -> Result<RunPartition> {
        let mut guard = self.write()?;
        let (run_id, already_completed) = {
            let part = guard
                .partitions
                .get(&partition_row_id)
                .ok_or(ServerError::NotFound {
                    resource: "run_partition",
                    id: partition_row_id.to_string(),
                })?;
            if part.status == PartitionStatus::Completed
                && part.write_manifest.as_ref() == Some(&req.write_manifest)
            {
                return Ok(part.clone());
            }
            if part.status != PartitionStatus::Leased
                || part.lease_owner.as_deref() != Some(req.worker_id.as_str())
            {
                return Err(ServerError::Conflict(
                    "partition lease is not owned by this worker".to_owned(),
                ));
            }
            (part.run_id, false)
        };

        let completed = {
            let part =
                guard
                    .partitions
                    .get_mut(&partition_row_id)
                    .ok_or(ServerError::NotFound {
                        resource: "run_partition",
                        id: partition_row_id.to_string(),
                    })?;
            part.status = PartitionStatus::Completed;
            part.write_manifest = Some(req.write_manifest.clone());
            part.lease_owner = None;
            part.lease_expires_at = None;
            part.clone()
        };

        if !already_completed {
            let policy_version_id = if let Some(run) = guard.runs.get_mut(&run_id) {
                run.rows_in = run.rows_in.saturating_add(req.write_manifest.rows_in);
                run.rows_out = run.rows_out.saturating_add(req.write_manifest.rows_out);
                run.bytes_written = run
                    .bytes_written
                    .saturating_add(req.write_manifest.bytes_written);
                Some(run.policy_version_id)
            } else {
                None
            };

            if let Some(pvid) = policy_version_id
                && !req.lineage_edges.is_empty()
            {
                let entries = guard.lineage.entry(run_id).or_default();
                for edge in req.lineage_edges {
                    entries.push(LineageEdge {
                        id: Uuid::new_v4(),
                        run_id,
                        policy_version_id: pvid,
                        source_table: edge.source_table,
                        source_column: edge.source_column,
                        rule: edge.rule,
                        dest_table: edge.dest_table,
                        dest_column: edge.dest_column,
                        created_at: Timestamp::now(),
                    });
                }
            }
        }

        Ok(completed)
    }

    async fn fail_partition(
        &self,
        partition_row_id: Uuid,
        req: FailPartitionRequest,
    ) -> Result<RunPartition> {
        let mut guard = self.write()?;
        let (run_id, terminal_failure, updated) = {
            let part =
                guard
                    .partitions
                    .get_mut(&partition_row_id)
                    .ok_or(ServerError::NotFound {
                        resource: "run_partition",
                        id: partition_row_id.to_string(),
                    })?;
            if part.status != PartitionStatus::Leased
                || part.lease_owner.as_deref() != Some(req.worker_id.as_str())
            {
                return Err(ServerError::Conflict(
                    "partition lease is not owned by this worker".to_owned(),
                ));
            }
            let can_retry = req.retryable && part.attempts < part.max_attempts;
            part.status = if can_retry {
                PartitionStatus::Pending
            } else {
                PartitionStatus::Failed
            };
            part.lease_owner = None;
            part.lease_expires_at = None;
            part.error_kind = Some(req.error_kind);
            part.error_detail = Some(req.error_detail);
            (part.run_id, !can_retry, part.clone())
        };

        if terminal_failure && let Some(run) = guard.runs.get_mut(&run_id) {
            run.status = RunStatus::Failed;
            run.finished_at = Some(Timestamp::now());
        }

        Ok(updated)
    }

    async fn append_audit(&self, event: AuditEvent) -> Result<AuditEntry> {
        let mut guard = self.write()?;
        guard.append_audit_locked(event)
    }

    async fn list_audit(&self, params: AuditListParams) -> Result<AuditListResponse> {
        let effective_limit = params
            .limit
            .unwrap_or(DEFAULT_AUDIT_PAGE_LIMIT)
            .clamp(1, MAX_AUDIT_PAGE_LIMIT);
        let effective_offset = params.offset.unwrap_or(0);

        let (total, page_entries, checkpoint, captured_epoch, suffix, keys_map) = {
            let guard = self.read()?;
            let total = guard.audit_log.len();
            let start = effective_offset.min(total);
            let end = start.saturating_add(effective_limit).min(total);
            let page_entries = guard.audit_log[start..end].to_vec();

            let checkpoint = if guard.audit_checkpoint.verified_len <= total {
                guard.audit_checkpoint.clone()
            } else {
                AuditVerifyCheckpoint::default()
            };
            let captured_epoch = guard.audit_mutation_epoch;

            let (suffix, keys_map) = if checkpoint.verified_len < total {
                (
                    guard.audit_log[checkpoint.verified_len..total].to_vec(),
                    guard.pqc.audit_verifying_keys_map(),
                )
            } else {
                (Vec::new(), BTreeMap::new())
            };

            (
                total,
                page_entries,
                checkpoint,
                captured_epoch,
                suffix,
                keys_map,
            )
        };

        let (chain_valid, pqc_verified) = if suffix.is_empty() {
            (checkpoint.chain_valid, checkpoint.pqc_verified)
        } else {
            let permit = self.acquire_audit_verify_permit().await?;
            let start_seq = u64::try_from(checkpoint.verified_len)
                .ok()
                .and_then(|n| n.checked_add(1))
                .ok_or_else(|| ServerError::Internal("audit sequence overflow".to_owned()))?;
            let start_prev_hash = checkpoint.last_entry_hash.clone();
            let new_last_hash = suffix
                .last()
                .map(|e| e.entry_hash.clone())
                .unwrap_or_else(|| start_prev_hash.clone());
            let new_verified_len = checkpoint.verified_len.saturating_add(suffix.len());

            #[cfg(test)]
            let verify_hook = self.audit_verify_hook.clone();
            let verify = tokio::task::spawn_blocking(move || {
                // Hold the permit inside the blocking closure so cancelling the async request
                // future mid-verification cannot free the slot while O(N) ML-DSA-65 work runs.
                let _permit = permit;
                #[cfg(test)]
                if let Some(hook) = verify_hook {
                    hook.pause_in_blocking();
                }
                verify_chain_segment_with_pqc(&suffix, start_seq, &start_prev_hash, &keys_map)
            })
            .await
            .map_err(|e| ServerError::Internal(format!("audit verification task failed: {e}")))?;

            let combined_chain_valid = checkpoint.chain_valid && verify.chain_valid;
            let combined_pqc_verified =
                combined_chain_valid && checkpoint.pqc_verified && verify.pqc_signatures_valid;

            {
                let mut guard = self.write()?;
                if guard.audit_mutation_epoch == captured_epoch
                    && guard.audit_log.len() >= new_verified_len
                    && (guard.audit_checkpoint.verified_len > guard.audit_log.len()
                        || guard.audit_checkpoint.verified_len < new_verified_len)
                {
                    guard.audit_checkpoint = AuditVerifyCheckpoint {
                        verified_len: new_verified_len,
                        last_entry_hash: new_last_hash,
                        chain_valid: combined_chain_valid,
                        pqc_verified: combined_pqc_verified,
                    };
                }
            }

            (combined_chain_valid, combined_pqc_verified)
        };

        let has_more = effective_offset.saturating_add(page_entries.len()) < total;
        Ok(AuditListResponse {
            chain_valid,
            pqc_verified,
            entries: page_entries,
            total: u64::try_from(total).unwrap_or(u64::MAX),
            limit: u64::try_from(effective_limit).unwrap_or(u64::MAX),
            offset: u64::try_from(effective_offset).unwrap_or(u64::MAX),
            has_more,
        })
    }

    async fn verify_audit_log(&self) -> Result<AuditVerifyResponse> {
        let permit = self.acquire_audit_verify_permit().await?;
        let (entries, keys_map, captured_epoch) = {
            let guard = self.read()?;
            (
                guard.audit_log.clone(),
                guard.pqc.audit_verifying_keys_map(),
                guard.audit_mutation_epoch,
            )
        };

        let checked_len = entries.len();
        let last_hash = entries
            .last()
            .map(|e| e.entry_hash.clone())
            .unwrap_or_else(|| GENESIS_PREV_HASH.to_owned());

        #[cfg(test)]
        let verify_hook = self.audit_verify_hook.clone();
        let verify = tokio::task::spawn_blocking(move || {
            // Hold the permit inside the blocking closure so cancelling the async request
            // future mid-verification cannot free the slot while O(N) ML-DSA-65 work runs.
            let _permit = permit;
            #[cfg(test)]
            if let Some(hook) = verify_hook {
                hook.pause_in_blocking();
            }
            verify_chain_with_pqc(&entries, &keys_map)
        })
        .await
        .map_err(|e| ServerError::Internal(format!("audit verification task failed: {e}")))?;

        {
            let mut guard = self.write()?;
            if guard.audit_mutation_epoch == captured_epoch
                && guard.audit_log.len() >= checked_len
                && (guard.audit_checkpoint.verified_len > guard.audit_log.len()
                    || guard.audit_checkpoint.verified_len < checked_len)
            {
                guard.audit_checkpoint = AuditVerifyCheckpoint {
                    verified_len: checked_len,
                    last_entry_hash: last_hash,
                    chain_valid: verify.chain_valid,
                    pqc_verified: verify.pqc_signatures_valid,
                };
            }
        }

        Ok(verify)
    }

    async fn render_duckdb_views(&self, sink_ref: &str) -> Result<String> {
        let guard = self.read()?;
        let sink = guard
            .sinks
            .values()
            .find(|s| s.name == sink_ref || s.id.to_string() == sink_ref)
            .ok_or(ServerError::NotFound {
                resource: "sink",
                id: sink_ref.to_owned(),
            })?;

        let base_url = sink
            .object_store_url
            .as_deref()
            .unwrap_or("s3://unbak-lake/warehouse");

        let tables: Vec<(String, String)> = guard
            .policies
            .values()
            .filter(|p| p.sink_id == sink.id)
            .filter_map(|p| {
                guard
                    .policy_versions
                    .range((p.id, 0)..=(p.id, u32::MAX))
                    .filter(|(_, pv)| pv.state == PolicyVersionState::Approved)
                    .max_by_key(|((_, v), _)| *v)
                    .map(|(_, pv)| {
                        pv.definition
                            .tables
                            .iter()
                            .map(|t| (t.schema_name.clone(), t.table_name.clone()))
                            .collect::<Vec<_>>()
                    })
            })
            .flatten()
            .collect();

        render_duckdb_views_sql(&sink.name, base_url, &tables)
    }

    async fn pqc_public_keys(&self) -> Result<PqcPublicKeysResponse> {
        let guard = self.read()?;
        Ok(guard.pqc.public_keys_response())
    }

    async fn decrypt_pqc_credential(
        &self,
        aad: &str,
        envelope: &PqcEncryptedEnvelope,
    ) -> Result<ZeroizingSecret> {
        let guard = self.read()?;
        let secret_bytes = decapsulate_open(&guard.pqc.credential_kem, aad.as_bytes(), envelope)
            .map_err(|e| {
                ServerError::Validation(format!(
                    "failed to decapsulate ML-KEM-768 credential envelope (refresh /api/crypto/pqc-keys if rotated): {e}"
                ))
            })?;
        let text = String::from_utf8(secret_bytes.expose_secret().to_vec()).map_err(|_| {
            ServerError::Validation("decrypted credential is not valid UTF-8".to_owned())
        })?;
        Ok(secret_string(text))
    }

    async fn mint_pqc_session_token(
        &self,
        user_id: Uuid,
        _name: &str,
        expires_at: Timestamp,
    ) -> Result<ZeroizingSecret> {
        let mut guard = self.write()?;
        if !guard.users.contains_key(&user_id) {
            return Err(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            });
        }
        let (token, _sig) = mint_pqc_bearer_token(&guard.pqc.token_signing, user_id, expires_at)?;
        let token_hash = hash_bearer_token(&token);
        guard.insert_token_locked(user_id, token_hash, expires_at);
        Ok(token)
    }

    async fn verify_pqc_token(&self, token: &ZeroizingSecret) -> Result<Uuid> {
        let guard = self.read()?;
        let keys = guard.pqc.token_verifying_keys();
        verify_pqc_bearer_token(token, &keys)
    }

    async fn rotate_pqc_keys(
        &self,
        actor: &AuthUser,
        req: RotatePqcKeysRequest,
    ) -> Result<PqcPublicKeysResponse> {
        if req.reason.trim().is_empty() {
            return Err(ServerError::Validation(
                "rotation reason must be non-empty".to_owned(),
            ));
        }
        if !req.rotate_kem && !req.rotate_signing {
            return Err(ServerError::Validation(
                "at least one of rotate_kem or rotate_signing must be true".to_owned(),
            ));
        }

        let mut guard = self.write()?;
        let now = Timestamp::now();

        if req.rotate_kem {
            let next_ver = guard.pqc.kem_version.saturating_add(1);
            let next_id = format!("pqc-kem-v{next_ver}");
            let next_kem = MlKem768Keypair::generate(&next_id)
                .map_err(|e| ServerError::Crypto(format!("ML-KEM-768 rotation failed: {e}")))?;
            guard.pqc.kem_version = next_ver;
            guard.pqc.credential_kem = next_kem;
            guard.pqc.credential_kem_created_at = now;
        }

        if req.rotate_signing {
            let mut retired_audit = guard.pqc.audit_signing_summary();
            retired_audit.active = false;
            retired_audit.rotated_at = Some(now);
            guard.pqc.retired_signing_keys.push(retired_audit);

            let mut retired_token = guard.pqc.token_signing_summary();
            retired_token.active = false;
            retired_token.rotated_at = Some(now);
            guard.pqc.retired_signing_keys.push(retired_token);

            let next_ver = guard.pqc.sig_version.saturating_add(1);
            let next_audit =
                MlDsa65Keypair::generate(format!("pqc-audit-v{next_ver}")).map_err(|e| {
                    ServerError::Crypto(format!("ML-DSA-65 audit rotation failed: {e}"))
                })?;
            let next_token =
                MlDsa65Keypair::generate(format!("pqc-token-v{next_ver}")).map_err(|e| {
                    ServerError::Crypto(format!("ML-DSA-65 token rotation failed: {e}"))
                })?;

            guard.pqc.sig_version = next_ver;
            guard.pqc.audit_signing = next_audit;
            guard.pqc.audit_signing_created_at = now;
            guard.pqc.token_signing = next_token;
            guard.pqc.token_signing_created_at = now;
        }

        let summary = guard.pqc.public_keys_response();
        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "pqc.keys.rotate".to_owned(),
            resource_kind: "pqc_key".to_owned(),
            resource_id: summary.audit_signing.key_id.clone(),
            metadata: json!({
                "reason": req.reason,
                "rotate_kem": req.rotate_kem,
                "rotate_signing": req.rotate_signing,
                "credential_kem_key_id": summary.credential_kem.key_id,
                "audit_signing_key_id": summary.audit_signing.key_id,
                "token_signing_key_id": summary.token_signing.key_id,
                "high_risk": true
            }),
        })?;
        Ok(summary)
    }

    async fn list_users(&self) -> Result<Vec<UserProfile>> {
        let guard = self.read()?;
        let mut users: Vec<UserProfile> = guard
            .users
            .values()
            .map(|u| guard.user_profile(u))
            .collect();
        users.sort_by(|a, b| a.username.cmp(&b.username));
        Ok(users)
    }

    async fn get_user(&self, user_id: Uuid) -> Result<UserProfile> {
        let guard = self.read()?;
        guard
            .users
            .get(&user_id)
            .map(|u| guard.user_profile(u))
            .ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })
    }

    async fn create_user_admin(
        &self,
        actor: &AuthUser,
        username: String,
        display_name: String,
        password_hash: String,
        roles: Vec<String>,
        permission_overrides: Vec<PermissionOverride>,
        pqc_transport: &str,
    ) -> Result<UserProfile> {
        let trimmed_user = username.trim();
        validate_username(trimmed_user)?;
        let trimmed_display = display_name.trim();
        if trimmed_display.is_empty() {
            return Err(ServerError::Validation(
                "display_name must be non-empty".to_owned(),
            ));
        }
        validate_unique_overrides(&permission_overrides)?;

        let mut guard = self.write()?;
        if guard.users.values().any(|u| u.username == trimmed_user) {
            return Err(ServerError::Conflict(format!(
                "username `{trimmed_user}` already exists"
            )));
        }
        let validated_roles = guard.validate_roles_exist(&roles)?;

        let stored = StoredUser {
            id: Uuid::new_v4(),
            username: trimmed_user.to_owned(),
            display_name: trimmed_display.to_owned(),
            roles: validated_roles,
            permission_overrides,
            active: true,
            created_at: Timestamp::now(),
            password_hash: secret_string(password_hash),
        };
        let profile = guard.user_profile(&stored);
        let high_risk = profile.permissions.iter().any(|p| p.is_high_risk());
        guard.users.insert(stored.id, stored);

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "user.create".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: profile.id.to_string(),
            metadata: json!({
                "username": profile.username,
                "roles": profile.roles,
                "override_count": profile.permission_overrides.len(),
                "transport_crypto": pqc_transport,
                "high_risk": high_risk
            }),
        })?;
        Ok(profile)
    }

    async fn update_user(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
        req: UpdateUserRequest,
    ) -> Result<UserProfile> {
        if let Some(ref overrides) = req.permission_overrides {
            validate_unique_overrides(overrides)?;
        }

        let mut guard = self.write()?;
        let (prev_active, prev_roles, prev_overrides, prev_perms, username) = {
            let existing = guard.users.get(&user_id).ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })?;
            let perms = guard.effective_permissions_for(
                &existing.roles,
                &existing.permission_overrides,
                None,
            );
            (
                existing.active,
                existing.roles.clone(),
                existing.permission_overrides.clone(),
                perms,
                existing.username.clone(),
            )
        };

        let next_active = req.active.unwrap_or(prev_active);
        let next_roles = match req.roles {
            Some(ref r) => guard.validate_roles_exist(r)?,
            None => prev_roles,
        };
        let next_overrides = req.permission_overrides.unwrap_or(prev_overrides);
        let next_perms = guard.effective_permissions_for(&next_roles, &next_overrides, None);

        // Guardrail 1: Self-lockout protection.
        if user_id == actor.id() {
            if !next_active {
                return Err(ServerError::Conflict(
                    "self-lockout protection: cannot deactivate your own account".to_owned(),
                ));
            }
            if !has_full_admin_permissions(&next_perms) {
                return Err(ServerError::Conflict(
                    "self-lockout protection: cannot remove your own users:manage or roles:manage permissions".to_owned(),
                ));
            }
        }

        // Guardrail 2: Last-active-admin lockout protection.
        let current_admins = guard.count_active_full_admins(None, None, None);
        if current_admins > 0 {
            let remaining_admins = guard.count_active_full_admins(
                None,
                Some((user_id, next_active, &next_roles, &next_overrides)),
                None,
            );
            if remaining_admins == 0 {
                return Err(ServerError::Conflict(
                    "last-admin protection: at least one active user with users:manage and roles:manage must remain".to_owned(),
                ));
            }
        }

        if let Some(ref dn) = req.display_name
            && dn.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "display_name must be non-empty".to_owned(),
            ));
        }

        let downgraded = !next_active || prev_perms.iter().any(|old_p| !next_perms.contains(old_p));
        let newly_granted_high_risk = next_perms
            .iter()
            .any(|p| p.is_high_risk() && !prev_perms.contains(p));

        if let Some(u) = guard.users.get_mut(&user_id) {
            if let Some(dn) = req.display_name {
                u.display_name = dn.trim().to_owned();
            }
            u.active = next_active;
            u.roles = next_roles;
            u.permission_overrides = next_overrides;
        }

        let revoked_sessions = if downgraded {
            guard.revoke_user_tokens_locked(user_id)
        } else {
            0
        };

        let updated = guard
            .users
            .get(&user_id)
            .map(|u| guard.user_profile(u))
            .ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })?;

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "user.update".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: user_id.to_string(),
            metadata: json!({
                "username": username,
                "active": updated.active,
                "roles": updated.roles,
                "override_count": updated.permission_overrides.len(),
                "revoked_sessions": revoked_sessions,
                "high_risk": newly_granted_high_risk
            }),
        })?;
        Ok(updated)
    }

    async fn reset_user_password(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
        password_hash: String,
        pqc_transport: &str,
    ) -> Result<RevokeSessionsResponse> {
        let mut guard = self.write()?;
        let username = {
            let user = guard.users.get_mut(&user_id).ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })?;
            user.password_hash = secret_string(password_hash);
            user.username.clone()
        };
        let revoked_count = guard.revoke_user_tokens_locked(user_id);

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "user.password_reset".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: user_id.to_string(),
            metadata: json!({
                "username": username,
                "revoked_sessions": revoked_count,
                "transport_crypto": pqc_transport,
                "high_risk": true
            }),
        })?;

        Ok(RevokeSessionsResponse {
            user_id,
            revoked_count,
        })
    }

    async fn revoke_user_sessions(
        &self,
        actor: &AuthUser,
        user_id: Uuid,
    ) -> Result<RevokeSessionsResponse> {
        let mut guard = self.write()?;
        let username = guard
            .users
            .get(&user_id)
            .map(|u| u.username.clone())
            .ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })?;
        let revoked_count = guard.revoke_user_tokens_locked(user_id);

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "user.sessions_revoke".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: user_id.to_string(),
            metadata: json!({
                "username": username,
                "revoked_count": revoked_count
            }),
        })?;

        Ok(RevokeSessionsResponse {
            user_id,
            revoked_count,
        })
    }

    async fn delete_user(&self, actor: &AuthUser, user_id: Uuid) -> Result<DeleteUserResponse> {
        if user_id == actor.id() {
            return Err(ServerError::Conflict(
                "self-lockout protection: cannot delete your own account".to_owned(),
            ));
        }

        let mut guard = self.write()?;
        let existing_username = guard
            .users
            .get(&user_id)
            .map(|u| u.username.clone())
            .ok_or(ServerError::NotFound {
                resource: "user",
                id: user_id.to_string(),
            })?;

        let current_admins = guard.count_active_full_admins(None, None, None);
        if current_admins > 0 && guard.count_active_full_admins(Some(user_id), None, None) == 0 {
            return Err(ServerError::Conflict(
                "last-admin protection: cannot delete the last active administrator".to_owned(),
            ));
        }

        let revoked = guard.revoke_user_tokens_locked(user_id);
        guard.users.remove(&user_id);

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "user.delete".to_owned(),
            resource_kind: "user".to_owned(),
            resource_id: user_id.to_string(),
            metadata: json!({
                "username": existing_username,
                "revoked_sessions": revoked,
                "high_risk": true
            }),
        })?;

        Ok(DeleteUserResponse {
            user_id,
            deleted: true,
        })
    }

    async fn list_roles(&self) -> Result<Vec<RoleRecord>> {
        let guard = self.read()?;
        let mut roles: Vec<RoleRecord> =
            guard.roles.values().map(|r| guard.role_record(r)).collect();
        roles.sort_by(|a, b| {
            b.built_in
                .cmp(&a.built_in)
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(roles)
    }

    async fn create_role(&self, actor: &AuthUser, req: CreateRoleRequest) -> Result<RoleRecord> {
        let slug = req.name.trim();
        validate_role_slug(slug)?;
        let display_name = req.display_name.trim();
        if display_name.is_empty() {
            return Err(ServerError::Validation(
                "role display_name must be non-empty".to_owned(),
            ));
        }
        let perms = dedup_permissions(&req.permissions);
        if perms.is_empty() {
            return Err(ServerError::Validation(
                "role must grant at least one permission".to_owned(),
            ));
        }

        let mut guard = self.write()?;
        if guard.roles.values().any(|r| r.name == slug) {
            return Err(ServerError::Conflict(format!(
                "role `{slug}` already exists"
            )));
        }

        let now = Timestamp::now();
        let high_risk = perms.iter().any(|p| p.is_high_risk());
        let stored = StoredRole {
            id: Uuid::new_v4(),
            name: slug.to_owned(),
            display_name: display_name.to_owned(),
            description: req.description.trim().to_owned(),
            built_in: false,
            permissions: perms,
            created_at: now,
            updated_at: now,
        };
        let record = guard.role_record(&stored);
        guard.roles.insert(stored.id, stored);

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "role.create".to_owned(),
            resource_kind: "role".to_owned(),
            resource_id: record.id.to_string(),
            metadata: json!({
                "name": record.name,
                "permissions": record.permissions,
                "high_risk": high_risk
            }),
        })?;
        Ok(record)
    }

    async fn update_role(
        &self,
        actor: &AuthUser,
        role_id: Uuid,
        req: UpdateRoleRequest,
    ) -> Result<RoleRecord> {
        let mut guard = self.write()?;
        let (role_name, prev_perms) = {
            let role = guard.roles.get(&role_id).ok_or(ServerError::NotFound {
                resource: "role",
                id: role_id.to_string(),
            })?;
            (role.name.clone(), role.permissions.clone())
        };

        if let Some(ref dn) = req.display_name
            && dn.trim().is_empty()
        {
            return Err(ServerError::Validation(
                "role display_name must be non-empty".to_owned(),
            ));
        }

        let mut revoked_sessions_total: u32 = 0;
        let mut newly_granted_high_risk = false;

        if let Some(ref raw_perms) = req.permissions {
            let next_perms = dedup_permissions(raw_perms);
            if next_perms.is_empty() {
                return Err(ServerError::Validation(
                    "role must retain at least one permission".to_owned(),
                ));
            }
            if role_name == Role::Admin.as_str() && !has_full_admin_permissions(&next_perms) {
                return Err(ServerError::Validation(
                    "built-in admin role must retain users:manage and roles:manage permissions"
                        .to_owned(),
                ));
            }

            let current_admins = guard.count_active_full_admins(None, None, None);
            if current_admins > 0
                && guard.count_active_full_admins(None, None, Some((role_id, &next_perms))) == 0
            {
                return Err(ServerError::Conflict(
                    "last-admin protection: editing this role would leave zero active administrators"
                        .to_owned(),
                ));
            }

            let shrunk = prev_perms.iter().any(|p| !next_perms.contains(p));
            newly_granted_high_risk = next_perms
                .iter()
                .any(|p| p.is_high_risk() && !prev_perms.contains(p));

            if let Some(role) = guard.roles.get_mut(&role_id) {
                role.permissions = next_perms;
                role.updated_at = Timestamp::now();
            }

            if shrunk {
                let affected_users: Vec<Uuid> = guard
                    .users
                    .values()
                    .filter(|u| u.roles.iter().any(|r| r == &role_name))
                    .map(|u| u.id)
                    .collect();
                for uid in affected_users {
                    revoked_sessions_total =
                        revoked_sessions_total.saturating_add(guard.revoke_user_tokens_locked(uid));
                }
            }
        }

        if let Some(role) = guard.roles.get_mut(&role_id) {
            if let Some(dn) = req.display_name {
                role.display_name = dn.trim().to_owned();
                role.updated_at = Timestamp::now();
            }
            if let Some(desc) = req.description {
                role.description = desc.trim().to_owned();
                role.updated_at = Timestamp::now();
            }
        }

        let updated = guard
            .roles
            .get(&role_id)
            .map(|r| guard.role_record(r))
            .ok_or(ServerError::NotFound {
                resource: "role",
                id: role_id.to_string(),
            })?;

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "role.update".to_owned(),
            resource_kind: "role".to_owned(),
            resource_id: role_id.to_string(),
            metadata: json!({
                "name": updated.name,
                "permissions": updated.permissions,
                "revoked_sessions": revoked_sessions_total,
                "high_risk": newly_granted_high_risk
            }),
        })?;
        Ok(updated)
    }

    async fn delete_role(&self, actor: &AuthUser, role_id: Uuid) -> Result<DeleteRoleResponse> {
        let mut guard = self.write()?;
        let (role_name, built_in) = {
            let role = guard.roles.get(&role_id).ok_or(ServerError::NotFound {
                resource: "role",
                id: role_id.to_string(),
            })?;
            (role.name.clone(), role.built_in)
        };

        if built_in {
            return Err(ServerError::Conflict(format!(
                "built-in role `{role_name}` cannot be deleted"
            )));
        }

        let assigned_count = guard
            .users
            .values()
            .filter(|u| u.roles.iter().any(|r| r == &role_name))
            .count();
        if assigned_count > 0 {
            return Err(ServerError::Conflict(format!(
                "role `{role_name}` is still assigned to {assigned_count} user(s); reassign them before deleting"
            )));
        }

        guard.roles.remove(&role_id);

        guard.append_audit_locked(AuditEvent {
            actor_id: Some(actor.id()),
            actor_role: actor.primary_role_label(),
            action: "role.delete".to_owned(),
            resource_kind: "role".to_owned(),
            resource_id: role_id.to_string(),
            metadata: json!({
                "name": role_name
            }),
        })?;

        Ok(DeleteRoleResponse {
            role_id,
            deleted: true,
        })
    }
}

fn dedup_permissions(perms: &[Permission]) -> Vec<Permission> {
    let set: BTreeSet<Permission> = perms.iter().copied().collect();
    set.into_iter().collect()
}

fn validate_unique_overrides(overrides: &[PermissionOverride]) -> Result<()> {
    let mut seen = BTreeSet::new();
    for ov in overrides {
        if !seen.insert(ov.permission) {
            return Err(ServerError::Validation(format!(
                "duplicate permission override for `{}`",
                ov.permission.as_str()
            )));
        }
        // Keep clippy aware PermissionEffect variants are validated via serde.
        let _ = matches!(ov.effect, PermissionEffect::Grant | PermissionEffect::Deny);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{hash_password_async, secret_string};
    use crate::models::{
        ClassificationLabel, PolicyColumnRule, PolicyDefinition, PolicyEnvironment,
        PolicyTableRule, Role, TargetMode,
    };

    async fn mk_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
        let pw = secret_string("synthetic-pw-123");
        let hash = hash_password_async(pw).await.expect("hash");
        let profile = store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: username.to_owned(),
                password_hash: hash,
                roles,
            })
            .await
            .expect("create user");
        AuthUser { profile }
    }

    #[tokio::test]
    async fn lease_queue_reclaims_expired_leases_and_is_idempotent_on_complete() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        let steward = mk_user(&store, "steward", vec![Role::DataSteward]).await;
        let approver = mk_user(&store, "approver", vec![Role::Approver]).await;

        let conn = store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: "src-bak".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn");
        let sink = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: "ch-dev".to_owned(),
                    kind: "clickhouse".to_owned(),
                    object_store_url: None,
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("sink");

        let policy = store
            .create_policy(
                &steward,
                CreatePolicyRequest {
                    name: "patients-lower".to_owned(),
                    description: "lower env".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("policy");

        let pv = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: PolicyDefinition {
                        tables: vec![PolicyTableRule {
                            schema_name: "dbo".to_owned(),
                            table_name: "patients".to_owned(),
                            entity_type: Some("patient".to_owned()),
                            entity_key_column: Some("patient_id".to_owned()),
                            columns: vec![
                                PolicyColumnRule {
                                    column: "patient_id".to_owned(),
                                    classification: Some(ClassificationLabel::PhiDirect),
                                    action: ColumnAction::Tokenize,
                                    entity_type: Some("patient".to_owned()),
                                    key_name: Some("tok-key".to_owned()),
                                },
                                PolicyColumnRule {
                                    column: "status".to_owned(),
                                    classification: Some(ClassificationLabel::Public),
                                    action: ColumnAction::Keep,
                                    entity_type: None,
                                    key_name: None,
                                },
                            ],
                            rows: vec![],
                        }],
                    },
                },
            )
            .await
            .expect("pv");

        store
            .submit_policy_version(&steward, policy.id, pv.version)
            .await
            .expect("submit");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                pv.version,
                ApprovalDecisionRequest {
                    comment: "approved".to_owned(),
                },
            )
            .await
            .expect("approve");

        let pipeline = store
            .create_pipeline(
                &op,
                CreatePipelineRequest {
                    name: "pipe-1".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    policy_id: policy.id,
                    policy_version: pv.version,
                    target_mode: TargetMode::Lake,
                    schedule_cron: None,
                },
            )
            .await
            .expect("pipeline");

        let run = store
            .start_run(
                &op,
                pipeline.id,
                StartRunRequest {
                    snapshot_id: None,
                    partition_count: Some(1),
                },
            )
            .await
            .expect("run");
        assert_eq!(run.partitions.len(), 1);

        let t0 = Timestamp::now();
        let leased = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-a".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(10),
                },
                t0,
            )
            .await
            .expect("lease")
            .expect("some partition");
        assert_eq!(leased.lease_owner.as_deref(), Some("worker-a"));
        assert_eq!(leased.attempts, 1);

        // Before expiry, another worker gets None.
        let none = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(10),
                },
                t0 + SignedDuration::from_secs(5),
            )
            .await
            .expect("lease");
        assert!(none.is_none());

        // After expiry, worker-b reclaims the partition!
        let reclaimed = store
            .lease_next_partition(
                LeasePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    run_id: Some(run.id),
                    lease_ttl_secs: Some(30),
                },
                t0 + SignedDuration::from_secs(11),
            )
            .await
            .expect("reclaim")
            .expect("reclaimed partition");
        assert_eq!(reclaimed.id, leased.id);
        assert_eq!(reclaimed.lease_owner.as_deref(), Some("worker-b"));
        assert_eq!(reclaimed.attempts, 2);

        // Idempotent completion: calling twice with the same manifest succeeds and counts rows once.
        let manifest = crate::models::PartitionWriteManifest {
            partition_id: reclaimed.partition_id.clone(),
            rows_in: 100,
            rows_out: 100,
            bytes_written: 4096,
            artifact_ids: vec!["block-1".to_owned()],
        };
        store
            .complete_partition(
                reclaimed.id,
                CompletePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    write_manifest: manifest.clone(),
                    lineage_edges: vec![],
                },
            )
            .await
            .expect("complete 1");
        store
            .complete_partition(
                reclaimed.id,
                CompletePartitionRequest {
                    worker_id: "worker-b".to_owned(),
                    write_manifest: manifest,
                    lineage_edges: vec![],
                },
            )
            .await
            .expect("complete 2 idempotent");

        let final_run = store.get_run(run.id).await.expect("get run");
        assert_eq!(final_run.rows_in, 100);
        assert_eq!(final_run.rows_out, 100);
        assert_eq!(final_run.bytes_written, 4096);
    }

    #[tokio::test]
    async fn tamper_detection_flags_modified_audit_log() {
        let store = InMemoryStore::new();
        let op = mk_user(&store, "op", vec![Role::Operator]).await;
        store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: "c1".to_owned(),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn");

        assert!(
            store
                .list_audit(AuditListParams::default())
                .await
                .expect("audit")
                .chain_valid
        );
        store.tamper_audit_for_test(0, "tampered.action");
        assert!(
            !store
                .list_audit(AuditListParams::default())
                .await
                .expect("audit")
                .chain_valid
        );
    }

    #[tokio::test]
    async fn list_audit_pagination_clamping_and_incremental_checkpoint() {
        let store = InMemoryStore::new();
        let steward = mk_user(&store, "steward.page", vec![Role::DataSteward]).await;

        for idx in 0..12 {
            store
                .upsert_doc(
                    &steward,
                    UpsertDocRequest {
                        object_kind: DocObjectKind::Table,
                        object_ref: format!("dbo.page_table_{idx}"),
                        description: format!("Page table {idx}"),
                        owner: None,
                        tags: vec![],
                    },
                )
                .await
                .expect("upsert doc");
        }

        let page1 = store
            .list_audit(AuditListParams {
                limit: Some(5),
                offset: Some(0),
            })
            .await
            .expect("page 1");
        assert!(page1.chain_valid);
        assert!(page1.pqc_verified);
        assert_eq!(page1.total, 12);
        assert_eq!(page1.limit, 5);
        assert_eq!(page1.offset, 0);
        assert!(page1.has_more);
        assert_eq!(page1.entries.len(), 5);
        assert_eq!(page1.entries[0].seq, 1);
        assert_eq!(page1.entries[4].seq, 5);

        let page3 = store
            .list_audit(AuditListParams {
                limit: Some(5),
                offset: Some(10),
            })
            .await
            .expect("page 3");
        assert!(page3.chain_valid);
        assert!(page3.pqc_verified);
        assert_eq!(page3.total, 12);
        assert!(!page3.has_more);
        assert_eq!(page3.entries.len(), 2);
        assert_eq!(page3.entries[0].seq, 11);
        assert_eq!(page3.entries[1].seq, 12);

        // Out-of-bounds offset and clamped limit bounds.
        let clamped_low = store
            .list_audit(AuditListParams {
                limit: Some(0),
                offset: Some(999),
            })
            .await
            .expect("clamped low");
        assert_eq!(clamped_low.limit, 1);
        assert!(clamped_low.entries.is_empty());
        assert!(!clamped_low.has_more);

        let clamped_high = store
            .list_audit(AuditListParams {
                limit: Some(MAX_AUDIT_PAGE_LIMIT + 100),
                offset: Some(0),
            })
            .await
            .expect("clamped high");
        assert_eq!(
            clamped_high.limit,
            u64::try_from(MAX_AUDIT_PAGE_LIMIT).unwrap_or(u64::MAX)
        );
        assert_eq!(clamped_high.entries.len(), 12);

        // Appending new entries advances the checkpoint incrementally.
        for idx in 12..14 {
            store
                .upsert_doc(
                    &steward,
                    UpsertDocRequest {
                        object_kind: DocObjectKind::Table,
                        object_ref: format!("dbo.page_table_{idx}"),
                        description: format!("Page table {idx}"),
                        owner: None,
                        tags: vec![],
                    },
                )
                .await
                .expect("upsert doc");
        }
        let after_append = store
            .list_audit(AuditListParams {
                limit: Some(5),
                offset: Some(10),
            })
            .await
            .expect("after append");
        assert!(after_append.chain_valid);
        assert!(after_append.pqc_verified);
        assert_eq!(after_append.total, 14);
        assert_eq!(after_append.entries.len(), 4);

        // Tampering an already-checkpointed entry invalidates the checkpoint.
        store.tamper_audit_for_test(0, "tampered.action");
        let tampered = store
            .list_audit(AuditListParams {
                limit: Some(5),
                offset: Some(0),
            })
            .await
            .expect("after tamper");
        assert!(!tampered.chain_valid);
        assert!(!tampered.pqc_verified);
    }

    #[tokio::test]
    async fn audit_verify_semaphore_returns_too_many_requests_when_saturated() {
        let store = InMemoryStore::with_audit_verify_limits_for_test(1, Duration::from_millis(25));
        let steward = mk_user(&store, "steward.limit", vec![Role::DataSteward]).await;

        store
            .upsert_doc(
                &steward,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.limit_test".to_owned(),
                    description: "Limit test".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("upsert doc");

        let held_permit = store
            .audit_verify_semaphore
            .clone()
            .acquire_owned()
            .await
            .expect("acquire test permit");

        let verify_err = store
            .verify_audit_log()
            .await
            .expect_err("saturated verify must return 429");
        assert!(matches!(verify_err, ServerError::TooManyRequests(_)));

        let list_err = store
            .list_audit(AuditListParams::default())
            .await
            .expect_err("saturated cold list_audit must return 429");
        assert!(matches!(list_err, ServerError::TooManyRequests(_)));

        drop(held_permit);

        let verify_ok = store.verify_audit_log().await.expect("verify after drop");
        assert!(verify_ok.chain_valid);
        assert!(verify_ok.pqc_signatures_valid);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn audit_verify_permit_stays_held_when_future_cancelled_mid_verification() {
        let all_permits =
            u32::try_from(MAX_CONCURRENT_AUDIT_VERIFICATIONS).expect("max concurrent fits u32");

        // 1. Cancellation safety for verify_audit_log
        let verify_hook = Arc::new(AuditVerifyTestHook::default());
        let store = InMemoryStore::with_audit_verify_hook_for_test(Arc::clone(&verify_hook));
        let steward = mk_user(&store, "steward.cancel.verify", vec![Role::DataSteward]).await;
        store
            .upsert_doc(
                &steward,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.cancel_verify_test".to_owned(),
                    description: "Cancel verify test".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("upsert doc");

        let store_verify = store.clone();
        let verify_handle = tokio::spawn(async move { store_verify.verify_audit_log().await });
        verify_hook.wait_until_entered().await;

        assert_eq!(
            store.audit_verify_semaphore.available_permits(),
            MAX_CONCURRENT_AUDIT_VERIFICATIONS - 1
        );

        // Simulate client disconnect cancelling the async handler future mid-verification.
        verify_handle.abort();
        let _ = verify_handle.await;

        // Permit must remain held by the still-running spawn_blocking closure.
        assert_eq!(
            store.audit_verify_semaphore.available_permits(),
            MAX_CONCURRENT_AUDIT_VERIFICATIONS - 1,
            "verify_audit_log permit must not be released while spawn_blocking is still running"
        );

        verify_hook.release();
        let drained = tokio::time::timeout(
            Duration::from_secs(5),
            store
                .audit_verify_semaphore
                .clone()
                .acquire_many_owned(all_permits),
        )
        .await
        .expect("permit must be released once spawn_blocking finishes")
        .expect("semaphore open");
        drop(drained);

        // 2. Cancellation safety for cold list_audit
        let list_hook = Arc::new(AuditVerifyTestHook::default());
        let cold_store = InMemoryStore::with_audit_verify_hook_for_test(Arc::clone(&list_hook));
        let cold_steward =
            mk_user(&cold_store, "steward.cancel.list", vec![Role::DataSteward]).await;
        cold_store
            .upsert_doc(
                &cold_steward,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.cancel_list_test".to_owned(),
                    description: "Cancel list test".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("upsert cold doc");

        let store_list = cold_store.clone();
        let list_handle =
            tokio::spawn(async move { store_list.list_audit(AuditListParams::default()).await });
        list_hook.wait_until_entered().await;

        assert_eq!(
            cold_store.audit_verify_semaphore.available_permits(),
            MAX_CONCURRENT_AUDIT_VERIFICATIONS - 1
        );

        list_handle.abort();
        let _ = list_handle.await;

        assert_eq!(
            cold_store.audit_verify_semaphore.available_permits(),
            MAX_CONCURRENT_AUDIT_VERIFICATIONS - 1,
            "list_audit permit must not be released while spawn_blocking is still running"
        );

        list_hook.release();
        let drained = tokio::time::timeout(
            Duration::from_secs(5),
            cold_store
                .audit_verify_semaphore
                .clone()
                .acquire_many_owned(all_permits),
        )
        .await
        .expect("permit must be released once spawn_blocking finishes")
        .expect("semaphore open");
        drop(drained);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn concurrent_upsert_doc_completes_while_audit_verification_runs() {
        let verify_hook = Arc::new(AuditVerifyTestHook::default());
        let store = InMemoryStore::with_audit_verify_hook_for_test(Arc::clone(&verify_hook));
        let steward = mk_user(&store, "steward.conc", vec![Role::DataSteward]).await;

        for idx in 0..3 {
            store
                .upsert_doc(
                    &steward,
                    UpsertDocRequest {
                        object_kind: DocObjectKind::Table,
                        object_ref: format!("dbo.conc_table_{idx}"),
                        description: format!("Concurrent test {idx}"),
                        owner: None,
                        tags: vec![],
                    },
                )
                .await
                .expect("seed doc");
        }

        // Start full audit verification on another task and wait deterministically until it has
        // entered spawn_blocking (after dropping the StoreInner read guard).
        let store_verify = store.clone();
        let verify_handle = tokio::spawn(async move { store_verify.verify_audit_log().await });

        verify_hook.wait_until_entered().await;

        // If verify_audit_log still held StoreInner's read lock, this write would deadlock.
        store
            .upsert_doc(
                &steward,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.conc_write_during_verify".to_owned(),
                    description: "Must not block behind verify_audit_log".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("concurrent upsert_doc during verify");
        assert!(
            !verify_handle.is_finished(),
            "upsert_doc must complete while verify_audit_log is still running"
        );

        verify_hook.release();
        let verify_report = verify_handle
            .await
            .expect("join verify")
            .expect("verify_audit_log ok");
        assert!(verify_report.chain_valid);
        assert!(verify_report.pqc_signatures_valid);

        // Repeat the same deterministic barrier check for cold list_audit verification.
        let list_hook = Arc::new(AuditVerifyTestHook::default());
        let cold_store = InMemoryStore::with_audit_verify_hook_for_test(Arc::clone(&list_hook));
        let cold_steward = mk_user(&cold_store, "steward.cold", vec![Role::DataSteward]).await;
        for idx in 0..3 {
            cold_store
                .upsert_doc(
                    &cold_steward,
                    UpsertDocRequest {
                        object_kind: DocObjectKind::Table,
                        object_ref: format!("dbo.cold_table_{idx}"),
                        description: format!("Cold list test {idx}"),
                        owner: None,
                        tags: vec![],
                    },
                )
                .await
                .expect("seed cold doc");
        }

        let store_list = cold_store.clone();
        let list_handle = tokio::spawn(async move {
            store_list
                .list_audit(AuditListParams {
                    limit: Some(2),
                    offset: Some(0),
                })
                .await
        });

        list_hook.wait_until_entered().await;

        cold_store
            .upsert_doc(
                &cold_steward,
                UpsertDocRequest {
                    object_kind: DocObjectKind::Table,
                    object_ref: "dbo.conc_write_during_list".to_owned(),
                    description: "Must not block behind list_audit".to_owned(),
                    owner: None,
                    tags: vec![],
                },
            )
            .await
            .expect("concurrent upsert_doc during list");
        assert!(
            !list_handle.is_finished(),
            "upsert_doc must complete while cold list_audit verification is still running"
        );

        list_hook.release();
        let list_report = list_handle
            .await
            .expect("join list")
            .expect("list_audit ok");
        assert!(list_report.chain_valid);
        assert!(list_report.pqc_verified);
        assert_eq!(list_report.entries.len(), 2);
    }

    fn mk_table_policy_def(tables: &[(&str, &str)]) -> PolicyDefinition {
        PolicyDefinition {
            tables: tables
                .iter()
                .map(|(schema, table)| PolicyTableRule {
                    schema_name: (*schema).to_owned(),
                    table_name: (*table).to_owned(),
                    entity_type: None,
                    entity_key_column: None,
                    columns: vec![PolicyColumnRule {
                        column: "id".to_owned(),
                        classification: Some(ClassificationLabel::Public),
                        action: ColumnAction::Keep,
                        entity_type: None,
                        key_name: None,
                    }],
                    rows: vec![],
                })
                .collect(),
        }
    }

    async fn setup_lake_policy(
        store: &InMemoryStore,
        sink_name: &str,
    ) -> (AuthUser, AuthUser, Policy) {
        let op = mk_user(store, "op-duckdb", vec![Role::Operator]).await;
        let steward = mk_user(store, "steward-duckdb", vec![Role::DataSteward]).await;
        let approver = mk_user(store, "approver-duckdb", vec![Role::Approver]).await;

        let conn = store
            .create_connection(
                &op,
                CreateConnectionRequest {
                    name: format!("src-{sink_name}"),
                    kind: "mssql-bak".to_owned(),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("conn");
        let sink = store
            .create_sink(
                &op,
                CreateSinkRequest {
                    name: sink_name.to_owned(),
                    kind: "iceberg".to_owned(),
                    object_store_url: Some("s3://synthetic-lake/warehouse".to_owned()),
                    config: json!({}),
                    secret_id: None,
                },
            )
            .await
            .expect("sink");
        let policy = store
            .create_policy(
                &steward,
                CreatePolicyRequest {
                    name: format!("policy-{sink_name}"),
                    description: "lake policy".to_owned(),
                    connection_id: conn.id,
                    sink_id: sink.id,
                    environment: PolicyEnvironment::LowerEnv,
                    target_mode: TargetMode::Lake,
                },
            )
            .await
            .expect("policy");

        (steward, approver, policy)
    }

    #[tokio::test]
    async fn duckdb_views_omit_unapproved_only_policy() {
        let store = InMemoryStore::new();
        let (steward, approver, policy) = setup_lake_policy(&store, "lake-unapproved").await;

        let v1 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "draft_only_tbl")]),
                },
            )
            .await
            .expect("v1 draft");

        // Draft v1 must not appear in DuckDB views.
        let sql_draft = store
            .render_duckdb_views("lake-unapproved")
            .await
            .expect("render draft");
        assert!(!sql_draft.contains("CREATE OR REPLACE VIEW"));
        assert!(!sql_draft.contains("dbo_draft_only_tbl"));
        assert!(sql_draft.contains("No published Iceberg tables registered yet"));

        // InReview v1 must not appear in DuckDB views.
        store
            .submit_policy_version(&steward, policy.id, v1.version)
            .await
            .expect("submit v1");
        let sql_review = store
            .render_duckdb_views("lake-unapproved")
            .await
            .expect("render in_review");
        assert!(!sql_review.contains("CREATE OR REPLACE VIEW"));
        assert!(!sql_review.contains("dbo_draft_only_tbl"));

        // Rejected v1 must not appear in DuckDB views.
        store
            .reject_policy_version(
                &approver,
                policy.id,
                v1.version,
                ApprovalDecisionRequest {
                    comment: "rejected".to_owned(),
                },
            )
            .await
            .expect("reject v1");
        let sql_rejected = store
            .render_duckdb_views("lake-unapproved")
            .await
            .expect("render rejected");
        assert!(!sql_rejected.contains("CREATE OR REPLACE VIEW"));
        assert!(!sql_rejected.contains("dbo_draft_only_tbl"));
    }

    #[tokio::test]
    async fn duckdb_views_keep_approved_v1_when_newer_version_is_unapproved() {
        let store = InMemoryStore::new();
        let (steward, approver, policy) = setup_lake_policy(&store, "lake-v1-fallback").await;

        let v1 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "v1_approved_tbl")]),
                },
            )
            .await
            .expect("v1");
        store
            .submit_policy_version(&steward, policy.id, v1.version)
            .await
            .expect("submit v1");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v1.version,
                ApprovalDecisionRequest {
                    comment: "approve v1".to_owned(),
                },
            )
            .await
            .expect("approve v1");

        // Create v2 in Draft state; views must still reflect approved v1 only.
        let v2 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "v2_unapproved_tbl")]),
                },
            )
            .await
            .expect("v2");
        let sql_with_draft = store
            .render_duckdb_views("lake-v1-fallback")
            .await
            .expect("render with draft v2");
        assert!(sql_with_draft.contains("CREATE OR REPLACE VIEW \"dbo_v1_approved_tbl\""));
        assert!(!sql_with_draft.contains("dbo_v2_unapproved_tbl"));

        // Submit and reject v2; views must still reflect approved v1 only.
        store
            .submit_policy_version(&steward, policy.id, v2.version)
            .await
            .expect("submit v2");
        store
            .reject_policy_version(
                &approver,
                policy.id,
                v2.version,
                ApprovalDecisionRequest {
                    comment: "reject v2".to_owned(),
                },
            )
            .await
            .expect("reject v2");
        let sql_with_rejected = store
            .render_duckdb_views("lake-v1-fallback")
            .await
            .expect("render with rejected v2");
        assert!(sql_with_rejected.contains("CREATE OR REPLACE VIEW \"dbo_v1_approved_tbl\""));
        assert!(!sql_with_rejected.contains("dbo_v2_unapproved_tbl"));
    }

    #[tokio::test]
    async fn duckdb_views_use_highest_approved_version() {
        let store = InMemoryStore::new();
        let (steward, approver, policy) = setup_lake_policy(&store, "lake-v2-supersedes").await;

        let v1 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "v1_old_tbl")]),
                },
            )
            .await
            .expect("v1");
        store
            .submit_policy_version(&steward, policy.id, v1.version)
            .await
            .expect("submit v1");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v1.version,
                ApprovalDecisionRequest {
                    comment: "approve v1".to_owned(),
                },
            )
            .await
            .expect("approve v1");

        let v2 = store
            .create_policy_version(
                &steward,
                policy.id,
                CreatePolicyVersionRequest {
                    definition: mk_table_policy_def(&[("dbo", "v2_current_tbl")]),
                },
            )
            .await
            .expect("v2");
        store
            .submit_policy_version(&steward, policy.id, v2.version)
            .await
            .expect("submit v2");
        store
            .approve_policy_version(
                &approver,
                policy.id,
                v2.version,
                ApprovalDecisionRequest {
                    comment: "approve v2".to_owned(),
                },
            )
            .await
            .expect("approve v2");

        let sql = store
            .render_duckdb_views("lake-v2-supersedes")
            .await
            .expect("render v2");
        assert!(sql.contains("CREATE OR REPLACE VIEW \"dbo_v2_current_tbl\""));
        assert!(!sql.contains("dbo_v1_old_tbl"));
    }

    fn synthetic_token_hash(seed: u64) -> [u8; 32] {
        let mut hasher = Sha256::new();
        hasher.update(b"unbak:test-token:");
        hasher.update(seed.to_le_bytes());
        let digest = hasher.finalize();
        let mut out = [0u8; 32];
        out.copy_from_slice(&digest);
        out
    }

    async fn mk_fast_user(store: &InMemoryStore, username: &str, roles: Vec<Role>) -> AuthUser {
        let profile = store
            .create_user(NewUser {
                username: username.to_owned(),
                display_name: username.to_owned(),
                password_hash: "$argon2id$synthetic-placeholder".to_owned(),
                roles,
            })
            .await
            .expect("create user");
        AuthUser { profile }
    }

    #[tokio::test]
    async fn token_lookup_uses_constant_time_key_and_rejects_near_miss() {
        use std::collections::hash_map::DefaultHasher;

        let store = InMemoryStore::new();
        let user = mk_fast_user(&store, "alice", vec![Role::Operator]).await;
        let valid_hash = synthetic_token_hash(1);
        let mut near_miss = valid_hash;
        near_miss[31] ^= 0x01;

        let key_a = TokenHashKey(valid_hash);
        let key_b = TokenHashKey(valid_hash);
        let key_near = TokenHashKey(near_miss);
        assert!(key_a == key_b);
        assert!(key_a != key_near);

        let mut ha = DefaultHasher::new();
        key_a.hash(&mut ha);
        let mut hb = DefaultHasher::new();
        key_b.hash(&mut hb);
        assert_eq!(ha.finish(), hb.finish());

        let expires = Timestamp::now() + SignedDuration::from_secs(3600);
        store
            .store_token(user.id(), "primary", valid_hash, expires)
            .await
            .expect("store token");

        let profile = store
            .authenticate_token(&valid_hash)
            .await
            .expect("valid token should authenticate");
        assert_eq!(profile.id, user.id());
        assert_eq!(profile.active_sessions, 1);

        let err = store
            .authenticate_token(&near_miss)
            .await
            .expect_err("near-miss token hash must be rejected");
        assert!(matches!(err, ServerError::Unauthorized(_)));
    }

    #[tokio::test]
    async fn session_revocation_counts_unexpired_and_clears_indexes() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "admin", vec![Role::Admin]).await;
        let target = mk_fast_user(&store, "target", vec![Role::Operator]).await;
        let other = mk_fast_user(&store, "other", vec![Role::Operator]).await;

        let now = Timestamp::now();
        let future = now + SignedDuration::from_secs(3600);
        let past = now - SignedDuration::from_secs(60);

        let h1 = synthetic_token_hash(10);
        let h2 = synthetic_token_hash(11);
        let h_expired = synthetic_token_hash(12);
        let h_other = synthetic_token_hash(13);

        store
            .store_token(target.id(), "t1", h1, future)
            .await
            .expect("t1");
        store
            .store_token(target.id(), "t2", h2, future)
            .await
            .expect("t2");
        store
            .store_token(other.id(), "other", h_other, future)
            .await
            .expect("other");
        // Insert the expired token last so it is still present before revocation.
        store
            .store_token(target.id(), "expired", h_expired, past)
            .await
            .expect("expired");

        let profile = store.get_user(target.id()).await.expect("get user");
        assert_eq!(profile.active_sessions, 2);

        let revoked = store
            .revoke_user_sessions(&admin, target.id())
            .await
            .expect("revoke");
        assert_eq!(revoked.revoked_count, 2);

        assert!(store.authenticate_token(&h1).await.is_err());
        assert!(store.authenticate_token(&h2).await.is_err());
        assert!(store.authenticate_token(&h_expired).await.is_err());
        assert_eq!(
            store
                .authenticate_token(&h_other)
                .await
                .expect("other token unaffected")
                .id,
            other.id()
        );

        // Second revocation reports zero sessions.
        let second = store
            .revoke_user_sessions(&admin, target.id())
            .await
            .expect("second revoke");
        assert_eq!(second.revoked_count, 0);

        // Indexes must contain no residual entries for target.
        let guard = store.read().expect("read");
        assert!(!guard.user_tokens.contains_key(&target.id()));
        assert_eq!(guard.tokens_by_hash.len(), 1);
        assert_eq!(guard.token_expiries.len(), 1);
    }

    #[tokio::test]
    async fn expired_tokens_are_rejected_immediately_and_pruned_on_write() {
        let store = InMemoryStore::new();
        let u1 = mk_fast_user(&store, "u1", vec![Role::Operator]).await;
        let u2 = mk_fast_user(&store, "u2", vec![Role::Operator]).await;

        let now = Timestamp::now();
        let past = now - SignedDuration::from_secs(30);
        let future = now + SignedDuration::from_secs(3600);

        let expired_hash = synthetic_token_hash(20);
        store
            .store_token(u1.id(), "old", expired_hash, past)
            .await
            .expect("store expired");

        // Even before a pruning write occurs, expired tokens are rejected and not counted.
        assert!(store.authenticate_token(&expired_hash).await.is_err());
        assert_eq!(
            store.get_user(u1.id()).await.expect("u1").active_sessions,
            0
        );

        // A subsequent token write prunes expired entries and removes empty user_tokens sets.
        let fresh_hash = synthetic_token_hash(21);
        store
            .store_token(u2.id(), "fresh", fresh_hash, future)
            .await
            .expect("store fresh");

        let guard = store.read().expect("read");
        assert!(
            !guard
                .tokens_by_hash
                .contains_key(&TokenHashKey(expired_hash))
        );
        assert!(!guard.user_tokens.contains_key(&u1.id()));
        assert_eq!(guard.tokens_by_hash.len(), 1);
        assert_eq!(guard.token_expiries.len(), 1);
    }

    #[tokio::test]
    async fn duplicate_token_hash_replacement_keeps_all_indexes_consistent() {
        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "admin", vec![Role::Admin]).await;
        let u1 = mk_fast_user(&store, "u1", vec![Role::Operator]).await;
        let u2 = mk_fast_user(&store, "u2", vec![Role::Operator]).await;

        let now = Timestamp::now();
        let t1 = now + SignedDuration::from_secs(600);
        let t2 = now + SignedDuration::from_secs(1200);
        let dup_hash = synthetic_token_hash(30);

        store
            .store_token(u1.id(), "first", dup_hash, t1)
            .await
            .expect("first");
        store
            .store_token(u2.id(), "replacement", dup_hash, t2)
            .await
            .expect("replacement");

        let authed = store
            .authenticate_token(&dup_hash)
            .await
            .expect("replacement authenticates as u2");
        assert_eq!(authed.id, u2.id());
        assert_eq!(
            store.get_user(u1.id()).await.expect("u1").active_sessions,
            0
        );
        assert_eq!(
            store.get_user(u2.id()).await.expect("u2").active_sessions,
            1
        );

        {
            let guard = store.read().expect("read");
            assert!(!guard.user_tokens.contains_key(&u1.id()));
            assert_eq!(guard.tokens_by_hash.len(), 1);
            assert_eq!(guard.token_expiries.len(), 1);
            assert!(guard.token_expiries.contains(&(t2, dup_hash)));
            assert!(!guard.token_expiries.contains(&(t1, dup_hash)));
        }

        let revoked = store
            .revoke_user_sessions(&admin, u2.id())
            .await
            .expect("revoke u2");
        assert_eq!(revoked.revoked_count, 1);

        let guard = store.read().expect("read");
        assert!(guard.tokens_by_hash.is_empty());
        assert!(guard.user_tokens.is_empty());
        assert!(guard.token_expiries.is_empty());
    }

    #[tokio::test]
    async fn indexed_token_operations_benchmark_with_10k_expired_and_revoked_tokens() {
        use std::time::Instant;

        let store = InMemoryStore::new();
        let admin = mk_fast_user(&store, "bench-admin", vec![Role::Admin]).await;
        let active_user = mk_fast_user(&store, "bench-active", vec![Role::Operator]).await;
        let revoked_user = mk_fast_user(&store, "bench-revoked", vec![Role::Operator]).await;

        let custom_role = store
            .create_role(
                &admin,
                CreateRoleRequest {
                    name: "bench_role".to_owned(),
                    display_name: "Bench Role".to_owned(),
                    description: "Benchmark role".to_owned(),
                    permissions: vec![Permission::ConnectionsManage, Permission::CatalogRead],
                },
            )
            .await
            .expect("create custom role");

        let mut role_users = Vec::new();
        for i in 0..20u32 {
            let u = store
                .create_user_admin(
                    &admin,
                    format!("bench-user-{i}"),
                    format!("Bench User {i}"),
                    "$argon2id$synthetic-placeholder".to_owned(),
                    vec![custom_role.name.clone()],
                    vec![],
                    "direct",
                )
                .await
                .expect("create bench user");
            role_users.push(u.id);
        }

        let now = Timestamp::now();
        let future = now + SignedDuration::from_secs(3600);
        let past = now - SignedDuration::from_secs(300);

        // Seed 5,000 tokens for revoked_user and revoke them immediately.
        for i in 0..5_000u64 {
            let hash = synthetic_token_hash(100_000 + i);
            store
                .store_token(revoked_user.id(), "rev", hash, future)
                .await
                .expect("seed revoked token");
        }
        let revoked = store
            .revoke_user_sessions(&admin, revoked_user.id())
            .await
            .expect("revoke 5k");
        assert_eq!(revoked.revoked_count, 5_000);

        // Seed 5,000 expired tokens directly (simulating tokens that expired between writes).
        {
            let mut guard = store.write().expect("write");
            for i in 0..5_000u64 {
                let hash = synthetic_token_hash(200_000 + i);
                let key = TokenHashKey(hash);
                let exp = past - SignedDuration::from_secs(i64::try_from(i % 60).unwrap_or(0));
                guard.tokens_by_hash.insert(
                    key,
                    StoredToken {
                        user_id: revoked_user.id(),
                        expires_at: exp,
                    },
                );
                guard
                    .user_tokens
                    .entry(revoked_user.id())
                    .or_default()
                    .insert(key);
                guard.token_expiries.insert((exp, hash));
            }
        }

        // Seed one active token for active_user and each role_user without pruning yet.
        let active_hash = synthetic_token_hash(300_000);
        {
            let mut guard = store.write().expect("write");
            let active_key = TokenHashKey(active_hash);
            guard.tokens_by_hash.insert(
                active_key,
                StoredToken {
                    user_id: active_user.id(),
                    expires_at: future,
                },
            );
            guard
                .user_tokens
                .entry(active_user.id())
                .or_default()
                .insert(active_key);
            guard.token_expiries.insert((future, active_hash));

            for (idx, uid) in role_users.iter().enumerate() {
                let h = synthetic_token_hash(300_001 + u64::try_from(idx).unwrap_or(0));
                let k = TokenHashKey(h);
                guard.tokens_by_hash.insert(
                    k,
                    StoredToken {
                        user_id: *uid,
                        expires_at: future,
                    },
                );
                guard.user_tokens.entry(*uid).or_default().insert(k);
                guard.token_expiries.insert((future, h));
            }
        }

        // Measure before pruning (5,000 expired tokens still resident in maps).
        let t_auth_before = Instant::now();
        for _ in 0..100 {
            let p = store
                .authenticate_token(&active_hash)
                .await
                .expect("auth before prune");
            assert_eq!(p.id, active_user.id());
        }
        let auth_before_elapsed = t_auth_before.elapsed();

        let t_list_before = Instant::now();
        let listed_before = store.list_users().await.expect("list before prune");
        let list_before_elapsed = t_list_before.elapsed();
        assert_eq!(listed_before.len(), 23);

        // Trigger automatic expiry pruning via a normal token write.
        let post_prune_hash = synthetic_token_hash(400_000);
        store
            .store_token(active_user.id(), "trigger-prune", post_prune_hash, future)
            .await
            .expect("trigger prune");

        {
            let guard = store.read().expect("read");
            // Only active_user (2 tokens) + 20 role_users (1 token each) should remain.
            assert_eq!(guard.tokens_by_hash.len(), 22);
            assert_eq!(guard.token_expiries.len(), 22);
            assert!(!guard.user_tokens.contains_key(&revoked_user.id()));
        }

        // Measure after pruning.
        let t_auth_after = Instant::now();
        for _ in 0..100 {
            let p = store
                .authenticate_token(&active_hash)
                .await
                .expect("auth after prune");
            assert_eq!(p.id, active_user.id());
        }
        let auth_after_elapsed = t_auth_after.elapsed();

        let t_list_after = Instant::now();
        let listed_after = store.list_users().await.expect("list after prune");
        let list_after_elapsed = t_list_after.elapsed();
        assert_eq!(listed_after.len(), 23);

        let t_role = Instant::now();
        store
            .update_role(
                &admin,
                custom_role.id,
                UpdateRoleRequest {
                    display_name: None,
                    description: None,
                    permissions: Some(vec![Permission::ConnectionsManage]),
                },
            )
            .await
            .expect("shrink role");
        let role_elapsed = t_role.elapsed();

        // All 20 role_users' sessions were revoked by shrinking the role.
        {
            let guard = store.read().expect("read");
            assert_eq!(guard.tokens_by_hash.len(), 2);
            assert_eq!(guard.token_expiries.len(), 2);
        }

        // Guard against severe regressions while remaining safe on slow debug CI runners.
        assert!(
            auth_before_elapsed.as_secs() < 2 && auth_after_elapsed.as_secs() < 2,
            "authenticate_token latency too high: before={auth_before_elapsed:?}, after={auth_after_elapsed:?}"
        );
        assert!(
            list_before_elapsed.as_secs() < 2 && list_after_elapsed.as_secs() < 2,
            "list_users latency too high: before={list_before_elapsed:?}, after={list_after_elapsed:?}"
        );
        assert!(
            role_elapsed.as_secs() < 2,
            "update_role latency too high: {role_elapsed:?}"
        );
    }
}
