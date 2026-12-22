import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { API_BASE } from '../api/client';
import type { PqcPublicKeysResponse } from '../api/types';
import { server } from '../mocks/server';
import {
  acquirePqcChallengeContext,
  sealChallengedPassword,
  sealChallengedPasswords,
} from './pqcChallenge';
import { decapsulatePassword, generateMlKem768Keypair } from './pqcMock';

const PQC_KEYS_URL = `${API_BASE}/crypto/pqc-keys`;
const PQC_CHALLENGE_URL = `${API_BASE}/crypto/pqc-challenge`;

function makeKeysResponse(
  keyId: string,
  publicKeyB64: string,
  fingerprint = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
): PqcPublicKeysResponse {
  const now = '2026-12-21T00:00:00Z';
  return {
    credential_kem: {
      active: true,
      algorithm: 'ML-KEM-768',
      created_at: now,
      fingerprint_sha256: fingerprint,
      key_id: keyId,
      public_key_b64: publicKeyB64,
      purpose: 'credential_kem',
      rotated_at: null,
      standard: 'NIST FIPS 203',
    },
    audit_signing: {
      active: true,
      algorithm: 'ML-DSA-65',
      created_at: now,
      fingerprint_sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      key_id: 'dsa-audit-v1',
      public_key_b64: 'BBBB',
      purpose: 'audit_signing',
      rotated_at: null,
      standard: 'NIST FIPS 204',
    },
    token_signing: {
      active: true,
      algorithm: 'ML-DSA-65',
      created_at: now,
      fingerprint_sha256: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      key_id: 'dsa-token-v1',
      public_key_b64: 'CCCC',
      purpose: 'token_signing',
      rotated_at: null,
      standard: 'NIST FIPS 204',
    },
    retired_signing_keys: [],
  };
}

function makeChallengeResponse(keyId: string, challenge: string) {
  return {
    challenge,
    key_id: keyId,
    expires_at: '2026-12-21T00:05:00Z',
  };
}

describe('pqcChallenge', () => {
  it('reuses cached keys without fetching GET /crypto/pqc-keys when key_id matches', async () => {
    const kp = await generateMlKem768Keypair();
    const cachedKeys = makeKeysResponse('kem-v1', kp.publicKeyB64, kp.fingerprintSha256);
    let keysRequests = 0;
    let challengeRequests = 0;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        keysRequests += 1;
        return HttpResponse.json(cachedKeys);
      }),
      http.post(PQC_CHALLENGE_URL, () => {
        challengeRequests += 1;
        return HttpResponse.json(makeChallengeResponse('kem-v1', 'chal-cached-1'));
      }),
    );

    const ctx = await acquirePqcChallengeContext({ cachedKeys });

    expect(keysRequests).toBe(0);
    expect(challengeRequests).toBe(1);
    expect(ctx.keys).toBe(cachedKeys);
    expect(ctx.kemKey.key_id).toBe('kem-v1');
    expect(ctx.challenges).toHaveLength(1);
    expect(ctx.challenges[0]?.challenge).toBe('chal-cached-1');
  });

  it('fetches fresh keys and a single challenge in fresh-key mode and seals a password', async () => {
    const kp = await generateMlKem768Keypair();
    const freshKeys = makeKeysResponse('kem-fresh-1', kp.publicKeyB64, kp.fingerprintSha256);
    let keysRequests = 0;
    let challengeRequests = 0;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        keysRequests += 1;
        return HttpResponse.json(freshKeys);
      }),
      http.post(PQC_CHALLENGE_URL, () => {
        challengeRequests += 1;
        return HttpResponse.json(makeChallengeResponse('kem-fresh-1', 'chal-fresh-1'));
      }),
    );

    const envelope = await sealChallengedPassword({
      aadPrefix: 'auth.login:casey.admin',
      plaintext: 'synthetic-login-secret-2026!',
    });

    expect(keysRequests).toBe(1);
    expect(challengeRequests).toBe(1);
    expect(envelope.key_id).toBe('kem-fresh-1');
    expect(envelope.challenge).toBe('chal-fresh-1');

    const opened = await decapsulatePassword(
      kp.secretKey,
      'kem-fresh-1',
      'auth.login:casey.admin:chal-fresh-1',
      envelope,
    );
    expect(opened).toBe('synthetic-login-secret-2026!');
  });

  it('acquires dual parallel challenges and seals both passwords with distinct challenges', async () => {
    const kp = await generateMlKem768Keypair();
    const freshKeys = makeKeysResponse('kem-dual-1', kp.publicKeyB64, kp.fingerprintSha256);
    let keysRequests = 0;
    let challengeSeq = 0;
    let inFlightChallenges = 0;
    let maxConcurrentChallenges = 0;
    let releaseBoth!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });

    server.use(
      http.get(PQC_KEYS_URL, () => {
        keysRequests += 1;
        return HttpResponse.json(freshKeys);
      }),
      http.post(PQC_CHALLENGE_URL, async () => {
        challengeSeq += 1;
        const seq = challengeSeq;
        inFlightChallenges += 1;
        maxConcurrentChallenges = Math.max(maxConcurrentChallenges, inFlightChallenges);
        if (challengeSeq === 2) {
          releaseBoth();
        }
        await bothArrived;
        inFlightChallenges -= 1;
        return HttpResponse.json(makeChallengeResponse('kem-dual-1', `chal-dual-${seq}`));
      }),
    );

    const [currentEnv, newEnv] = await sealChallengedPasswords([
      { aadPrefix: 'auth.change-password.current:u-1', plaintext: 'old-synthetic-pass' },
      { aadPrefix: 'auth.change-password.new:u-1', plaintext: 'new-synthetic-pass' },
    ]);

    expect(keysRequests).toBe(1);
    expect(challengeSeq).toBe(2);
    expect(maxConcurrentChallenges).toBe(2);
    expect(currentEnv.challenge).not.toBe(newEnv.challenge);

    expect(
      await decapsulatePassword(
        kp.secretKey,
        'kem-dual-1',
        `auth.change-password.current:u-1:${currentEnv.challenge}`,
        currentEnv,
      ),
    ).toBe('old-synthetic-pass');
    expect(
      await decapsulatePassword(
        kp.secretKey,
        'kem-dual-1',
        `auth.change-password.new:u-1:${newEnv.challenge}`,
        newEnv,
      ),
    ).toBe('new-synthetic-pass');
  });

  it('refreshes keys once on cached-key rotation without re-requesting a matching challenge', async () => {
    const oldKp = await generateMlKem768Keypair();
    const newKp = await generateMlKem768Keypair();
    const staleCachedKeys = makeKeysResponse('kem-v1', oldKp.publicKeyB64, oldKp.fingerprintSha256);
    const rotatedKeys = makeKeysResponse('kem-v2', newKp.publicKeyB64, newKp.fingerprintSha256);
    let keysRequests = 0;
    let challengeRequests = 0;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        keysRequests += 1;
        return HttpResponse.json(rotatedKeys);
      }),
      http.post(PQC_CHALLENGE_URL, () => {
        challengeRequests += 1;
        return HttpResponse.json(makeChallengeResponse('kem-v2', 'chal-v2-only'));
      }),
    );

    const envelope = await sealChallengedPassword(
      { aadPrefix: 'users.create:new.operator', plaintext: 'synthetic-user-pass' },
      { cachedKeys: staleCachedKeys },
    );

    expect(keysRequests).toBe(1);
    expect(challengeRequests).toBe(1);
    expect(envelope.key_id).toBe('kem-v2');
    expect(envelope.challenge).toBe('chal-v2-only');

    const opened = await decapsulatePassword(
      newKp.secretKey,
      'kem-v2',
      'users.create:new.operator:chal-v2-only',
      envelope,
    );
    expect(opened).toBe('synthetic-user-pass');
  });

  it('refreshes keys once and selectively retries only mismatching challenges during dual-challenge rotation', async () => {
    const kp1 = await generateMlKem768Keypair();
    const kp2 = await generateMlKem768Keypair();
    const keysV1 = makeKeysResponse('kem-v1', kp1.publicKeyB64, kp1.fingerprintSha256);
    const keysV2 = makeKeysResponse('kem-v2', kp2.publicKeyB64, kp2.fingerprintSha256);
    let keysRequests = 0;
    let challengeRequests = 0;

    server.use(
      http.get(PQC_KEYS_URL, () => {
        keysRequests += 1;
        return HttpResponse.json(keysRequests === 1 ? keysV1 : keysV2);
      }),
      http.post(PQC_CHALLENGE_URL, () => {
        challengeRequests += 1;
        if (challengeRequests === 1) {
          // First challenge issued under old key before rotation.
          return HttpResponse.json(makeChallengeResponse('kem-v1', 'chal-old-1'));
        }
        if (challengeRequests === 2) {
          // Second challenge issued under rotated key.
          return HttpResponse.json(makeChallengeResponse('kem-v2', 'chal-new-2'));
        }
        // Only the first challenge should be retried after GET /crypto/pqc-keys returns kem-v2.
        return HttpResponse.json(makeChallengeResponse('kem-v2', 'chal-retried-1'));
      }),
    );

    const ctx = await acquirePqcChallengeContext({ count: 2 });

    expect(keysRequests).toBe(2);
    expect(challengeRequests).toBe(3);
    expect(ctx.kemKey.key_id).toBe('kem-v2');
    expect(ctx.challenges.map((c) => c.challenge)).toEqual(['chal-retried-1', 'chal-new-2']);
    expect(ctx.challenges.every((c) => c.key_id === 'kem-v2')).toBe(true);
  });

  it('propagates errors from GET /crypto/pqc-keys and POST /crypto/pqc-challenge', async () => {
    server.use(
      http.get(PQC_KEYS_URL, () =>
        HttpResponse.json(
          { error: { code: 'service_unavailable', message: 'Key service offline' } },
          { status: 503 },
        ),
      ),
      http.post(PQC_CHALLENGE_URL, () =>
        HttpResponse.json(makeChallengeResponse('kem-v1', 'chal-unused')),
      ),
    );

    await expect(acquirePqcChallengeContext()).rejects.toThrow(/Key service offline/);

    const kp = await generateMlKem768Keypair();
    const cachedKeys = makeKeysResponse('kem-v1', kp.publicKeyB64, kp.fingerprintSha256);
    server.use(
      http.post(PQC_CHALLENGE_URL, () =>
        HttpResponse.json(
          { error: { code: 'rate_limited', message: 'Challenge rate limit exceeded' } },
          { status: 429 },
        ),
      ),
    );

    await expect(acquirePqcChallengeContext({ cachedKeys })).rejects.toThrow(
      /Challenge rate limit exceeded/,
    );
  });

  it('validates challenge count and short-circuits empty sealChallengedPasswords batches', async () => {
    await expect(acquirePqcChallengeContext({ count: 0 })).rejects.toThrow(RangeError);
    await expect(acquirePqcChallengeContext({ count: -1 })).rejects.toThrow(RangeError);
    await expect(acquirePqcChallengeContext({ count: 1.5 })).rejects.toThrow(RangeError);

    let networkCalls = 0;
    server.use(
      http.get(PQC_KEYS_URL, () => {
        networkCalls += 1;
        return HttpResponse.json({});
      }),
      http.post(PQC_CHALLENGE_URL, () => {
        networkCalls += 1;
        return HttpResponse.json({});
      }),
    );

    const empty = await sealChallengedPasswords([]);
    expect(empty).toEqual([]);
    expect(networkCalls).toBe(0);
  });
});
