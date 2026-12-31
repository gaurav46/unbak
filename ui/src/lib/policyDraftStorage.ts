import type { PolicyDefinition } from '../api/types';

export const POLICY_DRAFT_STORAGE_PREFIX = 'unbak.policyDraft.v1:';

export interface PolicyDraftState {
  policyId: string;
  policyName?: string;
  baseVersionId: string | null;
  baseVersionNumber: number;
  draft: PolicyDefinition;
  updatedAt: string;
}

const draftListeners = new Set<() => void>();

function emitDraftChange(): void {
  for (const listener of draftListeners) {
    listener();
  }
}

/** Subscribe to same-tab policy draft storage mutations (for `useSyncExternalStore`). */
export function subscribePolicyDrafts(listener: () => void): () => void {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}

const DEFAULT_DRAFT_WORKSPACE_SCOPE = 'default';

function trimWorkspaceScope(workspaceId: string | null | undefined): string | null {
  const trimmed = workspaceId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function normalizeWorkspaceScope(workspaceId: string | null | undefined): string {
  return trimWorkspaceScope(workspaceId) ?? DEFAULT_DRAFT_WORKSPACE_SCOPE;
}

function draftKey(
  userId: string,
  workspaceId: string | null | undefined,
  policyId: string,
): string {
  return `${POLICY_DRAFT_STORAGE_PREFIX}${userId}:${normalizeWorkspaceScope(workspaceId)}:${policyId}`;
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
  if (value.policyName !== undefined && typeof value.policyName !== 'string') return false;
  if (value.baseVersionId !== null && typeof value.baseVersionId !== 'string') return false;
  if (typeof value.baseVersionNumber !== 'number' || !Number.isFinite(value.baseVersionNumber)) {
    return false;
  }
  if (typeof value.updatedAt !== 'string') return false;
  if (!isRecord(value.draft) || !Array.isArray(value.draft.tables)) return false;
  return true;
}

/**
 * Load a persisted unsaved policy draft for `(userId, workspaceId, policyId)` from `sessionStorage`.
 * Returns `null` if none exists or if storage is unavailable/corrupted.
 */
export function loadPolicyDraft(
  userId: string,
  workspaceId: string | null | undefined,
  policyId: string,
): PolicyDraftState | null {
  try {
    const key = draftKey(userId, workspaceId, policyId);
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidPolicyDraftState(parsed, policyId)) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Persist an unsaved policy rule draft to `sessionStorage`, scoped to `(userId, workspaceId, policyId)`.
 * Only policy rule definitions are stored here — never unmasked sample values.
 */
export function savePolicyDraft(
  userId: string,
  workspaceId: string | null | undefined,
  state: PolicyDraftState,
): void {
  try {
    window.sessionStorage.setItem(
      draftKey(userId, workspaceId, state.policyId),
      JSON.stringify(state),
    );
    emitDraftChange();
  } catch {
    // Ignore storage quota or restricted-environment errors; in-memory state still works.
  }
}

export function clearPolicyDraft(
  userId: string,
  workspaceId: string | null | undefined,
  policyId: string,
): void {
  try {
    window.sessionStorage.removeItem(draftKey(userId, workspaceId, policyId));
    emitDraftChange();
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Transfer an unsaved draft from `sourcePolicyId` to a newly cloned policy (`targetPolicyId`)
 * within `workspaceId` so the clone opens with the local edits ready to review and save as v1,
 * while leaving the source policy clean.
 */
export function transferPolicyDraft(
  userId: string,
  workspaceId: string | null | undefined,
  sourcePolicyId: string,
  targetPolicyId: string,
  targetPolicyName: string,
  draft: PolicyDefinition,
): PolicyDraftState {
  const transferred: PolicyDraftState = {
    policyId: targetPolicyId,
    policyName: targetPolicyName,
    baseVersionId: null,
    baseVersionNumber: 0,
    draft: structuredClone(draft),
    updatedAt: new Date().toISOString(),
  };
  savePolicyDraft(userId, workspaceId, transferred);
  clearPolicyDraft(userId, workspaceId, sourcePolicyId);
  return transferred;
}

/**
 * Remove all persisted policy drafts from `sessionStorage`, optionally scoped to a single `userId`
 * and/or `workspaceId`.
 */
export function clearAllPolicyDrafts(userId?: string, workspaceId?: string | null): void {
  try {
    const normalizedUserId = userId?.trim();
    const normalizedWorkspaceId = trimWorkspaceScope(workspaceId);
    const prefix = normalizedUserId
      ? normalizedWorkspaceId
        ? `${POLICY_DRAFT_STORAGE_PREFIX}${normalizedUserId}:${normalizedWorkspaceId}:`
        : `${POLICY_DRAFT_STORAGE_PREFIX}${normalizedUserId}:`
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
    if (keysToRemove.length > 0) {
      emitDraftChange();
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
    if (keysToRemove.length > 0) {
      emitDraftChange();
    }
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Return a primitive summary of persisted policy drafts for `(userId, workspaceId)` (safe for `useSyncExternalStore`):
 * - `''` when no drafts exist
 * - `'named:<policyName>'` when a single named draft exists
 * - `'unnamed'` when one or more drafts exist without a single unique name
 */
export function getUserPolicyDraftSummary(
  userId: string | null,
  workspaceId?: string | null,
): string {
  if (!userId) return '';
  try {
    const prefix = `${POLICY_DRAFT_STORAGE_PREFIX}${userId}:${normalizeWorkspaceScope(workspaceId)}:`;
    let count = 0;
    let singleName: string | null = null;
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const expectedPolicyId = key.slice(prefix.length);
      const raw = window.sessionStorage.getItem(key);
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isValidPolicyDraftState(parsed, expectedPolicyId)) continue;
        count += 1;
        if (count === 1 && parsed.policyName && parsed.policyName.trim().length > 0) {
          singleName = parsed.policyName.trim();
        } else {
          singleName = null;
        }
      } catch {
        // Ignore malformed entries.
      }
    }
    if (count === 0) return '';
    if (count === 1 && singleName) return `named:${singleName}`;
    return 'unnamed';
  } catch {
    return '';
  }
}
