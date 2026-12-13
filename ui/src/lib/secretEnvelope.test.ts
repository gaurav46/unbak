import { afterEach, describe, expect, it, vi } from 'vitest';
import { decapsulatePassword, generateMlKem768Keypair } from './pqcMock';
import { sealSecretForUpload, secretUploadAad } from './secretEnvelope';

describe('secretEnvelope', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('seals secret to ML-KEM-768 public key and round-trips with bound AAD', async () => {
    const kp = await generateMlKem768Keypair();
    const plaintext = 'synthetic-s3-secret-key-2026!';
    const envelope = await sealSecretForUpload(
      { key_id: 'pqc-kem-v1', public_key_b64: kp.publicKeyB64 },
      's3-clinical-cred',
      'connection_credential',
      plaintext,
    );

    expect(envelope.key_id).toBe('pqc-kem-v1');
    expect(JSON.stringify(envelope)).not.toContain(plaintext);

    const aad = secretUploadAad('s3-clinical-cred', 'connection_credential');
    expect(aad).toBe('keys.create:s3-clinical-cred:connection_credential');

    const opened = await decapsulatePassword(kp.secretKey, 'pqc-kem-v1', aad, envelope);
    expect(opened).toBe(plaintext);

    // Wrong AAD must fail authentication.
    await expect(
      decapsulatePassword(
        kp.secretKey,
        'pqc-kem-v1',
        'keys.create:other-secret:connection_credential',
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
        'secret-value',
      ),
    ).rejects.toThrow(/Web Crypto API/i);
  });
});
