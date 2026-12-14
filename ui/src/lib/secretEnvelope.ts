/**
 * Browser-side secret encapsulation for `POST /api/keys` (ADR 0008 + ADR 0012).
 *
 * Seals user-supplied secret material to the server's active NIST FIPS 203 `ML-KEM-768` public key
 * (`GET /api/crypto/pqc-keys`) using `ML-KEM-768 + HKDF-SHA256 + AES-256-GCM` with associated data
 * `keys.create:<name>:<purpose>`. The server decapsulates into zeroizing memory and wraps a fresh
 * 256-bit DEK under `UNBAK_KEK_FILE`.
 *
 * Fails closed when browser CSPRNG (`crypto.getRandomValues`) or Web Crypto (`crypto.subtle`) is
 * unavailable — never falls back to deterministic or non-AEAD masking.
 */
import type { PqcChallengedEnvelope, PqcKemPublicKey } from './pqcCommon';

/**
 * Construct the canonical AAD prefix binding a sealed secret upload to its logical name and purpose.
 * The single-use challenge from `POST /api/crypto/pqc-challenge` is appended as `:<challenge>`.
 */
export function secretUploadAad(name: string, purpose: string): string {
  return `keys.create:${name.trim()}:${purpose.trim()}`;
}

/**
 * Seal a user-supplied secret to the server's `ML-KEM-768` public key and single-use challenge
 * before upload.
 *
 * Throws if Web Crypto (`crypto.subtle`) or CSPRNG (`crypto.getRandomValues`) is unavailable.
 */
export async function sealSecretForUpload(
  kemKey: PqcKemPublicKey,
  name: string,
  purpose: string,
  challenge: string,
  plaintext: string,
): Promise<PqcChallengedEnvelope> {
  if (
    typeof globalThis.crypto === 'undefined' ||
    typeof globalThis.crypto.getRandomValues !== 'function' ||
    typeof globalThis.crypto.subtle === 'undefined'
  ) {
    throw new Error(
      'Web Crypto API (HTTPS/secure context with CSPRNG) is required to seal secrets before upload.',
    );
  }
  const { encapsulateChallengedPassword } = await import('./pqcKem');
  return encapsulateChallengedPassword(
    kemKey,
    secretUploadAad(name, purpose),
    challenge,
    plaintext,
  );
}
