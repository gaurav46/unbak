import { formatRbacRequirement } from './rbacGuidance';

export const ONBOARDING_DISMISSED_STORAGE_PREFIX = 'unbak.onboardingDismissed.v1:';

export type OnboardingStepId = 'source' | 'sink' | 'snapshots' | 'policy';

export type OnboardingActionKind =
  | 'add-source'
  | 'add-sink'
  | 'jump-to-snapshots'
  | 'open-catalog'
  | 'open-policy-editor'
  | 'open-pipelines';

export interface OnboardingStepAction {
  kind: OnboardingActionKind;
  label: string;
}

export interface OnboardingStep {
  id: OnboardingStepId;
  title: string;
  description: string;
  done: boolean;
  action?: OnboardingStepAction;
  /** Optional contextual action shown after a step is complete (e.g. Open Catalog). */
  doneAction?: OnboardingStepAction;
  /** Static RBAC explanation shown when this step is active and the user lacks the required permission. */
  roleNote?: string;
}

export interface OnboardingStateInput {
  hasConnections: boolean;
  hasSinks: boolean;
  hasSnapshots: boolean;
  hasPolicies: boolean;
  hasPipelines: boolean;
  canManageConnections: boolean;
  canAuthorPolicies: boolean;
  canManagePipelines: boolean;
}

export interface OnboardingState {
  steps: readonly OnboardingStep[];
  completedCount: number;
  totalCount: number;
  activeIndex: number;
  isSetupComplete: boolean;
}

/**
 * Pure computation of the Getting Started checklist steps, progress counts, active step index,
 * and RBAC-gated actions or role notes.
 */
export function computeOnboardingState(input: OnboardingStateInput): OnboardingState {
  const {
    hasConnections,
    hasSinks,
    hasSnapshots,
    hasPolicies,
    hasPipelines,
    canManageConnections,
    canAuthorPolicies,
    canManagePipelines,
  } = input;

  const step1: OnboardingStep = {
    id: 'source',
    title: '1. Register a source',
    description: 'Connect a backup or PostgreSQL source',
    done: hasConnections,
    ...(hasConnections
      ? {}
      : canManageConnections
        ? { action: { kind: 'add-source', label: 'Add Source' } }
        : { roleNote: formatRbacRequirement('connections:manage', 'register source connections') }),
  };

  const step2: OnboardingStep = {
    id: 'sink',
    title: '2. Register a target sink',
    description: 'Configure ClickHouse or Apache Iceberg',
    done: hasSinks,
    ...(hasSinks
      ? {}
      : canManageConnections
        ? { action: { kind: 'add-sink', label: 'Add Sink' } }
        : { roleNote: formatRbacRequirement('connections:manage', 'register target sinks') }),
  };

  const step3: OnboardingStep = {
    id: 'snapshots',
    title: '3. Discover snapshots',
    description: 'Scan a registered source to populate the catalog',
    done: hasSnapshots,
    ...(hasSnapshots
      ? { doneAction: { kind: 'open-catalog', label: 'Open Catalog' } }
      : !canManageConnections
        ? { roleNote: formatRbacRequirement('connections:manage', 'run discovery scans') }
        : hasConnections
          ? { action: { kind: 'jump-to-snapshots', label: 'Jump to Snapshot Discovery' } }
          : {}),
  };

  const step4Done = hasPolicies && hasPipelines;
  const step4: OnboardingStep = {
    id: 'policy',
    title: '4. Create policy & pipeline',
    description:
      hasPolicies && !hasPipelines
        ? 'Create a pipeline from an approved policy to finish setup'
        : 'Author a policy and create a pipeline to finish setup',
    done: step4Done,
    ...(step4Done
      ? {}
      : !hasPolicies
        ? canAuthorPolicies
          ? { action: { kind: 'open-policy-editor', label: 'Open Policy Editor' } }
          : { roleNote: formatRbacRequirement('policies:author', 'author policies') }
        : canManagePipelines
          ? { action: { kind: 'open-pipelines', label: 'Open Pipelines' } }
          : { roleNote: formatRbacRequirement('pipelines:manage', 'create pipelines') }),
  };

  const steps: readonly OnboardingStep[] = [step1, step2, step3, step4];
  const completedCount = steps.filter((step) => step.done).length;
  const isSetupComplete = hasConnections && hasSinks && hasSnapshots && hasPolicies && hasPipelines;
  const activeIndex = steps.findIndex((step) => !step.done);

  return {
    steps,
    completedCount,
    totalCount: steps.length,
    activeIndex,
    isSetupComplete,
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

/**
 * Remove the persisted Getting Started dismissal flag for `userId` from `localStorage`.
 */
export function clearOnboardingDismissal(userId: string | null | undefined): void {
  if (!userId) return;
  try {
    window.localStorage.removeItem(dismissalKey(userId));
  } catch {
    // Ignore storage errors.
  }
}
