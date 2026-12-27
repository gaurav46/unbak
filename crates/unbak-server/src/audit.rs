//! Append-only, SHA-256 hash-chained & NIST FIPS 204 `ML-DSA-65` signed audit log primitives
//! and integrity verification.
//!
//! Every control-plane mutation appends an [`AuditEntry`] whose `entry_hash` commits to all
//! canonical fields plus `prev_hash`, and is additionally signed with `ML-DSA-65` so any
//! modification, deletion, reordering, or key forgery breaks [`verify_chain_with_pqc_decoded`].

use std::collections::BTreeMap;
use std::num::NonZeroUsize;

use jiff::Timestamp;
use sha2::{Digest, Sha256};
use unbak_keys::{MlDsa65Keypair, MlDsa65VerifyingKey, PQC_AUDIT_SIG_CONTEXT, PQC_SIG_ALGORITHM};
use uuid::Uuid;

use crate::error::{Result, ServerError};
use crate::models::{AuditEntry, AuditStatus, AuditVerifyResponse};
use crate::store::sanitize_error_detail;

/// Legacy domain-separation prefix for historical canonical audit log hashing (`v1`).
const AUDIT_DOMAIN_V1: &[u8] = b"unbak:audit:v1\0";

/// Domain-separation prefix for canonical audit log hashing (`v2`, committing `status` and `error_message`).
const AUDIT_DOMAIN_V2: &[u8] = b"unbak:audit:v2\0";

/// Previous hash used by the first entry (`seq == 1`) in an audit chain.
pub const GENESIS_PREV_HASH: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";

/// Parameters required to append a new entry to the hash-chained audit log.
#[derive(Debug, Clone)]
pub struct AuditEvent {
    /// Authenticated actor user ID, if any.
    pub actor_id: Option<Uuid>,
    /// Primary actor role string (or `"anonymous"`).
    pub actor_role: String,
    /// Action name (for example `"policy.approve"`, `"sample.unmask"`).
    pub action: String,
    /// Structured operation outcome (defaults to [`AuditStatus::Succeeded`]).
    pub status: AuditStatus,
    /// Optional failure reason (sanitized and length-bounded at the audit boundary).
    pub error_message: Option<String>,
    /// Target resource kind.
    pub resource_kind: String,
    /// Target resource identifier.
    pub resource_id: String,
    /// Value-free structured metadata JSON (must never include row values or secrets).
    pub metadata: serde_json::Value,
}

impl Default for AuditEvent {
    fn default() -> Self {
        Self {
            actor_id: None,
            actor_role: String::new(),
            action: String::new(),
            status: AuditStatus::Succeeded,
            error_message: None,
            resource_kind: String::new(),
            resource_id: String::new(),
            metadata: serde_json::Value::Object(serde_json::Map::new()),
        }
    }
}

/// Sanitize and length-bound an audit `error_message` at the audit boundary, scrubbing
/// credentials, tokens, URI userinfo/queries, and control characters. Empty/whitespace-only
/// strings collapse to `None`.
#[must_use]
pub fn sanitize_audit_error_message(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let sanitized = sanitize_error_detail(raw);
    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

/// Compute the legacy `v1` deterministic canonical SHA-256 hex digest for historical audit entries
/// written prior to first-class `status` and `error_message` columns.
#[expect(clippy::too_many_arguments)]
pub fn compute_entry_hash_v1(
    seq: u64,
    id: Uuid,
    occurred_at: Timestamp,
    actor_id: Option<Uuid>,
    actor_role: &str,
    action: &str,
    resource_kind: &str,
    resource_id: &str,
    metadata: &serde_json::Value,
    prev_hash: &str,
) -> Result<String> {
    let mut hasher = Sha256::new();
    hasher.update(AUDIT_DOMAIN_V1);
    hasher.update(seq.to_be_bytes());
    hasher.update(id.as_bytes());
    hasher.update(occurred_at.as_nanosecond().to_be_bytes());

    match actor_id {
        Some(uid) => {
            hasher.update([1u8]);
            hasher.update(uid.as_bytes());
        }
        None => hasher.update([0u8]),
    }

    hash_str(&mut hasher, actor_role);
    hash_str(&mut hasher, action);
    hash_str(&mut hasher, resource_kind);
    hash_str(&mut hasher, resource_id);

    let canonical_meta = canonical_json(metadata);
    let meta_bytes = serde_json::to_vec(&canonical_meta)
        .map_err(|e| ServerError::Internal(format!("failed to serialize audit metadata: {e}")))?;
    let meta_len = u32::try_from(meta_bytes.len()).unwrap_or(u32::MAX);
    hasher.update(meta_len.to_be_bytes());
    hasher.update(&meta_bytes);

    hash_str(&mut hasher, prev_hash);
    Ok(hex::encode(hasher.finalize()))
}

/// Compute the deterministic canonical SHA-256 hex digest (`v2`) for an audit entry,
/// committing `status` and optional `error_message` alongside all canonical fields.
#[expect(clippy::too_many_arguments)]
pub fn compute_entry_hash(
    seq: u64,
    id: Uuid,
    occurred_at: Timestamp,
    actor_id: Option<Uuid>,
    actor_role: &str,
    action: &str,
    status: AuditStatus,
    error_message: Option<&str>,
    resource_kind: &str,
    resource_id: &str,
    metadata: &serde_json::Value,
    prev_hash: &str,
) -> Result<String> {
    let mut hasher = Sha256::new();
    hasher.update(AUDIT_DOMAIN_V2);
    hasher.update(seq.to_be_bytes());
    hasher.update(id.as_bytes());
    hasher.update(occurred_at.as_nanosecond().to_be_bytes());

    match actor_id {
        Some(uid) => {
            hasher.update([1u8]);
            hasher.update(uid.as_bytes());
        }
        None => hasher.update([0u8]),
    }

    hash_str(&mut hasher, actor_role);
    hash_str(&mut hasher, action);
    hash_str(&mut hasher, status.as_str());
    match error_message {
        Some(msg) => {
            hasher.update([1u8]);
            hash_str(&mut hasher, msg);
        }
        None => hasher.update([0u8]),
    }
    hash_str(&mut hasher, resource_kind);
    hash_str(&mut hasher, resource_id);

    let canonical_meta = canonical_json(metadata);
    let meta_bytes = serde_json::to_vec(&canonical_meta)
        .map_err(|e| ServerError::Internal(format!("failed to serialize audit metadata: {e}")))?;
    let meta_len = u32::try_from(meta_bytes.len()).unwrap_or(u32::MAX);
    hasher.update(meta_len.to_be_bytes());
    hasher.update(&meta_bytes);

    hash_str(&mut hasher, prev_hash);
    Ok(hex::encode(hasher.finalize()))
}

/// Construct a SHA-256 hash-chained [`AuditEntry`] without a PQC signature.
pub fn build_entry(seq: u64, prev_hash: &str, event: AuditEvent) -> Result<AuditEntry> {
    let id = Uuid::new_v4();
    let occurred_at = Timestamp::now();
    let error_message = sanitize_audit_error_message(event.error_message.as_deref());
    let entry_hash = compute_entry_hash(
        seq,
        id,
        occurred_at,
        event.actor_id,
        &event.actor_role,
        &event.action,
        event.status,
        error_message.as_deref(),
        &event.resource_kind,
        &event.resource_id,
        &event.metadata,
        prev_hash,
    )?;

    Ok(AuditEntry {
        seq,
        id,
        occurred_at,
        actor_id: event.actor_id,
        actor_role: event.actor_role,
        action: event.action,
        status: event.status,
        error_message,
        resource_kind: event.resource_kind,
        resource_id: event.resource_id,
        metadata: event.metadata,
        prev_hash: prev_hash.to_owned(),
        entry_hash,
        pqc_key_id: None,
        pqc_algorithm: None,
        pqc_signature_b64: None,
    })
}

/// Maximum number of scoped worker threads used to compute independent `ML-DSA-65`
/// signatures across a pre-chained audit batch.
const MAX_AUDIT_SIGN_THREADS: usize = 16;

fn sign_entry_in_place(entry: &mut AuditEntry, signing_key: &MlDsa65Keypair) -> Result<()> {
    let sig_b64 = signing_key
        .sign_with_context(PQC_AUDIT_SIG_CONTEXT, entry.entry_hash.as_bytes())
        .map_err(|e| ServerError::Crypto(format!("ML-DSA-65 audit signing failed: {e}")))?;
    entry.pqc_key_id = Some(signing_key.key_id().to_owned());
    entry.pqc_algorithm = Some(PQC_SIG_ALGORITHM.to_owned());
    entry.pqc_signature_b64 = Some(sig_b64);
    Ok(())
}

/// Construct a SHA-256 hash-chained AND NIST FIPS 204 `ML-DSA-65` signed [`AuditEntry`].
///
/// The detached signature is computed over `entry.entry_hash.as_bytes()` with FIPS 204 domain
/// separation context [`PQC_AUDIT_SIG_CONTEXT`], enabling independent client-side verification
/// using only the public verifying key.
///
/// # Errors
/// Returns [`ServerError::Crypto`] if `ML-DSA-65` signing fails.
pub fn build_signed_entry(
    seq: u64,
    prev_hash: &str,
    event: AuditEvent,
    signing_key: &MlDsa65Keypair,
) -> Result<AuditEntry> {
    let mut entry = build_entry(seq, prev_hash, event)?;
    sign_entry_in_place(&mut entry, signing_key)?;
    Ok(entry)
}

/// Construct a contiguous batch of SHA-256 hash-chained AND NIST FIPS 204 `ML-DSA-65` signed
/// [`AuditEntry`] records starting at `(start_seq, start_prev_hash)`.
///
/// SHA-256 hash chaining runs strictly sequentially in FIFO order over `events`. Once every
/// entry's `entry_hash` is computed, the independent detached `ML-DSA-65` signatures are
/// computed concurrently across the batch using scoped worker threads.
///
/// # Errors
/// Returns [`ServerError::Internal`] on sequence overflow or metadata serialization failure,
/// or [`ServerError::Crypto`] if `ML-DSA-65` signing fails.
pub fn build_signed_entries_batch(
    start_seq: u64,
    start_prev_hash: &str,
    events: Vec<AuditEvent>,
    signing_key: &MlDsa65Keypair,
) -> Result<Vec<AuditEntry>> {
    if events.is_empty() {
        return Ok(Vec::new());
    }
    if events.len() == 1 {
        let mut iter = events.into_iter();
        if let Some(event) = iter.next() {
            return Ok(vec![build_signed_entry(
                start_seq,
                start_prev_hash,
                event,
                signing_key,
            )?]);
        }
        return Ok(Vec::new());
    }

    let mut entries = Vec::with_capacity(events.len());
    let mut prev_hash = start_prev_hash.to_owned();
    for (idx, event) in events.into_iter().enumerate() {
        let seq = u64::try_from(idx)
            .ok()
            .and_then(|n| start_seq.checked_add(n))
            .ok_or_else(|| ServerError::Internal("audit sequence overflow".to_owned()))?;
        let entry = build_entry(seq, &prev_hash, event)?;
        prev_hash = entry.entry_hash.clone();
        entries.push(entry);
    }

    let worker_count = std::thread::available_parallelism()
        .map(NonZeroUsize::get)
        .unwrap_or(1)
        .min(MAX_AUDIT_SIGN_THREADS)
        .min(entries.len());

    if worker_count <= 1 {
        for entry in &mut entries {
            sign_entry_in_place(entry, signing_key)?;
        }
        return Ok(entries);
    }

    let chunk_len = entries.len().div_ceil(worker_count);
    let worker_results: Vec<Result<()>> = std::thread::scope(|scope| {
        let mut chunks = entries.chunks_mut(chunk_len);
        let first_chunk = chunks.next();
        let handles: Vec<_> = chunks
            .map(|chunk| {
                scope.spawn(move || {
                    for entry in chunk {
                        sign_entry_in_place(entry, signing_key)?;
                    }
                    Ok(())
                })
            })
            .collect();

        let first_result = if let Some(chunk) = first_chunk {
            chunk
                .iter_mut()
                .try_for_each(|entry| sign_entry_in_place(entry, signing_key))
        } else {
            Ok(())
        };

        let mut results = Vec::with_capacity(handles.len() + 1);
        results.push(first_result);
        for handle in handles {
            let joined = handle.join().map_err(|_| {
                ServerError::Internal("audit batch signing worker thread panicked".to_owned())
            });
            results.push(joined.and_then(|res| res));
        }
        results
    });

    for res in worker_results {
        res?;
    }

    Ok(entries)
}

/// Verify that an ordered slice of [`AuditEntry`] rows forms an intact SHA-256 hash chain
/// starting at `start_seq` with predecessor digest `start_prev_hash`.
///
/// Returns the final entry's `entry_hash` (or `start_prev_hash` when `entries` is empty).
///
/// # Errors
/// Returns [`ServerError::AuditIntegrity`] if sequence numbers are non-contiguous, `prev_hash`
/// links break, or any entry's recomputed digest does not match `entry_hash`.
pub fn verify_chain_from(
    entries: &[AuditEntry],
    start_seq: u64,
    start_prev_hash: &str,
) -> Result<String> {
    let mut expected_prev = start_prev_hash.to_owned();
    for (idx, entry) in entries.iter().enumerate() {
        let expected_seq = u64::try_from(idx)
            .ok()
            .and_then(|n| start_seq.checked_add(n))
            .ok_or_else(|| ServerError::AuditIntegrity {
                seq: entry.seq,
                detail: "audit sequence overflow".to_owned(),
            })?;

        if entry.seq != expected_seq {
            return Err(ServerError::AuditIntegrity {
                seq: entry.seq,
                detail: format!("expected sequence {expected_seq}, got {}", entry.seq),
            });
        }

        if entry.prev_hash != expected_prev {
            return Err(ServerError::AuditIntegrity {
                seq: entry.seq,
                detail: "prev_hash does not match predecessor entry_hash".to_owned(),
            });
        }

        let recomputed_v2 = compute_entry_hash(
            entry.seq,
            entry.id,
            entry.occurred_at,
            entry.actor_id,
            &entry.actor_role,
            &entry.action,
            entry.status,
            entry.error_message.as_deref(),
            &entry.resource_kind,
            &entry.resource_id,
            &entry.metadata,
            &entry.prev_hash,
        )?;

        let matches_hash = if recomputed_v2 == entry.entry_hash {
            true
        } else if entry.status == AuditStatus::Succeeded && entry.error_message.is_none() {
            // Fall back to legacy `unbak:audit:v1` only for pre-migration default entries.
            let recomputed_v1 = compute_entry_hash_v1(
                entry.seq,
                entry.id,
                entry.occurred_at,
                entry.actor_id,
                &entry.actor_role,
                &entry.action,
                &entry.resource_kind,
                &entry.resource_id,
                &entry.metadata,
                &entry.prev_hash,
            )?;
            recomputed_v1 == entry.entry_hash
        } else {
            false
        };

        if !matches_hash {
            return Err(ServerError::AuditIntegrity {
                seq: entry.seq,
                detail: "entry_hash does not match recomputed SHA-256 digest".to_owned(),
            });
        }

        expected_prev = entry.entry_hash.clone();
    }
    Ok(expected_prev)
}

/// Verify that an ordered slice of [`AuditEntry`] rows forms an intact SHA-256 hash chain.
///
/// # Errors
/// Returns [`ServerError::AuditIntegrity`] if sequence numbers are non-contiguous, `prev_hash`
/// links break, or any entry's recomputed digest does not match `entry_hash`.
pub fn verify_chain(entries: &[AuditEntry]) -> Result<()> {
    verify_chain_from(entries, 1, GENESIS_PREV_HASH).map(|_| ())
}

/// Verify both the SHA-256 hash chain AND every NIST FIPS 204 `ML-DSA-65` detached signature
/// across a contiguous segment of `entries` starting at `start_seq` and `start_prev_hash`,
/// resolving pre-decoded verifying keys by `pqc_key_id`.
pub fn verify_chain_segment_with_pqc_decoded<K: AsRef<MlDsa65VerifyingKey>>(
    entries: &[AuditEntry],
    start_seq: u64,
    start_prev_hash: &str,
    verifying_keys: &BTreeMap<String, K>,
) -> AuditVerifyResponse {
    let entries_checked = u64::try_from(entries.len()).unwrap_or(u64::MAX);
    let mut chain_error: Option<String> = None;
    let chain_valid = match verify_chain_from(entries, start_seq, start_prev_hash) {
        Ok(_) => true,
        Err(err) => {
            chain_error = Some(err.to_string());
            false
        }
    };

    let mut signed_entries: u64 = 0;
    let mut pqc_signatures_valid = chain_valid;
    let mut pqc_error: Option<String> = None;

    for entry in entries {
        let (Some(key_id), Some(sig_b64)) = (
            entry.pqc_key_id.as_deref(),
            entry.pqc_signature_b64.as_deref(),
        ) else {
            pqc_signatures_valid = false;
            if pqc_error.is_none() {
                pqc_error = Some(format!(
                    "audit entry seq {} is missing ML-DSA-65 signature metadata",
                    entry.seq
                ));
            }
            continue;
        };

        signed_entries = signed_entries.saturating_add(1);

        let Some(vk) = verifying_keys.get(key_id).map(AsRef::as_ref) else {
            pqc_signatures_valid = false;
            if pqc_error.is_none() {
                pqc_error = Some(format!(
                    "audit entry seq {} references unknown PQC key_id `{key_id}`",
                    entry.seq
                ));
            }
            continue;
        };

        if let Err(err) = vk.verify_b64(PQC_AUDIT_SIG_CONTEXT, entry.entry_hash.as_bytes(), sig_b64)
        {
            pqc_signatures_valid = false;
            if pqc_error.is_none() {
                pqc_error = Some(format!(
                    "audit entry seq {} failed ML-DSA-65 verification: {err}",
                    entry.seq
                ));
            }
        }
    }

    AuditVerifyResponse {
        chain_valid,
        pqc_signatures_valid,
        entries_checked,
        signed_entries,
        algorithm: PQC_SIG_ALGORITHM.to_owned(),
        error: chain_error.or(pqc_error),
    }
}

/// Verify both the SHA-256 hash chain AND every NIST FIPS 204 `ML-DSA-65` detached signature
/// across `entries`, resolving pre-decoded verifying keys by `pqc_key_id`.
pub fn verify_chain_with_pqc_decoded<K: AsRef<MlDsa65VerifyingKey>>(
    entries: &[AuditEntry],
    verifying_keys: &BTreeMap<String, K>,
) -> AuditVerifyResponse {
    verify_chain_segment_with_pqc_decoded(entries, 1, GENESIS_PREV_HASH, verifying_keys)
}

fn hash_str(hasher: &mut Sha256, value: &str) {
    let bytes = value.as_bytes();
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    hasher.update(len.to_be_bytes());
    hasher.update(bytes);
}

/// Recursively sort JSON object keys so hash digests are independent of map insertion order.
fn canonical_json(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut entries: Vec<(&String, &serde_json::Value)> = map.iter().collect();
            entries.sort_by(|a, b| a.0.cmp(b.0));
            let mut sorted = serde_json::Map::with_capacity(entries.len());
            for (k, v) in entries {
                sorted.insert(k.clone(), canonical_json(v));
            }
            serde_json::Value::Object(sorted)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(canonical_json).collect())
        }
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn valid_chain_passes_and_tampering_is_detected() {
        let e1 = build_entry(
            1,
            GENESIS_PREV_HASH,
            AuditEvent {
                actor_id: Some(Uuid::new_v4()),
                actor_role: "operator".to_owned(),
                action: "connection.create".to_owned(),
                resource_kind: "connection".to_owned(),
                resource_id: "conn-1".to_owned(),
                metadata: json!({"kind": "mssql-bak"}),
                ..Default::default()
            },
        )
        .expect("entry 1");

        let e2 = build_entry(
            2,
            &e1.entry_hash,
            AuditEvent {
                actor_id: Some(Uuid::new_v4()),
                actor_role: "approver".to_owned(),
                action: "policy.approve".to_owned(),
                resource_kind: "policy_version".to_owned(),
                resource_id: "pv-1".to_owned(),
                metadata: json!({"version": 1}),
                ..Default::default()
            },
        )
        .expect("entry 2");

        verify_chain(&[e1.clone(), e2.clone()]).expect("valid chain");

        // Tamper with metadata on entry 1.
        let mut tampered = e1.clone();
        tampered.metadata = json!({"kind": "tampered"});
        assert!(matches!(
            verify_chain(&[tampered, e2.clone()]),
            Err(ServerError::AuditIntegrity { seq: 1, .. })
        ));

        // Tamper with prev_hash link on entry 2.
        let mut broken_link = e2;
        broken_link.prev_hash = GENESIS_PREV_HASH.to_owned();
        assert!(matches!(
            verify_chain(&[e1, broken_link]),
            Err(ServerError::AuditIntegrity { seq: 2, .. })
        ));
    }

    #[test]
    fn ml_dsa_65_signed_audit_entries_verify_across_key_rotation_and_detect_forgery() {
        let kp1 = MlDsa65Keypair::generate("audit-pqc-1").expect("kp1");
        let kp2 = MlDsa65Keypair::generate("audit-pqc-2").expect("kp2");

        let e1 = build_signed_entry(
            1,
            GENESIS_PREV_HASH,
            AuditEvent {
                actor_id: Some(Uuid::new_v4()),
                actor_role: "admin".to_owned(),
                action: "user.create".to_owned(),
                resource_kind: "user".to_owned(),
                resource_id: "u1".to_owned(),
                metadata: json!({"roles": ["viewer"]}),
                ..Default::default()
            },
            &kp1,
        )
        .expect("signed entry 1");

        let e2 = build_signed_entry(
            2,
            &e1.entry_hash,
            AuditEvent {
                actor_id: Some(Uuid::new_v4()),
                actor_role: "admin".to_owned(),
                action: "pqc.rotate".to_owned(),
                resource_kind: "pqc_key".to_owned(),
                resource_id: "audit-pqc-2".to_owned(),
                metadata: json!({"reason": "scheduled"}),
                ..Default::default()
            },
            &kp2,
        )
        .expect("signed entry 2");

        let mut keys = BTreeMap::new();
        keys.insert(kp1.key_id().to_owned(), kp1.verifying_key());
        keys.insert(kp2.key_id().to_owned(), kp2.verifying_key());

        let report_decoded = verify_chain_with_pqc_decoded(&[e1.clone(), e2.clone()], &keys);
        assert!(report_decoded.chain_valid);
        assert!(report_decoded.pqc_signatures_valid);
        assert_eq!(report_decoded.entries_checked, 2);
        assert_eq!(report_decoded.signed_entries, 2);
        assert!(report_decoded.error.is_none());

        // Segment verification starting from seq 2 works with pre-decoded keys.
        let seg_dec = verify_chain_segment_with_pqc_decoded(
            std::slice::from_ref(&e2),
            2,
            &e1.entry_hash,
            &keys,
        );
        assert!(seg_dec.chain_valid);
        assert!(seg_dec.pqc_signatures_valid);
        assert_eq!(seg_dec.entries_checked, 1);

        // Corrupted ML-DSA-65 signature is detected even if SHA-256 chain is intact.
        let mut forged = e2.clone();
        forged.pqc_signature_b64 = Some("AAAA".to_owned());
        let bad = verify_chain_with_pqc_decoded(&[e1.clone(), forged.clone()], &keys);
        assert!(bad.chain_valid);
        assert!(!bad.pqc_signatures_valid);
        assert!(bad.error.is_some());

        // Unknown key_id is flagged cleanly.
        let mut partial_keys = BTreeMap::new();
        partial_keys.insert(kp1.key_id().to_owned(), kp1.verifying_key());
        let missing_key = verify_chain_with_pqc_decoded(&[e1.clone(), e2.clone()], &partial_keys);
        assert!(missing_key.chain_valid);
        assert!(!missing_key.pqc_signatures_valid);
        assert!(
            missing_key
                .error
                .as_deref()
                .is_some_and(|e| e.contains("unknown PQC key_id"))
        );

        // First-error precedence: earlier entry's unknown key_id error must NOT be overwritten
        // by a later entry's signature verification failure.
        let mut only_kp2 = BTreeMap::new();
        only_kp2.insert(kp2.key_id().to_owned(), kp2.verifying_key());
        let prec1 = verify_chain_with_pqc_decoded(&[e1.clone(), forged], &only_kp2);
        assert!(prec1.chain_valid);
        assert!(!prec1.pqc_signatures_valid);
        assert!(
            prec1
                .error
                .as_deref()
                .is_some_and(|e| e.contains("seq 1") && e.contains("unknown PQC key_id")),
            "expected seq 1 unknown key_id error, got {:?}",
            prec1.error
        );

        // Reverse ordering: earlier entry's signature verification failure wins over later unknown key_id.
        let mut forged_e1 = e1.clone();
        forged_e1.pqc_signature_b64 = Some("AAAA".to_owned());
        let prec2 = verify_chain_with_pqc_decoded(&[forged_e1, e2.clone()], &partial_keys);
        assert!(prec2.chain_valid);
        assert!(!prec2.pqc_signatures_valid);
        assert!(
            prec2
                .error
                .as_deref()
                .is_some_and(|e| e.contains("seq 1") && e.contains("failed ML-DSA-65 verification")),
            "expected seq 1 verification error, got {:?}",
            prec2.error
        );

        // Chain error takes priority over PQC signature errors.
        let mut tampered_e1 = e1;
        tampered_e1.metadata = json!({"roles": ["tampered"]});
        let chain_over_pqc = verify_chain_with_pqc_decoded(&[tampered_e1, e2], &only_kp2);
        assert!(!chain_over_pqc.chain_valid);
        assert!(!chain_over_pqc.pqc_signatures_valid);
        assert!(
            chain_over_pqc
                .error
                .as_deref()
                .is_some_and(|e| e.contains("entry_hash")),
            "expected chain integrity error to take precedence, got {:?}",
            chain_over_pqc.error
        );
    }

    #[test]
    fn anonymous_actor_sequence_gap_and_canonical_json_key_ordering() {
        let anon = build_entry(
            1,
            GENESIS_PREV_HASH,
            AuditEvent {
                actor_id: None,
                actor_role: "anonymous".to_owned(),
                action: "system.boot".to_owned(),
                resource_kind: "system".to_owned(),
                resource_id: "srv-1".to_owned(),
                metadata: json!({
                    "b": [1, {"z": 2, "a": 3}],
                    "a": true
                }),
                ..Default::default()
            },
        )
        .expect("anon entry");
        verify_chain(std::slice::from_ref(&anon)).expect("valid anon entry");

        // Reordered keys in metadata hash identically via canonical_json.
        let h_reordered = compute_entry_hash(
            anon.seq,
            anon.id,
            anon.occurred_at,
            anon.actor_id,
            &anon.actor_role,
            &anon.action,
            anon.status,
            anon.error_message.as_deref(),
            &anon.resource_kind,
            &anon.resource_id,
            &json!({"a": true, "b": [1, {"a": 3, "z": 2}]}),
            &anon.prev_hash,
        )
        .expect("recomputed");
        assert_eq!(h_reordered, anon.entry_hash);

        // Non-contiguous sequence number is rejected.
        let mut bad_seq = anon;
        bad_seq.seq = 2;
        assert!(matches!(
            verify_chain(&[bad_seq]),
            Err(ServerError::AuditIntegrity { seq: 2, .. })
        ));
    }

    #[test]
    fn build_signed_entries_batch_chains_and_signs_identically_to_single_entry() {
        let kp = MlDsa65Keypair::from_seed("audit-batch-key-1", &[0x5A; 32]);
        let mut keys = BTreeMap::new();
        keys.insert(kp.key_id().to_owned(), kp.verifying_key());

        // Empty batch returns empty vec.
        let empty =
            build_signed_entries_batch(1, GENESIS_PREV_HASH, Vec::new(), &kp).expect("empty batch");
        assert!(empty.is_empty());

        // Single-item batch matches build_signed_entry format.
        let single_events = vec![AuditEvent {
            actor_id: None,
            actor_role: "system:scheduler".to_owned(),
            action: "run.start".to_owned(),
            resource_kind: "run".to_owned(),
            resource_id: "single-0".to_owned(),
            metadata: json!({"idx": 0}),
            ..Default::default()
        }];
        let single = build_signed_entries_batch(1, GENESIS_PREV_HASH, single_events, &kp)
            .expect("single batch");
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].seq, 1);
        assert_eq!(single[0].prev_hash, GENESIS_PREV_HASH);
        assert_eq!(single[0].pqc_key_id.as_deref(), Some("audit-batch-key-1"));
        assert_eq!(single[0].pqc_algorithm.as_deref(), Some(PQC_SIG_ALGORITHM));
        assert!(single[0].pqc_signature_b64.is_some());

        // Multi-item batch continuing from single[0] chains contiguously and verifies cleanly.
        let batch_events: Vec<AuditEvent> = (1..=32)
            .map(|i| AuditEvent {
                actor_id: None,
                actor_role: "system:scheduler".to_owned(),
                action: "run.start".to_owned(),
                resource_kind: "run".to_owned(),
                resource_id: format!("batch-{i}"),
                metadata: json!({"idx": i}),
                ..Default::default()
            })
            .collect();
        let batch = build_signed_entries_batch(2, &single[0].entry_hash, batch_events, &kp)
            .expect("multi batch");
        assert_eq!(batch.len(), 32);

        let mut all = single;
        all.extend(batch);
        for (i, entry) in all.iter().enumerate() {
            assert_eq!(entry.seq, u64::try_from(i + 1).expect("seq fits u64"));
            assert_eq!(entry.pqc_key_id.as_deref(), Some("audit-batch-key-1"));
            assert_eq!(entry.pqc_algorithm.as_deref(), Some(PQC_SIG_ALGORITHM));
            let expected_sig = kp
                .sign_with_context(PQC_AUDIT_SIG_CONTEXT, entry.entry_hash.as_bytes())
                .expect("deterministic sig");
            assert_eq!(
                entry.pqc_signature_b64.as_deref(),
                Some(expected_sig.as_str())
            );
        }

        let report = verify_chain_with_pqc_decoded(&all, &keys);
        assert!(report.chain_valid, "chain_valid failed: {:?}", report.error);
        assert!(
            report.pqc_signatures_valid,
            "pqc_signatures_valid failed: {:?}",
            report.error
        );
        assert_eq!(report.entries_checked, 33);
        assert_eq!(report.signed_entries, 33);
    }

    #[test]
    fn mixed_v1_and_v2_chain_verifies_and_detects_status_and_error_tampering() {
        let kp = MlDsa65Keypair::from_seed("audit-mixed-v1-v2-key", &[0x2B; 32]);
        let mut keys = BTreeMap::new();
        keys.insert(kp.key_id().to_owned(), kp.verifying_key());

        // Construct a legacy v1 entry signed with ML-DSA-65.
        let v1_id = Uuid::new_v4();
        let v1_ts = Timestamp::now();
        let v1_meta = json!({"legacy": true});
        let v1_hash = compute_entry_hash_v1(
            1,
            v1_id,
            v1_ts,
            None,
            "admin",
            "policy.approve",
            "policy_version",
            "pv-legacy",
            &v1_meta,
            GENESIS_PREV_HASH,
        )
        .expect("v1 hash");
        let v1_sig = kp
            .sign_with_context(PQC_AUDIT_SIG_CONTEXT, v1_hash.as_bytes())
            .expect("v1 sig");
        let v1_entry = AuditEntry {
            seq: 1,
            id: v1_id,
            occurred_at: v1_ts,
            actor_id: None,
            actor_role: "admin".to_owned(),
            action: "policy.approve".to_owned(),
            status: AuditStatus::Succeeded,
            error_message: None,
            resource_kind: "policy_version".to_owned(),
            resource_id: "pv-legacy".to_owned(),
            metadata: v1_meta,
            prev_hash: GENESIS_PREV_HASH.to_owned(),
            entry_hash: v1_hash,
            pqc_key_id: Some(kp.key_id().to_owned()),
            pqc_algorithm: Some(PQC_SIG_ALGORITHM.to_owned()),
            pqc_signature_b64: Some(v1_sig),
        };

        // Append a v2 failed entry whose error_message contains secrets that must be sanitized.
        let v2_entry = build_signed_entry(
            2,
            &v1_entry.entry_hash,
            AuditEvent {
                actor_id: Some(Uuid::new_v4()),
                actor_role: "operator".to_owned(),
                action: "probe.fail".to_owned(),
                status: AuditStatus::Failed,
                error_message: Some(
                    "connect failed for postgres://alice:supersecret@db.internal:5432/app?token=abc"
                        .to_owned(),
                ),
                resource_kind: "probe_job".to_owned(),
                resource_id: "probe-42".to_owned(),
                metadata: json!({"connector_kind": "postgres"}),
            },
            &kp,
        )
        .expect("v2 failed entry");

        assert_eq!(v2_entry.status, AuditStatus::Failed);
        let sanitized_err = v2_entry
            .error_message
            .as_deref()
            .expect("sanitized error_message");
        assert!(
            !sanitized_err.contains("supersecret") && !sanitized_err.contains("token=abc"),
            "credentials must be scrubbed from audit error_message: {sanitized_err}"
        );

        // Mixed v1 + v2 chain verifies both SHA-256 and ML-DSA-65 cleanly.
        let report = verify_chain_with_pqc_decoded(&[v1_entry.clone(), v2_entry.clone()], &keys);
        assert!(report.chain_valid, "mixed chain failed: {:?}", report.error);
        assert!(
            report.pqc_signatures_valid,
            "mixed PQC signatures failed: {:?}",
            report.error
        );

        // Tampering with status on v1 entry is rejected (no v1 fallback for Failed).
        let mut tampered_v1 = v1_entry.clone();
        tampered_v1.status = AuditStatus::Failed;
        assert!(matches!(
            verify_chain(&[tampered_v1, v2_entry.clone()]),
            Err(ServerError::AuditIntegrity { seq: 1, .. })
        ));

        // Tampering with status on v2 entry is rejected.
        let mut tampered_v2_status = v2_entry.clone();
        tampered_v2_status.status = AuditStatus::Succeeded;
        assert!(matches!(
            verify_chain(&[v1_entry.clone(), tampered_v2_status]),
            Err(ServerError::AuditIntegrity { seq: 2, .. })
        ));

        // Tampering with error_message on v2 entry is rejected.
        let mut tampered_v2_err = v2_entry;
        tampered_v2_err.error_message = Some("tampered reason".to_owned());
        assert!(matches!(
            verify_chain(&[v1_entry, tampered_v2_err]),
            Err(ServerError::AuditIntegrity { seq: 2, .. })
        ));
    }
}
