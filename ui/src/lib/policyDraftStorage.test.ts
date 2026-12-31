import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearAllPolicyDrafts,
  clearOtherUserPolicyDrafts,
  clearPolicyDraft,
  getUserPolicyDraftSummary,
  loadPolicyDraft,
  POLICY_DRAFT_STORAGE_PREFIX,
  savePolicyDraft,
  subscribePolicyDrafts,
  transferPolicyDraft,
  type PolicyDraftState,
} from './policyDraftStorage';

function sampleDraft(
  policyId: string,
  baseVersionNumber = 3,
  policyName?: string,
): PolicyDraftState {
  return {
    policyId,
    ...(policyName ? { policyName } : {}),
    baseVersionId: `ver-${baseVersionNumber}`,
    baseVersionNumber,
    draft: {
      tables: [
        {
          schema_name: 'dbo',
          table_name: 'Patients',
          columns: [{ column: 'mrn', action: 'tokenize', classification: 'phi.direct' }],
          rows: [],
        },
      ],
    },
    updatedAt: '2026-12-13T10:00:00Z',
  };
}

describe('policyDraftStorage', () => {
  afterEach(() => {
    window.sessionStorage.clear();
  });

  it('persists, loads, and clears drafts isolated by (userId, workspaceId, policyId)', () => {
    const draftWsA = sampleDraft('pol-1', 3, 'Workspace A Policy');
    const draftWsB = sampleDraft('pol-1', 5, 'Workspace B Policy');
    const draftUserB = sampleDraft('pol-2');

    savePolicyDraft('user-a', 'ws-a', draftWsA);
    savePolicyDraft('user-a', 'ws-b', draftWsB);
    savePolicyDraft('user-b', 'ws-a', draftUserB);

    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-1')).toEqual(draftWsA);
    expect(loadPolicyDraft('user-a', 'ws-b', 'pol-1')).toEqual(draftWsB);
    expect(loadPolicyDraft('user-a', 'ws-c', 'pol-1')).toBeNull();
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-2')).toBeNull();
    expect(loadPolicyDraft('user-b', 'ws-a', 'pol-2')).toEqual(draftUserB);

    // Clearing in ws-a leaves ws-b and other users untouched.
    clearPolicyDraft('user-a', 'ws-a', 'pol-1');
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-1')).toBeNull();
    expect(loadPolicyDraft('user-a', 'ws-b', 'pol-1')).toEqual(draftWsB);
    expect(loadPolicyDraft('user-b', 'ws-a', 'pol-2')).toEqual(draftUserB);
  });

  it('discards corrupted or mismatched storage entries safely', () => {
    window.sessionStorage.setItem(`${POLICY_DRAFT_STORAGE_PREFIX}user-a:ws-a:pol-1`, '{bad json');
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-1')).toBeNull();

    window.sessionStorage.setItem(
      `${POLICY_DRAFT_STORAGE_PREFIX}user-a:ws-a:pol-1`,
      JSON.stringify(sampleDraft('other-policy')),
    );
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-1')).toBeNull();
  });

  it('clears all drafts, workspace-scoped drafts, or other users drafts without touching unrelated sessionStorage keys', () => {
    window.sessionStorage.setItem('unrelated-key', 'keep-me');
    savePolicyDraft('user-a', 'ws-a', sampleDraft('pol-1'));
    savePolicyDraft('user-a', 'ws-b', sampleDraft('pol-1'));
    savePolicyDraft('user-b', 'ws-a', sampleDraft('pol-1'));

    clearOtherUserPolicyDrafts('user-a');
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-1')).not.toBeNull();
    expect(loadPolicyDraft('user-a', 'ws-b', 'pol-1')).not.toBeNull();
    expect(loadPolicyDraft('user-b', 'ws-a', 'pol-1')).toBeNull();
    expect(window.sessionStorage.getItem('unrelated-key')).toBe('keep-me');

    clearAllPolicyDrafts('user-a', 'ws-a');
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-1')).toBeNull();
    expect(loadPolicyDraft('user-a', 'ws-b', 'pol-1')).not.toBeNull();

    // Padded workspaceId trims to match the scoped workspace.
    savePolicyDraft('user-a', 'ws-a', sampleDraft('pol-1'));
    clearAllPolicyDrafts('user-a', '  ws-a  ');
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-1')).toBeNull();
    expect(loadPolicyDraft('user-a', 'ws-b', 'pol-1')).not.toBeNull();

    // Whitespace-only workspaceId is treated as unscoped (clears all workspaces for user-a, not just default).
    savePolicyDraft('user-a', 'default', sampleDraft('pol-default'));
    savePolicyDraft('user-a', 'ws-c', sampleDraft('pol-2'));
    savePolicyDraft('user-b', 'ws-b', sampleDraft('pol-1'));
    clearAllPolicyDrafts('user-a', '   ');
    expect(loadPolicyDraft('user-a', 'default', 'pol-default')).toBeNull();
    expect(loadPolicyDraft('user-a', 'ws-b', 'pol-1')).toBeNull();
    expect(loadPolicyDraft('user-a', 'ws-c', 'pol-2')).toBeNull();
    expect(loadPolicyDraft('user-b', 'ws-b', 'pol-1')).not.toBeNull();

    clearAllPolicyDrafts();
    expect(loadPolicyDraft('user-b', 'ws-b', 'pol-1')).toBeNull();
    expect(window.sessionStorage.getItem('unrelated-key')).toBe('keep-me');
  });

  it('summarizes persisted drafts scoped to (userId, workspaceId) and notifies subscribers on mutations', () => {
    const listener = vi.fn();
    const unsubscribe = subscribePolicyDrafts(listener);
    try {
      expect(getUserPolicyDraftSummary(null, 'ws-a')).toBe('');
      expect(getUserPolicyDraftSummary('user-a', 'ws-a')).toBe('');

      savePolicyDraft('user-a', 'ws-a', sampleDraft('pol-1', 3, 'Lower-Env Clinical De-ID'));
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getUserPolicyDraftSummary('user-a', 'ws-a')).toBe('named:Lower-Env Clinical De-ID');
      // Workspace B must not see Workspace A's draft summary.
      expect(getUserPolicyDraftSummary('user-a', 'ws-b')).toBe('');

      // Adding a draft in Workspace B keeps Workspace A's summary unchanged and reports Workspace B's own summary.
      savePolicyDraft('user-a', 'ws-b', sampleDraft('pol-9', 1, 'Finance Billing De-ID'));
      expect(listener).toHaveBeenCalledTimes(2);
      expect(getUserPolicyDraftSummary('user-a', 'ws-a')).toBe('named:Lower-Env Clinical De-ID');
      expect(getUserPolicyDraftSummary('user-a', 'ws-b')).toBe('named:Finance Billing De-ID');

      // Adding a second draft in Workspace A falls back to the generic unnamed/multiple summary.
      savePolicyDraft('user-a', 'ws-a', sampleDraft('pol-2', 1, 'Claims De-ID'));
      expect(listener).toHaveBeenCalledTimes(3);
      expect(getUserPolicyDraftSummary('user-a', 'ws-a')).toBe('unnamed');
      expect(getUserPolicyDraftSummary('user-a', 'ws-b')).toBe('named:Finance Billing De-ID');

      clearPolicyDraft('user-a', 'ws-a', 'pol-2');
      expect(listener).toHaveBeenCalledTimes(4);
      expect(getUserPolicyDraftSummary('user-a', 'ws-a')).toBe('named:Lower-Env Clinical De-ID');

      clearAllPolicyDrafts('user-a', 'ws-a');
      expect(listener).toHaveBeenCalledTimes(5);
      expect(getUserPolicyDraftSummary('user-a', 'ws-a')).toBe('');
      expect(getUserPolicyDraftSummary('user-a', 'ws-b')).toBe('named:Finance Billing De-ID');
    } finally {
      unsubscribe();
    }
  });

  it('transfers a draft to a cloned policy within the same workspace and clears the source policy draft', () => {
    const source = sampleDraft('pol-source', 3, 'Source Policy');
    const otherWorkspaceDraft = sampleDraft('pol-source', 2, 'Other Workspace Source');
    savePolicyDraft('user-a', 'ws-a', source);
    savePolicyDraft('user-a', 'ws-b', otherWorkspaceDraft);

    const transferred = transferPolicyDraft(
      'user-a',
      'ws-a',
      'pol-source',
      'pol-clone',
      'Cloned Policy',
      source.draft,
    );

    expect(transferred.policyId).toBe('pol-clone');
    expect(transferred.policyName).toBe('Cloned Policy');
    expect(transferred.baseVersionId).toBeNull();
    expect(transferred.baseVersionNumber).toBe(0);
    expect(transferred.draft).toEqual(source.draft);
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-source')).toBeNull();
    expect(loadPolicyDraft('user-a', 'ws-a', 'pol-clone')).toEqual(transferred);
    expect(loadPolicyDraft('user-a', 'ws-b', 'pol-source')).toEqual(otherWorkspaceDraft);
    expect(getUserPolicyDraftSummary('user-a', 'ws-a')).toBe('named:Cloned Policy');
    expect(getUserPolicyDraftSummary('user-a', 'ws-b')).toBe('named:Other Workspace Source');
  });
});
