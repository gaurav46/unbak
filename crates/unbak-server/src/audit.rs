//! Append-only, SHA-256 hash-chained & NIST FIPS 204 `ML-DSA-65` signed audit log primitives
//! and integrity verification.
//!
//! Every control-plane mutation appends an [`AuditEntry`] whose `entry_hash` commits to all
//! canonical fields plus `prev_hash`, and is additionally signed with `ML-DSA-65` so any
//! modification, deletion, reordering, or key forgery breaks [`verify_chain_with_pqc`].

use std::collections::BTreeMap;

use jiff::Timestamp;
use sha2::{Digest, Sha256};
use unbak_keys::{MlDsa65Keypair, MlDsa65VerifyingKey, PQC_AUDIT_SIG_CONTEXT, PQC_SIG_ALGORITHM};
use uuid::Uuid;

use crate::error::{Result, ServerError};
use crate::models::{AuditEntry, AuditVerifyResponse};

/// Domain-separation prefix for canonical audit log hashing (`v1`).
const AUDIT_DOMAIN: &[u8] = b"unbak:audit:v1\0";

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
    /// Target resource kind.
    pub resource_kind: String,
    /// Target resource identifier.
    pub resource_id: String,
    /// Value-free structured metadata JSON (must never include row values or secrets).
    pub metadata: serde_json::Value,
}

/// Compute the deterministic canonical SHA-256 hex digest for an audit entry.
#[allow(clippy::too_many_arguments)]
pub fn compute_entry_hash(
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
    hasher.update(AUDIT_DOMAIN);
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

/// Construct a SHA-256 hash-chained [`AuditEntry`] without a PQC signature.
pub fn build_entry(seq: u64, prev_hash: &str, event: AuditEvent) -> Result<AuditEntry> {
    let id = Uuid::new_v4();
    let occurred_at = Timestamp::now();
    let entry_hash = compute_entry_hash(
        seq,
        id,
        occurred_at,
        event.actor_id,
        &event.actor_role,
        &event.action,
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
    let sig_b64 = signing_key
        .sign_with_context(PQC_AUDIT_SIG_CONTEXT, entry.entry_hash.as_bytes())
        .map_err(|e| ServerError::Crypto(format!("ML-DSA-65 audit signing failed: {e}")))?;
    entry.pqc_key_id = Some(signing_key.key_id().to_owned());
    entry.pqc_algorithm = Some(PQC_SIG_ALGORITHM.to_owned());
    entry.pqc_signature_b64 = Some(sig_b64);
    Ok(entry)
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

        let recomputed = compute_entry_hash(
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

        if recomputed != entry.entry_hash {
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

enum KeyLookup<'a> {
    Found(&'a MlDsa65VerifyingKey),
    DecodeError(&'a str),
    Unknown,
}

fn verify_chain_segment_with_pqc_lookup<'a, F>(
    entries: &[AuditEntry],
    start_seq: u64,
    start_prev_hash: &str,
    lookup_key: F,
) -> AuditVerifyResponse
where
    F: Fn(&str) -> KeyLookup<'a>,
{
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

        let vk = match lookup_key(key_id) {
            KeyLookup::Found(vk) => vk,
            KeyLookup::DecodeError(err) => {
                pqc_signatures_valid = false;
                if pqc_error.is_none() {
                    pqc_error = Some(format!(
                        "audit entry seq {} failed ML-DSA-65 verification: {err}",
                        entry.seq
                    ));
                }
                continue;
            }
            KeyLookup::Unknown => {
                pqc_signatures_valid = false;
                if pqc_error.is_none() {
                    pqc_error = Some(format!(
                        "audit entry seq {} references unknown PQC key_id `{key_id}`",
                        entry.seq
                    ));
                }
                continue;
            }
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
/// across a contiguous segment of `entries` starting at `start_seq` and `start_prev_hash`,
/// resolving pre-decoded verifying keys by `pqc_key_id`.
pub fn verify_chain_segment_with_pqc_decoded<K: AsRef<MlDsa65VerifyingKey>>(
    entries: &[AuditEntry],
    start_seq: u64,
    start_prev_hash: &str,
    verifying_keys: &BTreeMap<String, K>,
) -> AuditVerifyResponse {
    verify_chain_segment_with_pqc_lookup(entries, start_seq, start_prev_hash, |key_id| {
        match verifying_keys.get(key_id) {
            Some(vk) => KeyLookup::Found(vk.as_ref()),
            None => KeyLookup::Unknown,
        }
    })
}

/// Verify both the SHA-256 hash chain AND every NIST FIPS 204 `ML-DSA-65` detached signature
/// across `entries`, resolving pre-decoded verifying keys by `pqc_key_id`.
pub fn verify_chain_with_pqc_decoded<K: AsRef<MlDsa65VerifyingKey>>(
    entries: &[AuditEntry],
    verifying_keys: &BTreeMap<String, K>,
) -> AuditVerifyResponse {
    verify_chain_segment_with_pqc_decoded(entries, 1, GENESIS_PREV_HASH, verifying_keys)
}

/// Verify both the SHA-256 hash chain AND every NIST FIPS 204 `ML-DSA-65` detached signature
/// across a contiguous segment of `entries` starting at `start_seq` and `start_prev_hash`,
/// resolving historical base64-encoded verifying keys by `pqc_key_id`.
///
/// Each verifying key is decoded once before verifying all entries.
pub fn verify_chain_segment_with_pqc(
    entries: &[AuditEntry],
    start_seq: u64,
    start_prev_hash: &str,
    verifying_keys_b64: &BTreeMap<String, String>,
) -> AuditVerifyResponse {
    let decoded: BTreeMap<&str, std::result::Result<MlDsa65VerifyingKey, String>> =
        verifying_keys_b64
            .iter()
            .map(|(key_id, vk_b64)| {
                (
                    key_id.as_str(),
                    MlDsa65VerifyingKey::from_b64(vk_b64).map_err(|err| err.to_string()),
                )
            })
            .collect();

    verify_chain_segment_with_pqc_lookup(
        entries,
        start_seq,
        start_prev_hash,
        |key_id| match decoded.get(key_id) {
            Some(Ok(vk)) => KeyLookup::Found(vk),
            Some(Err(err)) => KeyLookup::DecodeError(err.as_str()),
            None => KeyLookup::Unknown,
        },
    )
}

/// Verify both the SHA-256 hash chain AND every NIST FIPS 204 `ML-DSA-65` detached signature
/// across `entries`, resolving historical base64-encoded verifying keys by `pqc_key_id`.
pub fn verify_chain_with_pqc(
    entries: &[AuditEntry],
    verifying_keys_b64: &BTreeMap<String, String>,
) -> AuditVerifyResponse {
    verify_chain_segment_with_pqc(entries, 1, GENESIS_PREV_HASH, verifying_keys_b64)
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

        // Backward-compatible base64 verifying key API verifies identically.
        let mut keys_b64 = BTreeMap::new();
        keys_b64.insert(kp1.key_id().to_owned(), kp1.verifying_key_b64());
        keys_b64.insert(kp2.key_id().to_owned(), kp2.verifying_key_b64());
        let report_b64 = verify_chain_with_pqc(&[e1.clone(), e2.clone()], &keys_b64);
        assert!(report_b64.chain_valid);
        assert!(report_b64.pqc_signatures_valid);
        assert_eq!(report_b64.entries_checked, 2);
        assert_eq!(report_b64.signed_entries, 2);

        // Segment verification starting from seq 2 works with both b64 and pre-decoded keys.
        let seg_b64 =
            verify_chain_segment_with_pqc(std::slice::from_ref(&e2), 2, &e1.entry_hash, &keys_b64);
        assert!(seg_b64.chain_valid);
        assert!(seg_b64.pqc_signatures_valid);
        assert_eq!(seg_b64.entries_checked, 1);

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
        let bad = verify_chain_with_pqc_decoded(&[e1.clone(), forged], &keys);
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

        // Error precedence: earlier entry's unknown key_id error must NOT be overwritten
        // by a later entry's malformed base64 verifying key decode error.
        let mut unknown_then_malformed = BTreeMap::new();
        unknown_then_malformed.insert(kp2.key_id().to_owned(), "!!!not-valid-b64!!!".to_owned());
        let prec1 = verify_chain_with_pqc(&[e1.clone(), e2.clone()], &unknown_then_malformed);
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

        // Reverse ordering: earlier entry's malformed key decode error wins over later unknown key.
        let mut malformed_then_unknown = BTreeMap::new();
        malformed_then_unknown.insert(kp1.key_id().to_owned(), "!!!not-valid-b64!!!".to_owned());
        let prec2 = verify_chain_with_pqc(&[e1, e2], &malformed_then_unknown);
        assert!(prec2.chain_valid);
        assert!(!prec2.pqc_signatures_valid);
        assert!(
            prec2
                .error
                .as_deref()
                .is_some_and(|e| e.contains("seq 1") && e.contains("failed ML-DSA-65 verification")),
            "expected seq 1 decode error, got {:?}",
            prec2.error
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
}
