//! In-memory [`MetadataStore`] implementation with atomic partition leasing, four-eyes
//! governance enforcement, envelope-encrypted secret storage, and hash-chained audit logging.

use std::collections::BTreeMap;
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};

use async_trait::async_trait;
use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use sha2::{Digest, Sha256};
use unbak_core::{
    PartitionId, PartitionSpec, Projection, Selection, Sensitive, TableId, Zeroizing,
};
use uuid::Uuid;

use crate::audit::{AuditEvent, GENESIS_PREV_HASH, build_entry, verify_chain};
use crate::auth::{
    AuthUser, ZeroizingSecret, dummy_password_hash, enforce_four_eyes, secret_string,
    token_hashes_equal, verify_password_async,
};
use crate::error::{Result, ServerError};
use crate::models::{
    AbortRunRequest, ApprovalDecision, ApprovalDecisionRequest, ApprovalRecord, AuditEntry,
    AuditListResponse, CatalogResponse, CatalogTableDto, ClassificationRecord,
    ClassificationSuggestion, ColumnAction, CommitRunRequest, CompletePartitionRequest,
    ComplianceColumnSummary, ComplianceReport, Connection, CreateConnectionRequest,
    CreatePipelineRequest, CreatePolicyRequest, CreatePolicyVersionRequest, CreateSecretRequest,
    CreateSinkRequest, DocEntry, DocObjectKind, DryRunResponse, EntityType, FailPartitionRequest,
    HeartbeatRequest, LeasePartitionRequest, LineageEdge, PartitionStatus, Pipeline,
    PlannedReadMode, Policy, PolicyDecisionResponse, PolicyExport, PolicyVersion,
    PolicyVersionState, ReviewClassificationRequest, ReviewDecision, RotateSecretRequest, Run,
    RunPartition, RunStatus, SecretRef, SinkRecord, SourceSnapshot, StartRunRequest,
    SuggestionStatus, UnmaskSampleRequest, UnmaskSampleResponse, UpsertDocRequest, UserProfile,
};
use crate::store::{
    MetadataStore, NewClassificationSuggestion, NewUser, hash_policy_definition,
    reject_credential_keys_in_config, render_duckdb_views_sql, validate_object_store_url,
    validate_policy_definition,
};

const DEFAULT_LEASE_TTL_SECS: i64 = 60;
const MIN_LEASE_TTL_SECS: i64 = 5;
const MAX_LEASE_TTL_SECS: i64 = 3600;
const DEFAULT_MAX_ATTEMPTS: u32 = 3;

struct StoredUser {
    profile: UserProfile,
    password_hash: ZeroizingSecret,
}

struct StoredToken {
    user_id: Uuid,
    token_hash: [u8; 32],
    expires_at: Timestamp,
    revoked: bool,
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

struct StoreInner {
    users: BTreeMap<Uuid, StoredUser>,
    tokens: Vec<StoredToken>,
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
}

impl StoreInner {
    fn new() -> Self {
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
            users: BTreeMap::new(),
            tokens: Vec::new(),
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
        }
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
        let entry = build_entry(next_seq, prev_hash, event)?;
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
}

/// Thread-safe in-memory implementation of [`MetadataStore`].
#[derive(Clone)]
pub struct InMemoryStore {
    inner: Arc<RwLock<StoreInner>>,
}

impl Default for InMemoryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl InMemoryStore {
    /// Create a fresh empty store seeded with built-in entity types (`patient`, `member`).
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(StoreInner::new())),
        }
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
        if guard
            .users
            .values()
            .any(|u| u.profile.username == user.username)
        {
            return Err(ServerError::Conflict(format!(
                "username `{}` already exists",
                user.username
            )));
        }
        let profile = UserProfile {
            id: Uuid::new_v4(),
            username: user.username,
            display_name: user.display_name,
            roles: user.roles,
            active: true,
            created_at: Timestamp::now(),
        };
        guard.users.insert(
            profile.id,
            StoredUser {
                profile: profile.clone(),
                password_hash: secret_string(user.password_hash),
            },
        );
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
                .find(|u| u.profile.username == username)
                .map(|found| {
                    (
                        found.profile.clone(),
                        secret_string(found.password_hash.expose_secret().as_str()),
                    )
                })
        };

        // Always perform Argon2id verification on the blocking pool (using a dummy hash for
        // missing or inactive users) and return a uniform error to prevent user enumeration.
        match lookup {
            Some((profile, hash_copy)) if profile.active => {
                verify_password_async(password, hash_copy).await?;
                Ok(profile)
            }
            _ => {
                let dummy = dummy_password_hash()?;
                let _ = verify_password_async(password, dummy).await;
                Err(ServerError::Unauthorized("invalid credentials".to_owned()))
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
        guard.tokens.push(StoredToken {
            user_id,
            token_hash,
            expires_at,
            revoked: false,
        });
        Ok(())
    }

    async fn authenticate_token(&self, token_hash: &[u8; 32]) -> Result<UserProfile> {
        let guard = self.read()?;
        let now = Timestamp::now();
        let tok = guard
            .tokens
            .iter()
            .find(|t| {
                !t.revoked && t.expires_at > now && token_hashes_equal(&t.token_hash, token_hash)
            })
            .ok_or_else(|| {
                ServerError::Unauthorized("invalid or expired bearer token".to_owned())
            })?;
        guard
            .users
            .get(&tok.user_id)
            .map(|u| u.profile.clone())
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
        let environment = guard
            .policies
            .get(&policy_id)
            .ok_or(ServerError::NotFound {
                resource: "policy",
                id: policy_id.to_string(),
            })?
            .environment;

        validate_policy_definition(environment, &req.definition)?;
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
        let environment = guard
            .policies
            .get(&policy_id)
            .ok_or(ServerError::NotFound {
                resource: "policy",
                id: policy_id.to_string(),
            })?
            .environment;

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

        // Re-validate governance rules right before approval.
        validate_policy_definition(environment, &pv_def)?;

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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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

        let (policy_version_id, snapshot_id, key_versions, rows_in, rows_out) = {
            let run = guard.runs.get_mut(&run_id).ok_or(ServerError::NotFound {
                resource: "run",
                id: run_id.to_string(),
            })?;
            if matches!(run.status, RunStatus::Committed | RunStatus::Aborted) {
                return Err(ServerError::Conflict(format!(
                    "run `{run_id}` is already in terminal state {:?}",
                    run.status
                )));
            }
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
            actor_role: actor.primary_role_label().to_owned(),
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
            actor_role: actor.primary_role_label().to_owned(),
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

    async fn list_audit(&self) -> Result<AuditListResponse> {
        let guard = self.read()?;
        let entries = guard.audit_log.clone();
        let chain_valid = verify_chain(&entries).is_ok();
        Ok(AuditListResponse {
            chain_valid,
            entries,
        })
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
                    .get(&(p.id, p.latest_version))
                    .map(|pv| {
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

        assert!(store.list_audit().await.expect("audit").chain_valid);
        store.tamper_audit_for_test(0, "tampered.action");
        assert!(!store.list_audit().await.expect("audit").chain_valid);
    }
}
