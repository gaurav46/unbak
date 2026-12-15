import type { Permission } from '../api/types';

export type GuidedPermission = Extract<
  Permission,
  'connections:manage' | 'policies:author' | 'pipelines:manage'
>;

export interface RbacGuidance {
  permission: GuidedPermission;
  /** Human-readable built-in roles that hold this permission. */
  requiredRoles: string;
  /** Default action phrase describing what the permission unlocks. */
  defaultAction: string;
  /** Default static role-explanation note. */
  note: string;
}

export interface DisabledButtonGuidance {
  title: string;
  ariaDescribedBy: string;
  noteId: string;
  noteText: string;
}

const GUIDANCE_BY_PERMISSION: Record<GuidedPermission, RbacGuidance> = {
  'connections:manage': {
    permission: 'connections:manage',
    requiredRoles: 'Operator or Admin',
    defaultAction: 'manage sources, sinks, and discovery scans',
    note: 'Requires Operator or Admin role to manage sources, sinks, and discovery scans.',
  },
  'policies:author': {
    permission: 'policies:author',
    requiredRoles: 'Data Steward or Admin',
    defaultAction: 'create or edit policies',
    note: 'Requires Data Steward or Admin role to create or edit policies.',
  },
  'pipelines:manage': {
    permission: 'pipelines:manage',
    requiredRoles: 'Operator or Admin',
    defaultAction: 'create or manage pipelines',
    note: 'Requires Operator or Admin role to create or manage pipelines.',
  },
};

/**
 * Look up consistent RBAC guidance metadata for a missing permission.
 */
export function getRbacGuidance(permission: GuidedPermission): RbacGuidance {
  return GUIDANCE_BY_PERMISSION[permission];
}

/**
 * Format a consistent static `role="note"` explanation for a missing permission and optional
 * contextual action (e.g. `"Requires Operator or Admin role to run discovery scans."`).
 */
export function formatRbacRequirement(permission: GuidedPermission, action?: string): string {
  const guidance = GUIDANCE_BY_PERMISSION[permission];
  const resolvedAction = action?.trim() || guidance.defaultAction;
  return `Requires ${guidance.requiredRoles} role to ${resolvedAction}.`;
}

/**
 * Build consistent `title`, `aria-describedby`, and `role="note"` copy for a disabled action
 * button when the signed-in user lacks `permission`.
 */
export function getDisabledButtonGuidance(
  permission: GuidedPermission,
  noteId: string,
  action?: string,
): DisabledButtonGuidance {
  const noteText = formatRbacRequirement(permission, action);
  return {
    title: noteText,
    ariaDescribedBy: noteId,
    noteId,
    noteText,
  };
}
