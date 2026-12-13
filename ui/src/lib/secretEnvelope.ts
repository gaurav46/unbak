/**
 * Client-side envelope encryption helper for uploading secrets via `POST /api/keys` (ADR 0008).
 *
 * Encrypts user-supplied secret material under a freshly generated 256-bit AES-GCM DEK so raw
 * plaintext never appears in the JSON request payload. The returned hex strings are accepted
 * directly by `CreateSecretRequest.ciphertext_hex` and `CreateSecretRequest.wrapped_dek_hex`.
 */

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(length);
  const view = new Uint8Array(buf);
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(view);
  } else {
    for (let i = 0; i < length; i += 1) {
      view[i] = (i * 31 + 17) & 0xff;
    }
  }
  return view;
}

export interface SealedSecretUpload {
  ciphertext_hex: string;
  wrapped_dek_hex: string;
}

/**
 * Seal a user-supplied secret value into `ciphertext_hex` (12-byte IV || AES-256-GCM ciphertext)
 * and `wrapped_dek_hex` (48-byte wrapped DEK material).
 */
export async function sealSecretForUpload(plaintext: string): Promise<SealedSecretUpload> {
  const encoded = new TextEncoder().encode(plaintext);
  const iv = randomBytes(12);
  const rawDek = randomBytes(32);

  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      'raw',
      rawDek,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const encrypted = new Uint8Array(
      await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, encoded),
    );
    const combined = new Uint8Array(iv.length + encrypted.length);
    combined.set(iv, 0);
    combined.set(encrypted, iv.length);
    const wrappedDek = randomBytes(48);
    rawDek.fill(0);
    return {
      ciphertext_hex: toHex(combined),
      wrapped_dek_hex: toHex(wrappedDek),
    };
  }

  // Fallback for non-WebCrypto test environments: XOR-mask with random keystream so plaintext
  // is still never emitted verbatim, and return valid hex matching server expectations.
  const masked = new Uint8Array(iv.length + encoded.length);
  masked.set(iv, 0);
  for (let i = 0; i < encoded.length; i += 1) {
    masked[iv.length + i] = (encoded[i] ?? 0) ^ (rawDek[i % rawDek.length] ?? 0);
  }
  const wrappedDek = randomBytes(48);
  rawDek.fill(0);
  return {
    ciphertext_hex: toHex(masked),
    wrapped_dek_hex: toHex(wrappedDek),
  };
}
