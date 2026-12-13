import { afterEach, describe, expect, it, vi } from 'vitest';
import { decapsulatePassword, generateMlKem768Keypair } from './pqcMock';
import { sealSecretForUpload, secretUploadAad } from './secretEnvelope';

describe('secretEnvelope', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('seals secret to ML-KEM-768 public key and round-trips with bound challenge and AAD', async () => {
    const kp = await generateMlKem768Keypair();
    const plaintext = 'synthetic-s3-secret-key-2026!';
    const challenge = 'test-challenge-nonce-0123456789abcdef';
    const envelope = await sealSecretForUpload(
      { key_id: 'pqc-kem-v1', public_key_b64: kp.publicKeyB64 },
      's3-clinical-cred',
      'connection_credential',
      challenge,
      plaintext,
    );

    expect(envelope.key_id).toBe('pqc-kem-v1');
    expect(envelope.challenge).toBe(challenge);
    expect(JSON.stringify(envelope)).not.toContain(plaintext);

    const aadPrefix = secretUploadAad('s3-clinical-cred', 'connection_credential');
    expect(aadPrefix).toBe('keys.create:s3-clinical-cred:connection_credential');

    const opened = await decapsulatePassword(
      kp.secretKey,
      'pqc-kem-v1',
      `${aadPrefix}:${challenge}`,
      envelope,
    );
    expect(opened).toBe(plaintext);

    // Wrong AAD must fail authentication.
    await expect(
      decapsulatePassword(
        kp.secretKey,
        'pqc-kem-v1',
        `keys.create:other-secret:connection_credential:${challenge}`,
        envelope,
      ),
    ).rejects.toThrow();
  });

  it('fails closed when crypto.subtle is unavailable (non-secure context)', async () => {
    const kp = await generateMlKem768Keypair();
    vi.stubGlobal('crypto', {
      getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
      subtle: undefined,
    });

    await expect(
      sealSecretForUpload(
        { key_id: 'pqc-kem-v1', public_key_b64: kp.publicKeyB64 },
        's3-clinical-cred',
        'connection_credential',
        'test-challenge-nonce',
        'secret-value',
      ),
    ).rejects.toThrow(/Web Crypto API/i);
  });

  it('fails closed when crypto.getRandomValues is unavailable', async () => {
    const kp = await generateMlKem768Keypair();
    vi.stubGlobal('crypto', {
      getRandomValues: undefined,
      subtle: globalThis.crypto.subtle,
    });

    await expect(
      sealSecretForUpload(
        { key_id: 'pqc-kem-v1', public_key_b64: kp.publicKeyB64 },
        's3-clinical-cred',
        'connection_credential',
        'test-challenge-nonce',
        'secret-value',
      ),
    ).rejects.toThrow(/Web Crypto API/i);
  });
});
