import { afterEach, describe, expect, it } from 'vitest';
import {
  clearAllPolicyDrafts,
  clearOtherUserPolicyDrafts,
  clearPolicyDraft,
  loadPolicyDraft,
  POLICY_DRAFT_STORAGE_PREFIX,
  savePolicyDraft,
  type PolicyDraftState,
} from './policyDraftStorage';

function sampleDraft(policyId: string, baseVersionNumber = 3): PolicyDraftState {
  return {
    policyId,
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
});
