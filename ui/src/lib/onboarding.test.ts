import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GovernanceStageCompletion } from './governanceStages';
import {
  ONBOARDING_DISMISSED_STORAGE_PREFIX,
  computeNextSetupStep,
  dismissOnboarding,
  isOnboardingDismissed,
  type NextSetupStepInput,
} from './onboarding';

const ALL_INCOMPLETE: GovernanceStageCompletion = {
  connections: false,
  catalog: false,
  classifications: false,
  policies: false,
  approvals: false,
  pipelines: false,
};

function makeInput(overrides: Partial<NextSetupStepInput> = {}): NextSetupStepInput {
  return {
    hasConnections: true,
    hasSinks: true,
    hasSnapshots: true,
    completedStages: {
      connections: true,
      catalog: true,
      classifications: false,
      policies: false,
      approvals: false,
      pipelines: false,
    },
    hasApprover: true,
    canManageConnections: false,
    canReviewClassifications: false,
    canAuthorPolicies: false,
    canApprovePolicies: false,
    canManageUsers: false,
    canManagePipelines: false,
    ...overrides,
  };
}

describe('computeNextSetupStep', () => {
  it('returns Add Source for Operator/Admin and a role note for Viewer/Data Steward when no sources exist', () => {
    const operatorStep = computeNextSetupStep(
      makeInput({
        hasConnections: false,
        hasSinks: false,
        hasSnapshots: false,
        completedStages: ALL_INCOMPLETE,
        canManageConnections: true,
      }),
    );
    expect(operatorStep.isSetupComplete).toBe(false);
    expect(operatorStep.action).toEqual({ kind: 'add-source', label: 'Add Source' });
    expect(operatorStep.roleNote).toBeUndefined();

    const viewerStep = computeNextSetupStep(
      makeInput({
        hasConnections: false,
        hasSinks: false,
        hasSnapshots: false,
        completedStages: ALL_INCOMPLETE,
      }),
    );
    expect(viewerStep.isSetupComplete).toBe(false);
    expect(viewerStep.action).toBeUndefined();
    expect(viewerStep.roleNote).toBe(
      'Requires Operator or Admin role to register source connections.',
    );
  });

  it('returns Add Sink when a source exists but no target sink is registered', () => {
    const adminStep = computeNextSetupStep(
      makeInput({
        hasConnections: true,
        hasSinks: false,
        hasSnapshots: false,
        completedStages: { ...ALL_INCOMPLETE, connections: true },
        canManageConnections: true,
      }),
    );
    expect(adminStep.isSetupComplete).toBe(false);
    expect(adminStep.action).toEqual({ kind: 'add-sink', label: 'Add Sink' });

    const viewerStep = computeNextSetupStep(
      makeInput({
        hasConnections: true,
        hasSinks: false,
        hasSnapshots: false,
        completedStages: { ...ALL_INCOMPLETE, connections: true },
      }),
    );
    expect(viewerStep.action).toBeUndefined();
    expect(viewerStep.roleNote).toBe('Requires Operator or Admin role to register target sinks.');
  });

  it('returns Discover Snapshots when source and sink exist without snapshots', () => {
    const adminStep = computeNextSetupStep(
      makeInput({
        hasConnections: true,
        hasSinks: true,
        hasSnapshots: false,
        completedStages: { ...ALL_INCOMPLETE, connections: true },
        canManageConnections: true,
      }),
    );
    expect(adminStep.isSetupComplete).toBe(false);
    expect(adminStep.action).toEqual({
      kind: 'jump-to-snapshots',
      label: 'Discover Snapshots',
    });

    const stewardStep = computeNextSetupStep(
      makeInput({
        hasConnections: true,
        hasSinks: true,
        hasSnapshots: false,
        completedStages: { ...ALL_INCOMPLETE, connections: true },
      }),
    );
    expect(stewardStep.action).toBeUndefined();
    expect(stewardStep.roleNote).toBe('Requires Operator or Admin role to run discovery scans.');
  });

  it('returns Review Classifications at 2/6 for Data Steward/Admin and a role note for Viewer/Operator/Approver', () => {
    const stewardStep = computeNextSetupStep(
      makeInput({
        canReviewClassifications: true,
      }),
    );
    expect(stewardStep.isSetupComplete).toBe(false);
    expect(stewardStep.action).toEqual({
      kind: 'open-classifications',
      label: 'Review Classifications',
    });
    expect(stewardStep.roleNote).toBeUndefined();

    const viewerStep = computeNextSetupStep(makeInput());
    expect(viewerStep.isSetupComplete).toBe(false);
    expect(viewerStep.action).toBeUndefined();
    expect(viewerStep.roleNote).toBe(
      'Requires Data Steward or Admin role to review classification suggestions.',
    );
  });

  it('returns Open Policy Editor at 3/6 for Data Steward/Admin and a role note for non-authors', () => {
    const stages3of6: GovernanceStageCompletion = {
      connections: true,
      catalog: true,
      classifications: true,
      policies: false,
      approvals: false,
      pipelines: false,
    };

    const stewardStep = computeNextSetupStep(
      makeInput({
        completedStages: stages3of6,
        canAuthorPolicies: true,
      }),
    );
    expect(stewardStep.isSetupComplete).toBe(false);
    expect(stewardStep.action).toEqual({
      kind: 'open-policy-editor',
      label: 'Open Policy Editor',
    });
    expect(stewardStep.roleNote).toBeUndefined();

    const operatorStep = computeNextSetupStep(
      makeInput({
        completedStages: stages3of6,
        canManageConnections: true,
        canManagePipelines: true,
      }),
    );
    expect(operatorStep.action).toBeUndefined();
    expect(operatorStep.roleNote).toBe('Requires Data Steward or Admin role to author policies.');
  });

  it('returns Open Users & Access at 4/6 when hasApprover is false, with Admin role note for non-admins', () => {
    const stages4of6: GovernanceStageCompletion = {
      connections: true,
      catalog: true,
      classifications: true,
      policies: true,
      approvals: false,
      pipelines: false,
    };

    const adminStep = computeNextSetupStep(
      makeInput({
        completedStages: stages4of6,
        hasApprover: false,
        canManageUsers: true,
        canApprovePolicies: true,
      }),
    );
    expect(adminStep.isSetupComplete).toBe(false);
    expect(adminStep.action).toEqual({
      kind: 'open-users',
      label: 'Open Users & Access',
    });
    expect(adminStep.roleNote).toBeUndefined();

    const stewardStep = computeNextSetupStep(
      makeInput({
        completedStages: stages4of6,
        hasApprover: false,
        canAuthorPolicies: true,
      }),
    );
    expect(stewardStep.action).toBeUndefined();
    expect(stewardStep.roleNote).toBe('Requires Admin role to provision an Approver account.');
  });

  it('returns Open Approvals at 4/6 when an Approver exists (or hasApprover is undefined), with Approver role note for non-approvers', () => {
    const stages4of6: GovernanceStageCompletion = {
      connections: true,
      catalog: true,
      classifications: true,
      policies: true,
      approvals: false,
      pipelines: false,
    };

    const approverStep = computeNextSetupStep(
      makeInput({
        completedStages: stages4of6,
        hasApprover: true,
        canApprovePolicies: true,
      }),
    );
    expect(approverStep.isSetupComplete).toBe(false);
    expect(approverStep.action).toEqual({
      kind: 'open-approvals',
      label: 'Open Approvals',
    });
    expect(approverStep.roleNote).toBeUndefined();

    const unknownApproverStep = computeNextSetupStep(
      makeInput({
        completedStages: stages4of6,
        hasApprover: undefined,
        canApprovePolicies: true,
      }),
    );
    expect(unknownApproverStep.action).toEqual({
      kind: 'open-approvals',
      label: 'Open Approvals',
    });

    const viewerStep = computeNextSetupStep(
      makeInput({
        completedStages: stages4of6,
        hasApprover: true,
      }),
    );
    expect(viewerStep.action).toBeUndefined();
    expect(viewerStep.roleNote).toBe('Requires Approver or Admin role to approve policy versions.');
  });

  it('returns Open Pipelines at 5/6 for Operator/Admin and a role note for Viewer/Approver/Steward', () => {
    const stages5of6: GovernanceStageCompletion = {
      connections: true,
      catalog: true,
      classifications: true,
      policies: true,
      approvals: true,
      pipelines: false,
    };

    const operatorStep = computeNextSetupStep(
      makeInput({
        completedStages: stages5of6,
        canManagePipelines: true,
      }),
    );
    expect(operatorStep.isSetupComplete).toBe(false);
    expect(operatorStep.prompt).toBe(
      'Create a pipeline from an approved policy to complete workspace setup.',
    );
    expect(operatorStep.action).toEqual({
      kind: 'open-pipelines',
      label: 'Open Pipelines',
    });
    expect(operatorStep.roleNote).toBeUndefined();

    const approverStep = computeNextSetupStep(
      makeInput({
        completedStages: stages5of6,
        canApprovePolicies: true,
      }),
    );
    expect(approverStep.action).toBeUndefined();
    expect(approverStep.roleNote).toBe('Requires Operator or Admin role to create pipelines.');
  });

  it('marks setup complete when connections, sinks, snapshots, and all 6 governance stages are complete', () => {
    const step = computeNextSetupStep(
      makeInput({
        completedStages: {
          connections: true,
          catalog: true,
          classifications: true,
          policies: true,
          approvals: true,
          pipelines: true,
        },
        canManageConnections: true,
        canReviewClassifications: true,
        canAuthorPolicies: true,
        canApprovePolicies: true,
        canManageUsers: true,
        canManagePipelines: true,
      }),
    );
    expect(step.isSetupComplete).toBe(true);
    expect(step.prompt).toBe('');
    expect(step.action).toBeUndefined();
    expect(step.roleNote).toBeUndefined();
  });
});

describe('onboarding dismissal storage', () => {
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it('persists dismissal per (userId, workspaceId) in localStorage without affecting other users or workspaces', () => {
    expect(isOnboardingDismissed('user-a', 'ws-a')).toBe(false);
    expect(isOnboardingDismissed('user-a', 'ws-b')).toBe(false);
    expect(isOnboardingDismissed('user-b', 'ws-a')).toBe(false);

    dismissOnboarding('user-a', 'ws-a');
    expect(window.localStorage.getItem(`${ONBOARDING_DISMISSED_STORAGE_PREFIX}user-a:ws-a`)).toBe(
      'true',
    );
    expect(isOnboardingDismissed('user-a', 'ws-a')).toBe(true);
    expect(isOnboardingDismissed('user-a', 'ws-b')).toBe(false);
    expect(isOnboardingDismissed('user-b', 'ws-a')).toBe(false);

    window.localStorage.removeItem(`${ONBOARDING_DISMISSED_STORAGE_PREFIX}user-a:ws-a`);
    expect(isOnboardingDismissed('user-a', 'ws-a')).toBe(false);
  });

  it('normalizes null or blank workspaceId to default and ignores legacy unscoped keys', () => {
    dismissOnboarding('user-a', null);
    expect(
      window.localStorage.getItem(`${ONBOARDING_DISMISSED_STORAGE_PREFIX}user-a:default`),
    ).toBe('true');
    expect(isOnboardingDismissed('user-a', undefined)).toBe(true);
    expect(isOnboardingDismissed('user-a', '   ')).toBe(true);
    expect(isOnboardingDismissed('user-a', 'default')).toBe(true);
    expect(isOnboardingDismissed('user-a', 'ws-a')).toBe(false);

    // Legacy unscoped key is never read or migrated
    window.localStorage.clear();
    window.localStorage.setItem(`${ONBOARDING_DISMISSED_STORAGE_PREFIX}user-a`, 'true');
    expect(isOnboardingDismissed('user-a', 'ws-a')).toBe(false);
    expect(isOnboardingDismissed('user-a', null)).toBe(false);
  });

  it('degrades gracefully when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });

    expect(isOnboardingDismissed('user-a', 'ws-a')).toBe(false);
    expect(() => dismissOnboarding('user-a', 'ws-a')).not.toThrow();
  });
});
