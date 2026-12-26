export type ScreenId =
  | 'connections'
  | 'catalog'
  | 'classifications'
  | 'policies'
  | 'presets'
  | 'approvals'
  | 'pipelines'
  | 'keys'
  | 'users'
  | 'security'
  | 'account';

export interface ScreenMeta {
  id: ScreenId;
  label: string;
  description: string;
}

export interface NavScreenMeta extends ScreenMeta {
  id: Exclude<ScreenId, 'account'>;
  /** Shown under the icon in the navigation rail; must be contained in `label` (label-in-name). */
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
    label: 'Connections & Snapshots',
    shortLabel: 'Connections',
    description: 'Backup sources, target sinks, and discovered snapshots',
  },
  {
    id: 'catalog',
    label: 'Catalog Explorer',
    shortLabel: 'Catalog',
    description: 'Browse schemas, tables, and column classifications',
  },
  {
    id: 'classifications',
    label: 'Classification Queue',
    shortLabel: 'Classification',
    description: 'Detector evidence, review decisions, and audited unmask',
  },
  {
    id: 'policies',
    label: 'Policy Editor',
    shortLabel: 'Policy',
    description: 'Deny-by-default allow-list, entity bindings, and row rules',
  },
  {
    id: 'presets',
    label: 'Transform Presets',
    shortLabel: 'Presets',
    description: 'Reusable masking presets, policy usage audit, and draft-safe propagation',
  },
  {
    id: 'approvals',
    label: 'Approvals (Four-Eyes)',
    shortLabel: 'Approvals',
    description: 'Policy version diffs and enforced dual-control sign-off',
  },
  {
    id: 'pipelines',
    label: 'Pipelines & Runs',
    shortLabel: 'Pipelines',
    description: 'Dry-run plan, run progress, compliance reports, and lineage',
  },
  {
    id: 'keys',
    label: 'Keys & Secrets',
    shortLabel: 'Keys',
    description: 'Envelope-encrypted tokenization keys and connector credentials',
  },
  {
    id: 'users',
    label: 'Users & Access',
    shortLabel: 'Access',
    description: 'Users, custom roles, and granular permissions',
  },
  {
    id: 'security',
    label: 'Security & Audit',
    shortLabel: 'Security',
    description: 'Post-quantum cryptography posture, key rotation, and ML-DSA-65 audit verifier',
  },
] as const;

export function getScreenMeta(screen: ScreenId): ScreenMeta {
  if (screen === 'account') return ACCOUNT_SCREEN_META;
  return NAV_SCREEN_META.find((item) => item.id === screen) ?? NAV_SCREEN_META[0]!;
}
