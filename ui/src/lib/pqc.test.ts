import { describe, expect, it } from 'vitest';
import {
  base64ToBytes,
  bytesToBase64,
  decapsulatePassword,
  encapsulateChallengedPassword,
  encapsulatePassword,
  generateMlDsa65Keypair,
  generateMlKem768Keypair,
  PQC_CREDENTIAL_ENVELOPE_ALGORITHM,
  shortFingerprint,
  signAuditEntryHash,
  verifyAuditEntrySignature,
} from './pqc';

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
    const { sha256Hex } = await import('./pqc');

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
});
