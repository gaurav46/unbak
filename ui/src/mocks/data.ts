/**
 * In-memory state for the MSW mock API. Shapes follow the server's OpenAPI schemas exactly
 * (`src/api/generated/schema.ts`). Every value here is synthetic: no real people, systems or
 * backups.
 */
import { parseTemplate } from '../lib/templateParser';
import { validateEmailDomain, validateRandomTimestampBounds } from '../lib/transformParams';
import type {
  ApprovalRecord,
  AuditEntry,
  AuthSource,
  CatalogColumn,
  CatalogTable,
  ClassificationLabel,
  ClassificationRulePackRecord,
  ClassificationSuggestion,
  ColumnAction,
  ComplianceReport,
  RunPrivacyReport,
  Connection,
  DiscoveryJob,
  GroupMembershipSource,
  InvitationDeliveryStatus,
  InvitationStatus,
  JsonColumnSchema,
  LineageEdge,
  NotificationChannel,
  NotificationDelivery,
  OidcAdminConfigResponse,
  Permission,
  PermissionInfo,
  PermissionOverride,
  Pipeline,
  PipelineTag,
  Policy,
  PolicyDefinition,
  PolicyEnvironment,
  PolicyVersion,
  PqcKeySummary,
  PqcPublicKeysResponse,
  ProvisioningSource,
  RoleRecord,
  Run,
  RunLogEntry,
  SchemaChange,
  ScimActivityEntry,
  ScimGroupSummary,
  ScimTokenSummary,
  SecretRef,
  SinkRecord,
  SourceSnapshot,
  TableWatermark,
  TransformParams,
  TransformPresetRecord,
  UserGroupSummary,
  UserInvitation,
  UserProfile,
  WorkspaceSignupSettings,
  WorkspaceSmtpSettings,
} from '../api/types';
import {
  getLowerEnvForbiddenActions,
  isLowerEnvActionForbiddenWithParams,
} from '../lib/lowerEnvGuardrails';
import { PQC_KEM_ALGORITHM, PQC_SIG_ALGORITHM, sha256Hex } from '../lib/pqcCommon';
import {
  generateMlDsa65Keypair,
  generateMlKem768Keypair,
  signAuditEntryHash,
} from '../lib/pqcMock';
import {
  inspectRegexPattern,
  isLowerEnvLeafActionBlocked,
  isRegexGroupActionBlockedInLowerEnv,
  MAX_FIND_REPLACE_LITERAL_BYTES,
  MAX_FIND_REPLACE_REGEX_BYTES,
  MAX_FIND_REPLACE_REPLACEMENT_BYTES,
  normalizeRowOverride,
  validateRustRegexPattern,
} from '../lib/transformParams';

/** Deterministic UUID-shaped ids so tests and screenshots are stable. */
function mockId(kind: number, n: number): string {
  return `00000000-0000-4000-8${kind.toString(16).padStart(3, '0')}-${n.toString(16).padStart(12, '0')}`;
}

let idCounter = 1000;
export function nextMockId(kind: number): string {
  idCounter += 1;
  return mockId(kind, idCounter);
}

const ID = {
  user: 1,
  connection: 2,
  sink: 3,
  snapshot: 4,
  table: 5,
  column: 6,
  suggestion: 7,
  policy: 8,
  policyVersion: 9,
  approval: 10,
  pipeline: 11,
  run: 12,
  partition: 13,
  report: 14,
  lineage: 15,
  audit: 16,
  classification: 17,
  role: 18,
  discoveryJob: 19,
  secret: 20,
  schemaChange: 21,
  apiToken: 22,
  rulePack: 23,
  notificationChannel: 24,
  notificationDelivery: 25,
  transformPreset: 26,
  session: 27,
  pipelineTag: 28,
  group: 29,
  workspace: 30,
} as const;

export const DEFAULT_WORKSPACE_ID = '00000000-0000-0000-0000-000000000001';

export interface MockWorkspace {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  status: 'active' | 'archived';
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  members: Record<string, string[]>;
  groups: Record<string, string[]>;
}

export { ID as MOCK_ID_KIND };

/** Synthetic mock-only password shared by every demo account. Never used by the real server. */
export const MOCK_PASSWORD = 'demo-password';

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

export const PERMISSION_CATALOG: readonly PermissionInfo[] = [
  {
    permission: 'catalog:read',
    category: 'Catalog & Sources',
    label: 'Read Catalog',
    description:
      'Browse connections, sinks, snapshots, catalog tables/columns, policies, pipelines, runs, and lineage.',
    high_risk: false,
  },
  {
    permission: 'connections:manage',
    category: 'Catalog & Sources',
    label: 'Manage Connections & Sinks',
    description: 'Register and configure source connections and target sinks.',
    high_risk: false,
  },
  {
    permission: 'docs:write',
    category: 'Catalog & Sources',
    label: 'Edit Documentation',
    description: 'Create and edit table, column, and glossary documentation.',
    high_risk: false,
  },
  {
    permission: 'classifications:review',
    category: 'Classification & Samples',
    label: 'Review Classifications',
    description: 'Accept, reject, or override automated PHI/PII classification suggestions.',
    high_risk: false,
  },
  {
    permission: 'classifications:rules_manage',
    category: 'Classification & Samples',
    label: 'Manage Custom Rule Packs',
    description: 'Create, edit, toggle, and delete custom classification rule packs.',
    high_risk: false,
  },
  {
    permission: 'samples:view_masked',
    category: 'Classification & Samples',
    label: 'View Masked Samples',
    description: 'Inspect masked value previews while reviewing column classifications.',
    high_risk: false,
  },
  {
    permission: 'samples:unmask',
    category: 'Classification & Samples',
    label: 'Unmask Sensitive Samples',
    description:
      'Unmask sensitive sample values with mandatory business justification and PQC-signed audit trail.',
    high_risk: true,
  },
  {
    permission: 'policies:author',
    category: 'Governance & Policies',
    label: 'Author Policies',
    description:
      'Create governance policies, author draft versions, and submit for four-eyes review.',
    high_risk: false,
  },
  {
    permission: 'policies:approve',
    category: 'Governance & Policies',
    label: 'Approve Policies',
    description:
      'Approve or reject policy versions (four-eyes separation unconditionally enforced).',
    high_risk: true,
  },
  {
    permission: 'pipelines:manage',
    category: 'Pipelines & Execution',
    label: 'Manage Pipelines',
    description: 'Create and configure pipelines linked to approved policy versions.',
    high_risk: false,
  },
  {
    permission: 'pipelines:dry_run',
    category: 'Pipelines & Execution',
    label: 'Dry-Run Pipelines',
    description: 'Compute deterministic read plans, partition counts, and cost estimates.',
    high_risk: false,
  },
  {
    permission: 'runs:execute',
    category: 'Pipelines & Execution',
    label: 'Execute Runs',
    description: 'Start, commit, and abort pipeline runs within a workspace.',
    high_risk: false,
  },
  {
    permission: 'runs:diagnostic_logs',
    category: 'Pipelines & Execution',
    label: 'Diagnostic Run Logs',
    description:
      'Enable, view, and download unredacted diagnostic run logs (24-hour TTL, audited).',
    high_risk: true,
  },
  {
    permission: 'worker:execute',
    category: 'Pipelines & Execution',
    label: 'Execute Platform Workers',
    description:
      'Lease, heartbeat, log, complete, and fail probe, discovery, and partition jobs across all workspaces (platform-scoped service accounts and platform administrators only).',
    high_risk: true,
  },
  {
    permission: 'keys:read',
    category: 'Keys & Audit',
    label: 'Inspect Key Metadata',
    description: 'Inspect envelope-encrypted secret references (never plaintext).',
    high_risk: false,
  },
  {
    permission: 'keys:manage',
    category: 'Keys & Audit',
    label: 'Manage & Rotate Keys',
    description:
      'Create or rotate envelope-encrypted secrets and NIST ML-KEM-768 / ML-DSA-65 keys.',
    high_risk: true,
  },
  {
    permission: 'audit:read',
    category: 'Keys & Audit',
    label: 'Read & Verify Audit Log',
    description:
      'Read the append-only audit log and verify SHA-256 hash chain + ML-DSA-65 signatures.',
    high_risk: false,
  },
  {
    permission: 'users:manage',
    category: 'Administration',
    label: 'Manage Users & Sessions',
    description:
      'Create, edit, activate/deactivate, and delete users, reset passwords, and revoke active sessions.',
    high_risk: true,
  },
  {
    permission: 'roles:manage',
    category: 'Administration',
    label: 'Manage Roles & Permissions',
    description:
      'Create, edit, and delete custom roles and customize granular permission matrices.',
    high_risk: true,
  },
  {
    permission: 'notifications:manage',
    category: 'Administration',
    label: 'Manage Alert Channels & Webhooks',
    description:
      'Configure outbound Slack and HTTPS webhook alert channels, send test notifications, and inspect delivery logs.',
    high_risk: false,
  },
  {
    permission: 'system:settings_manage',
    category: 'Administration',
    label: 'Manage System Settings',
    description:
      'Update and reset live-reloadable server runtime environment settings without restarting the control plane.',
    high_risk: true,
  },
];

const PERMISSION_ORDER = new Map<Permission, number>(
  PERMISSION_CATALOG.map((info, idx) => [info.permission, idx]),
);

function createInitialRoles(): RoleRecord[] {
  const created = '2026-11-01T09:00:00Z';
  return [
    {
      id: '00000000-0000-0000-0000-000000000105',
      name: 'admin',
      display_name: 'Administrator',
      description:
        'Manage users, custom roles, granular permissions, encryption and PQC keys, and governance operations.',
      built_in: true,
      permissions: [
        'catalog:read',
        'connections:manage',
        'docs:write',
        'classifications:review',
        'classifications:rules_manage',
        'samples:view_masked',
        'policies:author',
        'pipelines:manage',
        'pipelines:dry_run',
        'runs:execute',
        'keys:read',
        'keys:manage',
        'audit:read',
        'users:manage',
        'roles:manage',
        'notifications:manage',
        'system:settings_manage',
      ],
      user_count: 1,
      created_at: created,
      updated_at: created,
    },
    {
      id: '00000000-0000-0000-0000-000000000103',
      name: 'approver',
      display_name: 'Approver',
      description:
        'Approve or reject policy versions (four-eyes), review classifications, view unmasked samples (audited), and inspect keys and audit logs.',
      built_in: true,
      permissions: [
        'catalog:read',
        'classifications:review',
        'samples:view_masked',
        'samples:unmask',
        'policies:approve',
        'keys:read',
        'audit:read',
      ],
      user_count: 2,
      created_at: created,
      updated_at: created,
    },
    {
      id: '00000000-0000-0000-0000-000000000102',
      name: 'data_steward',
      display_name: 'Data Steward',
      description:
        'Classify columns, author docs, draft policies, inspect masked samples, and run dry-runs.',
      built_in: true,
      permissions: [
        'catalog:read',
        'docs:write',
        'classifications:review',
        'classifications:rules_manage',
        'samples:view_masked',
        'policies:author',
        'pipelines:dry_run',
      ],
      user_count: 1,
      created_at: created,
      updated_at: created,
    },
    {
      id: '00000000-0000-0000-0000-000000000104',
      name: 'operator',
      display_name: 'Operator',
      description:
        'Configure connections and sinks, manage and dry-run pipelines, and execute runs.',
      built_in: true,
      permissions: [
        'catalog:read',
        'connections:manage',
        'pipelines:manage',
        'pipelines:dry_run',
        'runs:execute',
        'runs:diagnostic_logs',
        'notifications:manage',
      ],
      user_count: 1,
      created_at: created,
      updated_at: created,
    },
    {
      id: '00000000-0000-0000-0000-000000000101',
      name: 'viewer',
      display_name: 'Viewer',
      description: 'Browse catalog, docs, policies, runs, and lineage. Cannot view sample values.',
      built_in: true,
      permissions: ['catalog:read'],
      user_count: 1,
      created_at: created,
      updated_at: created,
    },
  ];
}

export function resolveEffectivePermissions(
  roleNames: readonly string[],
  overrides: readonly PermissionOverride[],
  roles: readonly RoleRecord[],
): Permission[] {
  const allowed = new Set<Permission>();
  for (const name of roleNames) {
    const found = roles.find((r) => r.name === name);
    if (found) {
      for (const perm of found.permissions) allowed.add(perm);
    }
  }
  for (const ov of overrides) {
    if (ov.effect === 'grant') allowed.add(ov.permission);
  }
  for (const ov of overrides) {
    if (ov.effect === 'deny') allowed.delete(ov.permission);
  }
  return [...allowed].sort(
    (a, b) => (PERMISSION_ORDER.get(a) ?? 99) - (PERMISSION_ORDER.get(b) ?? 99),
  );
}

export function hasFullAdminPermissions(permissions: readonly Permission[]): boolean {
  return permissions.includes('users:manage') && permissions.includes('roles:manage');
}

export interface MockUser {
  id: string;
  username: string;
  display_name: string;
  email: string | null;
  roles: string[];
  is_platform_admin?: boolean;
  permission_overrides: PermissionOverride[];
  active: boolean;
  auth_source?: AuthSource;
  sso_issuer?: string | null;
  provisioning_source: ProvisioningSource;
  scim_external_id?: string | null;
  created_at: string;
  password: string;
}

function seedUser(
  n: number,
  username: string,
  displayName: string,
  roles: string[],
  provisioningSource: ProvisioningSource = 'local',
  scimExternalId: string | null = null,
): MockUser {
  return {
    id: mockId(ID.user, n),
    username,
    display_name: displayName,
    email: `${username}@unbak.example.com`,
    roles,
    permission_overrides: [],
    active: true,
    provisioning_source: provisioningSource,
    scim_external_id: scimExternalId,
    created_at: '2026-11-01T09:00:00Z',
    password: MOCK_PASSWORD,
  };
}

export const MOCK_USERS: readonly MockUser[] = [
  seedUser(1, 'pat.viewer', 'Pat Rivera', ['viewer']),
  seedUser(2, 'alex.steward', 'Alex Chen', ['data_steward']),
  seedUser(3, 'morgan.approver', 'Morgan Patel', ['approver']),
  seedUser(4, 'jordan.approver', 'Jordan Ellis', ['approver'], 'scim', 'idp-usr-004'),
  seedUser(5, 'riley.operator', 'Riley Brooks', ['operator']),
  seedUser(6, 'casey.admin', 'Casey Morales', ['admin']),
];

function mockUserByUsername(username: string): MockUser {
  const found = MOCK_USERS.find((u) => u.username === username);
  if (!found) throw new Error(`unknown mock user ${username}`);
  return found;
}

export interface MockGroupMember {
  user_id: string;
  source: GroupMembershipSource;
  added_at: string;
}

export interface MockGroup {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  external_claim: string | null;
  roles: string[];
  members: MockGroupMember[];
  created_at: string;
  updated_at: string;
}

function createInitialGroups(): MockGroup[] {
  const created = '2026-11-18T10:00:00Z';
  const pat = mockUserByUsername('pat.viewer');
  const alex = mockUserByUsername('alex.steward');
  const morgan = mockUserByUsername('morgan.approver');
  const jordan = mockUserByUsername('jordan.approver');
  const riley = mockUserByUsername('riley.operator');
  return [
    {
      id: mockId(ID.group, 1),
      slug: 'data_stewards_emea',
      display_name: 'Data Stewards EMEA',
      description:
        'Regional stewards managing catalog metadata, classifications, and policy drafts.',
      external_claim: 'okta-data-stewards-emea',
      roles: ['data_steward', 'viewer'],
      members: [{ user_id: alex.id, source: 'oidc', added_at: created }],
      created_at: created,
      updated_at: created,
    },
    {
      id: mockId(ID.group, 2),
      slug: 'platform_operators',
      display_name: 'Platform Operators',
      description: 'Operators executing de-identification pipelines and connector discovery.',
      external_claim: null,
      roles: ['operator'],
      members: [{ user_id: riley.id, source: 'local', added_at: created }],
      created_at: created,
      updated_at: created,
    },
    {
      id: mockId(ID.group, 3),
      slug: 'compliance_auditors',
      display_name: 'Compliance Auditors',
      description: 'Four-eyes approvers reviewing sensitive policy versions and unmask requests.',
      external_claim: 'idp-compliance-auditors',
      roles: ['approver'],
      members: [
        { user_id: morgan.id, source: 'oidc', added_at: created },
        { user_id: jordan.id, source: 'oidc', added_at: created },
      ],
      created_at: created,
      updated_at: created,
    },
    {
      id: mockId(ID.group, 4),
      slug: 'analytics_viewers',
      display_name: 'Analytics Viewers',
      description: 'Read-only access to catalog lineage and de-identified pipeline runs.',
      external_claim: null,
      roles: ['viewer'],
      members: [{ user_id: pat.id, source: 'local', added_at: created }],
      created_at: created,
      updated_at: created,
    },
  ];
}

const DEFAULT_ROLES = createInitialRoles();

export function toProfile(u: MockUser, state?: MockState): UserProfile {
  const roles = state ? state.roles : DEFAULT_ROLES;
  const groups = state ? state.groups : [];
  let activeSessions = 0;
  if (state) {
    for (const ownerId of state.tokens.values()) {
      if (ownerId === u.id) activeSessions += 1;
    }
  }
  const userGroups: UserGroupSummary[] = [];
  const combinedRoles = [...u.roles];
  for (const g of groups) {
    const member = g.members.find((m) => m.user_id === u.id);
    if (member) {
      userGroups.push({
        id: g.id,
        slug: g.slug,
        display_name: g.display_name,
        external_claim: g.external_claim,
        roles: [...g.roles],
        source: member.source,
      });
      combinedRoles.push(...g.roles);
    }
  }
  userGroups.sort((a, b) => a.slug.localeCompare(b.slug));
  const isPlatformAdmin = u.is_platform_admin ?? u.roles.includes('admin');
  const permissions = resolveEffectivePermissions(combinedRoles, u.permission_overrides, roles);
  const hasExplicitWorkerDeny = u.permission_overrides.some(
    (ov) => ov.permission === 'worker:execute' && ov.effect === 'deny',
  );
  if (isPlatformAdmin && !hasExplicitWorkerDeny && !permissions.includes('worker:execute')) {
    permissions.push('worker:execute');
    permissions.sort((a, b) => (PERMISSION_ORDER.get(a) ?? 99) - (PERMISSION_ORDER.get(b) ?? 99));
  }
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    email: u.email,
    roles: [...u.roles],
    is_platform_admin: isPlatformAdmin,
    groups: userGroups,
    permissions,
    permission_overrides: u.permission_overrides.map((ov) => ({ ...ov })),
    active: u.active,
    active_sessions: activeSessions,
    auth_source: u.auth_source ?? 'local',
    ...(u.sso_issuer ? { sso_issuer: u.sso_issuer } : {}),
    provisioning_source: u.provisioning_source,
    scim_external_id: u.scim_external_id ?? null,
    created_at: u.created_at,
  };
}

export interface MockPqcKeyRuntime {
  kemVersion: number;
  sigVersion: number;
  kemKeyId: string;
  kemSecretKey: Uint8Array;
  kemSummary: PqcKeySummary;
  auditKeyId: string;
  auditSecretKey: Uint8Array;
  auditSummary: PqcKeySummary;
  tokenKeyId: string;
  tokenSecretKey: Uint8Array;
  tokenSummary: PqcKeySummary;
  retiredSigningKeys: PqcKeySummary[];
  pendingChallenges: Map<string, { keyId: string; expiresAtMs: number }>;
  seenEnvelopes: Map<string, number>;
}

interface InitialPqcKeysCache {
  kem: Awaited<ReturnType<typeof generateMlKem768Keypair>>;
  audit: Awaited<ReturnType<typeof generateMlDsa65Keypair>>;
  token: Awaited<ReturnType<typeof generateMlDsa65Keypair>>;
}

let cachedInitialPqcPromise: Promise<InitialPqcKeysCache> | null = null;

function getInitialPqcKeys(): Promise<InitialPqcKeysCache> {
  if (!cachedInitialPqcPromise) {
    const kemSeed = new Uint8Array(64).fill(0x51);
    const auditSeed = new Uint8Array(32).fill(0x62);
    const tokenSeed = new Uint8Array(32).fill(0x73);
    cachedInitialPqcPromise = Promise.all([
      generateMlKem768Keypair(kemSeed),
      generateMlDsa65Keypair(auditSeed),
      generateMlDsa65Keypair(tokenSeed),
    ]).then(([kem, audit, token]) => ({ kem, audit, token }));
  }
  return cachedInitialPqcPromise;
}

export function ensureMockPqc(state: MockState): Promise<MockPqcKeyRuntime> {
  if (state.pqc) return Promise.resolve(state.pqc);
  if (state.pqcInit) return state.pqcInit;

  state.pqcInit = (async () => {
    const { kem, audit, token } = await getInitialPqcKeys();
    const created = '2026-11-01T09:00:00Z';
    const runtime: MockPqcKeyRuntime = {
      kemVersion: 1,
      sigVersion: 1,
      kemKeyId: 'pqc-kem-v1',
      kemSecretKey: kem.secretKey,
      kemSummary: {
        key_id: 'pqc-kem-v1',
        purpose: 'credential_kem',
        algorithm: PQC_KEM_ALGORITHM,
        standard: 'NIST FIPS 203',
        public_key_b64: kem.publicKeyB64,
        fingerprint_sha256: kem.fingerprintSha256,
        active: true,
        created_at: created,
        rotated_at: null,
      },
      auditKeyId: 'pqc-audit-v1',
      auditSecretKey: audit.secretKey,
      auditSummary: {
        key_id: 'pqc-audit-v1',
        purpose: 'audit_signing',
        algorithm: PQC_SIG_ALGORITHM,
        standard: 'NIST FIPS 204',
        public_key_b64: audit.publicKeyB64,
        fingerprint_sha256: audit.fingerprintSha256,
        active: true,
        created_at: created,
        rotated_at: null,
      },
      tokenKeyId: 'pqc-token-v1',
      tokenSecretKey: token.secretKey,
      tokenSummary: {
        key_id: 'pqc-token-v1',
        purpose: 'token_signing',
        algorithm: PQC_SIG_ALGORITHM,
        standard: 'NIST FIPS 204',
        public_key_b64: token.publicKeyB64,
        fingerprint_sha256: token.fingerprintSha256,
        active: true,
        created_at: created,
        rotated_at: null,
      },
      retiredSigningKeys: [],
      pendingChallenges: new Map(),
      seenEnvelopes: new Map(),
    };

    if (state.auditEntries.length === 0) {
      await appendMockAuditEntryWithPqc(state, runtime, {
        actor_id: mockUserByUsername('casey.admin').id,
        actor_role: 'admin',
        action: 'system.pqc.bootstrap',
        resource_kind: 'pqc_key',
        resource_id: runtime.auditKeyId,
        metadata: {
          credential_kem: runtime.kemKeyId,
          audit_signing: runtime.auditKeyId,
          token_signing: runtime.tokenKeyId,
        },
      });
      await appendMockAuditEntryWithPqc(state, runtime, {
        actor_id: mockUserByUsername('morgan.approver').id,
        actor_role: 'approver',
        action: 'policy.version.approve',
        resource_kind: 'policy_version',
        resource_id: mockId(ID.policyVersion, 2),
        metadata: {
          policy_name: 'Lower-Env Clinical De-ID',
          version: 2,
        },
      });
    }

    state.pqc = runtime;
    return runtime;
  })();

  return state.pqcInit;
}

export function pqcPublicKeysDto(pqc: MockPqcKeyRuntime): PqcPublicKeysResponse {
  return {
    credential_kem: { ...pqc.kemSummary },
    audit_signing: { ...pqc.auditSummary },
    token_signing: { ...pqc.tokenSummary },
    retired_signing_keys: pqc.retiredSigningKeys.map((k) => ({ ...k })),
  };
}

async function appendMockAuditEntryWithPqc(
  state: MockState,
  pqc: MockPqcKeyRuntime,
  event: {
    actor_id: string | null;
    actor_role: string;
    action: string;
    status?: 'succeeded' | 'failed';
    error_message?: string | null;
    resource_kind: string;
    resource_id: string;
    metadata: Record<string, unknown>;
  },
): Promise<AuditEntry> {
  const seq = state.auditEntries.length + 1;
  const id = nextAuditId(state);
  const occurred_at = new Date().toISOString();
  const prev_hash = state.auditEntries.at(-1)?.entry_hash ?? GENESIS_AUDIT_HASH;
  const status = event.status ?? 'succeeded';
  const error_message = event.error_message?.trim() || undefined;
  const canonicalPayload = JSON.stringify({
    seq,
    id,
    occurred_at,
    actor_id: event.actor_id,
    actor_role: event.actor_role,
    action: event.action,
    status,
    error_message: error_message ?? null,
    resource_kind: event.resource_kind,
    resource_id: event.resource_id,
    metadata: event.metadata,
    prev_hash,
  });
  const entry_hash = await sha256Hex(new TextEncoder().encode(canonicalPayload));
  const pqc_signature_b64 = signAuditEntryHash(pqc.auditSecretKey, entry_hash);
  const entry: AuditEntry = {
    seq,
    id,
    occurred_at,
    actor_id: event.actor_id,
    actor_role: event.actor_role,
    action: event.action,
    status,
    ...(error_message ? { error_message } : {}),
    resource_kind: event.resource_kind,
    resource_id: event.resource_id,
    metadata: event.metadata,
    prev_hash,
    entry_hash,
    pqc_key_id: pqc.auditKeyId,
    pqc_algorithm: PQC_SIG_ALGORITHM,
    pqc_signature_b64,
  };
  state.auditEntries.push(entry);
  return entry;
}

export async function appendMockAuditEntry(
  state: MockState,
  event: {
    actor_id: string | null;
    actor_role: string;
    action: string;
    status?: 'succeeded' | 'failed';
    error_message?: string | null;
    resource_kind: string;
    resource_id: string;
    metadata: Record<string, unknown>;
  },
): Promise<AuditEntry> {
  const pqc = await ensureMockPqc(state);
  return appendMockAuditEntryWithPqc(state, pqc, event);
}

const STEWARD = mockUserByUsername('alex.steward').id;
const MORGAN = mockUserByUsername('morgan.approver').id;
const JORDAN = mockUserByUsername('jordan.approver').id;
const OPERATOR = mockUserByUsername('riley.operator').id;

// ---------------------------------------------------------------------------------------------
// Connections, sinks, snapshots
// ---------------------------------------------------------------------------------------------

export const CONN_CLINICAL = mockId(ID.connection, 1);
export const CONN_CLAIMS = mockId(ID.connection, 2);
export const SINK_CLICKHOUSE = mockId(ID.sink, 1);
export const SINK_ICEBERG = mockId(ID.sink, 2);
export const SNAP_CLINICAL_FULL = mockId(ID.snapshot, 1);
export const SNAP_CLINICAL_DIFF = mockId(ID.snapshot, 2);
const SNAP_CLAIMS = mockId(ID.snapshot, 3);
const SECRET_PATIENT_TOKEN = mockId(ID.secret, 1);
const SECRET_MEMBER_TOKEN = mockId(ID.secret, 2);
const SECRET_S3_CLINICAL = mockId(ID.secret, 3);
export const SECRET_PG_CLAIMS = mockId(ID.secret, 4);
export const SECRET_CLICKHOUSE_INGEST = mockId(ID.secret, 5);
export const SECRET_PAGERDUTY_WEBHOOK = mockId(ID.secret, 6);

function initialSecrets(): SecretRef[] {
  const adminId = mockUserByUsername('casey.admin').id;
  return [
    {
      id: SECRET_PATIENT_TOKEN,
      name: 'patient-token-key',
      purpose: 'tokenization',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: adminId,
      created_at: '2026-11-01T09:15:00Z',
      rotated_at: null,
      used_by: [],
    },
    {
      id: SECRET_MEMBER_TOKEN,
      name: 'member-token-key',
      purpose: 'tokenization',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 2,
      created_by: adminId,
      created_at: '2026-11-01T09:20:00Z',
      rotated_at: '2026-11-28T14:00:00Z',
      used_by: [],
    },
    {
      id: SECRET_S3_CLINICAL,
      name: 's3-clinical-backups-cred',
      purpose: 'connection_credential',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: adminId,
      created_at: '2026-11-02T09:45:00Z',
      rotated_at: null,
      used_by: [],
    },
    {
      id: SECRET_PG_CLAIMS,
      name: 'pg-claims-readonly-cred',
      purpose: 'connection_credential',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: adminId,
      created_at: '2026-11-02T09:50:00Z',
      rotated_at: null,
      used_by: [],
    },
    {
      id: SECRET_CLICKHOUSE_INGEST,
      name: 'clickhouse-ingest-key',
      purpose: 'connection_credential',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: adminId,
      created_at: '2026-11-03T09:00:00Z',
      rotated_at: null,
      used_by: [],
    },
    {
      id: SECRET_PAGERDUTY_WEBHOOK,
      name: 'pagerduty-hmac-secret',
      purpose: 'webhook_signing',
      storage_backend: 'internal_envelope',
      external_ref: null,
      kek_id: 'kek-primary-2026',
      algorithm: 'AES-256-GCM',
      version: 1,
      created_by: adminId,
      created_at: '2026-11-04T10:15:00Z',
      rotated_at: null,
      used_by: [],
    },
  ];
}

function initialConnections(): Connection[] {
  return [
    {
      id: CONN_CLINICAL,
      name: 'clinical-backups-s3',
      kind: 'mssql-bak',
      config: { uri: 's3://synthetic-backups/mssql/clinical/' },
      secret_id: SECRET_S3_CLINICAL,
      created_by: OPERATOR,
      created_at: '2026-11-02T10:00:00Z',
    },
    {
      id: CONN_CLAIMS,
      name: 'claims-postgres',
      kind: 'postgres',
      config: { host: 'pg.synthetic.example', database: 'claims' },
      secret_id: null,
      created_by: OPERATOR,
      created_at: '2026-11-03T10:00:00Z',
    },
  ];
}

function initialSinks(): SinkRecord[] {
  return [
    {
      id: SINK_CLICKHOUSE,
      name: 'clickhouse-lower-env',
      kind: 'clickhouse',
      config: {
        endpoint: 'http://clickhouse.synthetic.example:8123',
        database: 'clinical_sandbox',
      },
      object_store_url: null,
      secret_id: null,
      created_by: OPERATOR,
      created_at: '2026-11-02T11:00:00Z',
    },
    {
      id: SINK_ICEBERG,
      name: 'iceberg-lake',
      kind: 'iceberg',
      config: { namespace: 'claims_lake' },
      object_store_url: 's3://synthetic-warehouse/iceberg/',
      secret_id: null,
      created_by: OPERATOR,
      created_at: '2026-11-03T11:00:00Z',
    },
  ];
}

function initialSnapshots(): SourceSnapshot[] {
  return [
    {
      id: SNAP_CLINICAL_FULL,
      connection_id: CONN_CLINICAL,
      snapshot_key: 'ClinicalDW_full_20261201.bak',
      database_name: 'ClinicalDW',
      backup_lsn: '42000000012400001',
      content_hash: 'a3f1c9e07b2d4f68a1e5c3b7d9f20e4c6b8a1d3f5e7c9b0a2d4f6e8c0b1a3d5f',
      discovered_at: '2026-12-01T03:10:00Z',
    },
    {
      id: SNAP_CLINICAL_DIFF,
      connection_id: CONN_CLINICAL,
      snapshot_key: 'ClinicalDW_diff_20261204.bak',
      database_name: 'ClinicalDW',
      backup_lsn: '42000000019800001',
      content_hash: 'b7e2d4f6a8c0e1b3d5f7a9c1e3b5d7f9a0c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9',
      discovered_at: '2026-12-04T03:10:00Z',
    },
    {
      id: SNAP_CLAIMS,
      connection_id: CONN_CLAIMS,
      snapshot_key: 'claims@2026-12-05T02:00:00Z',
      database_name: 'claims',
      backup_lsn: null,
      content_hash: null,
      discovered_at: '2026-12-05T02:05:00Z',
    },
  ];
}

// ---------------------------------------------------------------------------------------------
// Catalog and classification suggestions
// ---------------------------------------------------------------------------------------------

interface ColumnSeed {
  name: string;
  logical: string;
  native: string;
  nullable?: boolean;
  pk?: boolean;
  label?: ClassificationLabel;
  description?: string;
  unsupported?: string;
}

interface TableSeed {
  schema: string;
  table: string;
  description: string;
  rows: number;
  bytes: number;
  columns: ColumnSeed[];
}

export const WIDE_TABLE_COLUMN_COUNT = 1040;

function wideRegistryColumns(): ColumnSeed[] {
  const cols: ColumnSeed[] = [
    { name: 'registry_id', logical: 'int64', native: 'bigint', pk: true, label: 'public' },
  ];
  for (let i = 1; i < WIDE_TABLE_COLUMN_COUNT; i += 1) {
    const n = String(i).padStart(4, '0');
    if (i % 250 === 0) {
      cols.push({
        name: `legacy_variant_${n}`,
        logical: 'unsupported',
        native: 'sql_variant',
        unsupported: 'sql_variant is not decoded yet',
      });
    } else {
      cols.push({
        name: `measure_${n}`,
        logical: i % 3 === 0 ? 'decimal(18,4)' : 'int32',
        native: i % 3 === 0 ? 'decimal(18,4)' : 'int',
        nullable: true,
      });
    }
  }
  return cols;
}

const CLINICAL_TABLES: TableSeed[] = [
  {
    schema: 'dbo',
    table: 'Patients',
    description: 'Synthetic patient demographics',
    rows: 125_000,
    bytes: 48_000_000,
    columns: [
      { name: 'patient_id', logical: 'int64', native: 'bigint', pk: true, label: 'public' },
      { name: 'mrn', logical: 'utf8', native: 'varchar(20)', label: 'phi.direct' },
      { name: 'ssn', logical: 'utf8', native: 'char(11)', nullable: true },
      { name: 'first_name', logical: 'utf8', native: 'nvarchar(100)' },
      { name: 'last_name', logical: 'utf8', native: 'nvarchar(100)', label: 'phi.direct' },
      { name: 'date_of_birth', logical: 'date32', native: 'date', label: 'phi.quasi' },
      { name: 'zip_code', logical: 'utf8', native: 'char(5)', nullable: true },
      { name: 'intake_notes', logical: 'utf8', native: 'nvarchar(max)', nullable: true },
      {
        name: 'org_node',
        logical: 'unsupported',
        native: 'hierarchyid',
        nullable: true,
        unsupported: 'hierarchyid is not decoded yet',
      },
    ],
  },
  {
    schema: 'dbo',
    table: 'Encounters',
    description: 'Synthetic encounters, one row per visit',
    rows: 910_000,
    bytes: 260_000_000,
    columns: [
      { name: 'encounter_id', logical: 'int64', native: 'bigint', pk: true, label: 'public' },
      { name: 'patient_id', logical: 'int64', native: 'bigint', label: 'phi.direct' },
      { name: 'admit_date', logical: 'timestamp[us]', native: 'datetime2', label: 'phi.quasi' },
      { name: 'diagnosis_code', logical: 'utf8', native: 'varchar(10)', label: 'phi.quasi' },
      { name: 'facility_code', logical: 'utf8', native: 'varchar(10)', label: 'confidential' },
    ],
  },
  {
    schema: 'dbo',
    table: 'FeatureKeys',
    description: 'Synthetic application secrets table',
    rows: 40,
    bytes: 16_384,
    columns: [
      { name: 'key_id', logical: 'int32', native: 'int', pk: true, label: 'public' },
      { name: 'secret_value', logical: 'utf8', native: 'varchar(256)' },
    ],
  },
  {
    schema: 'registry',
    table: 'WideClinicalRegistry',
    description: 'Synthetic wide registry used to exercise the virtualized grid',
    rows: 52_000,
    bytes: 1_900_000_000,
    columns: wideRegistryColumns(),
  },
];

const CLAIMS_TABLES: TableSeed[] = [
  {
    schema: 'public',
    table: 'claims',
    description: 'Synthetic claims header rows',
    rows: 300_000,
    bytes: 90_000_000,
    columns: [
      { name: 'claim_id', logical: 'int64', native: 'bigint', pk: true, label: 'public' },
      { name: 'member_id', logical: 'utf8', native: 'text', label: 'phi.direct' },
      { name: 'service_date', logical: 'date32', native: 'date', label: 'phi.quasi' },
      {
        name: 'billed_amount',
        logical: 'decimal(12,2)',
        native: 'numeric(12,2)',
        label: 'confidential',
      },
    ],
  },
];

interface MockCatalog {
  snapshotId: string;
  tables: CatalogTable[];
  json_schemas?: JsonColumnSchema[];
}

function mockClinicalJsonSchemas(): JsonColumnSchema[] {
  return [
    {
      table_ref: 'dbo.Patients',
      column_name: 'intake_notes',
      sampled_rows: 100,
      parse_error_rows: 2,
      truncated: false,
      nodes: [
        {
          path: '$',
          parent_path: null,
          key: '$',
          depth: 0,
          value_types: ['object'],
          present_count: 98,
          frequency: 1,
          is_leaf: false,
          masked_samples: [],
          sensitivity_hint: null,
        },
        {
          path: '$.patient',
          parent_path: '$',
          key: 'patient',
          depth: 1,
          value_types: ['object'],
          present_count: 98,
          frequency: 1,
          is_leaf: false,
          masked_samples: [],
          sensitivity_hint: null,
        },
        {
          path: '$.patient.ssn',
          parent_path: '$.patient',
          key: 'ssn',
          depth: 2,
          value_types: ['string'],
          present_count: 92,
          frequency: 0.94,
          is_leaf: true,
          masked_samples: ['***-**-****'],
          sensitivity_hint: 'phi.direct',
        },
        {
          path: '$.patient.full_name',
          parent_path: '$.patient',
          key: 'full_name',
          depth: 2,
          value_types: ['string'],
          present_count: 98,
          frequency: 1,
          is_leaf: true,
          masked_samples: ['A*** S***'],
          sensitivity_hint: 'phi.direct',
        },
        {
          path: '$.patient.email',
          parent_path: '$.patient',
          key: 'email',
          depth: 2,
          value_types: ['string'],
          present_count: 85,
          frequency: 0.87,
          is_leaf: true,
          masked_samples: ['a***@e***.org'],
          sensitivity_hint: 'phi.direct',
        },
        {
          path: '$.patient.dob',
          parent_path: '$.patient',
          key: 'dob',
          depth: 2,
          value_types: ['string'],
          present_count: 96,
          frequency: 0.98,
          is_leaf: true,
          masked_samples: ['19**-**-**'],
          sensitivity_hint: 'phi.quasi',
        },
        {
          path: '$.patient.contacts',
          parent_path: '$.patient',
          key: 'contacts',
          depth: 2,
          value_types: ['array'],
          present_count: 71,
          frequency: 0.72,
          is_leaf: false,
          masked_samples: [],
          sensitivity_hint: null,
        },
        {
          path: '$.patient.contacts[*].phone',
          parent_path: '$.patient.contacts',
          key: 'phone',
          depth: 4,
          value_types: ['string'],
          present_count: 71,
          frequency: 0.72,
          is_leaf: true,
          masked_samples: ['(***) ***-****'],
          sensitivity_hint: 'phi.direct',
        },
        {
          path: '$.patient.contacts[*].relation',
          parent_path: '$.patient.contacts',
          key: 'relation',
          depth: 4,
          value_types: ['string'],
          present_count: 71,
          frequency: 0.72,
          is_leaf: true,
          masked_samples: ['S*****'],
          sensitivity_hint: null,
        },
        {
          path: '$.visit',
          parent_path: '$',
          key: 'visit',
          depth: 1,
          value_types: ['object'],
          present_count: 94,
          frequency: 0.96,
          is_leaf: false,
          masked_samples: [],
          sensitivity_hint: null,
        },
        {
          path: '$.visit.triage_level',
          parent_path: '$.visit',
          key: 'triage_level',
          depth: 2,
          value_types: ['number'],
          present_count: 94,
          frequency: 0.96,
          is_leaf: true,
          masked_samples: ['*'],
          sensitivity_hint: null,
        },
        {
          path: '$.visit.consent_signed',
          parent_path: '$.visit',
          key: 'consent_signed',
          depth: 2,
          value_types: ['boolean'],
          present_count: 94,
          frequency: 0.96,
          is_leaf: true,
          masked_samples: ['****'],
          sensitivity_hint: null,
        },
        {
          path: '$.visit.department',
          parent_path: '$.visit',
          key: 'department',
          depth: 2,
          value_types: ['string'],
          present_count: 94,
          frequency: 0.96,
          is_leaf: true,
          masked_samples: ['C*********'],
          sensitivity_hint: null,
        },
      ],
      sample_documents: [
        {
          patient: {
            ssn: '***-**-****',
            full_name: 'A*** S***',
            email: 'a***@e***.org',
            dob: '19**-**-**',
            contacts: [
              { phone: '(***) ***-****', relation: 'S*****' },
              { phone: '(***) ***-****', relation: 'P*****' },
            ],
          },
          visit: {
            triage_level: '*',
            consent_signed: '****',
            department: 'C*********',
          },
        },
        {
          patient: {
            ssn: '***-**-****',
            full_name: 'M*** R***',
            email: 'm***@e***.org',
            dob: '19**-**-**',
            contacts: [{ phone: '(***) ***-****', relation: 'S*****' }],
          },
          visit: {
            triage_level: '*',
            consent_signed: '****',
            department: 'O*********',
          },
        },
        {
          patient: {
            full_name: 'J*** D***',
            dob: '19**-**-**',
          },
          visit: {
            triage_level: '*',
            consent_signed: '****',
            department: 'E********',
          },
        },
      ],
    },
  ];
}

function buildCatalog(snapshotIndex: number, snapshotId: string, seeds: TableSeed[]): MockCatalog {
  let colCounter = snapshotIndex * 100_000;
  const tables = seeds.map((seed, tIdx) => {
    const columns: CatalogColumn[] = seed.columns.map((c, cIdx) => {
      colCounter += 1;
      return {
        id: mockId(ID.column, colCounter),
        name: c.name,
        ordinal: cIdx + 1,
        logical_type: c.logical,
        native_type: c.native,
        nullable: c.nullable ?? false,
        is_primary_key: c.pk ?? false,
        classification_label: c.label ?? null,
        description: c.description ?? null,
        unsupported_reason: c.unsupported ?? null,
      };
    });
    return {
      id: mockId(ID.table, snapshotIndex * 100 + tIdx + 1),
      schema_name: seed.schema,
      table_name: seed.table,
      description: seed.description,
      estimated_rows: seed.rows,
      estimated_bytes: seed.bytes,
      primary_key: seed.columns.filter((c) => c.pk).map((c) => c.name),
      foreign_keys:
        seed.table === 'Encounters'
          ? [
              {
                constraint_name: 'FK_Encounters_Patients',
                columns: ['patient_id'],
                referenced_schema: 'dbo',
                referenced_table: 'Patients',
                referenced_columns: ['patient_id'],
              },
            ]
          : [],
      columns,
    };
  });
  return {
    snapshotId,
    tables,
    json_schemas: seeds === CLINICAL_TABLES ? mockClinicalJsonSchemas() : [],
  };
}

interface SuggestionSeed {
  table: string;
  column: string;
  label: ClassificationLabel;
  detector: string;
  score: number;
  matchRate: number | null;
  masked: string[];
  unmasked: string[];
}

const CLINICAL_SUGGESTIONS: SuggestionSeed[] = [
  {
    table: 'dbo.Patients',
    column: 'ssn',
    label: 'phi.direct',
    detector: 'ssn_pattern',
    score: 0.97,
    matchRate: 0.991,
    masked: ['***-**-4821', '***-**-0937', '***-**-5512'],
    unmasked: ['900-12-4821', '900-48-0937', '900-77-5512'],
  },
  {
    table: 'dbo.Patients',
    column: 'first_name',
    label: 'phi.direct',
    detector: 'given_name_dictionary',
    score: 0.91,
    matchRate: 0.88,
    masked: ['A****', 'J*****', 'R***'],
    unmasked: ['Avery', 'Jordan', 'Riley'],
  },
  {
    table: 'dbo.Patients',
    column: 'zip_code',
    label: 'phi.quasi',
    detector: 'us_zip5',
    score: 0.84,
    matchRate: 0.96,
    masked: ['021**', '100**', '945**'],
    unmasked: ['02199', '10001', '94501'],
  },
  {
    table: 'dbo.Patients',
    column: 'intake_notes',
    label: 'free_text_possible_phi',
    detector: 'free_text_entropy',
    score: 0.72,
    matchRate: null,
    masked: ['[free text, 212 chars]', '[free text, 96 chars]'],
    unmasked: ['Synthetic note: follow-up in two weeks.', 'Synthetic note: no allergies.'],
  },
  {
    table: 'dbo.FeatureKeys',
    column: 'secret_value',
    label: 'secret',
    detector: 'high_entropy_token',
    score: 0.95,
    matchRate: 1,
    masked: ['sk_****************', 'sk_****************'],
    unmasked: ['sk_synthetic_0000000001', 'sk_synthetic_0000000002'],
  },
];

interface MockPersonalApiToken {
  id: string;
  user_id: string;
  name: string;
  raw_token: string;
  pqc_key_id: string | null;
  scopes: Permission[] | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  revoked_at: string | null;
}

export interface MockInteractiveSession {
  id: string;
  user_id: string;
  raw_token: string;
  device: string;
  client_ip: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

export interface MockUserInvitation {
  id: string;
  email: string;
  display_name: string;
  username: string;
  roles: string[];
  permission_overrides: PermissionOverride[];
  status: InvitationStatus;
  delivery_status: InvitationDeliveryStatus;
  delivery_error: string | null;
  invited_by: string;
  invited_by_username: string;
  created_at: string;
  expires_at: string;
  redeemed_at: string | null;
  revoked_at: string | null;
  last_sent_at: string | null;
  /** Stored only in mock memory to resolve public `/invitations/{token}` requests. */
  raw_token: string;
}

export interface MockPasswordReset {
  id: string;
  user_id: string;
  username: string;
  display_name: string;
  expires_at: string;
  used_at: string | null;
  raw_token: string;
}

export function toPublicInvitation(inv: MockUserInvitation): UserInvitation {
  const effectiveStatus: InvitationStatus =
    inv.status === 'pending' && Date.parse(inv.expires_at) <= Date.now() ? 'expired' : inv.status;
  return {
    id: inv.id,
    email: inv.email,
    display_name: inv.display_name,
    username: inv.username,
    roles: [...inv.roles],
    permission_overrides: inv.permission_overrides.map((ov) => ({ ...ov })),
    status: effectiveStatus,
    delivery_status: inv.delivery_status,
    delivery_error: inv.delivery_error,
    invited_by_user_id: inv.invited_by,
    invited_by_username: inv.invited_by_username,
    created_at: inv.created_at,
    expires_at: inv.expires_at,
    redeemed_at: inv.redeemed_at,
    revoked_at: inv.revoked_at,
    last_sent_at: inv.last_sent_at,
  };
}

export interface MockOAuthApplication {
  id: string;
  name: string;
  description: string;
  client_id: string;
  client_secret: string;
  previous_client_secret: string | null;
  previous_secret_expires_at: string | null;
  scopes: Permission[];
  token_ttl_minutes: number;
  created_by: string;
  created_by_username: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface MockState {
  users: MockUser[];
  invitations: MockUserInvitation[];
  passwordResets: MockPasswordReset[];
  roles: RoleRecord[];
  groups: MockGroup[];
  workspaces: MockWorkspace[];
  tokens: Map<string, string>;
  sessions: Map<string, MockInteractiveSession>;
  personalTokens: MockPersonalApiToken[];
  oauthApplications: MockOAuthApplication[];
  scimTokens: ScimTokenSummary[];
  scimGroups: ScimGroupSummary[];
  scimActivity: ScimActivityEntry[];
  pqc: MockPqcKeyRuntime | null;
  pqcInit: Promise<MockPqcKeyRuntime> | null;
  auditEntries: AuditEntry[];
  secrets: SecretRef[];
  connections: Connection[];
  sinks: SinkRecord[];
  snapshots: SourceSnapshot[];
  discoveryJobs: DiscoveryJob[];
  catalogs: Map<string, MockCatalog>;
  schemaChanges: SchemaChange[];
  suggestions: ClassificationSuggestion[];
  rulePacks: ClassificationRulePackRecord[];
  transformPresets: TransformPresetRecord[];
  previousTransformPresetConfigs: Map<
    string,
    Array<{
      action: ColumnAction;
      key_name: string | null;
      transform_params: TransformParams | null;
    }>
  >;
  /** Server-side only; returned solely through the audited unmask endpoint. */
  unmaskedSamples: Map<string, string[]>;
  policies: Policy[];
  policyVersions: PolicyVersion[];
  approvals: ApprovalRecord[];
  pipelineTags: PipelineTag[];
  pipelines: Pipeline[];
  tableWatermarks: TableWatermark[];
  runs: Run[];
  runLogs: Map<
    string,
    {
      entries: RunLogEntry[];
      truncated: boolean;
      droppedCount: number;
    }
  >;
  diagnosticRunLogs: Map<
    string,
    {
      entries: RunLogEntry[];
      truncated: boolean;
      droppedCount: number;
    }
  >;
  reports: ComplianceReport[];
  privacyReports: RunPrivacyReport[];
  lineage: LineageEdge[];
  notificationChannels: NotificationChannel[];
  notificationDeliveries: NotificationDelivery[];
  smtpSettings: WorkspaceSmtpSettings;
  oidcConfig: OidcAdminConfigResponse;
  oidcExchangeCodes: Map<string, string>;
  signupSettings: WorkspaceSignupSettings;
  auditCount: number;
}

export function recommendedV1Action(label: ClassificationLabel): string {
  switch (label) {
    case 'secret':
    case 'free_text_possible_phi':
      return 'drop';
    case 'phi.direct':
    case 'pii':
      return 'tokenize_or_fake';
    case 'phi.quasi':
      return 'generalize_or_date_shift';
    case 'confidential':
      return 'review';
    case 'public':
      return 'keep';
  }
}

function buildSuggestions(
  snapshotId: string,
  catalog: MockCatalog,
  seeds: SuggestionSeed[],
  startIndex: number,
  unmaskedSamples: Map<string, string[]>,
): ClassificationSuggestion[] {
  return seeds.map((seed, idx) => {
    const table = catalog.tables.find((t) => `${t.schema_name}.${t.table_name}` === seed.table);
    const column = table?.columns.find((c) => c.name === seed.column);
    if (!column) throw new Error(`mock suggestion refers to unknown column ${seed.column}`);
    const id = mockId(ID.suggestion, startIndex + idx);
    unmaskedSamples.set(id, seed.unmasked);
    return {
      id,
      snapshot_id: snapshotId,
      column_id: column.id,
      table_ref: seed.table,
      column_name: seed.column,
      suggested_label: seed.label,
      recommended_action: recommendedV1Action(seed.label),
      detector: seed.detector,
      score: seed.score,
      match_rate: seed.matchRate,
      evidence_hash: `sha256:${(startIndex + idx).toString(16).padStart(8, '0')}`,
      masked_samples: seed.masked,
      status: 'pending',
      approved_classification: null,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------------------------

export const POLICY_CLINICAL = mockId(ID.policy, 1);
const POLICY_CLAIMS = mockId(ID.policy, 2);
export const POLICY_PROD = mockId(ID.policy, 3);

const PRESET_CLINICAL_TOKEN = '00000000-0000-0000-0000-000000000391';
const PRESET_MEMBER_EMAIL = '00000000-0000-0000-0000-000000000392';

const CLINICAL_V2: PolicyDefinition = {
  tables: [
    {
      schema_name: 'dbo',
      table_name: 'Patients',
      entity_type: 'patient',
      entity_key_column: 'patient_id',
      columns: [
        {
          column: 'patient_id',
          action: 'tokenize',
          classification: 'public',
          key_name: 'patient-token-key',
          transform_params: { format_preserving: false },
          preset_id: PRESET_CLINICAL_TOKEN,
        },
        {
          column: 'mrn',
          action: 'tokenize',
          classification: 'phi.direct',
          entity_type: 'patient',
          key_name: 'patient-token-key',
          transform_params: { format_preserving: false },
          preset_id: PRESET_CLINICAL_TOKEN,
        },
        { column: 'ssn', action: 'redact', classification: 'phi.direct' },
        {
          column: 'date_of_birth',
          action: 'date_shift',
          classification: 'phi.quasi',
          entity_type: 'patient',
          transform_params: { max_days: 90, generalize_over_89: true },
          preset_id: '00000000-0000-0000-0000-000000000301',
        },
        { column: 'zip_code', action: 'generalize', classification: 'phi.quasi' },
      ],
      rows: [],
    },
    {
      schema_name: 'dbo',
      table_name: 'Encounters',
      entity_type: 'patient',
      entity_key_column: 'patient_id',
      columns: [
        { column: 'encounter_id', action: 'keep', classification: 'public' },
        {
          column: 'patient_id',
          action: 'tokenize',
          classification: 'phi.direct',
          key_name: 'patient-token-key',
        },
        {
          column: 'admit_date',
          action: 'date_shift',
          classification: 'phi.quasi',
          entity_type: 'patient',
        },
      ],
      rows: [{ exclude_when: "facility_code = 'BH01'", column_overrides: {} }],
    },
  ],
};

const CLINICAL_V3: PolicyDefinition = {
  tables: [
    {
      ...CLINICAL_V2.tables[0]!,
      columns: [
        {
          column: 'patient_id',
          action: 'tokenize',
          classification: 'public',
          key_name: 'patient-token-key',
          transform_params: { format_preserving: false },
          preset_id: PRESET_CLINICAL_TOKEN,
        },
        {
          column: 'mrn',
          action: 'tokenize',
          classification: 'phi.direct',
          entity_type: 'patient',
          key_name: 'patient-token-key',
          transform_params: { format_preserving: false },
          preset_id: PRESET_CLINICAL_TOKEN,
        },
        {
          column: 'date_of_birth',
          action: 'date_shift',
          classification: 'phi.quasi',
          entity_type: 'patient',
          transform_params: { max_days: 90, generalize_over_89: true },
          preset_id: '00000000-0000-0000-0000-000000000301',
        },
        { column: 'zip_code', action: 'null', classification: 'phi.quasi' },
      ],
    },
    {
      ...CLINICAL_V2.tables[1]!,
      columns: [
        ...CLINICAL_V2.tables[1]!.columns,
        { column: 'diagnosis_code', action: 'generalize', classification: 'phi.quasi' },
      ],
      rows: [
        { exclude_when: "facility_code = 'BH01'", column_overrides: {} },
        { when: "diagnosis_code IN ('F32', 'F41')", column_overrides: { diagnosis_code: 'null' } },
      ],
    },
  ],
};

const CLAIMS_V1: PolicyDefinition = {
  tables: [
    {
      schema_name: 'public',
      table_name: 'claims',
      entity_type: 'member',
      entity_key_column: 'member_id',
      columns: [
        { column: 'claim_id', action: 'keep', classification: 'public' },
        {
          column: 'member_id',
          action: 'tokenize',
          classification: 'phi.direct',
          key_name: 'member-token-key',
          transform_params: { format_preserving: true },
          preset_id: PRESET_CLINICAL_TOKEN,
        },
        {
          column: 'service_date',
          action: 'date_shift',
          classification: 'phi.quasi',
          entity_type: 'member',
          transform_params: { max_days: 30, generalize_over_89: true },
          preset_id: '00000000-0000-0000-0000-000000000301',
        },
      ],
      rows: [],
    },
  ],
};

const CLAIMS_V2: PolicyDefinition = {
  tables: [
    {
      ...CLAIMS_V1.tables[0]!,
      columns: [
        ...CLAIMS_V1.tables[0]!.columns,
        { column: 'billed_amount', action: 'generalize', classification: 'confidential' },
      ],
    },
  ],
};

const PROD_V1: PolicyDefinition = {
  tables: [
    {
      schema_name: 'dbo',
      table_name: 'Encounters',
      columns: [
        { column: 'encounter_id', action: 'keep', classification: 'public' },
        { column: 'admit_date', action: 'keep', classification: 'phi.quasi' },
      ],
      rows: [],
    },
  ],
};

export function definitionHash(definition: PolicyDefinition): string {
  // Not cryptographic: a stable fingerprint so the mock has a plausible hash to display.
  const text = JSON.stringify(definition);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fnv1a:${h.toString(16).padStart(8, '0')}`;
}

function version(
  n: number,
  policyId: string,
  v: number,
  definition: PolicyDefinition,
  state: PolicyVersion['state'],
  authorId: string,
  createdAt: string,
): PolicyVersion {
  return {
    id: mockId(ID.policyVersion, n),
    policy_id: policyId,
    version: v,
    definition,
    definition_hash: definitionHash(definition),
    state,
    author_id: authorId,
    created_at: createdAt,
    submitted_at: state === 'draft' ? null : createdAt,
    finalized_at: state === 'approved' || state === 'rejected' ? createdAt : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Validation mirrored from the server (crates/unbak-server/src/store.rs validate_policy_definition)
// ---------------------------------------------------------------------------------------------

export { getLowerEnvForbiddenActions, isLowerEnvActionForbiddenWithParams };

export function validateTransformParams(
  action: ColumnAction,
  environment: PolicyEnvironment | null,
  classification: ClassificationLabel | null | undefined,
  params: TransformParams | null | undefined,
  context: string,
): string | null {
  if (!params) {
    if (action === 'json_mask' || action === 'xml_mask' || action === 'html_mask') {
      return `${context}: \`${action}\` requires at least one path rule`;
    }
    if (action === 'csv_mask') {
      return `${context}: \`csv_mask\` requires at least one index rule or a default rule`;
    }
    if (action === 'regex_mask') {
      return `${context}: \`regex_mask\` requires at least one regex rule`;
    }
    if (action === 'find_and_replace') {
      return `${context}: \`find_and_replace\` requires non-empty \`transform_params.find\``;
    }
    if (action === 'custom_categorical') {
      return `${context}: \`custom_categorical\` requires \`transform_params.values\` with at least one category value`;
    }
    if (action === 'random_number') {
      return `${context}: \`random_number\` requires \`transform_params.min\` and \`transform_params.max\` with min < max`;
    }
    if (action === 'random_timestamp') {
      return `${context}: \`random_timestamp\` requires \`transform_params.start_timestamp\` and \`transform_params.end_timestamp\` with start_timestamp < end_timestamp`;
    }
    if (action === 'template') {
      return `${context}: \`template\` requires \`transform_params.template\``;
    }
    return null;
  }

  const hasRedact = params.mask_char !== undefined || params.keep_last !== undefined;
  const hasTokenize = params.format_preserving !== undefined;
  const hasFakeKind = params.kind !== undefined;
  const hasEmailDomain = params.email_domain !== undefined && params.email_domain !== null;
  const hasLinkGroup = params.link_group !== undefined;
  const hasDateShift = params.max_days !== undefined || params.generalize_over_89 !== undefined;
  const hasGeneralize = params.mode !== undefined;
  const hasCast = params.target_type !== undefined;
  const hasPathRules = params.path_rules !== undefined;
  const hasOnParseError = params.on_parse_error !== undefined;
  const hasCsvMask =
    params.delimiter !== undefined ||
    params.quote_char !== undefined ||
    params.preserve_quotes !== undefined ||
    params.index_rules !== undefined ||
    params.default_rule !== undefined;
  const hasCharScrambleOnly = params.preserve_case !== undefined;
  const hasConsistent = params.consistent !== undefined;
  const hasDifferentialPrivacy = params.differential_privacy !== undefined;
  const hasCategoricalOnly =
    params.max_categories !== undefined ||
    params.dp_epsilon !== undefined ||
    params.dp_min_category_count !== undefined;
  const hasPartitionParams =
    params.partition_by !== undefined || params.max_partitions !== undefined;
  const hasContinuousOnly = params.epsilon !== undefined || params.min_partition_size !== undefined;
  const hasEventTimestampsOnly =
    params.sequence_group !== undefined || params.sequence_order !== undefined;
  const hasGeoOnly =
    params.role !== undefined ||
    params.geo_group !== undefined ||
    params.grid_size_km !== undefined ||
    params.min_cell_count !== undefined;
  const hasCustomCategorical = params.values !== undefined;
  const hasRegexMask =
    params.regex_rules !== undefined ||
    params.replace_all !== undefined ||
    params.on_no_match !== undefined;
  const hasFindAndReplace =
    params.find !== undefined || params.replace !== undefined || params.use_regex !== undefined;
  const hasNoiseOnly = params.noise_mode !== undefined || params.scale !== undefined;
  const hasRangeBounds = params.min !== undefined || params.max !== undefined;
  const hasIntegerKey = params.min_int !== undefined || params.max_int !== undefined;
  const hasRandomBoolean = params.percent_true !== undefined;
  const hasRandomTimestamp =
    params.start_timestamp !== undefined || params.end_timestamp !== undefined;
  const hasConstantOnly = params.value !== undefined;
  const hasSequentialInteger = params.start !== undefined || params.step !== undefined;
  const hasPreserveNulls = params.preserve_nulls !== undefined;
  const hasTemplateOnly = params.template !== undefined || params.on_null_reference !== undefined;
  const isSemiStructured =
    action === 'json_mask' || action === 'xml_mask' || action === 'html_mask';

  if (hasRedact && action !== 'redact') {
    return `${context}: redact parameters (\`mask_char\`, \`keep_last\`) are only valid for action \`redact\`, not \`${action}\``;
  }
  if (hasTokenize && action !== 'tokenize') {
    return `${context}: tokenize parameter (\`format_preserving\`) is only valid for action \`tokenize\`, not \`${action}\``;
  }
  if (hasIntegerKey && action !== 'integer_key') {
    return `${context}: integer_key parameters (\`min_int\`, \`max_int\`) are only valid for action \`integer_key\`, not \`${action}\``;
  }
  if (action === 'integer_key' && hasIntegerKey) {
    const effMin = params.min_int ?? 1;
    if (params.max_int !== undefined && params.max_int !== null && effMin > params.max_int) {
      return `${context}: integer_key min_int (${effMin}) must be <= max_int (${params.max_int})`;
    }
  }
  if (hasFakeKind && action !== 'fake') {
    return `${context}: fake parameter (\`kind\`) is only valid for action \`fake\`, not \`${action}\``;
  }
  if (hasEmailDomain && action !== 'fake') {
    return `${context}: fake parameter (\`email_domain\`) is only valid for action \`fake\`, not \`${action}\``;
  }
  if (hasEmailDomain && params.kind !== 'email' && params.kind !== 'unique_email') {
    return `${context}: \`email_domain\` requires \`fake\` kind \`email\` or \`unique_email\``;
  }
  if (hasEmailDomain && params.email_domain !== null && params.email_domain !== undefined) {
    const emailDomainErr = validateEmailDomain(params.email_domain);
    if (emailDomainErr) {
      return `${context}: invalid \`email_domain\`: ${emailDomainErr}`;
    }
  }
  if (hasLinkGroup && action !== 'fake' && action !== 'continuous') {
    return `${context}: \`link_group\` parameter is only valid for \`fake\` or \`continuous\`, not \`${action}\``;
  }
  if (hasDateShift && action !== 'date_shift') {
    return `${context}: date_shift parameters (\`max_days\`, \`generalize_over_89\`) are only valid for action \`date_shift\`, not \`${action}\``;
  }
  if (hasGeneralize && action !== 'generalize') {
    return `${context}: generalize parameter (\`mode\`) is only valid for action \`generalize\`, not \`${action}\``;
  }
  if (hasCast && action !== 'cast') {
    return `${context}: cast parameter (\`target_type\`) is only valid for action \`cast\`, not \`${action}\``;
  }
  if (hasPathRules && !isSemiStructured) {
    return `${context}: semi-structured parameter (\`path_rules\`) is only valid for \`json_mask\`, \`xml_mask\`, or \`html_mask\`, not \`${action}\``;
  }
  if (hasOnParseError && !isSemiStructured && action !== 'csv_mask') {
    return `${context}: \`on_parse_error\` is only valid for \`json_mask\`, \`xml_mask\`, \`html_mask\`, or \`csv_mask\`, not \`${action}\``;
  }
  if (hasCsvMask && action !== 'csv_mask') {
    return `${context}: csv_mask parameters (\`delimiter\`, \`quote_char\`, \`preserve_quotes\`, \`index_rules\`, \`default_rule\`) are only valid for action \`csv_mask\`, not \`${action}\``;
  }
  if (
    hasCharScrambleOnly &&
    action !== 'character_scramble' &&
    action !== 'character_substitution'
  ) {
    return `${context}: \`preserve_case\` parameter is only valid for \`character_scramble\` or \`character_substitution\`, not \`${action}\``;
  }
  if (
    hasConsistent &&
    action !== 'character_scramble' &&
    action !== 'noise' &&
    action !== 'categorical' &&
    action !== 'continuous' &&
    action !== 'custom_categorical' &&
    action !== 'random_number' &&
    action !== 'random_boolean' &&
    action !== 'random_timestamp' &&
    action !== 'event_timestamps' &&
    action !== 'geo'
  ) {
    return `${context}: \`consistent\` parameter is only valid for \`character_scramble\`, \`noise\`, \`categorical\`, \`continuous\`, \`custom_categorical\`, \`random_number\`, \`random_boolean\`, \`random_timestamp\`, \`event_timestamps\`, or \`geo\`, not \`${action}\``;
  }
  if (hasRegexMask && action !== 'regex_mask') {
    return `${context}: regex_mask parameters (\`regex_rules\`, \`replace_all\`, \`on_no_match\`) are only valid for action \`regex_mask\`, not \`${action}\``;
  }
  if (hasFindAndReplace && action !== 'find_and_replace') {
    return `${context}: find_and_replace parameters (\`find\`, \`replace\`, \`use_regex\`) are only valid for action \`find_and_replace\`, not \`${action}\``;
  }
  if (hasNoiseOnly && action !== 'noise') {
    return `${context}: noise parameters (\`noise_mode\`, \`scale\`) are only valid for action \`noise\`, not \`${action}\``;
  }
  if (
    hasRangeBounds &&
    action !== 'noise' &&
    action !== 'random_number' &&
    action !== 'continuous'
  ) {
    return `${context}: range parameters (\`min\`, \`max\`) are only valid for \`noise\`, \`random_number\`, or \`continuous\`, not \`${action}\``;
  }
  if (hasRandomBoolean && action !== 'random_boolean') {
    return `${context}: random_boolean parameter (\`percent_true\`) is only valid for action \`random_boolean\`, not \`${action}\``;
  }
  if (hasRandomTimestamp && action !== 'random_timestamp') {
    return `${context}: random_timestamp parameters (\`start_timestamp\`, \`end_timestamp\`) are only valid for action \`random_timestamp\`, not \`${action}\``;
  }
  if (hasConstantOnly && action !== 'constant') {
    return `${context}: constant parameter (\`value\`) is only valid for action \`constant\`, not \`${action}\``;
  }
  if (hasSequentialInteger && action !== 'sequential_integer') {
    return `${context}: sequential_integer parameters (\`start\`, \`step\`) are only valid for action \`sequential_integer\`, not \`${action}\``;
  }
  if (
    hasPreserveNulls &&
    action !== 'noise' &&
    action !== 'constant' &&
    action !== 'sequential_integer' &&
    action !== 'random_number' &&
    action !== 'random_boolean' &&
    action !== 'random_timestamp' &&
    action !== 'template' &&
    action !== 'algebraic' &&
    action !== 'cross_table_sum' &&
    action !== 'continuous' &&
    action !== 'event_timestamps' &&
    action !== 'geo'
  ) {
    return `${context}: \`preserve_nulls\` parameter is only valid for \`noise\`, \`constant\`, \`sequential_integer\`, \`random_number\`, \`random_boolean\`, \`random_timestamp\`, \`template\`, \`algebraic\`, \`cross_table_sum\`, \`continuous\`, \`event_timestamps\`, or \`geo\`, not \`${action}\``;
  }
  if (hasTemplateOnly && action !== 'template') {
    return `${context}: template parameters (\`template\`, \`on_null_reference\`) are only valid for action \`template\`, not \`${action}\``;
  }
  if (hasDifferentialPrivacy && action !== 'categorical' && action !== 'continuous') {
    return `${context}: \`differential_privacy\` parameter is only valid for \`categorical\` or \`continuous\`, not \`${action}\``;
  }
  if (hasContinuousOnly && action !== 'continuous') {
    return `${context}: continuous parameters (\`epsilon\`, \`min_partition_size\`) are only valid for action \`continuous\`, not \`${action}\``;
  }
  if (action === 'continuous') {
    if (
      params.min !== undefined &&
      params.min !== null &&
      params.max !== undefined &&
      params.max !== null &&
      params.min >= params.max
    ) {
      return `${context}: \`continuous\` min (${params.min}) must be strictly less than max (${params.max})`;
    }
    if (params.differential_privacy === true) {
      if (
        params.min === undefined ||
        params.min === null ||
        params.max === undefined ||
        params.max === null ||
        !Number.isFinite(params.min) ||
        !Number.isFinite(params.max) ||
        !Number.isFinite((params.max - params.min) * (params.max - params.min))
      ) {
        return `${context}: \`continuous\` with \`differential_privacy\` requires finite \`min\` and \`max\` clip bounds`;
      }
      if (
        params.epsilon !== undefined &&
        params.epsilon !== null &&
        (!Number.isFinite(params.epsilon) || params.epsilon < 0.1 || params.epsilon > 10.0)
      ) {
        return `${context}: \`continuous\` epsilon must be a finite number between 0.1 and 10.0`;
      }
      if (
        params.min_partition_size !== undefined &&
        params.min_partition_size !== null &&
        (!Number.isInteger(params.min_partition_size) ||
          params.min_partition_size < 2 ||
          params.min_partition_size > 10000)
      ) {
        return `${context}: \`continuous\` min_partition_size must be an integer between 2 and 10000`;
      }
    } else if (
      (params.epsilon !== undefined && params.epsilon !== null) ||
      (params.min_partition_size !== undefined && params.min_partition_size !== null)
    ) {
      return `${context}: \`epsilon\` and \`min_partition_size\` require \`differential_privacy: true\``;
    }
  }
  if (action === 'sequential_integer') {
    if (params.start !== undefined && params.start !== null && !Number.isInteger(params.start)) {
      return `${context}: \`sequential_integer\` start must be an integer`;
    }
    if (
      params.step !== undefined &&
      params.step !== null &&
      (!Number.isInteger(params.step) || params.step < 1)
    ) {
      return `${context}: \`sequential_integer\` step must be an integer >= 1`;
    }
  }
  if (action === 'random_number') {
    if (
      params.min === undefined ||
      params.min === null ||
      params.max === undefined ||
      params.max === null
    ) {
      return `${context}: \`random_number\` requires both \`min\` and \`max\` bounds`;
    }
    if (!Number.isFinite(params.min) || !Number.isFinite(params.max)) {
      return `${context}: \`random_number\` min and max must be finite numbers`;
    }
    if (params.min >= params.max) {
      return `${context}: \`random_number\` min (${params.min}) must be strictly less than max (${params.max})`;
    }
  }
  if (
    action === 'random_boolean' &&
    params.percent_true !== undefined &&
    params.percent_true !== null
  ) {
    if (
      typeof params.percent_true !== 'number' ||
      !Number.isFinite(params.percent_true) ||
      params.percent_true < 0 ||
      params.percent_true > 100
    ) {
      return `${context}: \`random_boolean\` percent_true must be a finite number between 0 and 100`;
    }
  }
  if (action === 'random_timestamp') {
    const err = validateRandomTimestampBounds(
      params.start_timestamp ?? '',
      params.end_timestamp ?? '',
    );
    if (err) {
      return `${context}: \`random_timestamp\` ${err}`;
    }
  }
  if (action === 'template') {
    if (!params.template) {
      return `${context}: \`template\` requires a non-empty \`template\` expression`;
    }
    const parsed = parseTemplate(params.template);
    if (!parsed.ok) {
      return `${context}: invalid template: ${parsed.error}`;
    }
  }
  if (action === 'noise') {
    if (
      params.scale !== undefined &&
      params.scale !== null &&
      (!Number.isFinite(params.scale) || params.scale <= 0)
    ) {
      return `${context}: \`noise\` scale must be a finite number greater than 0`;
    }
    if (
      params.min !== undefined &&
      params.min !== null &&
      params.max !== undefined &&
      params.max !== null &&
      params.min > params.max
    ) {
      return `${context}: \`noise\` min (${params.min}) cannot exceed max (${params.max})`;
    }
  }
  if (hasCategoricalOnly && action !== 'categorical') {
    return `${context}: categorical parameters (\`max_categories\`, \`dp_epsilon\`, \`dp_min_category_count\`) are only valid for action \`categorical\`, not \`${action}\``;
  }
  if (
    hasPartitionParams &&
    action !== 'categorical' &&
    action !== 'continuous' &&
    action !== 'event_timestamps'
  ) {
    return `${context}: partition parameters (\`partition_by\`, \`max_partitions\`) are only valid for \`categorical\`, \`continuous\`, or \`event_timestamps\`, not \`${action}\``;
  }
  if (hasEventTimestampsOnly && action !== 'event_timestamps') {
    return `${context}: event_timestamps parameters (\`sequence_group\`, \`sequence_order\`) are only valid for action \`event_timestamps\`, not \`${action}\``;
  }
  if (action === 'event_timestamps') {
    const hasGroup =
      params.sequence_group !== undefined &&
      params.sequence_group !== null &&
      params.sequence_group.trim().length > 0;
    const hasOrder = params.sequence_order !== undefined && params.sequence_order !== null;
    if (hasGroup !== hasOrder) {
      return `${context}: \`event_timestamps\` requires both \`sequence_group\` and \`sequence_order\` when linking a sequence`;
    }
    if (hasOrder && (!Number.isInteger(params.sequence_order) || params.sequence_order! < 1)) {
      return `${context}: \`event_timestamps\` sequence_order must be an integer >= 1`;
    }
  }
  if (hasGeoOnly && action !== 'geo') {
    return `${context}: geo parameters (\`role\`, \`geo_group\`, \`grid_size_km\`, \`min_cell_count\`) are only valid for action \`geo\`, not \`${action}\``;
  }
  if (action === 'geo') {
    if (params.role !== 'latitude' && params.role !== 'longitude') {
      return `${context}: \`geo\` requires \`role\` (\`latitude\` or \`longitude\`)`;
    }
    if (!params.geo_group || !params.geo_group.trim()) {
      return `${context}: \`geo\` requires a non-empty \`geo_group\``;
    }
    if (
      params.grid_size_km !== undefined &&
      params.grid_size_km !== null &&
      (!Number.isFinite(params.grid_size_km) ||
        params.grid_size_km < 0.01 ||
        params.grid_size_km > 1000)
    ) {
      return `${context}: \`geo\` grid_size_km must be between 0.01 and 1000 km`;
    }
    if (
      params.min_cell_count !== undefined &&
      params.min_cell_count !== null &&
      (!Number.isInteger(params.min_cell_count) ||
        params.min_cell_count < 1 ||
        params.min_cell_count > 100_000)
    ) {
      return `${context}: \`geo\` min_cell_count must be an integer between 1 and 100000`;
    }
    if (
      environment === 'lower-env' &&
      (classification === 'phi.direct' || classification === 'free_text_possible_phi') &&
      (params.min_cell_count ?? 15) < 15
    ) {
      return `${context}: \`geo\` requires min_cell_count >= 15 on ${classification} in lower-env`;
    }
  }
  if (
    params.differential_privacy !== true &&
    ((params.dp_epsilon !== undefined && params.dp_epsilon !== null) ||
      (params.dp_min_category_count !== undefined && params.dp_min_category_count !== null))
  ) {
    return `${context}: \`dp_epsilon\` and \`dp_min_category_count\` require \`differential_privacy: true\``;
  }
  if (
    params.dp_epsilon !== undefined &&
    params.dp_epsilon !== null &&
    (!Number.isFinite(params.dp_epsilon) || params.dp_epsilon < 0.1 || params.dp_epsilon > 10.0)
  ) {
    return `${context}: \`dp_epsilon\` must be a finite number between 0.1 and 10.0`;
  }
  if (
    params.dp_min_category_count !== undefined &&
    params.dp_min_category_count !== null &&
    (!Number.isInteger(params.dp_min_category_count) ||
      params.dp_min_category_count < 2 ||
      params.dp_min_category_count > 10000)
  ) {
    return `${context}: \`dp_min_category_count\` must be an integer between 2 and 10000`;
  }
  if (
    params.max_partitions !== undefined &&
    params.max_partitions !== null &&
    (!Number.isInteger(params.max_partitions) ||
      params.max_partitions < 1 ||
      params.max_partitions > 10000)
  ) {
    return `${context}: \`max_partitions\` must be an integer between 1 and 10000`;
  }
  if (Array.isArray(params.partition_by)) {
    const seen = new Set<string>();
    for (const col of params.partition_by) {
      const trimmed = col.trim();
      if (!trimmed) {
        return `${context}: \`partition_by\` cannot contain empty column names`;
      }
      if (seen.has(trimmed)) {
        return `${context}: \`partition_by\` contains duplicate column \`${trimmed}\``;
      }
      seen.add(trimmed);
    }
  }
  if (hasCustomCategorical && action !== 'custom_categorical') {
    return `${context}: custom_categorical parameter (\`values\`) is only valid for action \`custom_categorical\`, not \`${action}\``;
  }
  if (action === 'custom_categorical') {
    if (!params.values || params.values.length === 0) {
      return `${context}: \`custom_categorical\` requires at least one category value`;
    }
    if (params.values.length > 1024) {
      return `${context}: \`custom_categorical\` exceeds maximum of 1024 values (got ${params.values.length})`;
    }
    for (let i = 0; i < params.values.length; i += 1) {
      const entry = params.values[i]!;
      if (!entry.value) {
        return `${context}: \`custom_categorical\` values[${i}] must be non-empty`;
      }
      if (
        entry.weight !== undefined &&
        entry.weight !== null &&
        (!Number.isInteger(entry.weight) || entry.weight < 1)
      ) {
        return `${context}: \`custom_categorical\` values[${i}] weight must be >= 1 (got ${entry.weight})`;
      }
    }
  }
  if (isSemiStructured) {
    if (!params.path_rules || params.path_rules.length === 0) {
      return `${context}: \`${action}\` requires at least one path rule`;
    }
    const fallback = params.on_parse_error ?? 'null';
    if (
      environment === 'lower-env' &&
      (classification === 'phi.direct' ||
        classification === 'free_text_possible_phi' ||
        classification === 'secret') &&
      fallback === 'keep'
    ) {
      return `${context}: lower-env policy forbids \`on_parse_error: keep\` on ${classification} columns`;
    }
    if (environment === 'lower-env' && classification === 'secret' && fallback === 'redact') {
      return `${context}: lower-env policy forbids \`on_parse_error: redact\` on secret columns`;
    }
    for (let i = 0; i < params.path_rules.length; i += 1) {
      const sub = params.path_rules[i]!;
      if (!sub.path.trim()) {
        return `${context}: path_rules[${i}] path must be non-empty`;
      }
      if (action === 'json_mask' && !sub.path.trim().startsWith('$')) {
        return `${context}: path_rules[${i}] JSONPath must start with \`$\``;
      }
      if ((action === 'xml_mask' || action === 'html_mask') && !sub.path.trim().startsWith('/')) {
        return `${context}: path_rules[${i}] XPath must start with \`/\``;
      }
      if (
        sub.action === 'json_mask' ||
        sub.action === 'xml_mask' ||
        sub.action === 'html_mask' ||
        sub.action === 'csv_mask' ||
        sub.action === 'regex_mask'
      ) {
        return `${context}: path_rules[${i}] cannot nest \`${sub.action}\` inside \`${action}\``;
      }
      if (isLowerEnvLeafActionBlocked(sub.action, { environment, classification })) {
        return `${context}: lower-env policy forbids path rule action \`${sub.action}\` on ${classification} columns`;
      }
      const subErr = validateTransformParams(
        sub.action,
        environment,
        classification,
        sub.transform_params ?? null,
        `${context}.path_rules[${i}]`,
      );
      if (subErr) return subErr;
    }
  }
  if (action === 'csv_mask') {
    const indexRules = params.index_rules ?? [];
    const defaultRule = params.default_rule ?? null;
    if (indexRules.length === 0 && !defaultRule) {
      return `${context}: \`csv_mask\` requires at least one index rule or a default rule`;
    }
    if (indexRules.length > 64) {
      return `${context}: \`csv_mask\` allows at most 64 index rules`;
    }
    const delimiter = params.delimiter ?? ',';
    if ([...delimiter].length !== 1 || delimiter === '\r' || delimiter === '\n') {
      return `${context}: \`csv_mask\` delimiter must be a single non-newline character`;
    }
    const quoteChar = params.quote_char;
    if (quoteChar !== undefined && quoteChar !== null && quoteChar !== '') {
      if ([...quoteChar].length !== 1 || quoteChar === '\r' || quoteChar === '\n') {
        return `${context}: \`csv_mask\` quote_char must be a single non-newline character`;
      }
      if (quoteChar === delimiter) {
        return `${context}: \`csv_mask\` quote_char must differ from delimiter`;
      }
    }
    const fallback = params.on_parse_error ?? 'null';
    if (
      environment === 'lower-env' &&
      (classification === 'phi.direct' ||
        classification === 'free_text_possible_phi' ||
        classification === 'secret') &&
      fallback === 'keep'
    ) {
      return `${context}: lower-env policy forbids \`on_parse_error: keep\` on ${classification} columns`;
    }
    if (environment === 'lower-env' && classification === 'secret' && fallback === 'redact') {
      return `${context}: lower-env policy forbids \`on_parse_error: redact\` on secret columns`;
    }
    const seenIndices = new Set<number>();
    for (let i = 0; i < indexRules.length; i += 1) {
      const sub = indexRules[i]!;
      if (!Number.isInteger(sub.index) || sub.index < 0 || sub.index > 1024) {
        return `${context}: index_rules[${i}] index must be an integer between 0 and 1024`;
      }
      if (seenIndices.has(sub.index)) {
        return `${context}: duplicate CSV field index ${sub.index}`;
      }
      seenIndices.add(sub.index);
      if (
        sub.action === 'json_mask' ||
        sub.action === 'xml_mask' ||
        sub.action === 'html_mask' ||
        sub.action === 'csv_mask' ||
        sub.action === 'regex_mask'
      ) {
        return `${context}: index_rules[${i}] cannot nest \`${sub.action}\` inside \`csv_mask\``;
      }
      if (isLowerEnvLeafActionBlocked(sub.action, { environment, classification })) {
        return `${context}: lower-env policy forbids CSV index rule action \`${sub.action}\` on ${classification} columns`;
      }
      const subErr = validateTransformParams(
        sub.action,
        environment,
        classification,
        sub.transform_params ?? null,
        `${context}.index_rules[${i}]`,
      );
      if (subErr) return subErr;
    }
    if (defaultRule) {
      if (
        defaultRule.action === 'json_mask' ||
        defaultRule.action === 'xml_mask' ||
        defaultRule.action === 'html_mask' ||
        defaultRule.action === 'csv_mask' ||
        defaultRule.action === 'regex_mask'
      ) {
        return `${context}: default_rule cannot nest \`${defaultRule.action}\` inside \`csv_mask\``;
      }
      if (isLowerEnvLeafActionBlocked(defaultRule.action, { environment, classification })) {
        return `${context}: lower-env policy forbids CSV default rule action \`${defaultRule.action}\` on ${classification} columns`;
      }
      const defErr = validateTransformParams(
        defaultRule.action,
        environment,
        classification,
        defaultRule.transform_params ?? null,
        `${context}.default_rule`,
      );
      if (defErr) return defErr;
    }
  }
  if (action === 'regex_mask') {
    if (!params.regex_rules || params.regex_rules.length === 0) {
      return `${context}: \`regex_mask\` requires at least one regex rule`;
    }
    if (params.regex_rules.length > 32) {
      return `${context}: \`regex_mask\` allows at most 32 regex rules`;
    }
    const fallback = params.on_no_match ?? 'null';
    if (
      environment === 'lower-env' &&
      (classification === 'phi.direct' ||
        classification === 'free_text_possible_phi' ||
        classification === 'secret') &&
      fallback === 'keep'
    ) {
      return `${context}: lower-env policy forbids \`on_no_match: keep\` on ${classification} columns`;
    }
    if (environment === 'lower-env' && classification === 'secret' && fallback === 'redact') {
      return `${context}: lower-env policy forbids \`on_no_match: redact\` on secret columns`;
    }
    for (let i = 0; i < params.regex_rules.length; i += 1) {
      const rule = params.regex_rules[i]!;
      const inspection = inspectRegexPattern(rule.pattern);
      if (!inspection.valid) {
        return `${context}: regex_rules[${i}] ${inspection.error}`;
      }
      if (rule.groups.length !== inspection.captureGroupCount) {
        return `${context}: regex_rules[${i}] has ${rule.groups.length} group rule(s) but pattern has ${inspection.captureGroupCount} capture group(s)`;
      }
      for (let g = 0; g < rule.groups.length; g += 1) {
        const grp = rule.groups[g]!;
        if (
          grp.action === 'regex_mask' ||
          grp.action === 'json_mask' ||
          grp.action === 'xml_mask' ||
          grp.action === 'html_mask' ||
          grp.action === 'csv_mask'
        ) {
          return `${context}: regex_rules[${i}].groups[${g}] cannot nest \`${grp.action}\` inside \`regex_mask\``;
        }
        if (isRegexGroupActionBlockedInLowerEnv(grp.action, { environment, classification })) {
          return `${context}: lower-env policy forbids regex group action \`${grp.action}\` on ${classification} columns`;
        }
        const grpErr = validateTransformParams(
          grp.action,
          environment,
          classification,
          grp.transform_params ?? null,
          `${context}.regex_rules[${i}].groups[${g}]`,
        );
        if (grpErr) return grpErr;
      }
    }
  }
  if (action === 'find_and_replace') {
    const find = params.find ?? '';
    const replace = params.replace ?? '';
    const encoder = new TextEncoder();
    if (find.length === 0) {
      return `${context}: \`find_and_replace\` \`find\` must be non-empty`;
    }
    if (encoder.encode(replace).length > MAX_FIND_REPLACE_REPLACEMENT_BYTES) {
      return `${context}: \`find_and_replace\` \`replace\` exceeds maximum of ${MAX_FIND_REPLACE_REPLACEMENT_BYTES} bytes`;
    }
    if (params.use_regex) {
      if (encoder.encode(find).length > MAX_FIND_REPLACE_REGEX_BYTES) {
        return `${context}: \`find_and_replace\` regex pattern exceeds maximum of ${MAX_FIND_REPLACE_REGEX_BYTES} bytes`;
      }
      const regexErr = validateRustRegexPattern(find);
      if (regexErr) {
        return `${context}: invalid \`find_and_replace\` regex pattern: ${regexErr}`;
      }
    } else if (encoder.encode(find).length > MAX_FIND_REPLACE_LITERAL_BYTES) {
      return `${context}: \`find_and_replace\` literal \`find\` exceeds maximum of ${MAX_FIND_REPLACE_LITERAL_BYTES} bytes`;
    }
  }

  if (params.mask_char !== undefined && params.mask_char !== null) {
    const chars = Array.from(params.mask_char);
    const code = chars[0]?.codePointAt(0) ?? 0;
    if (chars.length !== 1 || /\s/.test(params.mask_char) || code < 0x20 || code === 0x7f) {
      return `${context}: \`mask_char\` must be a single non-whitespace printable character`;
    }
  }
  if (params.keep_last !== undefined && params.keep_last !== null) {
    if (!Number.isInteger(params.keep_last) || params.keep_last < 0 || params.keep_last > 8) {
      return `${context}: \`keep_last\` must be between 0 and 8`;
    }
    if (
      environment === 'lower-env' &&
      (classification === 'phi.direct' || classification === 'free_text_possible_phi') &&
      params.keep_last > 4
    ) {
      return `${context}: lower-env policy caps \`keep_last\` at 4 for ${classification} columns`;
    }
  }
  if (params.link_group !== undefined && params.link_group !== null) {
    const trimmedGroup = params.link_group.trim();
    if (!trimmedGroup || trimmedGroup.length > 64 || !/^[A-Za-z0-9_-]+$/.test(trimmedGroup)) {
      return `${context}: \`fake\` link_group must be 1–64 ASCII alphanumeric, underscore, or hyphen characters`;
    }
  }
  if (params.max_days !== undefined && params.max_days !== null) {
    if (!Number.isInteger(params.max_days) || params.max_days < 1) {
      return `${context}: \`max_days\` must be at least 1`;
    }
  }
  if (
    params.mode &&
    typeof params.mode === 'object' &&
    'bucket' in params.mode &&
    (!Number.isInteger(params.mode.bucket) || params.mode.bucket < 2)
  ) {
    return `${context}: generalize \`bucket\` width must be at least 2`;
  }
  if (params.target_type && typeof params.target_type === 'object') {
    if ('decimal' in params.target_type) {
      const { precision, scale } = params.target_type.decimal;
      if (!Number.isInteger(precision) || precision < 1 || precision > 38) {
        return `${context}: decimal precision must be between 1 and 38`;
      }
      if (!Number.isInteger(scale) || scale < 0 || scale > precision) {
        return `${context}: decimal scale must be between 0 and precision`;
      }
    }
    if ('fixed_size_binary' in params.target_type) {
      if (
        !Number.isInteger(params.target_type.fixed_size_binary) ||
        params.target_type.fixed_size_binary < 1
      ) {
        return `${context}: fixed_size_binary length must be at least 1`;
      }
    }
  }
  return null;
}

export function validatePolicyDefinition(
  environment: PolicyEnvironment,
  definition: PolicyDefinition,
): string | null {
  if (definition.tables.length === 0) {
    return 'policy definition must explicitly select at least one table';
  }
  const seenTables = new Set<string>();
  for (const table of definition.tables) {
    if (!table.schema_name.trim() || !table.table_name.trim()) {
      return 'policy table schema_name and table_name must be non-empty';
    }
    const key = `${table.schema_name}.${table.table_name}`;
    if (seenTables.has(key)) return `duplicate table \`${key}\` in policy definition`;
    seenTables.add(key);
    if (table.columns.length === 0) {
      return `table \`${key}\` must explicitly allow-list at least one column`;
    }
    const seenCols = new Set<string>();
    const labels = new Map<string, ClassificationLabel | null | undefined>();
    const linkGroups = new Map<
      string,
      { firstCol: string; keyName: string | null; entityType: string }
    >();
    for (const col of table.columns) {
      if (!col.column.trim()) return `empty column name in table \`${key}\``;
      if (seenCols.has(col.column)) {
        return `duplicate column \`${col.column}\` in table \`${key}\``;
      }
      seenCols.add(col.column);
      labels.set(col.column, col.classification);
      if (environment === 'lower-env') {
        if (!col.classification) {
          return `lower-env policy requires every selected column to be classified (\`${key}.${col.column}\` is unclassified)`;
        }
        if (
          isLowerEnvActionForbiddenWithParams(
            environment,
            col.classification,
            col.action,
            col.transform_params,
          )
        ) {
          return `lower-env policy forbids \`${col.action}\` on ${col.classification} column \`${key}.${col.column}\``;
        }
      }
      const paramProblem = validateTransformParams(
        col.action,
        environment,
        col.classification,
        col.transform_params,
        `column \`${key}.${col.column}\``,
      );
      if (paramProblem) return paramProblem;
      if (col.action === 'fake' && col.transform_params?.link_group) {
        const group = col.transform_params.link_group.trim();
        const effKey = col.key_name?.trim() || null;
        const effEntity = col.entity_type?.trim() || table.entity_type?.trim() || 'patient';
        const existing = linkGroups.get(group);
        if (existing) {
          if (existing.keyName !== effKey) {
            return `link_group \`${group}\` on \`${key}\` requires matching \`key_name\` across all columns in the group`;
          }
          if (existing.entityType !== effEntity) {
            return `link_group \`${group}\` on \`${key}\` requires matching \`entity_type\` across all columns in the group`;
          }
        } else {
          linkGroups.set(group, { firstCol: col.column, keyName: effKey, entityType: effEntity });
        }
      }
    }
    if (table.where_filter && table.where_filter.trim().length > 0) {
      const mode = table.mode ?? 'de_identify';
      if (mode === 'truncate' || mode === 'preserve_destination') {
        return `table \`${key}\` cannot set \`where_filter\` when mode is \`${mode}\``;
      }
    }
    for (const rule of table.rows ?? []) {
      for (const [colName, rawOverride] of Object.entries(rule.column_overrides ?? {})) {
        const ov = normalizeRowOverride(rawOverride);
        if (ov.action === 'drop') {
          return `row rule override on \`${key}.${colName}\` cannot use \`drop\``;
        }
        const label = labels.get(colName);
        if (
          environment === 'lower-env' &&
          label &&
          isLowerEnvActionForbiddenWithParams(environment, label, ov.action, ov.transform_params)
        ) {
          return `lower-env row rule forbids \`${ov.action}\` override on ${label} column \`${key}.${colName}\``;
        }
        const ovParamProblem = validateTransformParams(
          ov.action,
          environment,
          label,
          ov.transform_params,
          `row rule override on \`${key}.${colName}\``,
        );
        if (ovParamProblem) return ovParamProblem;
      }
    }
  }

  if (definition.subsetting) {
    const sub = definition.subsetting;
    if (!Array.isArray(sub.targets) || sub.targets.length === 0) {
      return 'subsetting targets must contain at least one target table';
    }
    if (!sub.seed_ref.trim()) {
      return 'subsetting seed_ref must be non-empty';
    }
    const seenTargets = new Set<string>();
    for (const target of sub.targets) {
      if (
        typeof target.sample_percent !== 'number' ||
        !Number.isFinite(target.sample_percent) ||
        target.sample_percent < 0.01 ||
        target.sample_percent > 100
      ) {
        return `subsetting sample_percent must be a finite number between 0.01 and 100 (got ${target.sample_percent})`;
      }
      const targetKey = `${target.target_schema}.${target.target_table}`;
      if (seenTargets.has(targetKey)) {
        return `duplicate subsetting target table \`${targetKey}\``;
      }
      seenTargets.add(targetKey);
      const targetRule = definition.tables.find(
        (t) => t.schema_name === target.target_schema && t.table_name === target.target_table,
      );
      if (!targetRule) {
        return `subsetting target table \`${targetKey}\` must be selected in the policy`;
      }
      if ((targetRule.mode ?? 'de_identify') === 'truncate') {
        return `subsetting target table \`${targetKey}\` cannot use \`truncate\` mode`;
      }
      if ((targetRule.mode ?? 'de_identify') === 'preserve_destination') {
        return `subsetting target table \`${targetKey}\` cannot use \`preserve_destination\` mode`;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Pipelines and runs
// ---------------------------------------------------------------------------------------------

export const PIPELINE_CLINICAL = mockId(ID.pipeline, 1);
export const PIPELINE_CLAIMS = mockId(ID.pipeline, 2);

function initialTransformPresets(): TransformPresetRecord[] {
  const builtinTimestamp = '1970-01-01T00:00:00Z';
  return [
    {
      id: '00000000-0000-0000-0000-000000000301',
      name: 'HIPAA Safe Harbor DOB Shift',
      description: 'Entity-consistent ±90 day date shift with HIPAA age > 89 top-coding.',
      action: 'date_shift',
      key_name: null,
      transform_params: { max_days: 90, generalize_over_89: true },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: '00000000-0000-0000-0000-000000000302',
      name: 'ZIP3 Safe Harbor',
      description:
        'Truncate US postal codes to 3 digits with low-population prefixes mapped to 000.',
      action: 'generalize',
      key_name: null,
      transform_params: { mode: 'zip3_safe_harbor' },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: '00000000-0000-0000-0000-000000000303',
      name: 'Last-4 SSN Redact',
      description: "Mask characters with '*' while preserving the trailing 4 characters.",
      action: 'redact',
      key_name: null,
      transform_params: { mask_char: '*', keep_last: 4 },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: '00000000-0000-0000-0000-000000000304',
      name: 'Format-Preserving Token',
      description:
        'Deterministic Feistel FPE tokenization preserving string length and punctuation.',
      action: 'tokenize',
      key_name: null,
      transform_params: { format_preserving: true },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: '00000000-0000-0000-0000-000000000305',
      name: 'Standard Token',
      description: 'Deterministic HMAC-SHA256 tokenization.',
      action: 'tokenize',
      key_name: null,
      transform_params: { format_preserving: false },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: '00000000-0000-0000-0000-000000000306',
      name: 'Synthetic Full Name',
      description: 'Entity-consistent synthetic full name generator.',
      action: 'fake',
      key_name: null,
      transform_params: { kind: 'full_name' },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: '00000000-0000-0000-0000-000000000307',
      name: 'Synthetic Email',
      description: 'Entity-consistent synthetic @synthetic.invalid email generator.',
      action: 'fake',
      key_name: null,
      transform_params: { kind: 'email' },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: '00000000-0000-0000-0000-000000000308',
      name: 'Synthetic Unique Email',
      description: 'Deterministic UUID-based synthetic email generator safe for UNIQUE columns.',
      action: 'fake',
      key_name: null,
      transform_params: { kind: 'unique_email' },
      built_in: true,
      created_by: null,
      updated_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: PRESET_CLINICAL_TOKEN,
      name: 'Clinical Patient Token',
      description: 'Deterministic HMAC tokenization bound to the clinical patient key.',
      action: 'tokenize',
      key_name: 'patient-token-key',
      transform_params: { format_preserving: false },
      built_in: false,
      created_by: STEWARD,
      updated_by: STEWARD,
      created_at: '2026-11-12T11:00:00Z',
      updated_at: '2026-12-01T15:30:00Z',
    },
    {
      id: PRESET_MEMBER_EMAIL,
      name: 'Member Email HMAC',
      description: 'Consistent email tokenization for cross-claim member analytics.',
      action: 'tokenize',
      key_name: 'member-token-key',
      transform_params: { format_preserving: false },
      built_in: false,
      created_by: STEWARD,
      updated_by: STEWARD,
      created_at: '2026-11-18T09:15:00Z',
      updated_at: '2026-11-29T14:20:00Z',
    },
  ];
}

function initialRulePacks(): ClassificationRulePackRecord[] {
  const builtinTimestamp = '2026-11-01T09:00:00Z';
  return [
    {
      id: '00000000-0000-0000-0000-000000000201',
      name: 'hipaa-18',
      version: '1.0.0',
      description: 'HIPAA Safe Harbor 18 direct and quasi-identifier rules',
      built_in: true,
      enabled: true,
      rules: [
        {
          id: 'hipaa18.ssn',
          description: 'Social Security Number',
          label: 'phi.direct',
          name_pattern: '(?:^|_)(?:ssn|social_security)(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.95,
          type_match_bonus: 0.04,
        },
        {
          id: 'hipaa18.mrn',
          description: 'Medical Record Number',
          label: 'phi.direct',
          name_pattern: '(?:^|_)(?:mrn|medical_record)(?:$|_)',
          preferred_types: ['string', 'integer'],
          required_types: [],
          base_score: 0.92,
          type_match_bonus: 0.04,
        },
        {
          id: 'hipaa18.dob',
          description: 'Date of Birth',
          label: 'phi.quasi',
          name_pattern: '(?:^|_)(?:dob|birth_date|date_of_birth)(?:$|_)',
          preferred_types: ['date_or_timestamp'],
          required_types: [],
          base_score: 0.9,
          type_match_bonus: 0.05,
        },
      ],
      created_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: '00000000-0000-0000-0000-000000000202',
      name: 'secrets',
      version: '1.0.0',
      description: 'Credentials, API keys, private keys, and authentication tokens',
      built_in: true,
      enabled: true,
      rules: [
        {
          id: 'secrets.api_key',
          description: 'API key or bearer token',
          label: 'secret',
          name_pattern: '(?:^|_)(?:api_key|secret_key|access_token)(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.94,
          type_match_bonus: 0.04,
        },
        {
          id: 'secrets.password',
          description: 'Password or credential hash',
          label: 'secret',
          name_pattern: '(?:^|_)(?:password|passwd|pwd_hash)(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.95,
          type_match_bonus: 0.03,
        },
      ],
      created_by: null,
      created_at: builtinTimestamp,
      updated_at: builtinTimestamp,
    },
    {
      id: mockId(ID.rulePack, 1),
      name: 'clinical-custom-ids',
      version: '1.2.0',
      description: 'Internal hospital MRN, chart identifiers, and regional payer codes',
      built_in: false,
      enabled: true,
      rules: [
        {
          id: 'custom.member_mrn_ext',
          description: 'External member medical record number or clinic chart identifier',
          label: 'phi.direct',
          name_pattern: '(?:^|_)(?:member_mrn_ext|clinic_chart_id)(?:$|_)',
          preferred_types: ['string', 'integer'],
          required_types: [],
          base_score: 0.88,
          type_match_bonus: 0.05,
        },
        {
          id: 'custom.payer_group_ref',
          description: 'Regional payer group identifier',
          label: 'phi.quasi',
          name_pattern: '(?:^|_)(?:payer_group_id|plan_member_ref)(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.82,
          type_match_bonus: 0.04,
        },
      ],
      created_by: STEWARD,
      created_at: '2026-11-15T10:30:00Z',
      updated_at: '2026-11-28T16:15:00Z',
    },
    {
      id: mockId(ID.rulePack, 2),
      name: 'regional-billing-codes',
      version: '1.0.0',
      description: 'Legacy billing and regional claims account numbers',
      built_in: false,
      enabled: false,
      rules: [
        {
          id: 'custom.legacy_billing_acct',
          description: 'Legacy regional billing account number',
          label: 'pii',
          name_pattern: '(?:^|_)(?:billing_acct_no|legacy_guarantor_id)(?:$|_)',
          preferred_types: ['string'],
          required_types: [],
          base_score: 0.85,
          type_match_bonus: 0.03,
        },
      ],
      created_by: STEWARD,
      created_at: '2026-11-18T14:00:00Z',
      updated_at: '2026-11-18T14:00:00Z',
    },
  ];
}

export function createInitialMockState(): MockState {
  idCounter = 1000;
  const snapshots = initialSnapshots();
  const catalogs = new Map<string, MockCatalog>();
  catalogs.set(SNAP_CLINICAL_FULL, buildCatalog(1, SNAP_CLINICAL_FULL, CLINICAL_TABLES));
  catalogs.set(SNAP_CLINICAL_DIFF, buildCatalog(2, SNAP_CLINICAL_DIFF, CLINICAL_TABLES));
  catalogs.set(SNAP_CLAIMS, buildCatalog(3, SNAP_CLAIMS, CLAIMS_TABLES));

  const unmaskedSamples = new Map<string, string[]>();
  const suggestions = [
    ...buildSuggestions(
      SNAP_CLINICAL_DIFF,
      catalogs.get(SNAP_CLINICAL_DIFF)!,
      CLINICAL_SUGGESTIONS,
      1,
      unmaskedSamples,
    ),
    ...buildSuggestions(
      SNAP_CLINICAL_FULL,
      catalogs.get(SNAP_CLINICAL_FULL)!,
      CLINICAL_SUGGESTIONS,
      101,
      unmaskedSamples,
    ),
  ];

  const policies: Policy[] = [
    {
      id: POLICY_CLINICAL,
      name: 'Lower-Env Clinical De-ID',
      description: 'Tokenized, date-shifted clinical subset for test environments',
      environment: 'lower-env',
      target_mode: 'raw',
      connection_id: CONN_CLINICAL,
      sink_id: SINK_CLICKHOUSE,
      latest_version: 3,
      latest_version_state: 'in_review',
      latest_approved_version: 2,
      created_by: STEWARD,
      created_at: '2026-11-10T09:00:00Z',
      archived_at: null,
      archived_by: null,
    },
    {
      id: POLICY_CLAIMS,
      name: 'Claims Sandbox Subset',
      description: 'Member-tokenized claims for the analytics lake',
      environment: 'lower-env',
      target_mode: 'lake',
      connection_id: CONN_CLAIMS,
      sink_id: SINK_ICEBERG,
      latest_version: 2,
      latest_version_state: 'in_review',
      latest_approved_version: 1,
      created_by: MORGAN,
      created_at: '2026-11-12T09:00:00Z',
      archived_at: null,
      archived_by: null,
    },
    {
      id: POLICY_PROD,
      name: 'Analytics Prod Export',
      description: 'Encounter volumes for the production analytics cluster',
      environment: 'prod-analytics',
      target_mode: 'raw',
      connection_id: CONN_CLINICAL,
      sink_id: SINK_CLICKHOUSE,
      latest_version: 1,
      latest_version_state: 'draft',
      latest_approved_version: null,
      created_by: STEWARD,
      created_at: '2026-11-20T09:00:00Z',
      archived_at: null,
      archived_by: null,
    },
    {
      id: '44444444-4444-4444-4444-444444444404',
      name: 'Legacy Billing Masking',
      description: 'Retired billing mask retained for historical compliance audit',
      environment: 'lower-env',
      target_mode: 'raw',
      connection_id: CONN_CLINICAL,
      sink_id: SINK_CLICKHOUSE,
      latest_version: 1,
      latest_version_state: 'approved',
      created_by: STEWARD,
      created_at: '2026-10-01T09:00:00Z',
      archived_at: '2026-11-25T16:30:00Z',
      archived_by: STEWARD,
    },
  ];

  const policyVersions: PolicyVersion[] = [
    version(
      1,
      POLICY_CLINICAL,
      1,
      { tables: [CLINICAL_V2.tables[1]!] },
      'retired',
      STEWARD,
      '2026-11-10T09:30:00Z',
    ),
    version(2, POLICY_CLINICAL, 2, CLINICAL_V2, 'approved', STEWARD, '2026-11-18T09:30:00Z'),
    version(3, POLICY_CLINICAL, 3, CLINICAL_V3, 'in_review', STEWARD, '2026-12-03T14:00:00Z'),
    version(4, POLICY_CLAIMS, 1, CLAIMS_V1, 'approved', STEWARD, '2026-11-12T10:00:00Z'),
    version(5, POLICY_CLAIMS, 2, CLAIMS_V2, 'in_review', MORGAN, '2026-12-04T10:00:00Z'),
    version(6, POLICY_PROD, 1, PROD_V1, 'draft', STEWARD, '2026-11-20T09:30:00Z'),
    version(
      7,
      '44444444-4444-4444-4444-444444444404',
      1,
      CLINICAL_V2,
      'approved',
      STEWARD,
      '2026-10-02T10:00:00Z',
    ),
  ];

  const approvals: ApprovalRecord[] = [
    {
      id: mockId(ID.approval, 1),
      policy_version_id: mockId(ID.policyVersion, 2),
      approver_id: MORGAN,
      decision: 'approved',
      comment: 'Verified tokenization keys and date-shift entity binding.',
      created_at: '2026-11-19T08:00:00Z',
    },
    {
      id: mockId(ID.approval, 2),
      policy_version_id: mockId(ID.policyVersion, 4),
      approver_id: JORDAN,
      decision: 'approved',
      comment: 'Member tokenization verified.',
      created_at: '2026-11-13T08:00:00Z',
    },
  ];

  const TAG_CLINICAL: PipelineTag = {
    id: mockId(ID.pipelineTag, 1),
    name: 'clinical',
    color: 'blue',
    created_by: OPERATOR,
    created_at: '2026-11-12T08:00:00Z',
  };
  const TAG_LOWER_ENV: PipelineTag = {
    id: mockId(ID.pipelineTag, 2),
    name: 'lower-env',
    color: 'purple',
    created_by: OPERATOR,
    created_at: '2026-11-12T08:05:00Z',
  };
  const TAG_CLAIMS: PipelineTag = {
    id: mockId(ID.pipelineTag, 3),
    name: 'claims',
    color: 'emerald',
    created_by: OPERATOR,
    created_at: '2026-11-12T08:10:00Z',
  };
  const TAG_PRODUCTION: PipelineTag = {
    id: mockId(ID.pipelineTag, 4),
    name: 'production',
    color: 'rose',
    created_by: OPERATOR,
    created_at: '2026-11-12T08:15:00Z',
  };
  const pipelineTags: PipelineTag[] = [TAG_CLAIMS, TAG_CLINICAL, TAG_LOWER_ENV, TAG_PRODUCTION];

  const pipelines: Pipeline[] = [
    {
      id: PIPELINE_CLINICAL,
      name: 'clinical-lowerenv-to-clickhouse',
      connection_id: CONN_CLINICAL,
      policy_id: POLICY_CLINICAL,
      policy_version: 2,
      sink_id: SINK_CLICKHOUSE,
      target_mode: 'raw',
      drift_policy: 'warn',
      pre_run_freshness_check_enabled: false,
      pre_run_freshness_limit_secs: 900,
      backfill_new_columns: false,
      pending_freshness_discovery_job_id: null,
      pending_freshness_scheduled_for: null,
      pending_freshness_snapshot_at: null,
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
      last_scheduled_at: null,
      schedules: [],
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [
        {
          id: '00000000-0000-4000-8000-000000009101',
          name: 'Refresh Materialized Views',
          sql: 'REFRESH MATERIALIZED VIEW analytics.mv_encounters_daily;\nSYSTEM RELOAD DICTIONARIES;',
          enabled: true,
          timeout_secs: 120,
          on_failure: 'fail_run',
        },
        {
          id: '00000000-0000-4000-8000-000000009102',
          name: 'Grant Analytics Read Role',
          sql: 'GRANT SELECT ON analytics.* TO bi_readers;',
          enabled: true,
          timeout_secs: 60,
          on_failure: 'warn_continue',
        },
      ],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      max_concurrent_partitions: 4,
      run_timeout_secs: 3600,
      partition_timeout_secs: 600,
      stall_timeout_secs: null,
      memory_limit_bytes: null,
      destination_namespace_mode: 'destination_defined',
      destination_namespace_format: null,
      destination_table_prefix: null,
      include_destination_metadata_columns: false,
      dead_letter_policy: {
        mode: 'quarantine_continue',
        max_rejected_rows_per_partition: 500,
        uri_prefix: 's3://clinical-dlq-prod/unbak',
        encryption_key_id: 'dlq-kek',
        encryption_key_version: 3,
      },
      tags: [TAG_CLINICAL, TAG_LOWER_ENV],
      created_by: OPERATOR,
      created_at: '2026-11-19T09:00:00Z',
    },
    {
      id: PIPELINE_CLAIMS,
      name: 'claims-to-iceberg-lake',
      connection_id: CONN_CLAIMS,
      policy_id: POLICY_CLAIMS,
      policy_version: 1,
      sink_id: SINK_ICEBERG,
      target_mode: 'lake',
      drift_policy: 'block_breaking',
      pre_run_freshness_check_enabled: true,
      pre_run_freshness_limit_secs: 900,
      backfill_new_columns: false,
      pending_freshness_discovery_job_id: null,
      pending_freshness_scheduled_for: null,
      pending_freshness_snapshot_at: null,
      schedule_cron: '0 2 * * *',
      schedule_timezone: null,
      schedule_enabled: true,
      next_run_at: '2026-12-15T02:00:00Z',
      last_scheduled_at: null,
      schedules: [
        {
          id: '00000000-0000-4000-8000-000000009301',
          label: 'Daily refresh',
          cron: '0 2 * * *',
          timezone: null,
          enabled: true,
          next_run_at: '2026-12-15T02:00:00Z',
          last_scheduled_at: null,
        },
      ],
      consecutive_failures: 0,
      first_failure_at: null,
      failure_warning_sent_at: null,
      auto_disabled_at: null,
      auto_disable_reason: null,
      failure_warning_count: 20,
      failure_warning_window_hours: 96,
      failure_auto_disable_count: 30,
      failure_auto_disable_window_hours: 168,
      post_job_scripts: [
        {
          id: '00000000-0000-4000-8000-000000009201',
          name: 'Validate Committed Claims Row Count',
          sql: 'SELECT count(*) AS total_claims FROM claims_claims;',
          enabled: true,
          timeout_secs: 90,
          on_failure: 'warn_continue',
        },
      ],
      retry_max_attempts: 5,
      retry_initial_delay_secs: 10,
      retry_max_delay_secs: 300,
      retry_backoff_multiplier: 2,
      max_concurrent_partitions: null,
      run_timeout_secs: null,
      partition_timeout_secs: null,
      stall_timeout_secs: null,
      memory_limit_bytes: null,
      destination_namespace_mode: 'source_defined',
      destination_namespace_format: null,
      destination_table_prefix: null,
      include_destination_metadata_columns: false,
      tags: [TAG_CLAIMS, TAG_PRODUCTION],
      created_by: OPERATOR,
      created_at: '2026-11-14T09:00:00Z',
    },
  ];

  const schemaChanges: SchemaChange[] = [
    {
      id: mockId(ID.schemaChange, 1),
      connection_id: CONN_CLINICAL,
      snapshot_id: SNAP_CLINICAL_DIFF,
      previous_snapshot_id: SNAP_CLINICAL_FULL,
      schema_name: 'dbo',
      table_name: 'Patients',
      column_name: 'legacy_mrn',
      change_kind: 'column_removed',
      severity: 'breaking',
      previous_native_type: 'varchar(32)',
      new_native_type: null,
      previous_logical_type: 'utf8',
      new_logical_type: null,
      previous_nullable: true,
      new_nullable: null,
      previous_is_primary_key: false,
      new_is_primary_key: null,
      details: 'column removed (was varchar(32) NULL)',
      affected_policy_ids: [POLICY_CLINICAL],
      affected_policies: [
        {
          policy_id: POLICY_CLINICAL,
          policy_name: 'Lower-Env Clinical De-ID',
          policy_version: 2,
        },
      ],
      status: 'unresolved',
      resolved_by: null,
      resolved_at: null,
      resolution_note: null,
      detected_at: '2026-12-01T02:00:04Z',
    },
    {
      id: mockId(ID.schemaChange, 2),
      connection_id: CONN_CLINICAL,
      snapshot_id: SNAP_CLINICAL_DIFF,
      previous_snapshot_id: SNAP_CLINICAL_FULL,
      schema_name: 'dbo',
      table_name: 'Patients',
      column_name: 'zip_code',
      change_kind: 'type_changed',
      severity: 'breaking',
      previous_native_type: 'char(5)',
      new_native_type: 'varchar(10)',
      previous_logical_type: 'utf8',
      new_logical_type: 'utf8',
      previous_nullable: true,
      new_nullable: true,
      previous_is_primary_key: false,
      new_is_primary_key: false,
      details: 'type changed from char(5) to varchar(10)',
      affected_policy_ids: [POLICY_CLINICAL],
      affected_policies: [
        {
          policy_id: POLICY_CLINICAL,
          policy_name: 'Lower-Env Clinical De-ID',
          policy_version: 2,
        },
      ],
      status: 'unresolved',
      resolved_by: null,
      resolved_at: null,
      resolution_note: null,
      detected_at: '2026-12-01T02:00:04Z',
    },
    {
      id: mockId(ID.schemaChange, 3),
      connection_id: CONN_CLINICAL,
      snapshot_id: SNAP_CLINICAL_DIFF,
      previous_snapshot_id: SNAP_CLINICAL_FULL,
      schema_name: 'dbo',
      table_name: 'Patients',
      column_name: 'preferred_pronouns',
      change_kind: 'column_added',
      severity: 'non_breaking',
      previous_native_type: null,
      new_native_type: 'varchar(32)',
      previous_logical_type: null,
      new_logical_type: 'utf8',
      previous_nullable: null,
      new_nullable: true,
      previous_is_primary_key: null,
      new_is_primary_key: false,
      details: 'column added (varchar(32) NULL)',
      affected_policy_ids: [],
      affected_policies: [],
      status: 'unresolved',
      resolved_by: null,
      resolved_at: null,
      resolution_note: null,
      detected_at: '2026-12-01T02:00:04Z',
    },
    {
      id: mockId(ID.schemaChange, 4),
      connection_id: CONN_CLINICAL,
      snapshot_id: SNAP_CLINICAL_DIFF,
      previous_snapshot_id: SNAP_CLINICAL_FULL,
      schema_name: 'dbo',
      table_name: 'Encounters',
      column_name: 'telehealth_url',
      change_kind: 'column_added',
      severity: 'non_breaking',
      previous_native_type: null,
      new_native_type: 'varchar(255)',
      previous_logical_type: null,
      new_logical_type: 'utf8',
      previous_nullable: null,
      new_nullable: true,
      previous_is_primary_key: null,
      new_is_primary_key: false,
      details: 'column added (varchar(255) NULL)',
      affected_policy_ids: [],
      affected_policies: [],
      status: 'acknowledged',
      resolved_by: STEWARD,
      resolved_at: '2026-12-01T08:15:00Z',
      resolution_note: 'Non-PHI routing URL excluded by deny-by-default policy.',
      detected_at: '2026-12-01T02:00:04Z',
    },
  ];

  const discoveryJobs: DiscoveryJob[] = [
    {
      id: mockId(ID.discoveryJob, 1),
      connection_id: CONN_CLINICAL,
      status: 'completed',
      trigger_source: 'manual',
      requested_by: OPERATOR,
      lease_owner: 'worker-local-1',
      lease_expires_at: null,
      snapshot_id: SNAP_CLINICAL_DIFF,
      tables_discovered: CLINICAL_TABLES.length,
      suggestions_registered: suggestions.filter((s) => s.snapshot_id === SNAP_CLINICAL_DIFF)
        .length,
      error_detail: null,
      created_at: '2026-12-01T02:00:00Z',
      started_at: '2026-12-01T02:00:01Z',
      finished_at: '2026-12-01T02:00:04Z',
    },
  ];

  const seededPersonalTokens: MockPersonalApiToken[] = [
    {
      id: mockId(ID.apiToken, 1),
      user_id: OPERATOR,
      name: 'nightly-iceberg-ci',
      raw_token: 'unbak_pqt_seeded_nightly_iceberg_ci',
      pqc_key_id: 'pqc-token-v1',
      scopes: ['runs:execute'],
      created_at: '2026-11-28T10:00:00Z',
      last_used_at: '2026-12-23T11:00:00Z',
      expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      revoked_at: null,
    },
    {
      id: mockId(ID.apiToken, 2),
      user_id: OPERATOR,
      name: 'dev-laptop-old',
      raw_token: 'unbak_pqt_seeded_dev_laptop_old',
      pqc_key_id: 'pqc-token-v1',
      scopes: null,
      created_at: '2026-10-02T14:30:00Z',
      last_used_at: null,
      expires_at: '2026-10-09T14:30:00Z',
      revoked_at: '2026-10-05T09:15:00Z',
    },
  ];
  const initialTokens = new Map<string, string>();
  for (const tok of seededPersonalTokens) {
    if (!tok.revoked_at) {
      initialTokens.set(tok.raw_token, tok.user_id);
    }
  }

  const seededSecrets = initialSecrets();
  const slackChannelId = mockId(ID.notificationChannel, 1);
  const webhookChannelId = mockId(ID.notificationChannel, 2);
  const emailChannelId = mockId(ID.notificationChannel, 3);
  const smtpSettings: WorkspaceSmtpSettings = {
    configured: true,
    host: 'smtp.corp.example.com',
    port: 587,
    tls_mode: 'starttls',
    from_address: 'alerts@unbak.example.com',
    username: 'alerts-relay',
    secret_id: null,
    updated_at: '2026-12-01T09:30:00Z',
  };
  const notificationChannels: NotificationChannel[] = [
    {
      id: slackChannelId,
      name: 'Slack #data-platform-ops',
      kind: 'slack_webhook',
      url: 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXX',
      recipients: [],
      events: ['run_failed', 'schema_drift_detected'],
      pipeline_ids: [],
      environments: [],
      enabled: true,
      secret_id: null,
      custom_headers: [],
      payload_properties: [],
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:00:00Z',
    },
    {
      id: webhookChannelId,
      name: 'PagerDuty Security Webhook',
      kind: 'generic_webhook',
      url: 'https://events.pagerduty.example.com/v2/enqueue',
      recipients: [],
      events: ['run_failed', 'run_aborted', 'policy_version_submitted'],
      pipeline_ids: [],
      environments: ['prod-analytics'],
      enabled: true,
      secret_id: SECRET_PAGERDUTY_WEBHOOK,
      custom_headers: [
        {
          name: 'X-Routing-Key',
          value: 'sec-oncall-prod',
          secret_id: null,
          value_prefix: null,
        },
        {
          name: 'Authorization',
          value: null,
          secret_id: SECRET_PAGERDUTY_WEBHOOK,
          value_prefix: 'Bearer ',
        },
      ],
      payload_properties: [
        { key: 'title', value_template: '{event_kind}: {summary}' },
        { key: 'severity', value_template: '{severity}' },
        { key: 'source_url', value_template: '{console_path}' },
      ],
      created_at: '2026-12-02T11:30:00Z',
      updated_at: '2026-12-02T11:30:00Z',
    },
    {
      id: emailChannelId,
      name: 'On-Call Data Ops Email',
      kind: 'email',
      url: '',
      recipients: ['data-oncall@example.com', 'sre-alerts@example.com'],
      events: ['run_failed', 'pipeline_auto_disabled'],
      pipeline_ids: [PIPELINE_CLINICAL],
      environments: [],
      enabled: true,
      secret_id: null,
      custom_headers: [],
      payload_properties: [],
      created_at: '2026-12-03T08:15:00Z',
      updated_at: '2026-12-03T08:15:00Z',
    },
  ];
  const notificationDeliveries: NotificationDelivery[] = [
    {
      id: mockId(ID.notificationDelivery, 4),
      workspace_id: DEFAULT_WORKSPACE_ID,
      channel_id: emailChannelId,
      channel_name: 'On-Call Data Ops Email',
      channel_kind: 'email',
      event_id: '00000000-0000-4000-80ff-000000000004',
      event_kind: 'pipeline_auto_disabled',
      status: 'delivered',
      http_status: 250,
      attempts: 1,
      error_detail: null,
      request_payload_preview: JSON.stringify({
        delivery_id: mockId(ID.notificationDelivery, 4),
        event_id: '00000000-0000-4000-80ff-000000000004',
        event_kind: 'pipeline_auto_disabled',
        subject: '[unbak] [WARNING] pipeline_auto_disabled: Clinical De-ID pipeline paused',
        severity: 'warning',
        console_path: '/pipelines?runId=8f12ab01',
        resource_kind: 'pipeline',
        summary: 'Pipeline clinical-deid auto-disabled after consecutive run failures',
        is_test: false,
      }),
      response_body_snippet: '250 2.0.0 OK queued',
      replayed_from_delivery_id: null,
      is_test: false,
      attempted_at: '2026-12-08T14:22:09Z',
    },
    {
      id: mockId(ID.notificationDelivery, 1),
      workspace_id: DEFAULT_WORKSPACE_ID,
      channel_id: slackChannelId,
      channel_name: 'Slack #data-platform-ops',
      channel_kind: 'slack_webhook',
      event_id: '00000000-0000-4000-80ff-000000000001',
      event_kind: 'run_failed',
      status: 'delivered',
      http_status: 200,
      attempts: 1,
      error_detail: null,
      request_payload_preview: JSON.stringify({
        text: '[Warning] Run 8f12ab01 failed after terminal partition p-003 failure (/pipelines?runId=8f12ab01)',
        blocks: [
          {
            type: 'header',
            text: { type: 'plain_text', text: 'unbak Alert: run_failed', emoji: false },
          },
        ],
      }),
      response_body_snippet: 'ok',
      replayed_from_delivery_id: null,
      is_test: false,
      attempted_at: '2026-12-08T14:22:08Z',
    },
    {
      id: mockId(ID.notificationDelivery, 2),
      workspace_id: DEFAULT_WORKSPACE_ID,
      channel_id: webhookChannelId,
      channel_name: 'PagerDuty Security Webhook',
      channel_kind: 'generic_webhook',
      event_id: '00000000-0000-4000-80ff-000000000002',
      event_kind: 'schema_drift_detected',
      status: 'failed',
      http_status: 502,
      attempts: 4,
      error_detail: 'upstream returned HTTP 502 Bad Gateway',
      request_payload_preview: JSON.stringify({
        delivery_id: mockId(ID.notificationDelivery, 2),
        event_id: '00000000-0000-4000-80ff-000000000002',
        event_kind: 'schema_drift_detected',
        severity: 'warning',
        console_path: '/catalog?view=changes',
        resource_kind: 'snapshot',
        summary: 'Detected 2 schema change(s) (1 breaking) in snapshot "synthetic_ehr_20261208"',
        is_test: false,
      }),
      response_body_snippet: '{"error":"bad_gateway","message":"upstream receiver unavailable"}',
      replayed_from_delivery_id: null,
      is_test: false,
      attempted_at: '2026-12-08T14:15:30Z',
    },
    {
      id: mockId(ID.notificationDelivery, 3),
      workspace_id: DEFAULT_WORKSPACE_ID,
      channel_id: slackChannelId,
      channel_name: 'Slack #data-platform-ops',
      channel_kind: 'slack_webhook',
      event_id: '00000000-0000-4000-80ff-000000000003',
      event_kind: 'policy_version_submitted',
      status: 'delivered',
      http_status: 200,
      attempts: 1,
      error_detail: null,
      request_payload_preview: JSON.stringify({
        text: '[Info] Jordan Steward submitted policy v2 for four-eyes approval (/approvals)',
        blocks: [
          {
            type: 'header',
            text: {
              type: 'plain_text',
              text: 'unbak Alert: policy_version_submitted',
              emoji: false,
            },
          },
        ],
      }),
      response_body_snippet: 'ok',
      replayed_from_delivery_id: null,
      is_test: false,
      attempted_at: '2026-12-08T13:40:12Z',
    },
  ];

  const nowMs = Date.now();
  const adminSeed = MOCK_USERS.find((u) => u.username === 'casey.admin') ?? MOCK_USERS[0]!;
  const seededInvitations: MockUserInvitation[] = [
    {
      id: mockId(ID.user, 901),
      email: 'elena.rostova@acme.io',
      display_name: 'Elena Rostova',
      username: 'elena.rostova',
      roles: ['operator'],
      permission_overrides: [],
      status: 'pending',
      delivery_status: 'email_sent',
      delivery_error: null,
      invited_by: adminSeed.id,
      invited_by_username: adminSeed.username,
      created_at: new Date(nowMs - 3600 * 1000).toISOString(),
      expires_at: new Date(nowMs + 71 * 3600 * 1000).toISOString(),
      redeemed_at: null,
      revoked_at: null,
      last_sent_at: new Date(nowMs - 3600 * 1000).toISOString(),
      raw_token: 'unbak_inv_seed_elena_demo',
    },
    {
      id: mockId(ID.user, 902),
      email: 'marcus.chen@acme.io',
      display_name: 'Marcus Chen',
      username: 'marcus.chen',
      roles: ['approver'],
      permission_overrides: [],
      status: 'pending',
      delivery_status: 'manual_link',
      delivery_error: null,
      invited_by: adminSeed.id,
      invited_by_username: adminSeed.username,
      created_at: new Date(nowMs - 25 * 3600 * 1000).toISOString(),
      expires_at: new Date(nowMs + 47 * 3600 * 1000).toISOString(),
      redeemed_at: null,
      revoked_at: null,
      last_sent_at: null,
      raw_token: 'unbak_inv_seed_marcus_demo',
    },
  ];
  const seededPasswordResets: MockPasswordReset[] = [
    {
      id: mockId(ID.user, 951),
      user_id: adminSeed.id,
      username: adminSeed.username,
      display_name: adminSeed.display_name,
      expires_at: new Date(nowMs + 3600 * 1000).toISOString(),
      used_at: null,
      raw_token: 'unbak_rst_seed_casey_demo',
    },
  ];

  const seededOAuthApplications: MockOAuthApplication[] = [
    {
      id: '9a000000-0000-4000-8000-000000000001',
      name: 'github-actions-deploy',
      description: 'CI/CD deployment workflow for automated dry-runs and pipeline execution',
      client_id: 'unbak_app_9f4c2a1b8e7d',
      client_secret: 'unbak_sec_mock_github_actions_0001',
      previous_client_secret: null,
      previous_secret_expires_at: null,
      scopes: ['runs:execute', 'pipelines:dry_run'],
      token_ttl_minutes: 15,
      created_by: MOCK_USERS[0]!.id,
      created_by_username: MOCK_USERS[0]!.username,
      created_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 14).toISOString(),
      updated_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 14).toISOString(),
      last_used_at: new Date(Date.now() - 1000 * 30).toISOString(),
      revoked_at: null,
    },
    {
      id: '9a000000-0000-4000-8000-000000000002',
      name: 'airflow-nightly-sync',
      description: 'Nightly orchestrator triggering approved de-identification runs',
      client_id: 'unbak_app_3d7e1c4a9b2f',
      client_secret: 'unbak_sec_mock_airflow_nightly_0002',
      previous_client_secret: null,
      previous_secret_expires_at: null,
      scopes: ['runs:execute', 'catalog:read'],
      token_ttl_minutes: 15,
      created_by: MOCK_USERS[0]!.id,
      created_by_username: MOCK_USERS[0]!.username,
      created_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 30).toISOString(),
      updated_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 5).toISOString(),
      last_used_at: new Date(Date.now() - 1000 * 60 * 4).toISOString(),
      revoked_at: null,
    },
    {
      id: '9a000000-0000-4000-8000-000000000003',
      name: 'legacy-ci-runner',
      description: 'Retired read-only catalog polling agent',
      client_id: 'unbak_app_6a1b8e2c5f0d',
      client_secret: 'unbak_sec_mock_legacy_ci_0003',
      previous_client_secret: null,
      previous_secret_expires_at: null,
      scopes: ['catalog:read'],
      token_ttl_minutes: 15,
      created_by: MOCK_USERS[0]!.id,
      created_by_username: MOCK_USERS[0]!.username,
      created_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 60).toISOString(),
      updated_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 12).toISOString(),
      last_used_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 12).toISOString(),
      revoked_at: new Date(Date.now() - 1000 * 60 * 60 * 24 * 12).toISOString(),
    },
  ];

  return {
    users: MOCK_USERS.map((u) => ({
      ...u,
      roles: [...u.roles],
      permission_overrides: u.permission_overrides.map((ov) => ({ ...ov })),
    })),
    invitations: seededInvitations,
    passwordResets: seededPasswordResets,
    roles: createInitialRoles(),
    groups: createInitialGroups(),
    workspaces: [
      {
        id: DEFAULT_WORKSPACE_ID,
        slug: 'default',
        display_name: 'Default Workspace',
        description: 'Primary clinical & production data pipelines',
        status: 'active',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        archived_at: null,
        members: Object.fromEntries(MOCK_USERS.map((u) => [u.id, [...u.roles]])),
        groups: {},
      },
      {
        id: '00000000-0000-0000-0000-000000000002',
        slug: 'finance-analytics',
        display_name: 'Finance Analytics',
        description: 'Isolated financial reporting and billing pipelines',
        status: 'active',
        created_at: '2026-06-15T10:00:00Z',
        updated_at: '2026-06-15T10:00:00Z',
        archived_at: null,
        members: {
          [MOCK_USERS[0]!.id]: ['admin'],
          ...(MOCK_USERS[1] ? { [MOCK_USERS[1].id]: ['operator'] } : {}),
        },
        groups: {},
      },
      {
        id: '00000000-0000-0000-0000-000000000003',
        slug: 'sandbox',
        display_name: 'Sandbox',
        description: 'Non-production experimentation workspace',
        status: 'active',
        created_at: '2026-08-01T09:00:00Z',
        updated_at: '2026-08-01T09:00:00Z',
        archived_at: null,
        members: {
          [MOCK_USERS[0]!.id]: ['admin'],
          ...(MOCK_USERS[1] ? { [MOCK_USERS[1].id]: ['viewer'] } : {}),
        },
        groups: {},
      },
    ] as MockWorkspace[],
    tokens: initialTokens,
    sessions: new Map(),
    personalTokens: seededPersonalTokens,
    oauthApplications: seededOAuthApplications,
    scimTokens: [
      {
        id: '00000000-0000-4000-8910-000000000001',
        name: 'IdP Production',
        token_prefix: 'scim_live_8f2a...',
        created_at: '2026-12-10T14:20:00Z',
        last_used_at: '2026-12-30T04:40:00Z',
        revoked_at: null,
        active: true,
      },
      {
        id: '00000000-0000-4000-8910-000000000002',
        name: 'Rotation Token',
        token_prefix: 'scim_live_c4e9...',
        created_at: '2026-12-28T09:15:00Z',
        last_used_at: null,
        revoked_at: null,
        active: true,
      },
    ],
    scimGroups: [
      {
        id: '00000000-0000-4000-8920-000000000001',
        display_name: 'unbak-admins',
        external_id: 'idp-grp-admins',
        member_count: 1,
        mapped_role: 'admin',
        created_at: '2026-12-10T14:25:00Z',
        updated_at: '2026-12-29T18:00:00Z',
      },
      {
        id: '00000000-0000-4000-8920-000000000002',
        display_name: 'unbak-approvers',
        external_id: 'idp-grp-approvers',
        member_count: 2,
        mapped_role: 'approver',
        created_at: '2026-12-10T14:26:00Z',
        updated_at: '2026-12-30T04:10:00Z',
      },
      {
        id: '00000000-0000-4000-8920-000000000003',
        display_name: 'unbak-operators',
        external_id: 'idp-grp-operators',
        member_count: 1,
        mapped_role: 'operator',
        created_at: '2026-12-10T14:27:00Z',
        updated_at: '2026-12-27T11:30:00Z',
      },
      {
        id: '00000000-0000-4000-8920-000000000004',
        display_name: 'unbak-viewers',
        external_id: 'idp-grp-viewers',
        member_count: 1,
        mapped_role: null,
        created_at: '2026-12-12T10:00:00Z',
        updated_at: '2026-12-20T16:45:00Z',
      },
    ],
    scimActivity: [
      {
        seq: 104,
        timestamp: '2026-12-30T04:40:00Z',
        action: 'scim.user.deactivated',
        event_label: 'User deactivated',
        target: 'sam.contractor@unbak.example.com',
        outcome: 'Account disabled, 2 active sessions revoked',
        actor: 'scim:IdP Production',
      },
      {
        seq: 103,
        timestamp: '2026-12-30T04:10:00Z',
        action: 'scim.group.member_added',
        event_label: 'Group member added',
        target: 'jordan.approver@unbak.example.com',
        outcome: 'Added to unbak-approvers (role: approver)',
        actor: 'scim:IdP Production',
      },
      {
        seq: 102,
        timestamp: '2026-12-29T18:00:00Z',
        action: 'scim.user.created',
        event_label: 'User provisioned',
        target: 'jordan.approver@unbak.example.com',
        outcome: 'Provisioned via SCIM 2.0',
        actor: 'scim:IdP Production',
      },
    ],
    pqc: null,
    pqcInit: null,
    auditEntries: [],
    secrets: seededSecrets,
    connections: initialConnections(),
    sinks: initialSinks(),
    snapshots,
    discoveryJobs,
    catalogs,
    schemaChanges,
    suggestions,
    rulePacks: initialRulePacks(),
    transformPresets: initialTransformPresets(),
    previousTransformPresetConfigs: new Map(),
    unmaskedSamples,
    policies,
    policyVersions,
    approvals,
    pipelineTags,
    pipelines,
    tableWatermarks: [
      {
        pipeline_id: PIPELINE_CLINICAL,
        schema_name: 'dbo',
        table_name: 'Encounters',
        watermark_column: 'admit_date',
        watermark_value: '2026-12-26T18:40:00Z',
        watermark_type: 'timestamp_microsecond',
        last_run_id: null,
        last_delta_rows: 14280,
        updated_at: '2026-12-26T18:40:12Z',
        reset_at: null,
        reset_by: null,
      },
    ],
    runs: [],
    runLogs: new Map(),
    diagnosticRunLogs: new Map(),
    reports: [],
    privacyReports: [],
    lineage: [],
    notificationChannels,
    notificationDeliveries,
    smtpSettings,
    oidcConfig: {
      enabled: false,
      provider_label: null,
      issuer_url: null,
      client_id: null,
      redirect_url: null,
      scopes: [],
      groups_claim: null,
      role_mapping: {},
      cookie_secure: true,
      session_ttl_hours: 12,
      require_sso_auth: false,
    },
    oidcExchangeCodes: new Map(),
    signupSettings: {
      enabled: false,
      allowed_domains: [],
      default_role: 'viewer',
      updated_at: null,
      overridden_by_sso: false,
    },
    auditCount: 0,
  };
}

export function nextAuditId(state: MockState): string {
  state.auditCount += 1;
  return mockId(ID.audit, state.auditCount);
}
