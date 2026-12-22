/**
 * Shared constants, types, encoding helpers, and WebCrypto primitives for browser-side NIST
 * Post-Quantum Cryptography (FIPS 203 ML-KEM-768 + FIPS 204 ML-DSA-65).
 *
 * Kept free of `@noble/post-quantum` imports so callers like `LoginScreen` can format key
 * fingerprints without pulling any cryptographic algorithm code into their chunk.
 */

export const PQC_KEM_ALGORITHM = 'ML-KEM-768';
export const PQC_CREDENTIAL_ENVELOPE_ALGORITHM = 'ML-KEM-768+AES-256-GCM';
export const PQC_SIG_ALGORITHM = 'ML-DSA-65';

const CREDENTIAL_INFO_PREFIX = 'unbak:pqc-cred:ml-kem-768:v1\0';

export const textEncoder = new TextEncoder();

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
function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** Copy any `Uint8Array` view into a strict `Uint8Array<ArrayBuffer>` for WebCrypto compatibility. */
export function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export const WEB_CRYPTO_REQUIRED_MESSAGE =
  'Web Crypto API (HTTPS or localhost secure context with CSPRNG) is required for encrypted operations.';

/**
 * Returns `true` when the runtime provides both a CSPRNG (`crypto.getRandomValues`) and
 * `SubtleCrypto` (`crypto.subtle`), which browsers expose only in secure contexts (HTTPS or
 * `localhost`).
 */
export function isWebCryptoAvailable(): boolean {
  const webCrypto = globalThis.crypto;
  return (
    typeof webCrypto !== 'undefined' &&
    typeof webCrypto.getRandomValues === 'function' &&
    typeof webCrypto.subtle !== 'undefined' &&
    webCrypto.subtle !== null
  );
}

/**
 * Fail-closed guard returning `globalThis.crypto.subtle` when Web Crypto + CSPRNG are available,
 * or throwing an actionable error otherwise.
 */
export function requireWebCryptoSubtle(context?: string): SubtleCrypto {
  if (!isWebCryptoAvailable()) {
    throw new Error(
      context
        ? `Web Crypto API (HTTPS/secure context with CSPRNG) is required ${context}.`
        : WEB_CRYPTO_REQUIRED_MESSAGE,
    );
  }
  return globalThis.crypto.subtle;
}

/** Compute lowercase hex SHA-256 digest of `bytes`. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = requireWebCryptoSubtle('to compute SHA-256 digests');
  const digest = await subtle.digest('SHA-256', toArrayBufferView(bytes));
  return bytesToHex(new Uint8Array(digest));
}

export async function deriveCredentialAesKey(
  sharedSecret: Uint8Array,
  kemCiphertext: Uint8Array,
  aadBytes: Uint8Array,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const subtle = requireWebCryptoSubtle('to derive credential encryption keys');
  const saltBuf = await subtle.digest('SHA-256', toArrayBufferView(kemCiphertext));
  const prefixBytes = textEncoder.encode(CREDENTIAL_INFO_PREFIX);
  const info = new Uint8Array(new ArrayBuffer(prefixBytes.length + aadBytes.length));
  info.set(prefixBytes, 0);
  info.set(aadBytes, prefixBytes.length);

  const hkdfKey = await subtle.importKey('raw', toArrayBufferView(sharedSecret), 'HKDF', false, [
    'deriveKey',
  ]);

  return subtle.deriveKey(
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

/** Short human-readable fingerprint preview (first 16 hex chars grouped in 4s). */
export function shortFingerprint(hex: string): string {
  const trimmed = hex.slice(0, 16);
  return trimmed.replace(/(.{4})(?=.)/g, '$1:');
}
