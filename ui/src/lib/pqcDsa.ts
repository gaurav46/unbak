/**
 * Browser-side NIST FIPS 204 `ML-DSA-65` audit signature verification.
 *
 * Wire-compatible byte-for-byte with `crates/unbak-keys/src/pqc.rs` (`RustCrypto` `ml-dsa`).
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { base64ToBytes, textEncoder } from './pqcCommon';

export const PQC_AUDIT_SIG_CONTEXT = 'unbak:pqc-audit:ml-dsa-65:v1';
export const PQC_AUDIT_SIG_CONTEXT_BYTES = textEncoder.encode(PQC_AUDIT_SIG_CONTEXT);

export interface AuditEntryVerificationInput {
  seq: number;
  entry_hash: string;
  pqc_key_id?: string | null;
  pqc_signature_b64?: string | null;
}

export interface AuditBatchVerificationEntryResult {
  seq: number;
  valid: boolean;
}

export interface AuditBatchVerificationResult {
  checked: number;
  validCount: number;
  allValid: boolean;
  results: AuditBatchVerificationEntryResult[];
}

/**
 * Verify an audit log entry's NIST FIPS 204 `ML-DSA-65` detached signature using a pre-decoded
 * verifying key (`Uint8Array`) and hoisted domain context bytes.
 */
export function verifyAuditEntrySignatureWithBytes(
  publicKey: Uint8Array,
  entryHash: string,
  signatureB64: string,
): boolean {
  try {
    const sig = base64ToBytes(signatureB64);
    const msg = textEncoder.encode(entryHash);
    return ml_dsa65.verify(sig, msg, publicKey, { context: PQC_AUDIT_SIG_CONTEXT_BYTES });
  } catch {
    return false;
  }
}

/**
 * Independently verify an audit log entry's NIST FIPS 204 `ML-DSA-65` detached signature inside
 * the browser using only the published verifying key.
 */
export function verifyAuditEntrySignature(
  publicKeyB64: string,
  entryHash: string,
  signatureB64: string,
): boolean {
  try {
    const publicKey = base64ToBytes(publicKeyB64);
    return verifyAuditEntrySignatureWithBytes(publicKey, entryHash, signatureB64);
  } catch {
    return false;
  }
}

function isReadonlyStringMap(
  keysById: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): keysById is ReadonlyMap<string, string> {
  return keysById instanceof Map;
}

/**
 * Verify a batch of audit entries while decoding each unique `public_key_b64` at most once per run.
 */
export function verifyAuditEntriesBatch(
  entries: readonly AuditEntryVerificationInput[],
  keysById: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): AuditBatchVerificationResult {
  const decodedKeys = new Map<string, Uint8Array | null>();
  const getKeyBytes = (keyId: string): Uint8Array | null => {
    if (decodedKeys.has(keyId)) {
      return decodedKeys.get(keyId) ?? null;
    }
    const keyB64 = isReadonlyStringMap(keysById) ? keysById.get(keyId) : keysById[keyId];
    if (!keyB64) {
      decodedKeys.set(keyId, null);
      return null;
    }
    try {
      const bytes = base64ToBytes(keyB64);
      decodedKeys.set(keyId, bytes);
      return bytes;
    } catch {
      decodedKeys.set(keyId, null);
      return null;
    }
  };

  const results: AuditBatchVerificationEntryResult[] = [];
  let validCount = 0;
  for (const entry of entries) {
    const vk = entry.pqc_key_id ? getKeyBytes(entry.pqc_key_id) : null;
    const valid = Boolean(
      vk &&
      entry.pqc_signature_b64 &&
      verifyAuditEntrySignatureWithBytes(vk, entry.entry_hash, entry.pqc_signature_b64),
    );
    results.push({ seq: entry.seq, valid });
    if (valid) validCount += 1;
  }

  return {
    checked: entries.length,
    validCount,
    allValid: validCount === entries.length,
    results,
  };
}
