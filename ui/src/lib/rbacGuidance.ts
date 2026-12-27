import type { Permission } from '../api/types';

export type GuidedPermission = Extract<
  Permission,
  | 'connections:manage'
  | 'classifications:review'
  | 'policies:author'
  | 'policies:approve'
  | 'pipelines:manage'
  | 'users:manage'
>;

interface RbacGuidance {
  /** Human-readable built-in roles that hold this permission. */
  requiredRoles: string;
  /** Default action phrase describing what the permission unlocks. */
  defaultAction: string;
}

const GUIDANCE_BY_PERMISSION: Record<GuidedPermission, RbacGuidance> = {
  'connections:manage': {
    requiredRoles: 'Operator or Admin',
    defaultAction: 'manage sources, sinks, and discovery scans',
  },
  'classifications:review': {
    requiredRoles: 'Data Steward or Admin',
    defaultAction: 'review classification suggestions',
  },
  'policies:author': {
    requiredRoles: 'Data Steward or Admin',
    defaultAction: 'create or edit policies',
  },
  'policies:approve': {
    requiredRoles: 'Approver or Admin',
    defaultAction: 'approve policy versions',
  },
  'pipelines:manage': {
    requiredRoles: 'Operator or Admin',
    defaultAction: 'create or manage pipelines',
  },
  'users:manage': {
    requiredRoles: 'Admin',
    defaultAction: 'provision an Approver account',
  },
};

/**
 * Format a consistent static `role="note"` explanation for a missing permission and optional
 * contextual action (e.g. `"Requires Operator or Admin role to run discovery scans."`).
 */
export function formatRbacRequirement(permission: GuidedPermission, action?: string): string {
  const guidance = GUIDANCE_BY_PERMISSION[permission];
  const resolvedAction = action?.trim() || guidance.defaultAction;
  return `Requires ${guidance.requiredRoles} role to ${resolvedAction}.`;
}
