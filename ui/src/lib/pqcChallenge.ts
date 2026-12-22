/**
 * Shared browser-side PQC challenge synchronization and ML-KEM-768 credential encapsulation helper.
 *
 * Framework-agnostic by design (no React or React Query imports). Dynamically imports `./pqcKem`
 * only when sealing passwords so `@noble/post-quantum` stays out of the initial entry bundle.
 */
import { apiCall } from '../api/client';
import type { PqcChallengeResponse, PqcPublicKeysResponse } from '../api/types';
import type { PqcChallengedEnvelope, PqcKemPublicKey } from './pqcCommon';

export interface AcquirePqcChallengeContextOptions {
  /**
   * Preloaded PQC keys (for example from `usePqcKeys`) to reuse when every acquired challenge
   * matches `cachedKeys.credential_kem.key_id`. Omit to fetch fresh keys via `GET /crypto/pqc-keys`.
   */
  cachedKeys?: PqcPublicKeysResponse;
  /** Number of single-use challenges to request in parallel (defaults to `1`). */
  count?: number;
}

export interface PqcChallengeContext {
  keys: PqcPublicKeysResponse;
  kemKey: PqcKemPublicKey;
  challenges: PqcChallengeResponse[];
}

export interface ChallengedPasswordEntry {
  aadPrefix: string;
  plaintext: string;
}

export interface SealChallengedPasswordOptions {
  cachedKeys?: PqcPublicKeysResponse;
}

function requestChallenges(count: number): Promise<PqcChallengeResponse[]> {
  return Promise.all(Array.from({ length: count }, () => apiCall('post', '/crypto/pqc-challenge')));
}

/**
 * Synchronize the server's active ML-KEM-768 public key with `count` single-use challenges from
 * `POST /crypto/pqc-challenge`.
 *
 * If any challenge `key_id` differs from `activeKeys.credential_kem.key_id` (for instance during
 * a server key rotation), fetches fresh `GET /crypto/pqc-keys` once and re-requests only the
 * challenges whose `key_id` still mismatches.
 */
export async function acquirePqcChallengeContext(
  options?: AcquirePqcChallengeContextOptions,
): Promise<PqcChallengeContext> {
  const count = options?.count ?? 1;
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError(`PQC challenge count must be a positive integer, got ${count}`);
  }

  let activeKeys: PqcPublicKeysResponse;
  let challenges: PqcChallengeResponse[];

  if (options?.cachedKeys) {
    activeKeys = options.cachedKeys;
    challenges = await requestChallenges(count);
  } else {
    const [freshKeys, initialChallenges] = await Promise.all([
      apiCall('get', '/crypto/pqc-keys'),
      requestChallenges(count),
    ]);
    activeKeys = freshKeys;
    challenges = initialChallenges;
  }

  if (challenges.some((challenge) => challenge.key_id !== activeKeys.credential_kem.key_id)) {
    activeKeys = await apiCall('get', '/crypto/pqc-keys');
    challenges = await Promise.all(
      challenges.map((challenge) =>
        challenge.key_id === activeKeys.credential_kem.key_id
          ? Promise.resolve(challenge)
          : apiCall('post', '/crypto/pqc-challenge'),
      ),
    );
  }

  return {
    keys: activeKeys,
    kemKey: activeKeys.credential_kem,
    challenges,
  };
}

/**
 * Acquire synchronized PQC keys and single-use challenges, load `./pqcKem` dynamically in parallel
 * with network requests, and encapsulate every `(aadPrefix, plaintext)` entry in parallel.
 */
export async function sealChallengedPasswords<const T extends readonly ChallengedPasswordEntry[]>(
  entries: T,
  options?: SealChallengedPasswordOptions,
): Promise<{ [K in keyof T]: PqcChallengedEnvelope }> {
  if (entries.length === 0) {
    return [] as unknown as { [K in keyof T]: PqcChallengedEnvelope };
  }

  const [{ kemKey, challenges }, { encapsulateChallengedPassword }] = await Promise.all([
    acquirePqcChallengeContext({
      cachedKeys: options?.cachedKeys,
      count: entries.length,
    }),
    import('./pqcKem'),
  ]);

  const envelopes = await Promise.all(
    entries.map((entry, index) =>
      encapsulateChallengedPassword(
        kemKey,
        entry.aadPrefix,
        challenges[index]!.challenge,
        entry.plaintext,
      ),
    ),
  );

  return envelopes as unknown as { [K in keyof T]: PqcChallengedEnvelope };
}

/**
 * Convenience single-entry wrapper around `sealChallengedPasswords`.
 */
export async function sealChallengedPassword(
  entry: ChallengedPasswordEntry,
  options?: SealChallengedPasswordOptions,
): Promise<PqcChallengedEnvelope> {
  const [envelope] = await sealChallengedPasswords([entry], options);
  return envelope;
}
