import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ONBOARDING_DISMISSED_STORAGE_PREFIX,
  computeOnboardingState,
  dismissOnboarding,
  isOnboardingDismissed,
} from './onboarding';

describe('computeOnboardingState', () => {
  it('exposes Step 1 Add Source for Operator/Admin and a role note for Viewer/Data Steward when empty', () => {
    const operatorState = computeOnboardingState({
      hasConnections: false,
      hasSinks: false,
      hasSnapshots: false,
      hasApprover: false,
      hasPolicies: false,
      hasPipelines: false,
      canManageConnections: true,
      canManageUsers: false,
      canAuthorPolicies: false,
      canManagePipelines: true,
    });
    expect(operatorState.completedCount).toBe(0);
    expect(operatorState.totalCount).toBe(5);
    expect(operatorState.activeIndex).toBe(0);
    expect(operatorState.isSetupComplete).toBe(false);
    expect(operatorState.steps[0]?.action).toEqual({ kind: 'add-source', label: 'Add Source' });
    expect(operatorState.steps[0]?.roleNote).toBeUndefined();
    expect(operatorState.steps[3]?.id).toBe('approver');
    expect(operatorState.steps[3]?.action).toBeUndefined();
    expect(operatorState.steps[3]?.roleNote).toBe(
      'Requires Admin role to provision an Approver account.',
    );

    const viewerState = computeOnboardingState({
      hasConnections: false,
      hasSinks: false,
      hasSnapshots: false,
      hasApprover: false,
      hasPolicies: false,
      hasPipelines: false,
      canManageConnections: false,
      canManageUsers: false,
      canAuthorPolicies: false,
      canManagePipelines: false,
    });
    expect(viewerState.activeIndex).toBe(0);
    expect(viewerState.steps[0]?.action).toBeUndefined();
    expect(viewerState.steps[0]?.roleNote).toBe(
      'Requires Operator or Admin role to register source connections.',
    );
  });

  it('activates Step 3 Jump to Snapshot Discovery when source and sink exist without snapshots', () => {
    const adminState = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: false,
      hasApprover: false,
      hasPolicies: false,
      hasPipelines: false,
      canManageConnections: true,
      canManageUsers: true,
      canAuthorPolicies: true,
      canManagePipelines: true,
    });
    expect(adminState.completedCount).toBe(2);
    expect(adminState.activeIndex).toBe(2);
    expect(adminState.isSetupComplete).toBe(false);
    expect(adminState.steps[2]?.done).toBe(false);
    expect(adminState.steps[2]?.action).toEqual({
      kind: 'jump-to-snapshots',
      label: 'Jump to Snapshot Discovery',
    });
    expect(adminState.steps[3]?.action).toEqual({
      kind: 'open-users',
      label: 'Open Users & Access',
    });

    const stewardState = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: false,
      hasApprover: false,
      hasPolicies: false,
      hasPipelines: false,
      canManageConnections: false,
      canManageUsers: false,
      canAuthorPolicies: true,
      canManagePipelines: false,
    });
    expect(stewardState.activeIndex).toBe(2);
    expect(stewardState.steps[2]?.action).toBeUndefined();
    expect(stewardState.steps[2]?.roleNote).toBe(
      'Requires Operator or Admin role to run discovery scans.',
    );
  });

  it('activates Step 4 Add an Approver when no active Approver exists and gates CTA on users:manage', () => {
    const adminState = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      hasApprover: false,
      hasPolicies: false,
      hasPipelines: false,
      canManageConnections: true,
      canManageUsers: true,
      canAuthorPolicies: true,
      canManagePipelines: true,
    });
    expect(adminState.completedCount).toBe(3);
    expect(adminState.totalCount).toBe(5);
    expect(adminState.activeIndex).toBe(3);
    expect(adminState.isSetupComplete).toBe(false);
    expect(adminState.steps[3]?.title).toBe('4. Add an Approver');
    expect(adminState.steps[3]?.done).toBe(false);
    expect(adminState.steps[3]?.action).toEqual({
      kind: 'open-users',
      label: 'Open Users & Access',
    });

    const stewardState = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      hasApprover: false,
      hasPolicies: false,
      hasPipelines: false,
      canManageConnections: false,
      canManageUsers: false,
      canAuthorPolicies: true,
      canManagePipelines: false,
    });
    expect(stewardState.activeIndex).toBe(3);
    expect(stewardState.steps[3]?.action).toBeUndefined();
    expect(stewardState.steps[3]?.roleNote).toBe(
      'Requires Admin role to provision an Approver account.',
    );
  });

  it('keeps Step 5 incomplete until both a policy and a pipeline exist, gating CTA on policies:author then pipelines:manage', () => {
    // 0 policies, 0 pipelines: Data Steward gets Open Policy Editor; Operator gets role note.
    const stewardNoPolicies = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      hasApprover: true,
      hasPolicies: false,
      hasPipelines: false,
      canManageConnections: false,
      canManageUsers: false,
      canAuthorPolicies: true,
      canManagePipelines: false,
    });
    expect(stewardNoPolicies.completedCount).toBe(4);
    expect(stewardNoPolicies.activeIndex).toBe(4);
    expect(stewardNoPolicies.isSetupComplete).toBe(false);
    expect(stewardNoPolicies.steps[4]?.action).toEqual({
      kind: 'open-policy-editor',
      label: 'Open Policy Editor',
    });

    const operatorNoPolicies = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      hasApprover: true,
      hasPolicies: false,
      hasPipelines: false,
      canManageConnections: true,
      canManageUsers: false,
      canAuthorPolicies: false,
      canManagePipelines: true,
    });
    expect(operatorNoPolicies.steps[4]?.action).toBeUndefined();
    expect(operatorNoPolicies.steps[4]?.roleNote).toBe(
      'Requires Data Steward or Admin role to author policies.',
    );

    // >= 1 policy, 0 pipelines: still incomplete! Operator gets Open Pipelines; Data Steward gets role note.
    const operatorNoPipelines = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      hasApprover: true,
      hasPolicies: true,
      hasPipelines: false,
      canManageConnections: true,
      canManageUsers: false,
      canAuthorPolicies: false,
      canManagePipelines: true,
    });
    expect(operatorNoPipelines.completedCount).toBe(4);
    expect(operatorNoPipelines.activeIndex).toBe(4);
    expect(operatorNoPipelines.isSetupComplete).toBe(false);
    expect(operatorNoPipelines.steps[4]?.done).toBe(false);
    expect(operatorNoPipelines.steps[4]?.action).toEqual({
      kind: 'open-pipelines',
      label: 'Open Pipelines',
    });

    const stewardNoPipelines = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      hasApprover: true,
      hasPolicies: true,
      hasPipelines: false,
      canManageConnections: false,
      canManageUsers: false,
      canAuthorPolicies: true,
      canManagePipelines: false,
    });
    expect(stewardNoPipelines.steps[4]?.action).toBeUndefined();
    expect(stewardNoPipelines.steps[4]?.roleNote).toBe(
      'Requires Operator or Admin role to create pipelines.',
    );

    // >= 1 policy AND >= 1 pipeline AND active approver: complete.
    const completeState = computeOnboardingState({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      hasApprover: true,
      hasPolicies: true,
      hasPipelines: true,
      canManageConnections: true,
      canManageUsers: true,
      canAuthorPolicies: true,
      canManagePipelines: true,
    });
    expect(completeState.completedCount).toBe(5);
    expect(completeState.activeIndex).toBe(-1);
    expect(completeState.isSetupComplete).toBe(true);
    expect(completeState.steps[4]?.done).toBe(true);
  });
});

describe('onboarding dismissal storage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists dismissal per userId in localStorage without affecting other users', () => {
    expect(isOnboardingDismissed('user-a')).toBe(false);
    expect(isOnboardingDismissed('user-b')).toBe(false);

    dismissOnboarding('user-a');
    expect(window.localStorage.getItem(`${ONBOARDING_DISMISSED_STORAGE_PREFIX}user-a`)).toBe(
      'true',
    );
    expect(isOnboardingDismissed('user-a')).toBe(true);
    expect(isOnboardingDismissed('user-b')).toBe(false);

    window.localStorage.removeItem(`${ONBOARDING_DISMISSED_STORAGE_PREFIX}user-a`);
    expect(isOnboardingDismissed('user-a')).toBe(false);
  });

  it('degrades gracefully when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });

    expect(isOnboardingDismissed('user-a')).toBe(false);
    expect(() => dismissOnboarding('user-a')).not.toThrow();
  });
});
