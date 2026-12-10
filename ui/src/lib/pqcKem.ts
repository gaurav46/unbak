/**
 * Browser-side NIST FIPS 203 `ML-KEM-768` credential encapsulation.
 *
 * Wire-compatible byte-for-byte with `crates/unbak-keys/src/pqc.rs` (`RustCrypto` `ml-kem` +
 * `hkdf` + `aes-gcm`), powered by `@noble/post-quantum` and WebCrypto `crypto.subtle`.
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import {
  base64ToBytes,
  bytesToBase64,
  deriveCredentialAesKey,
  PQC_CREDENTIAL_ENVELOPE_ALGORITHM,
  textEncoder,
  toArrayBufferView,
  type PqcEnvelope,
  type PqcKemPublicKey,
} from './pqcCommon';

/**
 * Seal a sensitive password in the browser using NIST FIPS 203 `ML-KEM-768` + `HKDF-SHA256` +
 * `AES-256-GCM`, binding `aad` (for example `"auth.login:<username>"`) into both HKDF `info` and
 * AES-GCM authenticated data.
 */
export async function encapsulatePassword(
  kemKey: PqcKemPublicKey,
  aad: string,
  password: string,
  deterministic?: { msg?: Uint8Array; nonce?: Uint8Array },
): Promise<PqcEnvelope> {
  const ekBytes = base64ToBytes(kemKey.public_key_b64);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(ekBytes, deterministic?.msg);

  const nonce = deterministic?.nonce
    ? toArrayBufferView(deterministic.nonce)
    : crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));

  const aadBytes = toArrayBufferView(textEncoder.encode(aad));
  const plaintext = toArrayBufferView(textEncoder.encode(password));
  const aesKey = await deriveCredentialAesKey(sharedSecret, cipherText, aadBytes, 'encrypt');

  const encryptedBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aadBytes },
    aesKey,
    plaintext,
  );

  // Zeroize transient shared secret & plaintext buffers in memory.
  sharedSecret.fill(0);
  plaintext.fill(0);

  return {
    key_id: kemKey.key_id,
    algorithm: PQC_CREDENTIAL_ENVELOPE_ALGORITHM,
    kem_ciphertext_b64: bytesToBase64(cipherText),
    nonce_b64: bytesToBase64(nonce),
    ciphertext_b64: bytesToBase64(new Uint8Array(encryptedBuf)),
  };
}
