import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ONBOARDING_DISMISSED_STORAGE_PREFIX,
  computeNextSetupStep,
  dismissOnboarding,
  isOnboardingDismissed,
} from './onboarding';

describe('computeNextSetupStep', () => {
  it('returns Add Source for Operator/Admin and a role note for Viewer/Data Steward when no sources exist', () => {
    const operatorStep = computeNextSetupStep({
      hasConnections: false,
      hasSinks: false,
      hasSnapshots: false,
      isGovernanceComplete: false,
      canManageConnections: true,
    });
    expect(operatorStep.isSetupComplete).toBe(false);
    expect(operatorStep.action).toEqual({ kind: 'add-source', label: 'Add Source' });
    expect(operatorStep.roleNote).toBeUndefined();

    const viewerStep = computeNextSetupStep({
      hasConnections: false,
      hasSinks: false,
      hasSnapshots: false,
      isGovernanceComplete: false,
      canManageConnections: false,
    });
    expect(viewerStep.isSetupComplete).toBe(false);
    expect(viewerStep.action).toBeUndefined();
    expect(viewerStep.roleNote).toBe(
      'Requires Operator or Admin role to register source connections.',
    );
  });

  it('returns Add Sink when a source exists but no target sink is registered', () => {
    const adminStep = computeNextSetupStep({
      hasConnections: true,
      hasSinks: false,
      hasSnapshots: false,
      isGovernanceComplete: false,
      canManageConnections: true,
    });
    expect(adminStep.isSetupComplete).toBe(false);
    expect(adminStep.action).toEqual({ kind: 'add-sink', label: 'Add Sink' });

    const viewerStep = computeNextSetupStep({
      hasConnections: true,
      hasSinks: false,
      hasSnapshots: false,
      isGovernanceComplete: false,
      canManageConnections: false,
    });
    expect(viewerStep.action).toBeUndefined();
    expect(viewerStep.roleNote).toBe('Requires Operator or Admin role to register target sinks.');
  });

  it('returns Discover Snapshots when source and sink exist without snapshots', () => {
    const adminStep = computeNextSetupStep({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: false,
      isGovernanceComplete: false,
      canManageConnections: true,
    });
    expect(adminStep.isSetupComplete).toBe(false);
    expect(adminStep.action).toEqual({
      kind: 'jump-to-snapshots',
      label: 'Discover Snapshots',
    });

    const stewardStep = computeNextSetupStep({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: false,
      isGovernanceComplete: false,
      canManageConnections: false,
    });
    expect(stewardStep.action).toBeUndefined();
    expect(stewardStep.roleNote).toBe('Requires Operator or Admin role to run discovery scans.');
  });

  it('returns Open Catalog when connections, sinks, and snapshots exist while governance setup is incomplete', () => {
    const step = computeNextSetupStep({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      isGovernanceComplete: false,
      canManageConnections: false,
    });
    expect(step.isSetupComplete).toBe(false);
    expect(step.action).toEqual({ kind: 'open-catalog', label: 'Open Catalog' });
  });

  it('marks setup complete when connections, sinks, snapshots, and all 6 governance stages are complete', () => {
    const step = computeNextSetupStep({
      hasConnections: true,
      hasSinks: true,
      hasSnapshots: true,
      isGovernanceComplete: true,
      canManageConnections: true,
    });
    expect(step.isSetupComplete).toBe(true);
    expect(step.action).toBeUndefined();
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
