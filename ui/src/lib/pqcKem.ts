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
  requireWebCryptoSubtle,
  textEncoder,
  toArrayBufferView,
  type PqcChallengedEnvelope,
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
  const subtle = requireWebCryptoSubtle('to encrypt credentials');
  const ekBytes = base64ToBytes(kemKey.public_key_b64);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(ekBytes, deterministic?.msg);

  const nonce = deterministic?.nonce
    ? toArrayBufferView(deterministic.nonce)
    : crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));

  const aadBytes = toArrayBufferView(textEncoder.encode(aad));
  const plaintext = toArrayBufferView(textEncoder.encode(password));
  const aesKey = await deriveCredentialAesKey(sharedSecret, cipherText, aadBytes, 'encrypt');

  const encryptedBuf = await subtle.encrypt(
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

/**
 * Seal a sensitive password bound to a single-use server challenge token from
 * `POST /api/crypto/pqc-challenge`, formatting AAD as `${aadPrefix}:${challenge}` and attaching
 * `challenge` to the returned envelope.
 */
export async function encapsulateChallengedPassword(
  kemKey: PqcKemPublicKey,
  aadPrefix: string,
  challenge: string,
  password: string,
): Promise<PqcChallengedEnvelope> {
  const trimmedChallenge = challenge.trim();
  if (!trimmedChallenge) {
    throw new Error('PQC challenge token must be non-empty');
  }
  const envelope = await encapsulatePassword(kemKey, `${aadPrefix}:${trimmedChallenge}`, password);
  return {
    ...envelope,
    challenge: trimmedChallenge,
  };
}
