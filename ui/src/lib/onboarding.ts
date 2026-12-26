import { formatRbacRequirement } from './rbacGuidance';

export const ONBOARDING_DISMISSED_STORAGE_PREFIX = 'unbak.onboardingDismissed.v1:';

export type NextSetupActionKind = 'add-source' | 'add-sink' | 'jump-to-snapshots' | 'open-catalog';

export interface NextSetupAction {
  kind: NextSetupActionKind;
  label: string;
}

export interface NextSetupStepInput {
  hasConnections: boolean;
  hasSinks: boolean;
  hasSnapshots: boolean;
  /** True when all 6 governance workflow stages in StageHandoffBar are complete. */
  isGovernanceComplete: boolean;
  canManageConnections: boolean;
}

export interface NextSetupStepState {
  isSetupComplete: boolean;
  prompt: string;
  action?: NextSetupAction;
  /** Static RBAC explanation shown when the user lacks permission for the active setup step. */
  roleNote?: string;
}

/**
 * Pure computation of the single active next step shown beneath the 6-stage `StageHandoffBar`
 * on Connections & Snapshots when workspace setup is incomplete.
 *
 * Progress counts (`X of 6 complete`) are owned exclusively by `StageHandoffBar`.
 */
export function computeNextSetupStep(input: NextSetupStepInput): NextSetupStepState {
  const { hasConnections, hasSinks, hasSnapshots, isGovernanceComplete, canManageConnections } =
    input;

  const isSetupComplete = hasConnections && hasSinks && hasSnapshots && isGovernanceComplete;
  if (isSetupComplete) {
    return {
      isSetupComplete: true,
      prompt: '',
    };
  }

  if (!hasConnections) {
    return {
      isSetupComplete: false,
      prompt: 'Register a backup or PostgreSQL source to start discovery.',
      ...(canManageConnections
        ? { action: { kind: 'add-source', label: 'Add Source' } }
        : { roleNote: formatRbacRequirement('connections:manage', 'register source connections') }),
    };
  }

  if (!hasSinks) {
    return {
      isSetupComplete: false,
      prompt: 'Register a ClickHouse or Apache Iceberg target sink.',
      ...(canManageConnections
        ? { action: { kind: 'add-sink', label: 'Add Sink' } }
        : { roleNote: formatRbacRequirement('connections:manage', 'register target sinks') }),
    };
  }

  if (!hasSnapshots) {
    return {
      isSetupComplete: false,
      prompt: 'Scan a registered source to discover snapshots.',
      ...(canManageConnections
        ? { action: { kind: 'jump-to-snapshots', label: 'Discover Snapshots' } }
        : { roleNote: formatRbacRequirement('connections:manage', 'run discovery scans') }),
    };
  }

  return {
    isSetupComplete: false,
    prompt: 'Review discovered tables in the catalog to continue governance setup.',
    action: { kind: 'open-catalog', label: 'Open Catalog' },
  };
}

function dismissalKey(userId: string): string {
  return `${ONBOARDING_DISMISSED_STORAGE_PREFIX}${userId}`;
}

/**
 * Read whether the Getting Started checklist has been dismissed for `userId` in `localStorage`.
 * Safely falls back to `false` when `userId` is missing or storage is unavailable.
 */
export function isOnboardingDismissed(userId: string | null | undefined): boolean {
  if (!userId) return false;
  try {
    return window.localStorage.getItem(dismissalKey(userId)) === 'true';
  } catch {
    return false;
  }
}

/**
 * Persist Getting Started dismissal for `userId` in `localStorage`.
 * Silently ignores storage quota or restricted-environment errors so in-memory state still works.
 */
export function dismissOnboarding(userId: string | null | undefined): void {
  if (!userId) return;
  try {
    window.localStorage.setItem(dismissalKey(userId), 'true');
  } catch {
    // Ignore storage quota or restricted-environment errors; in-memory state still works.
  }
}
