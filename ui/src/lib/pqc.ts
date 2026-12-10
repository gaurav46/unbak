/**
 * Browser-side NIST Post-Quantum Cryptography (FIPS 203 ML-KEM-768 + FIPS 204 ML-DSA-65).
 *
 * Wire-compatible byte-for-byte with `crates/unbak-keys/src/pqc.rs` (`RustCrypto` `ml-kem` +
 * `ml-dsa` + `hkdf` + `aes-gcm`), powered by `@noble/post-quantum` and WebCrypto `crypto.subtle`.
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';

export const PQC_KEM_ALGORITHM = 'ML-KEM-768';
export const PQC_CREDENTIAL_ENVELOPE_ALGORITHM = 'ML-KEM-768+AES-256-GCM';
export const PQC_SIG_ALGORITHM = 'ML-DSA-65';

const CREDENTIAL_INFO_PREFIX = 'unbak:pqc-cred:ml-kem-768:v1\0';
export const PQC_AUDIT_SIG_CONTEXT = 'unbak:pqc-audit:ml-dsa-65:v1';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export interface PqcEnvelope {
  key_id: string;
  algorithm: string;
  kem_ciphertext_b64: string;
  nonce_b64: string;
  ciphertext_b64: string;
  challenge?: string;
}

export interface PqcChallengedEnvelope extends PqcEnvelope {
  challenge: string;
}

export interface PqcKemPublicKey {
  key_id: string;
  public_key_b64: string;
}

/** Encode arbitrary bytes to standard RFC 4648 base64 without call-stack spread limits. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/** Decode standard RFC 4648 base64 into a fresh `Uint8Array<ArrayBuffer>`. */
export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Encode bytes as lowercase hex. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** Copy any `Uint8Array` view into a strict `Uint8Array<ArrayBuffer>` for WebCrypto compatibility. */
function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

/** Compute lowercase hex SHA-256 digest of `bytes`. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBufferView(bytes));
  return bytesToHex(new Uint8Array(digest));
}

async function deriveCredentialAesKey(
  sharedSecret: Uint8Array,
  kemCiphertext: Uint8Array,
  aadBytes: Uint8Array,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const saltBuf = await crypto.subtle.digest('SHA-256', toArrayBufferView(kemCiphertext));
  const prefixBytes = textEncoder.encode(CREDENTIAL_INFO_PREFIX);
  const info = new Uint8Array(new ArrayBuffer(prefixBytes.length + aadBytes.length));
  info.set(prefixBytes, 0);
  info.set(aadBytes, prefixBytes.length);

  const hkdfKey = await crypto.subtle.importKey(
    'raw',
    toArrayBufferView(sharedSecret),
    'HKDF',
    false,
    ['deriveKey'],
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBuf,
      info,
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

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
  const context = textEncoder.encode(PQC_AUDIT_SIG_CONTEXT);
  const sig = ml_dsa65.sign(
    msg,
    secretKey,
    options?.deterministic ? { context, extraEntropy: false } : { context },
  );
  return bytesToBase64(sig);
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
    const sig = base64ToBytes(signatureB64);
    const msg = textEncoder.encode(entryHash);
    const context = textEncoder.encode(PQC_AUDIT_SIG_CONTEXT);
    return ml_dsa65.verify(sig, msg, publicKey, { context });
  } catch {
    return false;
  }
}

/** Short human-readable fingerprint preview (first 16 hex chars grouped in 4s). */
export function shortFingerprint(hex: string): string {
  const trimmed = hex.slice(0, 16);
  return trimmed.replace(/(.{4})(?=.)/g, '$1:');
}
