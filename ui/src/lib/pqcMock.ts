/**
 * Mock and test-only NIST Post-Quantum Cryptography helpers (decapsulation, key generation, and
 * audit signing) used by Vitest unit tests and the in-browser MSW mock server.
 *
 * Never imported by production application code.
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import {
  base64ToBytes,
  bytesToBase64,
  deriveCredentialAesKey,
  PQC_CREDENTIAL_ENVELOPE_ALGORITHM,
  sha256Hex,
  textEncoder,
  toArrayBufferView,
  type PqcEnvelope,
} from './pqcCommon';
import { PQC_AUDIT_SIG_CONTEXT_BYTES } from './pqcDsa';

const textDecoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Decapsulate and decrypt an `ML-KEM-768 + AES-256-GCM` credential envelope using a held secret
 * key (used by unit tests and the in-browser MSW mock server for full PQC parity).
 */
export async function decapsulatePassword(
  secretKey: Uint8Array,
  expectedKeyId: string,
  aad: string,
  envelope: PqcEnvelope,
): Promise<string> {
  if (envelope.algorithm !== PQC_CREDENTIAL_ENVELOPE_ALGORITHM) {
    throw new Error(`Unsupported PQC envelope algorithm "${envelope.algorithm}"`);
  }
  if (envelope.key_id !== expectedKeyId) {
    throw new Error(
      `PQC key_id mismatch: envelope targets "${envelope.key_id}", active key is "${expectedKeyId}"`,
    );
  }

  const kemCt = base64ToBytes(envelope.kem_ciphertext_b64);
  const nonce = base64ToBytes(envelope.nonce_b64);
  const ciphertext = base64ToBytes(envelope.ciphertext_b64);
  const aadBytes = toArrayBufferView(textEncoder.encode(aad));

  const sharedSecret = ml_kem768.decapsulate(kemCt, secretKey);
  try {
    const aesKey = await deriveCredentialAesKey(sharedSecret, kemCt, aadBytes, 'decrypt');
    const decryptedBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aadBytes },
      aesKey,
      ciphertext,
    );
    return textDecoder.decode(decryptedBuf);
  } finally {
    sharedSecret.fill(0);
  }
}

/** Generate a fresh FIPS 203 `ML-KEM-768` keypair (used by tests and MSW mock server). */
export async function generateMlKem768Keypair(seed?: Uint8Array): Promise<{
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyB64: string;
  fingerprintSha256: string;
}> {
  const { publicKey, secretKey } = ml_kem768.keygen(seed);
  const fingerprintSha256 = await sha256Hex(publicKey);
  return {
    publicKey,
    secretKey,
    publicKeyB64: bytesToBase64(publicKey),
    fingerprintSha256,
  };
}

/** Generate a fresh FIPS 204 `ML-DSA-65` keypair (used by tests and MSW mock server). */
export async function generateMlDsa65Keypair(seed?: Uint8Array): Promise<{
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  publicKeyB64: string;
  fingerprintSha256: string;
}> {
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  const fingerprintSha256 = await sha256Hex(publicKey);
  return {
    publicKey,
    secretKey,
    publicKeyB64: bytesToBase64(publicKey),
    fingerprintSha256,
  };
}

/** Sign an audit `entry_hash` using NIST FIPS 204 `ML-DSA-65` with unbak's audit domain context. */
export function signAuditEntryHash(
  secretKey: Uint8Array,
  entryHash: string,
  options?: { deterministic?: boolean },
): string {
  const msg = textEncoder.encode(entryHash);
  const sig = ml_dsa65.sign(
    msg,
    secretKey,
    options?.deterministic
      ? { context: PQC_AUDIT_SIG_CONTEXT_BYTES, extraEntropy: false }
      : { context: PQC_AUDIT_SIG_CONTEXT_BYTES },
  );
  return bytesToBase64(sig);
}
