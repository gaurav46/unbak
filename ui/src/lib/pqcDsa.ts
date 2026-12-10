/**
 * Browser-side NIST FIPS 204 `ML-DSA-65` audit signature verification.
 *
 * Wire-compatible byte-for-byte with `crates/unbak-keys/src/pqc.rs` (`RustCrypto` `ml-dsa`).
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { base64ToBytes, textEncoder } from './pqcCommon';

export const PQC_AUDIT_SIG_CONTEXT = 'unbak:pqc-audit:ml-dsa-65:v1';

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
    const sig = base64ToBytes(signatureB64);
    const msg = textEncoder.encode(entryHash);
    const context = textEncoder.encode(PQC_AUDIT_SIG_CONTEXT);
    return ml_dsa65.verify(sig, msg, publicKey, { context });
  } catch {
    return false;
  }
}
