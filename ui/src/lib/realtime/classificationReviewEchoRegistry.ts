/**
 * Bounded per-tab registry of locally returned `ClassificationRecord.id` values.
 *
 * Used to suppress duplicate operational snapshot invalidations when the reviewing tab receives
 * its own `classification_reviewed` WebSocket echo, while allowing sibling tabs signed in as
 * the same user (which have independent module state) to still refresh the affected snapshot.
 */

export const CLASSIFICATION_REVIEW_ECHO_MAX_ENTRIES = 512;
export const CLASSIFICATION_REVIEW_ECHO_TTL_MS = 30_000;

const recordedEchoExpiryMs = new Map<string, number>();

function pruneExpired(now: number): void {
  // All entries share the same TTL, so Map insertion order is monotonically non-decreasing by expiry.
  for (const [id, expiresAt] of recordedEchoExpiryMs.entries()) {
    if (expiresAt > now) break;
    recordedEchoExpiryMs.delete(id);
  }
}

/** Record a locally returned `ClassificationRecord.id` for short-lived same-tab echo suppression. */
export function recordClassificationReviewEcho(classificationId: string, now = Date.now()): void {
  if (!classificationId) return;
  pruneExpired(now);
  if (recordedEchoExpiryMs.has(classificationId)) {
    recordedEchoExpiryMs.delete(classificationId);
  }
  recordedEchoExpiryMs.set(classificationId, now + CLASSIFICATION_REVIEW_ECHO_TTL_MS);
  while (recordedEchoExpiryMs.size > CLASSIFICATION_REVIEW_ECHO_MAX_ENTRIES) {
    const oldestKey = recordedEchoExpiryMs.keys().next().value;
    if (oldestKey === undefined) break;
    recordedEchoExpiryMs.delete(oldestKey);
  }
}

/** Check whether `classificationId` is currently tracked as a non-expired same-tab echo. */
export function hasClassificationReviewEcho(classificationId: string, now = Date.now()): boolean {
  if (!classificationId) return false;
  pruneExpired(now);
  const expiresAt = recordedEchoExpiryMs.get(classificationId);
  return expiresAt !== undefined && expiresAt > now;
}

/** Consume and return `true` if `classificationId` matches a non-expired same-tab echo. */
export function consumeClassificationReviewEcho(
  classificationId: string,
  now = Date.now(),
): boolean {
  if (!classificationId) return false;
  pruneExpired(now);
  const expiresAt = recordedEchoExpiryMs.get(classificationId);
  if (expiresAt === undefined) return false;
  recordedEchoExpiryMs.delete(classificationId);
  return expiresAt > now;
}

/** Clear all tracked same-tab echo IDs (e.g. on sign-out, provider unmount, or between tests). */
export function clearClassificationReviewEchoRegistry(): void {
  recordedEchoExpiryMs.clear();
}
