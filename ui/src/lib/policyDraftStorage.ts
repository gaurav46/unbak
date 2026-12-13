import type { PolicyDefinition } from '../api/types';

export const POLICY_DRAFT_STORAGE_PREFIX = 'unbak.policyDraft.v1:';

export interface PolicyDraftState {
  policyId: string;
  baseVersionId: string | null;
  baseVersionNumber: number;
  draft: PolicyDefinition;
  updatedAt: string;
}

function draftKey(userId: string, policyId: string): string {
  return `${POLICY_DRAFT_STORAGE_PREFIX}${userId}:${policyId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidPolicyDraftState(
  value: unknown,
  expectedPolicyId: string,
): value is PolicyDraftState {
  if (!isRecord(value)) return false;
  if (value.policyId !== expectedPolicyId) return false;
  if (value.baseVersionId !== null && typeof value.baseVersionId !== 'string') return false;
  if (typeof value.baseVersionNumber !== 'number' || !Number.isFinite(value.baseVersionNumber)) {
    return false;
  }
  if (typeof value.updatedAt !== 'string') return false;
  if (!isRecord(value.draft) || !Array.isArray(value.draft.tables)) return false;
  return true;
}

/**
 * Load a persisted unsaved policy draft for `(userId, policyId)` from `sessionStorage`.
 * Returns `null` if none exists or if storage is unavailable/corrupted.
 */
export function loadPolicyDraft(userId: string, policyId: string): PolicyDraftState | null {
  try {
    const raw = window.sessionStorage.getItem(draftKey(userId, policyId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidPolicyDraftState(parsed, policyId)) {
      window.sessionStorage.removeItem(draftKey(userId, policyId));
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Persist an unsaved policy rule draft to `sessionStorage`, scoped to `(userId, policyId)`.
 * Only policy rule definitions are stored here — never unmasked sample values.
 */
export function savePolicyDraft(userId: string, state: PolicyDraftState): void {
  try {
    window.sessionStorage.setItem(draftKey(userId, state.policyId), JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted-environment errors; in-memory state still works.
  }
}

export function clearPolicyDraft(userId: string, policyId: string): void {
  try {
    window.sessionStorage.removeItem(draftKey(userId, policyId));
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Remove all persisted policy drafts from `sessionStorage`, optionally scoped to a single `userId`.
 */
export function clearAllPolicyDrafts(userId?: string): void {
  try {
    const prefix = userId
      ? `${POLICY_DRAFT_STORAGE_PREFIX}${userId}:`
      : POLICY_DRAFT_STORAGE_PREFIX;
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (key && key.startsWith(prefix)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Remove any persisted policy drafts belonging to users other than `activeUserId`.
 */
export function clearOtherUserPolicyDrafts(activeUserId: string): void {
  try {
    const activePrefix = `${POLICY_DRAFT_STORAGE_PREFIX}${activeUserId}:`;
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (key && key.startsWith(POLICY_DRAFT_STORAGE_PREFIX) && !key.startsWith(activePrefix)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}
