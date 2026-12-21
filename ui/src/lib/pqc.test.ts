import { describe, expect, it, vi } from 'vitest';
import {
  base64ToBytes,
  bytesToBase64,
  deriveCredentialAesKey,
  isWebCryptoAvailable,
  PQC_CREDENTIAL_ENVELOPE_ALGORITHM,
  requireWebCryptoSubtle,
  sha256Hex,
  shortFingerprint,
} from './pqcCommon';
import {
  verifyAuditEntriesBatch,
  verifyAuditEntrySignature,
  verifyAuditEntrySignatureWithBytes,
  type AuditEntryVerificationInput,
} from './pqcDsa';
import { encapsulateChallengedPassword, encapsulatePassword } from './pqcKem';
import {
  decapsulatePassword,
  generateMlDsa65Keypair,
  generateMlKem768Keypair,
  signAuditEntryHash,
} from './pqcMock';
import { verifyAuditEntriesInWorker } from './pqcVerifyClient';
import type { PqcVerifyWorkerRequest, PqcVerifyWorkerResponse } from './pqcVerify.worker';

describe('Browser Post-Quantum Cryptography (FIPS 203 ML-KEM-768 + FIPS 204 ML-DSA-65)', () => {
  it('encapsulates and decapsulates passwords via ML-KEM-768 + HKDF-SHA256 + AES-256-GCM', async () => {
    const kp = await generateMlKem768Keypair();
    expect(kp.publicKey.length).toBe(1184);
    expect(kp.fingerprintSha256).toHaveLength(64);
    expect(shortFingerprint(kp.fingerprintSha256)).toMatch(
      /^[0-9a-f]{4}:[0-9a-f]{4}:[0-9a-f]{4}:[0-9a-f]{4}$/,
    );

    const aad = 'auth.login:casey.admin';
    const password = 'synthetic-pqc-passphrase-2026!';
    const envelope = await encapsulatePassword(
      { key_id: 'pqc-kem-v1', public_key_b64: kp.publicKeyB64 },
      aad,
      password,
    );

    expect(envelope.algorithm).toBe(PQC_CREDENTIAL_ENVELOPE_ALGORITHM);
    expect(envelope.key_id).toBe('pqc-kem-v1');
    expect(base64ToBytes(envelope.kem_ciphertext_b64).length).toBe(1088);
    expect(base64ToBytes(envelope.nonce_b64).length).toBe(12);

    const recovered = await decapsulatePassword(kp.secretKey, 'pqc-kem-v1', aad, envelope);
    expect(recovered).toBe(password);

    // Mismatched AAD fails AES-GCM authentication.
    await expect(
      decapsulatePassword(kp.secretKey, 'pqc-kem-v1', 'auth.login:other.user', envelope),
    ).rejects.toThrow();

    // Tampered KEM ciphertext produces wrong implicit-rejection shared secret -> AEAD failure.
    const badKem = base64ToBytes(envelope.kem_ciphertext_b64);
    badKem[0] = (badKem[0]! ^ 0xff) & 0xff;
    await expect(
      decapsulatePassword(kp.secretKey, 'pqc-kem-v1', aad, {
        ...envelope,
        kem_ciphertext_b64: bytesToBase64(badKem),
      }),
    ).rejects.toThrow();

    // Tampered AES-GCM ciphertext fails authentication.
    const badCt = base64ToBytes(envelope.ciphertext_b64);
    badCt[0] = (badCt[0]! ^ 0x01) & 0xff;
    await expect(
      decapsulatePassword(kp.secretKey, 'pqc-kem-v1', aad, {
        ...envelope,
        ciphertext_b64: bytesToBase64(badCt),
      }),
    ).rejects.toThrow();

    // Wrong algorithm or key_id fails cleanly.
    await expect(
      decapsulatePassword(kp.secretKey, 'pqc-kem-v1', aad, {
        ...envelope,
        algorithm: 'RSA-OAEP',
      }),
    ).rejects.toThrow(/Unsupported PQC envelope algorithm/);
    await expect(decapsulatePassword(kp.secretKey, 'pqc-kem-v2', aad, envelope)).rejects.toThrow(
      /key_id mismatch/,
    );
  });

  it('signs and verifies audit entry hashes with NIST FIPS 204 ML-DSA-65', async () => {
    const kp = await generateMlDsa65Keypair();
    const other = await generateMlDsa65Keypair();
    expect(kp.publicKey.length).toBe(1952);

    const entryHash = 'a'.repeat(64);
    const sigB64 = signAuditEntryHash(kp.secretKey, entryHash);
    expect(base64ToBytes(sigB64).length).toBe(3309);

    expect(verifyAuditEntrySignature(kp.publicKeyB64, entryHash, sigB64)).toBe(true);
    expect(verifyAuditEntrySignature(kp.publicKeyB64, 'b'.repeat(64), sigB64)).toBe(false);
    expect(verifyAuditEntrySignature(other.publicKeyB64, entryHash, sigB64)).toBe(false);
    expect(verifyAuditEntrySignature('not-valid-b64!!!', entryHash, sigB64)).toBe(false);
  });

  it('matches deterministic FIPS 203/204 vectors byte-for-byte with Rust unbak-keys', async () => {
    const kemSeed = new Uint8Array(64).fill(0x42);
    const kemKp = await generateMlKem768Keypair(kemSeed);
    expect(kemKp.fingerprintSha256).toBe(
      '8cde1b49992415b527e361f52465634978fcc488d6f541c4a1fec97fd14b4661',
    );

    const msg = new Uint8Array(32).fill(0x17);
    const nonce = new Uint8Array(12).fill(0x09);
    const aad = 'auth.login:interop.user';
    const password = 'synthetic-interop-pass-42';

    const env = await encapsulatePassword(
      { key_id: 'interop-kem-v1', public_key_b64: kemKp.publicKeyB64 },
      aad,
      password,
      { msg, nonce },
    );
    expect(await sha256Hex(base64ToBytes(env.kem_ciphertext_b64))).toBe(
      'b705400fe14c8f448dd5412bf1857a60385049566303aa9f21a5d1a57e9030cd',
    );
    expect(env.ciphertext_b64).toBe('HSM6qSFG9+AXq11KTE6Y5UQXrrnlfH9CIP9QBJmW8bAHZOyLVn04al0=');

    const opened = await decapsulatePassword(kemKp.secretKey, 'interop-kem-v1', aad, env);
    expect(opened).toBe(password);

    const dsaSeed = new Uint8Array(32).fill(0x24);
    const dsaKp = await generateMlDsa65Keypair(dsaSeed);
    expect(dsaKp.fingerprintSha256).toBe(
      'a840920f30f6acb0cbf68e91fc532da5bbc805521a7704cbef71201a5aba7ff8',
    );

    const sig = signAuditEntryHash(dsaKp.secretKey, 'interop-audit-entry-hash', {
      deterministic: true,
    });
    expect(await sha256Hex(base64ToBytes(sig))).toBe(
      '66fa513b3356e867cb57c66aa41b32ec30e12ef83c7ff2ebd12ce59a640f29fc',
    );
    expect(verifyAuditEntrySignature(dsaKp.publicKeyB64, 'interop-audit-entry-hash', sig)).toBe(
      true,
    );
  });

  it('binds single-use challenge into AAD and envelope in encapsulateChallengedPassword', async () => {
    const kp = await generateMlKem768Keypair();
    const challenge = 'single-use-test-challenge-token';
    const envelope = await encapsulateChallengedPassword(
      { key_id: 'pqc-kem-v1', public_key_b64: kp.publicKeyB64 },
      'auth.login:casey.admin',
      challenge,
      'synthetic-challenged-pass-1',
    );
    expect(envelope.challenge).toBe(challenge);
    const recovered = await decapsulatePassword(
      kp.secretKey,
      'pqc-kem-v1',
      `auth.login:casey.admin:${challenge}`,
      envelope,
    );
    expect(recovered).toBe('synthetic-challenged-pass-1');

    // Decapsulating without the challenge in AAD fails authentication.
    await expect(
      decapsulatePassword(kp.secretKey, 'pqc-kem-v1', 'auth.login:casey.admin', envelope),
    ).rejects.toThrow();

    await expect(
      encapsulateChallengedPassword(
        { key_id: 'pqc-kem-v1', public_key_b64: kp.publicKeyB64 },
        'auth.login:casey.admin',
        '   ',
        'synthetic-challenged-pass-1',
      ),
    ).rejects.toThrow(/non-empty/);
  });

  it('verifies audit entry batches with rotated keys, missing keys, invalid keys, and tampered hashes', async () => {
    const keyV1 = await generateMlDsa65Keypair();
    const keyV2 = await generateMlDsa65Keypair();

    const hash1 = '1'.repeat(64);
    const hash2 = '2'.repeat(64);
    const hash3 = '3'.repeat(64);
    const hash4 = '4'.repeat(64);
    const hash5 = '5'.repeat(64);
    const hash6 = '6'.repeat(64);

    const sig1 = signAuditEntryHash(keyV1.secretKey, hash1);
    const sig2 = signAuditEntryHash(keyV2.secretKey, hash2);
    const sig3 = signAuditEntryHash(keyV2.secretKey, hash3);

    expect(verifyAuditEntrySignatureWithBytes(keyV1.publicKey, hash1, sig1)).toBe(true);
    expect(verifyAuditEntrySignatureWithBytes(keyV1.publicKey, hash2, sig1)).toBe(false);

    const entries: AuditEntryVerificationInput[] = [
      { seq: 1, entry_hash: hash1, pqc_key_id: 'pqc-audit-v1', pqc_signature_b64: sig1 },
      { seq: 2, entry_hash: hash2, pqc_key_id: 'pqc-audit-v2', pqc_signature_b64: sig2 },
      // Tampered hash
      { seq: 3, entry_hash: 'f'.repeat(64), pqc_key_id: 'pqc-audit-v2', pqc_signature_b64: sig3 },
      // Unknown key id
      { seq: 4, entry_hash: hash4, pqc_key_id: 'pqc-audit-missing', pqc_signature_b64: sig1 },
      // Missing signature
      { seq: 5, entry_hash: hash5, pqc_key_id: 'pqc-audit-v2', pqc_signature_b64: null },
      // Corrupted base64 public key
      { seq: 6, entry_hash: hash6, pqc_key_id: 'pqc-audit-corrupt', pqc_signature_b64: sig1 },
    ];

    const keysById = new Map<string, string>([
      ['pqc-audit-v1', keyV1.publicKeyB64],
      ['pqc-audit-v2', keyV2.publicKeyB64],
      ['pqc-audit-corrupt', 'not-valid-b64!!!'],
    ]);

    const batch = verifyAuditEntriesBatch(entries, keysById);
    expect(batch.checked).toBe(6);
    expect(batch.validCount).toBe(2);
    expect(batch.allValid).toBe(false);
    expect(batch.results).toEqual([
      { seq: 1, valid: true },
      { seq: 2, valid: true },
      { seq: 3, valid: false },
      { seq: 4, valid: false },
      { seq: 5, valid: false },
      { seq: 6, valid: false },
    ]);

    // Also supports plain Record<string, string> keys.
    const validOnly = verifyAuditEntriesBatch(entries.slice(0, 2), {
      'pqc-audit-v1': keyV1.publicKeyB64,
      'pqc-audit-v2': keyV2.publicKeyB64,
    });
    expect(validOnly.allValid).toBe(true);
    expect(validOnly.validCount).toBe(2);
  });

  it('runs verifyAuditEntriesInWorker via chunked fallback when Worker is unavailable and supports AbortSignal', async () => {
    const keyV1 = await generateMlDsa65Keypair();
    const entries: AuditEntryVerificationInput[] = Array.from({ length: 10 }, (_, idx) => {
      const hash = String(idx + 1).padStart(64, '0');
      return {
        seq: idx + 1,
        entry_hash: hash,
        pqc_key_id: 'pqc-audit-v1',
        pqc_signature_b64: signAuditEntryHash(keyV1.secretKey, hash),
      };
    });
    const keysById = new Map<string, string>([['pqc-audit-v1', keyV1.publicKeyB64]]);

    // jsdom has typeof Worker === 'undefined'
    expect(typeof Worker).toBe('undefined');
    const result = await verifyAuditEntriesInWorker(entries, keysById);
    expect(result.checked).toBe(10);
    expect(result.validCount).toBe(10);
    expect(result.allValid).toBe(true);
    expect(result.bySeq.get(1)).toBe(true);
    expect(result.bySeq.get(10)).toBe(true);

    // Pre-aborted signal rejects immediately with AbortError.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      verifyAuditEntriesInWorker(entries, keysById, preAborted.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });

    // Mid-flight abort rejects cleanly.
    const midAbort = new AbortController();
    const pending = verifyAuditEntriesInWorker(entries, keysById, midAbort.signal);
    midAbort.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('uses Web Worker when available, terminates on completion/abort, and falls back on worker error', async () => {
    const keyV1 = await generateMlDsa65Keypair();
    const hash = 'c'.repeat(64);
    const sig = signAuditEntryHash(keyV1.secretKey, hash);
    const entries: AuditEntryVerificationInput[] = [
      { seq: 1, entry_hash: hash, pqc_key_id: 'pqc-audit-v1', pqc_signature_b64: sig },
    ];
    const keysById = new Map<string, string>([['pqc-audit-v1', keyV1.publicKeyB64]]);

    let mode: 'succeed' | 'hang' | 'error' | 'worker-fail' | 'malformed-null' | 'malformed-shape' =
      'succeed';
    const terminateSpy = vi.fn();

    class MockWorker {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      onmessageerror: (() => void) | null = null;

      postMessage(data: PqcVerifyWorkerRequest) {
        if (mode === 'succeed') {
          const result = verifyAuditEntriesBatch(data.entries, data.keysById);
          setTimeout(() => {
            this.onmessage?.({
              data: { ok: true, result },
            } as MessageEvent<PqcVerifyWorkerResponse>);
          }, 0);
        } else if (mode === 'error') {
          setTimeout(() => {
            this.onerror?.({ preventDefault: vi.fn() } as unknown as ErrorEvent);
          }, 0);
        } else if (mode === 'worker-fail') {
          setTimeout(() => {
            this.onmessage?.({
              data: { ok: false, error: 'Synthetic worker verification error' },
            } as MessageEvent<PqcVerifyWorkerResponse>);
          }, 0);
        } else if (mode === 'malformed-null') {
          setTimeout(() => {
            this.onmessage?.({ data: null } as MessageEvent<unknown>);
          }, 0);
        } else if (mode === 'malformed-shape') {
          setTimeout(() => {
            this.onmessage?.({
              data: { ok: true, result: { checked: 'bad' } },
            } as MessageEvent<unknown>);
          }, 0);
        }
      }

      terminate() {
        terminateSpy();
      }
    }

    vi.stubGlobal('Worker', MockWorker);
    try {
      // 1. Normal completion terminates worker.
      mode = 'succeed';
      const okResult = await verifyAuditEntriesInWorker(entries, keysById);
      expect(okResult.allValid).toBe(true);
      expect(okResult.bySeq.get(1)).toBe(true);
      expect(terminateSpy).toHaveBeenCalledTimes(1);

      // 2. Abort terminates hanging worker and rejects with AbortError.
      mode = 'hang';
      const controller = new AbortController();
      const abortedPromise = verifyAuditEntriesInWorker(entries, keysById, controller.signal);
      controller.abort();
      await expect(abortedPromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(terminateSpy).toHaveBeenCalledTimes(2);

      // 3. Worker error terminates worker and falls back cleanly to chunked verification.
      mode = 'error';
      const fallbackResult = await verifyAuditEntriesInWorker(entries, keysById);
      expect(fallbackResult.allValid).toBe(true);
      expect(fallbackResult.bySeq.get(1)).toBe(true);
      expect(terminateSpy).toHaveBeenCalledTimes(3);

      // 4. Structured `{ ok: false, error }` response rejects with worker error and terminates worker.
      mode = 'worker-fail';
      await expect(verifyAuditEntriesInWorker(entries, keysById)).rejects.toThrow(
        'Synthetic worker verification error',
      );
      expect(terminateSpy).toHaveBeenCalledTimes(4);

      // 5. Null or malformed worker payloads reject cleanly instead of leaving the Promise unsettled.
      mode = 'malformed-null';
      await expect(verifyAuditEntriesInWorker(entries, keysById)).rejects.toThrow(
        /Malformed response from audit verification worker/,
      );
      expect(terminateSpy).toHaveBeenCalledTimes(5);

      mode = 'malformed-shape';
      await expect(verifyAuditEntriesInWorker(entries, keysById)).rejects.toThrow(
        /Malformed response from audit verification worker/,
      );
      expect(terminateSpy).toHaveBeenCalledTimes(6);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('detects Web Crypto availability and fails closed with actionable errors when crypto.subtle or CSPRNG is missing', async () => {
    const kp = await generateMlKem768Keypair();

    // Secure context (Node/jsdom default): available.
    expect(isWebCryptoAvailable()).toBe(true);
    expect(requireWebCryptoSubtle()).toBe(globalThis.crypto.subtle);

    // Non-secure context: crypto.subtle is undefined.
    vi.stubGlobal('crypto', {
      getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
      subtle: undefined,
    });
    try {
      expect(isWebCryptoAvailable()).toBe(false);
      expect(() => requireWebCryptoSubtle()).toThrow(/Web Crypto API/i);

      await expect(sha256Hex(new Uint8Array([1, 2, 3]))).rejects.toThrow(/Web Crypto API/i);
      await expect(sha256Hex(new Uint8Array([1, 2, 3]))).rejects.not.toBeInstanceOf(TypeError);

      await expect(
        deriveCredentialAesKey(
          new Uint8Array(32),
          new Uint8Array(32),
          new Uint8Array([1]),
          'encrypt',
        ),
      ).rejects.toThrow(/Web Crypto API/i);

      await expect(
        encapsulatePassword(
          { key_id: 'pqc-kem-v1', public_key_b64: kp.publicKeyB64 },
          'auth.login:casey.admin',
          'synthetic-pass',
        ),
      ).rejects.toThrow(/Web Crypto API/i);
    } finally {
      vi.unstubAllGlobals();
    }

    // Missing CSPRNG (crypto.getRandomValues undefined).
    vi.stubGlobal('crypto', {
      getRandomValues: undefined,
      subtle: globalThis.crypto.subtle,
    });
    try {
      expect(isWebCryptoAvailable()).toBe(false);
      expect(() => requireWebCryptoSubtle('to encrypt credentials')).toThrow(/Web Crypto API/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
