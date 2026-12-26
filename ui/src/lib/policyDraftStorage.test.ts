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

  it('persists and loads drafts scoped to (userId, policyId)', () => {
    const draftA = sampleDraft('pol-1');
    const draftB = sampleDraft('pol-2');

    savePolicyDraft('user-a', draftA);
    savePolicyDraft('user-b', draftB);

    expect(loadPolicyDraft('user-a', 'pol-1')).toEqual(draftA);
    expect(loadPolicyDraft('user-a', 'pol-2')).toBeNull();
    expect(loadPolicyDraft('user-b', 'pol-2')).toEqual(draftB);

    clearPolicyDraft('user-a', 'pol-1');
    expect(loadPolicyDraft('user-a', 'pol-1')).toBeNull();
    expect(loadPolicyDraft('user-b', 'pol-2')).toEqual(draftB);
  });

  it('discards corrupted or mismatched storage entries safely', () => {
    window.sessionStorage.setItem(`${POLICY_DRAFT_STORAGE_PREFIX}user-a:pol-1`, '{bad json');
    expect(loadPolicyDraft('user-a', 'pol-1')).toBeNull();

    window.sessionStorage.setItem(
      `${POLICY_DRAFT_STORAGE_PREFIX}user-a:pol-1`,
      JSON.stringify(sampleDraft('other-policy')),
    );
    expect(loadPolicyDraft('user-a', 'pol-1')).toBeNull();
  });

  it('clears all drafts or only other users drafts without touching unrelated sessionStorage keys', () => {
    window.sessionStorage.setItem('unrelated-key', 'keep-me');
    savePolicyDraft('user-a', sampleDraft('pol-1'));
    savePolicyDraft('user-b', sampleDraft('pol-1'));

    clearOtherUserPolicyDrafts('user-a');
    expect(loadPolicyDraft('user-a', 'pol-1')).not.toBeNull();
    expect(loadPolicyDraft('user-b', 'pol-1')).toBeNull();
    expect(window.sessionStorage.getItem('unrelated-key')).toBe('keep-me');

    clearAllPolicyDrafts();
    expect(loadPolicyDraft('user-a', 'pol-1')).toBeNull();
    expect(window.sessionStorage.getItem('unrelated-key')).toBe('keep-me');
  });

  it('summarizes persisted drafts and notifies subscribers on mutations', () => {
    const listener = vi.fn();
    const unsubscribe = subscribePolicyDrafts(listener);
    try {
      expect(getUserPolicyDraftSummary(null)).toBe('');
      expect(getUserPolicyDraftSummary('user-a')).toBe('');

      savePolicyDraft('user-a', sampleDraft('pol-1', 3, 'Lower-Env Clinical De-ID'));
      expect(listener).toHaveBeenCalledTimes(1);
      expect(getUserPolicyDraftSummary('user-a')).toBe('named:Lower-Env Clinical De-ID');

      // Adding a second draft falls back to the generic unnamed/multiple summary.
      savePolicyDraft('user-a', sampleDraft('pol-2', 1, 'Claims De-ID'));
      expect(listener).toHaveBeenCalledTimes(2);
      expect(getUserPolicyDraftSummary('user-a')).toBe('unnamed');

      clearPolicyDraft('user-a', 'pol-2');
      expect(listener).toHaveBeenCalledTimes(3);
      expect(getUserPolicyDraftSummary('user-a')).toBe('named:Lower-Env Clinical De-ID');

      clearAllPolicyDrafts('user-a');
      expect(listener).toHaveBeenCalledTimes(4);
      expect(getUserPolicyDraftSummary('user-a')).toBe('');
    } finally {
      unsubscribe();
    }
  });

  it('transfers a draft to a cloned policy and clears the source policy draft', () => {
    const source = sampleDraft('pol-source', 3, 'Source Policy');
    savePolicyDraft('user-a', source);

    const transferred = transferPolicyDraft(
      'user-a',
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
    expect(loadPolicyDraft('user-a', 'pol-source')).toBeNull();
    expect(loadPolicyDraft('user-a', 'pol-clone')).toEqual(transferred);
    expect(getUserPolicyDraftSummary('user-a')).toBe('named:Cloned Policy');
  });
});
