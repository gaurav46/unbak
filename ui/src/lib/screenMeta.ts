export type ScreenId =
  | 'connections'
  | 'catalog'
  | 'classifications'
  | 'policies'
  | 'presets'
  | 'approvals'
  | 'pipelines'
  | 'usage'
  | 'keys'
  | 'users'
  | 'alerts'
  | 'security'
  | 'system'
  | 'account';

export type NavGroupId = 'workflow' | 'administration';

export interface NavGroupMeta {
  readonly id: NavGroupId;
  readonly label: string;
}

export const NAV_GROUPS: readonly NavGroupMeta[] = [
  { id: 'workflow', label: 'Workflow' },
  { id: 'administration', label: 'Administration' },
] as const;

export interface ScreenMeta {
  id: ScreenId;
  label: string;
  description: string;
}

export interface NavScreenMeta extends ScreenMeta {
  id: Exclude<ScreenId, 'account'>;
  group: NavGroupId;
  /** Shown in the navigation sidebar/drawer; must be contained in `label` (label-in-name). */
  shortLabel: string;
}

const ACCOUNT_SCREEN_META: ScreenMeta = {
  id: 'account',
  label: 'Account Settings',
  description: 'Personal profile and ML-DSA-65 API tokens for workers and REST API clients',
};

export const NAV_SCREEN_META: readonly NavScreenMeta[] = [
  {
    id: 'connections',
    group: 'workflow',
    label: 'Connections & Snapshots',
    shortLabel: 'Connections',
    description: 'Backup sources, target sinks, and discovered snapshots',
  },
  {
    id: 'catalog',
    group: 'workflow',
    label: 'Catalog Explorer',
    shortLabel: 'Catalog',
    description: 'Browse schemas, tables, and column classifications',
  },
  {
    id: 'classifications',
    group: 'workflow',
    label: 'Classification Queue',
    shortLabel: 'Classification',
    description: 'Detector evidence, review decisions, and audited unmask',
  },
  {
    id: 'policies',
    group: 'workflow',
    label: 'Policy Editor',
    shortLabel: 'Policy',
    description: 'Deny-by-default allow-list, entity bindings, and row rules',
  },
  {
    id: 'presets',
    group: 'workflow',
    label: 'Transform Presets',
    shortLabel: 'Presets',
    description: 'Reusable masking presets, policy usage audit, and draft-safe propagation',
  },
  {
    id: 'approvals',
    group: 'workflow',
    label: 'Approvals (Four-Eyes)',
    shortLabel: 'Approvals',
    description: 'Policy version diffs and enforced dual-control sign-off',
  },
  {
    id: 'pipelines',
    group: 'workflow',
    label: 'Pipelines & Runs',
    shortLabel: 'Pipelines',
    description: 'Dry-run plan, run progress, compliance reports, and lineage',
  },
  {
    id: 'usage',
    group: 'administration',
    label: 'Data Usage',
    shortLabel: 'Usage',
    description: 'Workspace row and byte volume across committed pipeline runs',
  },
  {
    id: 'keys',
    group: 'administration',
    label: 'Keys & Secrets',
    shortLabel: 'Keys',
    description:
      'Envelope-encrypted tokenization keys, connector credentials, and post-quantum keys',
  },
  {
    id: 'users',
    group: 'administration',
    label: 'Users & Access',
    shortLabel: 'Access',
    description: 'Users, groups, custom roles, OAuth2 applications, and SCIM provisioning',
  },
  {
    id: 'alerts',
    group: 'administration',
    label: 'Alerts & Webhooks',
    shortLabel: 'Alerts',
    description: 'Webhook endpoints, SMTP delivery, and governance event routing',
  },
  {
    id: 'security',
    group: 'administration',
    label: 'Audit Log',
    shortLabel: 'Audit',
    description: 'Hash-chained audit trail and ML-DSA-65 cryptographic verification',
  },
  {
    id: 'system',
    group: 'administration',
    label: 'System Status',
    shortLabel: 'System',
    description: 'Control plane health, worker fleet, and runtime environment settings',
  },
] as const;

export function getScreenMeta(screen: ScreenId): ScreenMeta {
  if (screen === 'account') return ACCOUNT_SCREEN_META;
  return NAV_SCREEN_META.find((item) => item.id === screen) ?? NAV_SCREEN_META[0]!;
}
