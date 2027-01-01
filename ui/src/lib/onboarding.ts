import type { GovernanceStageCompletion } from './governanceStages';
import { formatRbacRequirement } from './rbacGuidance';

export const ONBOARDING_DISMISSED_STORAGE_PREFIX = 'unbak.onboardingDismissed.v1:';

export type NextSetupActionKind =
  | 'add-source'
  | 'add-sink'
  | 'jump-to-snapshots'
  | 'open-classifications'
  | 'open-policy-editor'
  | 'open-users'
  | 'open-approvals'
  | 'open-pipelines';

export interface NextSetupAction {
  kind: NextSetupActionKind;
  label: string;
}

export interface NextSetupStepInput {
  hasConnections: boolean;
  hasSinks: boolean;
  hasSnapshots: boolean;
  completedStages: GovernanceStageCompletion;
  hasApprover: boolean | undefined;
  canManageConnections: boolean;
  canReviewClassifications: boolean;
  canAuthorPolicies: boolean;
  canApprovePolicies: boolean;
  canManageUsers: boolean;
  canManagePipelines: boolean;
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
  const {
    hasConnections,
    hasSinks,
    hasSnapshots,
    completedStages,
    hasApprover,
    canManageConnections,
    canReviewClassifications,
    canAuthorPolicies,
    canApprovePolicies,
    canManageUsers,
    canManagePipelines,
  } = input;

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

  if (!completedStages.classifications) {
    return {
      isSetupComplete: false,
      prompt: 'Review detected PHI and secret classifications for your discovered snapshots.',
      ...(canReviewClassifications
        ? { action: { kind: 'open-classifications', label: 'Review Classifications' } }
        : {
            roleNote: formatRbacRequirement(
              'classifications:review',
              'review classification suggestions',
            ),
          }),
    };
  }

  if (!completedStages.policies) {
    return {
      isSetupComplete: false,
      prompt: 'Author a de-identification policy for your classified tables.',
      ...(canAuthorPolicies
        ? { action: { kind: 'open-policy-editor', label: 'Open Policy Editor' } }
        : { roleNote: formatRbacRequirement('policies:author', 'author policies') }),
    };
  }

  if (!completedStages.approvals) {
    if (hasApprover === false) {
      return {
        isSetupComplete: false,
        prompt: 'Add a second user with the Approver role to enable four-eyes policy approval.',
        ...(canManageUsers
          ? { action: { kind: 'open-users', label: 'Open Users & Access' } }
          : { roleNote: formatRbacRequirement('users:manage', 'provision an Approver account') }),
      };
    }

    return {
      isSetupComplete: false,
      prompt: 'Review and approve a submitted policy version before creating pipelines.',
      ...(canApprovePolicies
        ? { action: { kind: 'open-approvals', label: 'Open Approvals' } }
        : { roleNote: formatRbacRequirement('policies:approve', 'approve policy versions') }),
    };
  }

  if (!completedStages.pipelines) {
    return {
      isSetupComplete: false,
      prompt: 'Create a pipeline from an approved policy to complete workspace setup.',
      ...(canManagePipelines
        ? { action: { kind: 'open-pipelines', label: 'Open Pipelines' } }
        : { roleNote: formatRbacRequirement('pipelines:manage', 'create pipelines') }),
    };
  }

  return {
    isSetupComplete: true,
    prompt: '',
  };
}

const DEFAULT_ONBOARDING_WORKSPACE_SCOPE = 'default';

function normalizeWorkspaceScope(workspaceId: string | null | undefined): string {
  const trimmed = workspaceId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_ONBOARDING_WORKSPACE_SCOPE;
}

function dismissalKey(userId: string, workspaceId: string | null | undefined): string {
  return `${ONBOARDING_DISMISSED_STORAGE_PREFIX}${userId}:${normalizeWorkspaceScope(workspaceId)}`;
}

/**
 * Read whether the Getting Started checklist has been dismissed for `(userId, workspaceId)` in `localStorage`.
 * Safely falls back to `false` when `userId` is missing or storage is unavailable.
 */
export function isOnboardingDismissed(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
): boolean {
  if (!userId) return false;
  try {
    return window.localStorage.getItem(dismissalKey(userId, workspaceId)) === 'true';
  } catch {
    return false;
  }
}

/**
 * Persist Getting Started dismissal for `(userId, workspaceId)` in `localStorage`.
 * Silently ignores storage quota or restricted-environment errors so in-memory state still works.
 */
export function dismissOnboarding(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
): void {
  if (!userId) return;
  try {
    window.localStorage.setItem(dismissalKey(userId, workspaceId), 'true');
  } catch {
    // Ignore storage quota or restricted-environment errors; in-memory state still works.
  }
}
