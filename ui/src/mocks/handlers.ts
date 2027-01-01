/**
 * MSW handlers that mirror the control-plane API: the same paths (built from `API_BASE` and the
 * generated route types), the same `Authorization: Bearer` auth, the same granular permission
 * enforcement, real NIST FIPS 203 ML-KEM-768 credential decapsulation, real NIST FIPS 204
 * ML-DSA-65 audit signatures, and the same `{ error: { code, message } }` envelope as
 * `crates/unbak-server/src/api.rs`.
 */
import { http, HttpResponse, type HttpHandler } from 'msw';
import {
  API_BASE,
  type ApiRoute,
  type MethodOf,
  type Operation,
  type SuccessBody,
} from '../api/client';
import { getRunPollIntervalMs } from '../api/hooks';
import { computeMockSimilarColumnGroups } from '../lib/columnSimilarity';
import { formatRunPrivacyReportCsv } from '../lib/export';
import { fkColumnKey, resolvePolicyFkInheritance } from '../lib/fkInheritance';
import {
  defaultNamespaceModeForSink,
  resolveDestinationTarget,
  sinkDefaultNamespace,
  sinkKindFromRecord,
  validateDestinationNamingDraft,
} from '../lib/destinationNaming';
import { buildSubsetGraphPreview } from '../lib/subsetGraph';
import { extractRlikePatterns, validateRowPredicate } from '../lib/rowPredicate';
import { evaluateTemplateRow, parseTemplate } from '../lib/templateParser';
import {
  actionSupportsKeyName,
  applyPresetTransformParams,
  compileRustRegexForJs,
  getConsistentWithFromParams,
  inspectRegexPattern,
  normalizeRowOverride,
  parseTemporalLiteral,
  stripConsistentWithFromParams,
} from '../lib/transformParams';
import type {
  AcceptInvitationRequest,
  AbortRunRequest,
  AddGroupMemberRequest,
  ApiTokenStatus,
  ApiTokenSummary,
  ApprovalDecisionRequest,
  BulkPipelineScheduleError,
  BulkPipelineScheduleRequest,
  BulkPipelineScheduleSkipped,
  ChangePasswordRequest,
  ClassificationLabel,
  ClassificationRulePackRecord,
  ClonePipelineRequest,
  ImportPipelineRequest,
  PipelineExport,
  ClonePolicyRequest,
  ColumnAction,
  ColumnPreviewResult,
  ComplianceReport,
  RunPrivacyReport,
  RunPrivacyReportColumn,
  ConfirmPasswordResetRequest,
  ConnectionTestResponse,
  CreateApiTokenRequest,
  CreateClassificationRulePackRequest,
  CreateConnectionRequest,
  CreateGroupRequest,
  CreateNotificationChannelRequest,
  CreateOAuthApplicationRequest,
  CreatePipelineRequest,
  CreatePipelineTagRequest,
  CreatePolicyRequest,
  CreatePolicyVersionRequest,
  CreateRoleRequest,
  CreateSecretRequest,
  CreateSinkRequest,
  CreateTransformPresetRequest,
  CreateUserInvitationRequest,
  CreateUserRequest,
  CreateWorkspaceRequest,
  SetWorkspaceGroupRolesRequest,
  SetWorkspaceMemberRolesRequest,
  UpdateWorkspaceRequest,
  WorkspaceDetail,
  WorkspaceSummary,
  DeleteSampleDatasetResponse,
  DiscoveryJob,
  EventSeverity,
  GroupMemberSummary,
  ExportedTransformPreset,
  ImportTransformPresetItemResult,
  ImportTransformPresetsRequest,
  ImportTransformPresetsResponse,
  LoginRequest,
  NotificationChannel,
  NotificationDelivery,
  OidcExchangeRequest,
  Permission,
  PermissionOverride,
  Pipeline,
  PipelineHealthCounts,
  PipelineHealthItem,
  PipelineHealthRunOutcome,
  PipelineHealthStatus,
  PipelineScheduleEntry,
  PipelineScheduleEntryInput,
  PipelineScheduleStatus,
  WorkspacePipelineHealthSummaryResponse,
  PipelineSyncRunPoint,
  PipelineSyncSummaryResponse,
  PipelineTableFreshness,
  PipelineTag,
  PipelineTagColor,
  PipelineTimelineCategory,
  PipelineTimelineItem,
  PipelineTimelineResponse,
  PipelineUsageRollup,
  PlannedReadMode,
  Policy,
  PolicyColumnOrigin,
  PolicyColumnRule,
  PolicyInheritanceConflict,
  PolicyInheritanceStatusResponse,
  SyncPolicyWithParentRequest,
  SyncPolicyWithParentResponse,
  TableMode,
  TableSyncStatus,
  PolicyDefinition,
  PolicyEnvironment,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  PolicyPrivacySummaryRequest,
  ColumnPrivacyStatus,
  SeedSampleDatasetResponse,
  SetTableWatermarkRequest,
  SinkPolicyTablesEntry,
  TableWatermark,
  PolicyPrivacySummaryResponse,
  PolicySubsetEstimateRequest,
  PolicySubsetEstimateResponse,
  PolicyVersionState,
  PostJobScript,
  PostJobScriptExecution,
  PostJobScriptInput,
  PqcEncryptedEnvelope,
  ValidateExternalSecretRefRequest,
  ValidatePredicateRequest,
  ValidatePredicateResponse,
  PreviewRow,
  PreviewRowCell,
  PreviewSamplePair,
  PreviewSampleSource,
  ProbeStepResult,
  PropagatePolicyDraftResult,
  PropagateTransformPresetRequest,
  PropagateTransformPresetResponse,
  RealtimeEvent,
  RealtimeEventKind,
  RealtimeEventRouteContext,
  RecommendedColumnRule,
  ResetPasswordRequest,
  ApplyDriftColumnOverride,
  ApplySchemaChangesToDraftRequest,
  DriftPreviewRow,
  PreviewSchemaChangesForDraftRequest,
  ResolveSchemaChangeRequest,
  RetryFailedPartitionsRequest,
  ReviewClassificationRequest,
  RoleRecord,
  RotatePqcKeysRequest,
  RotateSecretRequest,
  Run,
  RunLogEntry,
  RunLogLevel,
  RunLogsResponse,
  RunPartition,
  RuntimeEnvironmentSettingEntry,
  RuntimeEnvironmentSettingsResponse,
  SecretRef,
  SecretUsageRef,
  SensitivityRecommendationGroup,
  SetGroupRolesRequest,
  SignupRequest,
  ClearPipelineRequest,
  StartRunRequest,
  SubsetEstimateProvenance,
  SubsetEstimateRole,
  TablePrivacySummary,
  TableSubsetEstimate,
  TestNotificationChannelDraftRequest,
  TestNotificationChannelDraftResponse,
  TestWorkspaceSmtpSettingsRequest,
  TestWorkspaceSmtpSettingsResponse,
  TestConnectionRequest,
  TestSinkRequest,
  TransformParams,
  TransformPresetExportBundle,
  TransformPresetOccurrence,
  TransformPresetRecord,
  TransformPresetUsage,
  UnmaskSampleRequest,
  UpdateClassificationRulePackRequest,
  UpdateConnectionRequest,
  UpdateGroupRequest,
  UpdateNotificationChannelRequest,
  UpdatePipelineRequest,
  UpdatePipelineScheduleRequest,
  UpdatePipelineTagRequest,
  RotateOAuthApplicationSecretRequest,
  UpdateOAuthApplicationRequest,
  OAuthApplicationSummary,
  UpdatePolicyRequest,
  UpdateRoleRequest,
  UpdateRuntimeEnvironmentSettingRequest,
  UpdateSecretRequest,
  UpdateSinkRequest,
  UpdateTransformPresetRequest,
  UpdateUserRequest,
  UpdateWorkspaceSignupSettingsRequest,
  UpdateWorkspaceSmtpSettingsRequest,
  UsageSummaryResponse,
  RequestPasswordResetRequest,
  UserGroupRecord,
  UserProfile,
  WorkerFleetStatus,
  WorkerStatus,
  TableUsageRollup,
} from '../api/types';
import { isValidTimeZone, validateCronExpression } from '../lib/cron';
import { toCsv } from '../lib/export';
import {
  base64ToBytes,
  bytesToBase64,
  PQC_CREDENTIAL_ENVELOPE_ALGORITHM,
  PQC_KEM_ALGORITHM,
  PQC_SIG_ALGORITHM,
  sha256Hex,
} from '../lib/pqcCommon';
import { verifyAuditEntrySignature } from '../lib/pqcDsa';
import {
  decapsulatePassword,
  generateMlDsa65Keypair,
  generateMlKem768Keypair,
} from '../lib/pqcMock';
import { publishMockRealtimePacket, subscribeMockStateSync } from '../lib/realtime/mockRealtimeBus';
import {
  appendMockAuditEntry,
  createInitialMockState,
  DEFAULT_WORKSPACE_ID,
  type MockWorkspace,
  definitionHash,
  ensureMockPqc,
  GENESIS_AUDIT_HASH,
  getLowerEnvForbiddenActions,
  isLowerEnvActionForbiddenWithParams,
  hasFullAdminPermissions,
  type MockOAuthApplication,
  MOCK_ID_KIND,
  nextAuditId,
  nextMockId,
  PERMISSION_CATALOG,
  pqcPublicKeysDto,
  recommendedV1Action,
  resolveEffectivePermissions,
  toProfile,
  toPublicInvitation,
  validatePolicyDefinition,
  validateTransformParams,
  type MockPqcKeyRuntime,
  type MockState,
} from './data';

let state: MockState = createInitialMockState();
let mockEventSeq = 0;

interface MockStateSyncSnapshot {
  users: MockState['users'];
  roles: MockState['roles'];
  pqc: MockPqcKeyRuntime | null;
  auditEntries: MockState['auditEntries'];
  auditCount: number;
  secrets: MockState['secrets'];
  connections: MockState['connections'];
  sinks: MockState['sinks'];
  snapshots: MockState['snapshots'];
  discoveryJobs: MockState['discoveryJobs'];
  catalogs: [string, NonNullable<ReturnType<MockState['catalogs']['get']>>][];
  schemaChanges: MockState['schemaChanges'];
  suggestions: MockState['suggestions'];
  rulePacks: MockState['rulePacks'];
  transformPresets: MockState['transformPresets'];
  policies: MockState['policies'];
  policyVersions: MockState['policyVersions'];
  approvals: MockState['approvals'];
  pipelines: MockState['pipelines'];
  tableWatermarks?: MockState['tableWatermarks'];
  runs: MockState['runs'];
  runLogs: [string, NonNullable<ReturnType<MockState['runLogs']['get']>>][];
  reports: MockState['reports'];
  privacyReports: MockState['privacyReports'];
  lineage: MockState['lineage'];
  notificationChannels: MockState['notificationChannels'];
  notificationDeliveries: MockState['notificationDeliveries'];
  smtpSettings: MockState['smtpSettings'];
  signupSettings?: MockState['signupSettings'];
}

function serializeStateSync(): MockStateSyncSnapshot {
  return {
    users: state.users.map((u) => ({
      ...u,
      roles: [...u.roles],
      permission_overrides: u.permission_overrides.map((ov) => ({ ...ov })),
    })),
    roles: state.roles.map((r) => ({ ...r, permissions: [...r.permissions] })),
    pqc: state.pqc
      ? {
          ...state.pqc,
          kemSummary: { ...state.pqc.kemSummary },
          auditSummary: { ...state.pqc.auditSummary },
          tokenSummary: { ...state.pqc.tokenSummary },
          retiredSigningKeys: state.pqc.retiredSigningKeys.map((k) => ({ ...k })),
          pendingChallenges: new Map(state.pqc.pendingChallenges),
          seenEnvelopes: new Map(state.pqc.seenEnvelopes),
        }
      : null,
    auditEntries: state.auditEntries.map((e) => ({ ...e })),
    auditCount: state.auditCount,
    secrets: state.secrets.map((s) => ({ ...s })),
    connections: state.connections.map((c) => ({ ...c })),
    sinks: state.sinks.map((s) => ({ ...s })),
    snapshots: state.snapshots.map((s) => ({ ...s })),
    discoveryJobs: state.discoveryJobs.map((j) => ({ ...j })),
    catalogs: [...state.catalogs.entries()].map(([id, cat]) => [
      id,
      {
        ...cat,
        tables: cat.tables.map((t) => ({
          ...t,
          columns: t.columns.map((col) => ({ ...col })),
          foreign_keys: t.foreign_keys.map((fk) => ({ ...fk })),
        })),
      },
    ]),
    suggestions: state.suggestions.map((s) => ({ ...s })),
    schemaChanges: state.schemaChanges.map((sc) => ({
      ...sc,
      affected_policies: sc.affected_policies.map((p) => ({ ...p })),
    })),
    rulePacks: state.rulePacks.map((p) => ({
      ...p,
      rules: p.rules.map((r) => ({
        ...r,
        preferred_types: [...(r.preferred_types ?? [])],
        required_types: [...(r.required_types ?? [])],
      })),
    })),
    transformPresets: state.transformPresets.map((p) => ({
      ...p,
      transform_params: p.transform_params ? { ...p.transform_params } : null,
    })),
    policies: state.policies.map((p) => ({ ...p })),
    policyVersions: state.policyVersions.map((pv) => ({ ...pv })),
    approvals: state.approvals.map((a) => ({ ...a })),
    pipelines: state.pipelines.map((p) => ({ ...p })),
    tableWatermarks: state.tableWatermarks.map((w) => ({ ...w })),
    runs: state.runs.map((r) => ({ ...r, partitions: r.partitions.map((p) => ({ ...p })) })),
    runLogs: [...state.runLogs.entries()].map(([id, buf]) => [
      id,
      {
        entries: buf.entries.map((e) => ({ ...e })),
        truncated: buf.truncated,
        droppedCount: buf.droppedCount,
      },
    ]),
    reports: state.reports.map((r) => ({ ...r })),
    privacyReports: state.privacyReports.map((r) => ({
      ...r,
      rank_counts: { ...r.rank_counts },
      columns: r.columns.map((c) => ({ ...c })),
    })),
    lineage: state.lineage.map((l) => ({ ...l })),
    notificationChannels: state.notificationChannels.map((c) => ({
      ...c,
      recipients: [...(c.recipients ?? [])],
      events: [...c.events],
      pipeline_ids: [...(c.pipeline_ids ?? [])],
      environments: [...(c.environments ?? [])],
    })),
    notificationDeliveries: state.notificationDeliveries.map((d) => ({ ...d })),
    smtpSettings: { ...state.smtpSettings },
    signupSettings: {
      ...state.signupSettings,
      allowed_domains: [...state.signupSettings.allowed_domains],
    },
  };
}

function applyStateSync(raw: unknown, revokedUserIds: readonly string[]): void {
  if (!raw || typeof raw !== 'object') return;
  const snap = raw as MockStateSyncSnapshot;
  state.users = snap.users;
  state.roles = snap.roles;
  if (snap.pqc) {
    state.pqc = snap.pqc;
    state.pqcInit = Promise.resolve(snap.pqc);
  }
  state.auditEntries = snap.auditEntries;
  state.auditCount = snap.auditCount;
  if (Array.isArray(snap.secrets)) {
    state.secrets = snap.secrets;
  }
  state.connections = snap.connections;
  state.sinks = snap.sinks;
  state.snapshots = snap.snapshots;
  state.discoveryJobs = snap.discoveryJobs ?? [];
  if (Array.isArray(snap.catalogs)) {
    state.catalogs = new Map(snap.catalogs);
  }
  state.suggestions = snap.suggestions;
  if (Array.isArray(snap.schemaChanges)) {
    state.schemaChanges = snap.schemaChanges;
  }
  if (Array.isArray(snap.rulePacks)) {
    state.rulePacks = snap.rulePacks;
  }
  if (Array.isArray(snap.transformPresets)) {
    state.transformPresets = snap.transformPresets;
  }
  state.policies = snap.policies;
  state.policyVersions = snap.policyVersions;
  state.approvals = snap.approvals;
  state.pipelines = snap.pipelines;
  if (Array.isArray(snap.tableWatermarks)) {
    state.tableWatermarks = snap.tableWatermarks;
  }
  state.runs = snap.runs;
  if (Array.isArray(snap.runLogs)) {
    state.runLogs = new Map(snap.runLogs);
  }
  state.reports = snap.reports;
  state.privacyReports = snap.privacyReports;
  state.lineage = snap.lineage;
  if (Array.isArray(snap.notificationChannels)) {
    state.notificationChannels = snap.notificationChannels;
  }
  if (Array.isArray(snap.notificationDeliveries)) {
    state.notificationDeliveries = snap.notificationDeliveries;
  }
  if (snap.smtpSettings) {
    state.smtpSettings = { ...snap.smtpSettings };
  }
  if (snap.signupSettings) {
    state.signupSettings = {
      ...snap.signupSettings,
      allowed_domains: [...snap.signupSettings.allowed_domains],
    };
  }
  for (const uid of revokedUserIds) {
    revokeUserTokens(uid);
  }
}

subscribeMockStateSync(applyStateSync);

const EVENT_SCREEN: Record<RealtimeEventKind, string> = {
  connection_created: 'connections',
  connection_updated: 'connections',
  connection_deleted: 'connections',
  sink_created: 'connections',
  sink_updated: 'connections',
  sink_deleted: 'connections',
  snapshot_discovered: 'connections',
  discovery_job_updated: 'connections',
  probe_job_updated: 'connections',
  schema_drift_detected: 'catalog',
  schema_drift_breaking: 'catalog',
  schema_drift_non_breaking: 'catalog',
  catalog_doc_updated: 'catalog',
  classification_reviewed: 'classifications',
  classification_rule_pack_created: 'classifications',
  classification_rule_pack_updated: 'classifications',
  classification_rule_pack_deleted: 'classifications',
  sample_unmasked: 'classifications',
  policy_created: 'policies',
  policy_updated: 'policies',
  policy_archived: 'policies',
  policy_restored: 'policies',
  policy_version_created: 'policies',
  policy_version_submitted: 'approvals',
  policy_version_approved: 'approvals',
  policy_version_rejected: 'approvals',
  transform_preset_created: 'policies',
  transform_preset_updated: 'policies',
  transform_preset_deleted: 'policies',
  pipeline_created: 'pipelines',
  pipeline_updated: 'pipelines',
  pipeline_deleted: 'pipelines',
  pipeline_failure_warning: 'pipelines',
  pipeline_auto_disabled: 'pipelines',
  run_started: 'pipelines',
  run_updated: 'pipelines',
  run_committed: 'pipelines',
  run_failed: 'pipelines',
  run_aborted: 'pipelines',
  user_created: 'users',
  user_updated: 'users',
  user_deleted: 'users',
  user_password_reset: 'users',
  user_sessions_revoked: 'users',
  role_created: 'users',
  role_updated: 'users',
  role_deleted: 'users',
  group_created: 'users',
  group_updated: 'users',
  group_deleted: 'users',
  workspace_created: 'users',
  workspace_updated: 'users',
  workspace_membership_updated: 'users',
  key_created: 'keys',
  key_updated: 'keys',
  key_deleted: 'keys',
  key_rotated: 'keys',
  pqc_keys_rotated: 'security',
  notification_channel_created: 'security',
  notification_channel_updated: 'security',
  notification_channel_deleted: 'security',
  notification_delivery_recorded: 'security',
  worker_fleet_updated: 'security',
};

function computeMockSecretUsedBy(secretId: string): SecretUsageRef[] {
  const secret = state.secrets.find((s) => s.id === secretId);
  const refs: SecretUsageRef[] = [
    ...state.connections
      .filter((conn) => conn.secret_id === secretId || conn.ssh_tunnel_secret_id === secretId)
      .map((conn) => ({
        resource_kind: 'connection',
        resource_id: conn.id,
        resource_name: conn.name,
      })),
    ...state.sinks
      .filter((sink) => sink.secret_id === secretId || sink.ssh_tunnel_secret_id === secretId)
      .map((sink) => ({
        resource_kind: 'sink',
        resource_id: sink.id,
        resource_name: sink.name,
      })),
    ...state.notificationChannels
      .filter((ch) => ch.secret_id === secretId)
      .map((ch) => ({
        resource_kind: 'notification_channel',
        resource_id: ch.id,
        resource_name: ch.name,
      })),
    ...(state.smtpSettings.configured && state.smtpSettings.secret_id === secretId
      ? [
          {
            resource_kind: 'smtp_settings',
            resource_id: 'workspace',
            resource_name: `Workspace SMTP Relay (${state.smtpSettings.host ?? 'smtp'})`,
          },
        ]
      : []),
  ];
  if (secret) {
    const seenPolicies = new Set<string>();
    for (const pv of state.policyVersions) {
      const referencesKey = pv.definition.tables.some((t) =>
        t.columns.some((c) => c.key_name === secret.name),
      );
      if (referencesKey && !seenPolicies.has(pv.policy_id)) {
        seenPolicies.add(pv.policy_id);
        const policy = state.policies.find((p) => p.id === pv.policy_id);
        refs.push({
          resource_kind: 'policy',
          resource_id: pv.policy_id,
          resource_name: policy?.name ?? pv.policy_id,
        });
      }
    }
  }
  refs.sort(
    (a, b) =>
      a.resource_kind.localeCompare(b.resource_kind) ||
      a.resource_name.localeCompare(b.resource_name) ||
      a.resource_id.localeCompare(b.resource_id),
  );
  return refs;
}

function emitMockEvent(
  caller: UserProfile,
  opts: {
    kind: RealtimeEventKind;
    resourceKind: string;
    resourceId: string;
    parentId?: string | null;
    routeContext?: RealtimeEventRouteContext | null;
    summary: string;
    severity: EventSeverity;
    affectedUserIds?: readonly string[];
    revokedUserIds?: readonly string[];
    excludeOriginTabFromRevocation?: boolean;
    revocationReason?: string;
    updatedProfiles?: readonly UserProfile[];
  },
): void {
  mockEventSeq += 1;
  const event: RealtimeEvent = {
    id: `00000000-0000-4000-8fff-${mockEventSeq.toString(16).padStart(12, '0')}`,
    seq: mockEventSeq,
    occurred_at: new Date().toISOString(),
    kind: opts.kind,
    screen: EVENT_SCREEN[opts.kind],
    actor_id: caller.id,
    actor_username: caller.username,
    actor_role: primaryRoleOf(caller),
    resource_kind: opts.resourceKind,
    resource_id: opts.resourceId,
    parent_id: opts.parentId ?? null,
    ...(opts.routeContext ? { route_context: opts.routeContext } : {}),
    summary: opts.summary,
    affected_user_ids: opts.affectedUserIds ? [...opts.affectedUserIds] : null,
    severity: opts.severity,
  };
  publishMockRealtimePacket({
    event,
    stateSync: serializeStateSync(),
    revokedUserIds: opts.revokedUserIds,
    excludeOriginTabFromRevocation: opts.excludeOriginTabFromRevocation,
    revocationReason: opts.revocationReason,
    updatedProfiles: opts.updatedProfiles,
  });
}

const pendingMockTimers = new Set<ReturnType<typeof setTimeout>>();

function scheduleMockTask(fn: () => void, delayMs: number): void {
  const timer = setTimeout(() => {
    pendingMockTimers.delete(timer);
    fn();
  }, delayMs);
  pendingMockTimers.add(timer);
}

const mockRunTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearMockRunTimer(runId: string): void {
  const timer = mockRunTimers.get(runId);
  if (timer !== undefined) {
    clearTimeout(timer);
    mockRunTimers.delete(runId);
  }
}

function clearAllMockRunTimers(): void {
  for (const timer of mockRunTimers.values()) {
    clearTimeout(timer);
  }
  mockRunTimers.clear();
}

function scheduleMockRunProgress(runId: string, caller: UserProfile): void {
  clearMockRunTimer(runId);
  const delayMs = Math.max(1, getRunPollIntervalMs());
  const timer = setTimeout(() => {
    mockRunTimers.delete(runId);
    const run = state.runs.find((r) => r.id === runId);
    if (!run || run.status === 'committed' || run.status === 'aborted') {
      return;
    }
    const transition = advanceRun(run);
    if (transition === 'committed') {
      emitMockEvent(caller, {
        kind: 'run_committed',
        resourceKind: 'run',
        resourceId: run.id,
        parentId: run.pipeline_id ?? null,
        summary: `Run ${run.id.slice(-8)} committed (${run.rows_out.toLocaleString()} rows)`,
        severity: 'success',
      });
    } else if (transition === 'progressed') {
      emitMockEvent(caller, {
        kind: 'run_updated',
        resourceKind: 'run',
        resourceId: run.id,
        parentId: run.pipeline_id ?? null,
        summary: `Run ${run.id.slice(-8)} progressed (${run.rows_out.toLocaleString()} rows)`,
        severity: 'info',
      });
      scheduleMockRunProgress(runId, caller);
    }
  }, delayMs);
  mockRunTimers.set(runId, timer);
}

function createDefaultMockWorkers(): WorkerStatus[] {
  const now = Date.now();
  return [
    {
      worker_id: 'worker-prod-east-1',
      zone: 'us-east-vpc',
      status: 'online',
      first_seen_at: new Date(now - (4 * 3600 + 18 * 60) * 1000).toISOString(),
      last_seen_at: new Date(now - 2_000).toISOString(),
      uptime_secs: 4 * 3600 + 18 * 60,
      activity_kind: 'discovery',
      active_job_id: 'disc-prod-postgres',
      default_memory_limit_bytes: 64 * 1024 * 1024,
      effective_memory_ceiling_bytes: 64 * 1024 * 1024,
    },
    {
      worker_id: 'worker-prod-east-2',
      zone: null,
      status: 'online',
      first_seen_at: new Date(now - (4 * 3600 + 12 * 60) * 1000).toISOString(),
      last_seen_at: new Date(now - 1_000).toISOString(),
      uptime_secs: 4 * 3600 + 12 * 60,
      activity_kind: 'idle',
      active_job_id: null,
      default_memory_limit_bytes: 64 * 1024 * 1024,
      effective_memory_ceiling_bytes: 64 * 1024 * 1024,
    },
  ];
}

let mockWorkers: WorkerStatus[] = createDefaultMockWorkers();

interface MockRuntimeSettingOverride {
  value: unknown;
  updated_at: string;
  updated_by: string | null;
}

const MAX_MOCK_EXPORT_BYTES = 100 * 1024 * 1024;
const MAX_MOCK_LONG_POLL_TIMEOUT_SECS = 300;
const MAX_MOCK_SESSION_INACTIVITY_TIMEOUT_SECS = 86_400;
const MAX_MOCK_SESSION_MAX_LENGTH_HOURS = 168;

let mockRuntimeSettingOverrides = new Map<string, MockRuntimeSettingOverride>();

function buildMockRuntimeSettingsResponse(): RuntimeEnvironmentSettingsResponse {
  const mkLive = (
    base: Omit<
      RuntimeEnvironmentSettingEntry,
      'effective_value' | 'source' | 'reload_mode' | 'updated_at' | 'updated_by'
    >,
  ): RuntimeEnvironmentSettingEntry => {
    const override = mockRuntimeSettingOverrides.get(base.key);
    if (override) {
      return {
        ...base,
        effective_value: override.value,
        source: 'override',
        reload_mode: 'live',
        updated_at: override.updated_at,
        updated_by: override.updated_by,
      };
    }
    if (base.startup_value !== null && base.startup_value !== undefined) {
      return {
        ...base,
        effective_value: base.startup_value,
        source: 'startup',
        reload_mode: 'live',
        updated_at: null,
        updated_by: null,
      };
    }
    return {
      ...base,
      effective_value: base.default_value,
      source: 'default',
      reload_mode: 'live',
      updated_at: null,
      updated_by: null,
    };
  };

  const mkStartup = (
    base: Omit<
      RuntimeEnvironmentSettingEntry,
      'effective_value' | 'source' | 'reload_mode' | 'updated_at' | 'updated_by'
    >,
  ): RuntimeEnvironmentSettingEntry => ({
    ...base,
    effective_value:
      base.startup_value !== null && base.startup_value !== undefined
        ? base.startup_value
        : base.default_value,
    source: base.startup_value !== null && base.startup_value !== undefined ? 'startup' : 'default',
    reload_mode: 'restart_only',
    updated_at: null,
    updated_by: null,
  });

  return {
    settings: [
      mkLive({
        key: 'public_url',
        category: 'security',
        description:
          'Canonical public origin used when generating invitation and password-reset email links.',
        value_type: 'string',
        dev_only: false,
        unit: null,
        default_value: null,
        startup_value: null,
      }),
      mkLive({
        key: 'probe_allow_private_networks',
        category: 'network',
        description:
          'Allow outbound connection/sink/webhook probes to reach RFC1918 and RFC4193 private network addresses.',
        value_type: 'boolean',
        dev_only: false,
        unit: null,
        default_value: false,
        startup_value: null,
      }),
      mkLive({
        key: 'probe_allow_loopback',
        category: 'network',
        description:
          'Allow outbound probes to target loopback (127.0.0.0/8, ::1) addresses. Dev-only; never enable in production.',
        value_type: 'boolean',
        dev_only: true,
        unit: null,
        default_value: false,
        startup_value: null,
      }),
      mkLive({
        key: 'audit_export_max_bytes',
        category: 'audit',
        description: 'Maximum response payload size in bytes for audit log export downloads.',
        value_type: 'integer',
        dev_only: false,
        unit: 'bytes',
        default_value: 10_485_760,
        startup_value: null,
      }),
      mkLive({
        key: 'usage_export_max_bytes',
        category: 'audit',
        description: 'Maximum response payload size in bytes for usage report export downloads.',
        value_type: 'integer',
        dev_only: false,
        unit: 'bytes',
        default_value: 10_485_760,
        startup_value: null,
      }),
      mkLive({
        key: 'probe_long_poll_timeout_secs',
        category: 'network',
        description:
          'Maximum duration in seconds that worker probe long-poll requests wait before returning.',
        value_type: 'integer',
        dev_only: false,
        unit: 'seconds',
        default_value: 30,
        startup_value: null,
      }),
      mkLive({
        key: 'session_inactivity_timeout_secs',
        category: 'security',
        description:
          'Idle timeout in seconds before interactive user sessions expire automatically (0 disables idle logoff).',
        value_type: 'integer',
        dev_only: false,
        unit: 'seconds',
        default_value: 0,
        startup_value: null,
      }),
      mkLive({
        key: 'session_max_length_hours',
        category: 'security',
        description:
          'Maximum absolute lifetime in hours for newly minted interactive user sessions.',
        value_type: 'integer',
        dev_only: false,
        unit: 'hours',
        default_value: 12,
        startup_value: null,
      }),
      mkStartup({
        key: 'cors_origins',
        category: 'security',
        description: 'Allowed CORS origins bound at router startup (restart required to change).',
        value_type: 'string_list',
        dev_only: false,
        unit: null,
        default_value: [],
        startup_value: ['https://console.acme.io'],
      }),
      mkStartup({
        key: 'bind',
        category: 'network',
        description:
          'Socket address that the HTTP listener is bound to (restart required to change).',
        value_type: 'string',
        dev_only: false,
        unit: null,
        default_value: '0.0.0.0:8080',
        startup_value: '0.0.0.0:8080',
      }),
      mkStartup({
        key: 'allowed_backup_dir',
        category: 'security',
        description:
          'Filesystem root permitted for local backup files (restart required to change).',
        value_type: 'string',
        dev_only: false,
        unit: null,
        default_value: null,
        startup_value: '/var/lib/unbak/backups',
      }),
      mkStartup({
        key: 'request_timeout',
        category: 'network',
        description:
          'HTTP request timeout in seconds bound in router middleware (restart required to change).',
        value_type: 'integer',
        dev_only: false,
        unit: 'seconds',
        default_value: 30,
        startup_value: 30,
      }),
      mkStartup({
        key: 'login_request_timeout',
        category: 'security',
        description:
          'HTTP request timeout in seconds for authentication endpoints (restart required to change).',
        value_type: 'integer',
        dev_only: false,
        unit: 'seconds',
        default_value: 10,
        startup_value: 10,
      }),
    ],
  };
}

function validateAndNormalizeMockRuntimeSetting(key: string, raw: unknown): unknown {
  switch (key) {
    case 'public_url': {
      if (raw === null || raw === undefined) return null;
      if (typeof raw !== 'string') {
        throw badRequest('public_url must be a string or null');
      }
      const trimmed = raw.trim().replace(/\/+$/, '');
      if (!trimmed) return null;
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw badRequest(
          'public_url must be a valid http:// or https:// origin (for example https://console.example.com)',
        );
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw badRequest('public_url must use http:// or https://');
      }
      if (parsed.username || parsed.password) {
        throw badRequest('public_url must not contain embedded credentials');
      }
      if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
        throw badRequest('public_url must be an origin without a path, query string, or fragment');
      }
      return parsed.origin;
    }
    case 'probe_allow_private_networks':
    case 'probe_allow_loopback': {
      if (typeof raw === 'boolean') return raw;
      if (typeof raw === 'string') {
        const normalized = raw.trim().toLowerCase();
        if (normalized === 'true') return true;
        if (normalized === 'false') return false;
      }
      throw badRequest(`${key} must be a boolean`);
    }
    case 'audit_export_max_bytes':
    case 'usage_export_max_bytes': {
      const parsed =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_MOCK_EXPORT_BYTES) {
        throw badRequest(`${key} must be between 1 and ${MAX_MOCK_EXPORT_BYTES} bytes`);
      }
      return parsed;
    }
    case 'probe_long_poll_timeout_secs': {
      const parsed =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_MOCK_LONG_POLL_TIMEOUT_SECS) {
        throw badRequest(`${key} must be between 1 and ${MAX_MOCK_LONG_POLL_TIMEOUT_SECS} seconds`);
      }
      return parsed;
    }
    case 'session_inactivity_timeout_secs': {
      const parsed =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
      if (
        !Number.isSafeInteger(parsed) ||
        parsed < 0 ||
        parsed > MAX_MOCK_SESSION_INACTIVITY_TIMEOUT_SECS
      ) {
        throw badRequest(
          `${key} must be an integer between 0 and ${MAX_MOCK_SESSION_INACTIVITY_TIMEOUT_SECS} seconds (0 disables idle logoff)`,
        );
      }
      return parsed;
    }
    case 'session_max_length_hours': {
      const parsed =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
      if (
        !Number.isSafeInteger(parsed) ||
        parsed < 1 ||
        parsed > MAX_MOCK_SESSION_MAX_LENGTH_HOURS
      ) {
        throw badRequest(
          `${key} must be an integer between 1 and ${MAX_MOCK_SESSION_MAX_LENGTH_HOURS} hours`,
        );
      }
      return parsed;
    }
    case 'bind':
    case 'cors_origins':
    case 'allowed_backup_dir':
    case 'request_timeout':
    case 'login_request_timeout':
      throw badRequest(`setting \`${key}\` is restart-only and cannot be modified at runtime`);
    default:
      throw notFound('runtime_setting', key);
  }
}

/**
 * Override the mock worker fleet list in unit tests.
 * @testOnly
 */
export function setMockWorkers(workers: WorkerStatus[]): void {
  mockWorkers = workers.map((w) => ({ ...w }));
}

/**
 * Reset all in-memory mock state, timers, workers, and event counters between unit tests.
 * @testOnly
 */
export function resetMockState(): void {
  for (const timer of pendingMockTimers) {
    clearTimeout(timer);
  }
  pendingMockTimers.clear();
  clearAllMockRunTimers();
  state = createInitialMockState();
  mockWorkers = createDefaultMockWorkers();
  mockRuntimeSettingOverrides = new Map();
  mockEventSeq = 0;
}

function registerMockInteractiveSession(
  rawToken: string,
  userId: string,
  options?: {
    device?: string;
    clientIp?: string | null;
    createdAt?: string;
    lastSeenAt?: string;
    expiresAt?: string;
  },
): void {
  const nowMs = Date.now();
  const createdAt = options?.createdAt ?? new Date(nowMs).toISOString();
  const lastSeenAt = options?.lastSeenAt ?? createdAt;
  const expiresAt = options?.expiresAt ?? new Date(nowMs + 12 * 3600 * 1000).toISOString();
  state.sessions.set(rawToken, {
    id: nextMockId(MOCK_ID_KIND.session),
    user_id: userId,
    raw_token: rawToken,
    device: options?.device ?? 'Chrome 134 on macOS',
    client_ip: options?.clientIp === undefined ? '127.0.0.1' : options.clientIp,
    created_at: createdAt,
    last_seen_at: lastSeenAt,
    expires_at: expiresAt,
  });
}

/**
 * Issue a mock bearer token without going through the login form (tests only).
 * @testOnly
 */
export function issueMockSession(
  username: string,
  options?: {
    device?: string;
    clientIp?: string | null;
    createdAt?: string;
    lastSeenAt?: string;
    expiresAt?: string;
  },
): { accessToken: string; user: UserProfile } {
  const u = state.users.find((candidate) => candidate.username === username);
  if (!u) throw new Error(`unknown mock user ${username}`);
  const token = `unbak_pqt_mock_${username}_${state.tokens.size + 1}`;
  state.tokens.set(token, u.id);
  registerMockInteractiveSession(token, u.id, options);
  return { accessToken: token, user: toProfile(u, state) };
}

class MockHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const unauthorized = (detail: string) =>
  new MockHttpError(401, 'unauthorized', `authentication failed: ${detail}`);
const forbidden = (detail: string) =>
  new MockHttpError(403, 'forbidden', `access denied: ${detail}`);
const notFound = (resource: string, id: string) =>
  new MockHttpError(404, 'not_found', `${resource} \`${id}\` not found`);
const conflict = (detail: string) => new MockHttpError(409, 'conflict', `conflict: ${detail}`);
const badRequest = (detail: string) =>
  new MockHttpError(400, 'bad_request', `bad request: ${detail}`);
const validation = (detail: string) =>
  new MockHttpError(422, 'validation_error', `validation error: ${detail}`);
const invalidRowFilter = (detail: string) =>
  new MockHttpError(422, 'invalid_row_filter', `invalid row filter: ${detail}`);

function validateMockRulePack(
  name: string,
  rules:
    | readonly {
        id: string;
        name_pattern: string;
        base_score: number;
        type_match_bonus?: number;
      }[]
    | undefined,
): void {
  if (!name) {
    throw badRequest('rule pack name must be non-empty');
  }
  if (!rules || rules.length === 0) {
    throw badRequest('rule pack must contain at least one rule');
  }
  const seenIds = new Set<string>();
  for (const rule of rules) {
    const id = rule.id?.trim() ?? '';
    if (!id) {
      throw badRequest('every rule must have a non-empty rule id');
    }
    const normalizedId = id.toLowerCase();
    if (seenIds.has(normalizedId)) {
      throw badRequest(`rule \`${id}\`: duplicate rule id within pack`);
    }
    seenIds.add(normalizedId);
    if (!rule.name_pattern?.trim()) {
      throw badRequest(`rule \`${id}\`: name_pattern must be non-empty`);
    }
    if (
      typeof rule.base_score !== 'number' ||
      !Number.isFinite(rule.base_score) ||
      rule.base_score < 0 ||
      rule.base_score > 1
    ) {
      throw badRequest(`rule \`${id}\`: base_score must be between 0.0 and 1.0`);
    }
    const bonus = rule.type_match_bonus ?? 0;
    if (typeof bonus !== 'number' || !Number.isFinite(bonus) || bonus < 0 || bonus > 0.5) {
      throw badRequest(`rule \`${id}\`: type_match_bonus must be between 0.0 and 0.5`);
    }
    try {
      new RegExp(rule.name_pattern);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'invalid regex';
      throw badRequest(`rule \`${id}\`: invalid regex pattern: ${msg}`);
    }
  }
}

function resolveMockPipelineTags(mockState: MockState, tagIds: readonly string[]): PipelineTag[] {
  const uniqueIds = Array.from(new Set(tagIds));
  if (uniqueIds.length > 10) {
    throw validation('a pipeline can have at most 10 tags');
  }
  const resolved: PipelineTag[] = [];
  for (const id of uniqueIds) {
    const found = mockState.pipelineTags.find((t) => t.id === id);
    if (!found) {
      throw notFound('pipeline_tag', id);
    }
    resolved.push({ ...found });
  }
  resolved.sort(
    (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
  );
  return resolved;
}

function filterMockAuditEntries(url: URL) {
  const actorId = url.searchParams.get('actor_id')?.trim() || null;
  const actorRole = url.searchParams.get('actor_role')?.trim().toLowerCase() || null;
  const action = url.searchParams.get('action')?.trim() || null;
  const rawStatus = url.searchParams.get('status')?.trim().toLowerCase() || null;
  if (rawStatus !== null && rawStatus !== 'succeeded' && rawStatus !== 'failed') {
    throw badRequest('unsupported audit status; expected `succeeded` or `failed`');
  }
  const resourceKind = url.searchParams.get('resource_kind')?.trim().toLowerCase() || null;
  const resourceId = url.searchParams.get('resource_id')?.trim().toLowerCase() || null;
  const rawFrom = url.searchParams.get('from')?.trim() || null;
  const rawTo = url.searchParams.get('to')?.trim() || null;

  let fromMs: number | null = null;
  let toMs: number | null = null;
  if (rawFrom) {
    const parsed = Date.parse(rawFrom);
    if (!Number.isFinite(parsed)) {
      throw validation('invalid `from` timestamp');
    }
    fromMs = parsed;
  }
  if (rawTo) {
    const parsed = Date.parse(rawTo);
    if (!Number.isFinite(parsed)) {
      throw validation('invalid `to` timestamp');
    }
    toMs = parsed;
  }
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw badRequest('`from` timestamp must be less than or equal to `to` timestamp');
  }

  return state.auditEntries.filter((entry) => {
    if (actorId && entry.actor_id !== actorId) return false;
    if (actorRole && entry.actor_role.toLowerCase() !== actorRole) return false;
    if (action && !entry.action.startsWith(action)) return false;
    if (rawStatus && (entry.status ?? 'succeeded') !== rawStatus) return false;
    if (resourceKind && entry.resource_kind.toLowerCase() !== resourceKind) return false;
    if (resourceId && entry.resource_id.toLowerCase() !== resourceId) return false;
    if (fromMs !== null || toMs !== null) {
      const occurredMs = Date.parse(entry.occurred_at);
      if (fromMs !== null && occurredMs < fromMs) return false;
      if (toMs !== null && occurredMs > toMs) return false;
    }
    return true;
  });
}

function requirePermission(caller: UserProfile, perm: Permission): void {
  if (!caller.permissions.includes(perm)) {
    throw forbidden(`endpoint requires permission \`${perm}\``);
  }
}

const DELEGABLE_APPROVER_PERMISSIONS = new Set<Permission>(['samples:unmask', 'policies:approve']);

const HIGH_RISK_PERMISSIONS = new Set<Permission>([
  'samples:unmask',
  'policies:approve',
  'keys:manage',
  'users:manage',
  'roles:manage',
]);

function delegablePermissionsFor(callerPerms: readonly Permission[]): Set<Permission> {
  const allowed = new Set<Permission>(callerPerms);
  if (hasFullAdminPermissions(callerPerms)) {
    for (const p of DELEGABLE_APPROVER_PERMISSIONS) allowed.add(p);
  }
  return allowed;
}

function touchesApproverPermissions(perms: readonly Permission[]): boolean {
  return perms.some((p) => DELEGABLE_APPROVER_PERMISSIONS.has(p));
}

function requirePermissionSubset(
  allowed: ReadonlySet<Permission> | readonly Permission[],
  required: readonly Permission[],
  context: string,
): void {
  const allowedSet = allowed instanceof Set ? allowed : new Set(allowed);
  const missing = [...new Set(required.filter((p) => !allowedSet.has(p)))];
  if (missing.length > 0) {
    throw forbidden(`${context}: caller lacks permission(s) [${missing.join(', ')}]`);
  }
}

function requireAnyPermission(caller: UserProfile, perms: readonly Permission[]): void {
  if (!perms.some((p) => caller.permissions.includes(p))) {
    throw forbidden(`endpoint requires one of permissions [${perms.join(', ')}]`);
  }
}

function primaryRoleOf(user: UserProfile): string {
  for (const r of ['admin', 'approver', 'operator', 'data_steward', 'viewer']) {
    if (user.roles.includes(r)) return r;
  }
  return user.roles[0] ?? 'viewer';
}

function revokeUserTokens(
  userId: string,
  revokeApiTokens = true,
): { revokedSessions: number; revokedApiTokens: number; total: number } {
  const personalRawTokens = new Set(
    state.personalTokens.filter((tok) => tok.user_id === userId).map((tok) => tok.raw_token),
  );
  let revokedSessions = 0;
  for (const [token, ownerId] of state.tokens.entries()) {
    if (ownerId !== userId) continue;
    if (personalRawTokens.has(token)) {
      if (revokeApiTokens) {
        state.tokens.delete(token);
      }
      continue;
    }
    state.tokens.delete(token);
    state.sessions.delete(token);
    revokedSessions += 1;
  }
  let revokedApiTokens = 0;
  if (revokeApiTokens) {
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    for (const tok of state.personalTokens) {
      if (tok.user_id === userId && !tok.revoked_at && Date.parse(tok.expires_at) > nowMs) {
        tok.revoked_at = nowIso;
        revokedApiTokens += 1;
      }
    }
  }
  return {
    revokedSessions,
    revokedApiTokens,
    total: revokedSessions + revokedApiTokens,
  };
}

const ALLOWED_API_TOKEN_TTL_DAYS = new Set([7, 30, 90, 180, 365]);
const MAX_ACTIVE_API_TOKENS_PER_USER = 25;
const API_TOKEN_LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

function personalTokenStatus(
  tok: { revoked_at: string | null; expires_at: string },
  nowMs = Date.now(),
): ApiTokenStatus {
  if (tok.revoked_at) return 'revoked';
  if (Date.parse(tok.expires_at) <= nowMs) return 'expired';
  return 'active';
}

function toApiTokenSummary(
  tok: MockState['personalTokens'][number],
  nowMs = Date.now(),
): ApiTokenSummary {
  return {
    id: tok.id,
    name: tok.name,
    pqc_key_id: tok.pqc_key_id,
    scopes: tok.scopes ? [...tok.scopes] : null,
    created_at: tok.created_at,
    last_used_at: tok.last_used_at,
    expires_at: tok.expires_at,
    revoked_at: tok.revoked_at,
    status: personalTokenStatus(tok, nowMs),
  };
}

function roleRecordWithCounts(role: RoleRecord): RoleRecord {
  const userCount = state.users.filter((u) => u.roles.includes(role.name)).length;
  const groupCount = state.groups.filter((g) => g.roles.includes(role.name)).length;
  return {
    ...role,
    permissions: [...role.permissions],
    user_count: userCount,
    group_count: groupCount,
  };
}

function toGroupRecord(group: MockState['groups'][number]): UserGroupRecord {
  const members: GroupMemberSummary[] = group.members
    .map((m) => {
      const u = state.users.find((candidate) => candidate.id === m.user_id);
      if (!u) return null;
      return {
        user_id: u.id,
        username: u.username,
        display_name: u.display_name,
        active: u.active,
        source: m.source,
        added_at: m.added_at,
      };
    })
    .filter((m): m is GroupMemberSummary => m !== null)
    .sort((a, b) => a.username.localeCompare(b.username));
  return {
    id: group.id,
    slug: group.slug,
    display_name: group.display_name,
    description: group.description,
    external_claim: group.external_claim,
    roles: [...group.roles],
    effective_permissions: resolveEffectivePermissions(group.roles, [], state.roles),
    members,
    member_count: members.length,
    created_at: group.created_at,
    updated_at: group.updated_at,
  };
}

function roleGrantsSodPrivilege(roleSlug: string): boolean {
  if (roleSlug === 'approver') return true;
  const role = state.roles.find((r) => r.name === roleSlug);
  if (!role) return false;
  return (
    role.permissions.includes('policies:approve') || role.permissions.includes('samples:unmask')
  );
}

function countActiveFullAdmins(opts?: {
  excludeUserId?: string;
  overrideUser?: {
    id: string;
    active: boolean;
    roles: string[];
    overrides: PermissionOverride[];
  };
  overrideRole?: { id: string; permissions: Permission[] };
}): number {
  const rolesView = opts?.overrideRole
    ? state.roles.map((r) =>
        r.id === opts.overrideRole!.id ? { ...r, permissions: opts.overrideRole!.permissions } : r,
      )
    : state.roles;

  return state.users
    .filter((u) => u.id !== opts?.excludeUserId)
    .filter((u) => {
      const active = opts?.overrideUser?.id === u.id ? opts.overrideUser.active : u.active;
      if (!active) return false;
      const roles = opts?.overrideUser?.id === u.id ? opts.overrideUser.roles : u.roles;
      const overrides =
        opts?.overrideUser?.id === u.id ? opts.overrideUser.overrides : u.permission_overrides;
      return hasFullAdminPermissions(resolveEffectivePermissions(roles, overrides, rolesView));
    }).length;
}

const PQC_CHALLENGE_TTL_MS = 60_000;
const PQC_REPLAY_CACHE_TTL_MS = 600_000;
const textEncoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

async function computeEnvelopeReplayDigest(envelope: PqcEncryptedEnvelope): Promise<string> {
  const keyIdBytes = textEncoder.encode(envelope.key_id);
  const kemCt = base64ToBytes(envelope.kem_ciphertext_b64);
  const nonce = base64ToBytes(envelope.nonce_b64);
  const combined = new Uint8Array(keyIdBytes.length + 1 + kemCt.length + 1 + nonce.length);
  combined.set(keyIdBytes, 0);
  combined[keyIdBytes.length] = 0;
  combined.set(kemCt, keyIdBytes.length + 1);
  combined[keyIdBytes.length + 1 + kemCt.length] = 0;
  combined.set(nonce, keyIdBytes.length + 2 + kemCt.length);
  return sha256Hex(combined);
}

async function resolvePasswordInput(
  aadPrefix: string,
  pqcEnvelope: PqcEncryptedEnvelope | null | undefined,
  plaintext: string | null | undefined,
): Promise<{ password: string; transport: string }> {
  if (pqcEnvelope) {
    const challenge = pqcEnvelope.challenge?.trim();
    if (!challenge) {
      throw validation(
        'pqc_encrypted_password requires a single-use challenge from POST /api/crypto/pqc-challenge',
      );
    }
    const pqc = await ensureMockPqc(state);
    const nowMs = Date.now();
    for (const [token, entry] of pqc.pendingChallenges) {
      if (entry.expiresAtMs <= nowMs) pqc.pendingChallenges.delete(token);
    }
    for (const [digest, expiresAtMs] of pqc.seenEnvelopes) {
      if (expiresAtMs <= nowMs) pqc.seenEnvelopes.delete(digest);
    }

    let digest: string;
    try {
      digest = await computeEnvelopeReplayDigest(pqcEnvelope);
    } catch {
      throw validation('malformed base64 in PQC credential envelope');
    }
    if (pqc.seenEnvelopes.has(digest)) {
      throw validation('replayed ML-KEM-768 credential envelope rejected');
    }

    const pending = pqc.pendingChallenges.get(challenge);
    pqc.pendingChallenges.delete(challenge);
    if (!pending || pending.expiresAtMs <= nowMs) {
      throw validation('invalid, expired, or already-used PQC challenge token');
    }
    if (pending.keyId !== pqcEnvelope.key_id || pending.keyId !== pqc.kemKeyId) {
      throw validation('PQC challenge key_id does not match active ML-KEM-768 key');
    }

    try {
      const password = await decapsulatePassword(
        pqc.kemSecretKey,
        pqc.kemKeyId,
        `${aadPrefix}:${challenge}`,
        pqcEnvelope,
      );
      pqc.seenEnvelopes.set(digest, nowMs + PQC_REPLAY_CACHE_TTL_MS);
      return { password, transport: PQC_CREDENTIAL_ENVELOPE_ALGORITHM };
    } catch (err) {
      throw validation(
        `failed to decapsulate ML-KEM-768 credential envelope: ${err instanceof Error ? err.message : 'invalid ciphertext'}`,
      );
    }
  }
  if (typeof plaintext === 'string') {
    return { password: plaintext, transport: 'plaintext-over-tls' };
  }
  throw validation('either pqc_encrypted_password or password must be provided');
}

function validateRolesList(roleNames: readonly string[]): string[] {
  if (roleNames.length === 0) {
    throw validation('user must be assigned at least one role');
  }
  const deduped: string[] = [];
  for (const name of roleNames) {
    if (!state.roles.some((r) => r.name === name)) {
      throw validation(`unknown role \`${name}\``);
    }
    if (!deduped.includes(name)) deduped.push(name);
  }
  return deduped;
}

function validateOverrides(overrides: readonly PermissionOverride[]): PermissionOverride[] {
  const seen = new Set<Permission>();
  for (const ov of overrides) {
    if (seen.has(ov.permission)) {
      throw validation(`duplicate permission override for \`${ov.permission}\``);
    }
    seen.add(ov.permission);
  }
  return overrides.map((ov) => ({ ...ov }));
}

interface ResolverContext {
  request: Request;
  url: URL;
  params: Record<string, string>;
  caller: UserProfile;
}

interface RouteOptions {
  /** Endpoints that need no bearer token (login, pqc-keys, health). */
  public?: boolean;
  status?: number;
}

function authenticate(request: Request): UserProfile {
  const header = request.headers.get('Authorization');
  if (!header) throw unauthorized('missing Authorization Bearer header');
  if (!header.startsWith('Bearer ')) {
    throw unauthorized('Authorization header must use Bearer scheme');
  }
  const rawToken = header.slice('Bearer '.length);
  const userId = state.tokens.get(rawToken);
  const u = state.users.find((candidate) => candidate.id === userId);
  if (!u || !u.active) throw unauthorized('invalid or expired bearer token');
  const profile = toProfile(u, state);
  const requestedWs = request.headers.get('x-unbak-workspace')?.trim();
  if (requestedWs && !profile.is_platform_admin) {
    const ws = state.workspaces.find((w) => w.id === requestedWs && w.status === 'active');
    const wsRoles = ws?.members[u.id];
    if (ws && wsRoles && wsRoles.length > 0) {
      const globalPerms = new Set(profile.permissions);
      profile.roles = [...wsRoles];
      profile.permissions = resolveEffectivePermissions(
        wsRoles,
        u.permission_overrides,
        state.roles,
      ).filter((perm) => {
        if (perm === 'system:settings_manage' || perm === 'worker:execute') {
          return false;
        }
        if (perm === 'users:manage' || perm === 'roles:manage') {
          return globalPerms.has(perm);
        }
        return true;
      });
      profile.active_workspace_id = ws.id;
    }
  }
  const personalTok = state.personalTokens.find((tok) => tok.raw_token === rawToken);
  if (personalTok) {
    const nowMs = Date.now();
    if (personalTokenStatus(personalTok, nowMs) !== 'active') {
      throw unauthorized('invalid or expired bearer token');
    }
    if (personalTok.scopes) {
      const allowed = new Set(personalTok.scopes);
      profile.permissions = profile.permissions.filter((p) => allowed.has(p));
    }
    const prevMs = personalTok.last_used_at ? Date.parse(personalTok.last_used_at) : Number.NaN;
    if (Number.isNaN(prevMs) || nowMs - prevMs >= API_TOKEN_LAST_USED_THROTTLE_MS) {
      personalTok.last_used_at = new Date(nowMs).toISOString();
    }
  }
  return profile;
}

/** Register a handler for a route the server serves; the result type is the server's. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function route<R extends ApiRoute, M extends MethodOf<R>>(
  method: M,
  apiRoute: R,
  resolver: (
    ctx: ResolverContext,
  ) => SuccessBody<Operation<R, M>> | Promise<SuccessBody<Operation<R, M>>>,
  options: RouteOptions = {},
): HttpHandler {
  const mswPath = `${API_BASE}${apiRoute.replace(/\{([^}]+)\}/g, ':$1')}`;
  const expectsUuidId = apiRoute.includes('{id}');
  return http[method](mswPath, async ({ request, params }) => {
    try {
      const caller = options.public ? (undefined as unknown as UserProfile) : authenticate(request);
      const stringParams = params as Record<string, string>;
      if (expectsUuidId && !UUID_RE.test(stringParams.id ?? '')) {
        throw validation('invalid path parameter format');
      }
      const body = await resolver({
        request,
        url: new URL(request.url),
        params: stringParams,
        caller,
      });
      return HttpResponse.json(body as object, { status: options.status ?? 200 });
    } catch (err) {
      if (err instanceof MockHttpError) {
        return HttpResponse.json(
          { error: { code: err.code, message: err.message } },
          { status: err.status },
        );
      }
      throw err;
    }
  });
}

async function jsonBody<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw validation('request body contains malformed JSON');
  }
}

const FORBIDDEN_CREDENTIAL_TOKENS = [
  'password',
  'passwd',
  'secret',
  'token',
  'private_key',
  'sas_token',
  'access_key',
  'api_key',
  'connection_string',
] as const;

function urlStringHasEmbeddedCredentials(value: string): boolean {
  const schemeIdx = value.indexOf('://');
  if (schemeIdx === -1) return false;
  const afterScheme = value.slice(schemeIdx + 3);
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? '';
  return authority.includes('@');
}

function findForbiddenCredentialKey(value: unknown, path = ''): string | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = path ? `${path}.${k}` : k;
      const normalized = k.toLowerCase().replaceAll('-', '_');
      if (
        path === '' &&
        normalized === 'tls_client_secret_id' &&
        (v === null || (typeof v === 'string' && UUID_RE.test(v.trim())))
      ) {
        continue;
      }
      if (
        path === '' &&
        normalized === 'ca_certificate' &&
        typeof v === 'string' &&
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(v)
      ) {
        return next;
      }
      if (FORBIDDEN_CREDENTIAL_TOKENS.some((tok) => normalized.includes(tok))) {
        return next;
      }
      const nested = findForbiddenCredentialKey(v, next);
      if (nested) return nested;
    }
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const nested = findForbiddenCredentialKey(value[i], `${path}[${i}]`);
      if (nested) return nested;
    }
  } else if (typeof value === 'string' && urlStringHasEmbeddedCredentials(value)) {
    return path || 'config';
  }
  return null;
}

function assertNoInlineCredentials(config: unknown): void {
  const forbidden = findForbiddenCredentialKey(config);
  if (forbidden) {
    throw validation(
      `config must not contain inline credential field or embedded URL credentials at \`${forbidden}\`; store credentials in Keys and reference via secret_id (ADR 0008)`,
    );
  }
}

const ALLOWED_CREDENTIAL_SECRET_PURPOSES = new Set([
  'connection_credential',
  'sink_credential',
  'backup_cert',
  'connection_auth',
  'ssh_tunnel_credential',
  'tls_client_cert',
]);

function allowedCredentialPurposesForTarget(
  targetKind: 'connection' | 'sink',
  connectorKind: string,
): readonly string[] {
  if (targetKind === 'sink') {
    return ['connection_credential', 'sink_credential', 'connection_auth'];
  }
  if (connectorKind.trim().toLowerCase() === 'mssql-bak') {
    return ['connection_credential', 'backup_cert', 'connection_auth'];
  }
  return ['connection_credential', 'connection_auth'];
}

function assertAllowedConnectorSecret(
  secretId: string,
  targetKind: 'connection' | 'sink',
  connectorKind: string,
  canReadKeys: boolean,
): void {
  if (!UUID_RE.test(secretId)) {
    throw validation('secret_id must be a valid UUID');
  }
  const found = state.secrets.find((s) => s.id === secretId);
  if (!found) {
    throw validation(`secret_id \`${secretId}\` does not reference an existing key`);
  }
  const allowed = allowedCredentialPurposesForTarget(targetKind, connectorKind);
  if (!allowed.includes(found.purpose)) {
    const expected = allowed.map((p) => `\`${p}\``).join(', ');
    throw validation(
      canReadKeys
        ? `secret_id references a secret with purpose \`${found.purpose}\` which is not permitted for \`${connectorKind}\` credentials; expected one of ${expected}`
        : `secret_id references a secret whose purpose is not permitted for \`${connectorKind}\` credentials; expected one of ${expected}`,
    );
  }
}

function assertAllowedSshTunnelSecret(secretId: string, canReadKeys: boolean): void {
  if (!UUID_RE.test(secretId)) {
    throw validation('ssh_tunnel_secret_id must be a valid UUID');
  }
  const found = state.secrets.find((s) => s.id === secretId);
  if (!found) {
    throw validation(`ssh_tunnel_secret_id \`${secretId}\` does not reference an existing key`);
  }
  if (found.purpose !== 'ssh_tunnel_credential') {
    throw validation(
      canReadKeys
        ? `ssh_tunnel_secret_id references a secret with purpose \`${found.purpose}\`; expected \`ssh_tunnel_credential\``
        : 'ssh_tunnel_secret_id references a secret whose purpose is not `ssh_tunnel_credential`',
    );
  }
}

function buildMockSshTunnelStep(
  cfg: Record<string, unknown>,
  sshTunnelSecretId: string | null,
  canReadKeys: boolean,
): ProbeStepResult | null {
  const method =
    typeof cfg.ssh_tunnel_method === 'string' ? cfg.ssh_tunnel_method.trim().toLowerCase() : 'none';
  if (method !== 'ssh_key' && method !== 'password') {
    return null;
  }
  const host = typeof cfg.ssh_tunnel_host === 'string' ? cfg.ssh_tunnel_host.trim() : '';
  const port =
    cfg.ssh_tunnel_port === undefined || cfg.ssh_tunnel_port === null
      ? 22
      : Number(cfg.ssh_tunnel_port);
  const fingerprint =
    typeof cfg.ssh_tunnel_host_key_fingerprint === 'string'
      ? cfg.ssh_tunnel_host_key_fingerprint.trim()
      : '';
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !fingerprint) {
    return {
      name: 'SSH Tunnel',
      status: 'fatal',
      message: 'SSH tunnel configuration is incomplete',
      hint: 'Provide Tunnel Host, Tunnel Port, Tunnel User, and a pinned SHA256 host key fingerprint.',
      latency_ms: 1,
    };
  }
  if (!sshTunnelSecretId) {
    return {
      name: 'SSH Tunnel',
      status: 'fatal',
      message: 'SSH tunnel requires an `ssh_tunnel_secret_id`',
      hint: 'Attach an envelope-encrypted SSH tunnel credential secret.',
      latency_ms: 1,
    };
  }
  const found = state.secrets.find((s) => s.id === sshTunnelSecretId);
  if (!found || found.purpose !== 'ssh_tunnel_credential') {
    return {
      name: 'SSH Tunnel',
      status: 'fatal',
      message:
        canReadKeys && found
          ? `Secret \`${found.name}\` has purpose \`${found.purpose}\`; expected \`ssh_tunnel_credential\``
          : 'Referenced SSH tunnel secret was not found or has an invalid purpose',
      hint: 'Attach an SSH tunnel credential secret (private key or password).',
      latency_ms: 1,
    };
  }
  if (host.includes('unreachable')) {
    return {
      name: 'SSH Tunnel',
      status: 'fatal',
      message: `SSH handshake to ${host}:${port} timed out after 3000 ms`,
      hint: 'Verify bastion reachability, firewall rules, and pinned host key fingerprint.',
      latency_ms: 3000,
    };
  }
  return {
    name: 'SSH Tunnel',
    status: 'pass',
    message: `Connected to ${host}:${port}`,
    hint: null,
    latency_ms: 42,
  };
}

function probeSecretStep(
  secretId: string | null,
  targetKind: 'connection' | 'sink',
  kind?: string,
  canReadKeys = true,
): ProbeStepResult {
  if (!secretId) {
    return {
      name: 'Secret reference',
      status: 'warning',
      message: kind ? `No Secret Key attached for \`${kind}\`` : 'No Secret Key attached',
      hint: 'Attach an envelope-encrypted Secret Key if this endpoint requires credentials or pinned TLS certificates.',
      latency_ms: 1,
    };
  }
  if (!UUID_RE.test(secretId)) {
    return {
      name: 'Secret reference',
      status: 'fatal',
      message: 'Secret ID is not a valid UUID',
      hint: 'Select an existing key from the Secret Key dropdown or provide a valid key UUID.',
      latency_ms: 1,
    };
  }
  const found = state.secrets.find((s) => s.id === secretId);
  if (!found) {
    return {
      name: 'Secret reference',
      status: 'fatal',
      message: `Secret key ${secretId} was not found in the key store`,
      hint: 'Create the secret key first or select an existing key.',
      latency_ms: 2,
    };
  }
  const allowed = allowedCredentialPurposesForTarget(targetKind, kind ?? '');
  if (!allowed.includes(found.purpose)) {
    const expected = allowed.map((p) => `\`${p}\``).join(', ');
    return {
      name: 'Secret reference',
      status: 'fatal',
      message: canReadKeys
        ? `Secret \`${found.name}\` (v${found.version}) has purpose \`${found.purpose}\` which is not permitted for \`${kind ?? targetKind}\` credentials; expected one of ${expected}`
        : `Referenced secret is not permitted for \`${kind ?? targetKind}\` credentials; expected one of ${expected}`,
      hint: `Attach a permitted credential secret (${expected}) rather than a de-identification or signing key.`,
      latency_ms: 2,
    };
  }
  return {
    name: 'Secret reference',
    status: 'pass',
    message: canReadKeys
      ? `Resolved secret key ${found.name} (v${found.version})`
      : 'Envelope-encrypted credential key verified',
    hint: null,
    latency_ms: 2,
  };
}

function finalizeMockProbe(
  steps: ProbeStepResult[],
  meta?: { job_id?: string | null; worker_id?: string | null },
): ConnectionTestResponse {
  const hasFatal = steps.some((s) => s.status === 'fatal');
  const hasWarningOrSkipped = steps.some((s) => s.status === 'warning' || s.status === 'skipped');
  const status = hasFatal ? 'fatal' : hasWarningOrSkipped ? 'warning' : 'pass';
  const total_latency_ms = steps.reduce((sum, s) => sum + (s.latency_ms ?? 0), 0);
  return {
    ok: status === 'pass',
    status,
    total_latency_ms,
    steps,
    job_id: meta?.job_id ?? null,
    worker_id: meta?.worker_id ?? null,
  };
}

function runMockConnectionProbe(
  kind: string,
  config: unknown,
  secretId: string | null,
  canReadKeys = true,
  sshTunnelSecretId: string | null = null,
): ConnectionTestResponse {
  const steps: ProbeStepResult[] = [];
  const cfg =
    config && typeof config === 'object' && !Array.isArray(config)
      ? (config as Record<string, unknown>)
      : {};
  const forbidden = findForbiddenCredentialKey(cfg);
  let mssqlIsLocal = false;

  if (forbidden) {
    steps.push({
      name: 'Configuration valid',
      status: 'fatal',
      message: `Inline credential key \`${forbidden}\` is not allowed in config`,
      hint: 'Remove inline secrets and attach a Secret Key reference instead.',
      latency_ms: 1,
    });
  } else if (kind === 'mssql-bak') {
    const uri = typeof cfg.uri === 'string' ? cfg.uri.trim() : '';
    const hasScheme = uri.includes('://') || /^file:/i.test(uri);
    const hasTraversal =
      uri.includes('\\') ||
      /(^|\/)\.\.(\/|$)/.test(uri) ||
      (() => {
        try {
          const decoded = decodeURIComponent(uri);
          return decoded.includes('\\') || /(^|\/)\.\.(\/|$)/.test(decoded);
        } catch {
          return true;
        }
      })();
    if (!uri) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: 'SQL Server backup connection requires a non-empty `uri`',
        hint: 'Enter a relative path (e.g. sample.bak), a file:/// URI inside the configured backup directory, or a cloud URI (s3://, gs://, az://, abfss://).',
        latency_ms: 1,
      });
    } else if (hasScheme && !/^(s3|s3a|gs|gcs|az|abfs|abfss|file):\/\//i.test(uri)) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: 'validation error: mssql-bak config `uri` uses an unsupported URI scheme',
        hint: 'Use a relative path (e.g. sample.bak), a file:/// URI inside the configured backup directory, or a supported cloud URI.',
        latency_ms: 1,
      });
    } else if (hasTraversal) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message:
          'validation error: mssql-bak local path must not contain `..` parent-directory traversal segments',
        hint: 'Use a relative path (e.g. sample.bak) or a file:/// URI inside the configured allowed backup directory without `..` traversal.',
        latency_ms: 1,
      });
    } else {
      mssqlIsLocal = !uri.includes('://') || /^file:\/\//i.test(uri);
      steps.push({
        name: 'Configuration valid',
        status: 'pass',
        message: mssqlIsLocal
          ? 'Local backup path matches the server allowed backup directory.'
          : 'Required SQL Server backup URI and ADR 0008 rules verified',
        hint: null,
        latency_ms: 1,
      });
    }
  } else if (kind === 'postgres') {
    const host = typeof cfg.host === 'string' ? cfg.host.trim() : '';
    const database = typeof cfg.database === 'string' ? cfg.database.trim() : '';
    const port = cfg.port === undefined || cfg.port === null ? 5432 : Number(cfg.port);
    const sslmode = typeof cfg.sslmode === 'string' ? cfg.sslmode.trim().toLowerCase() : 'require';
    const caCert = typeof cfg.ca_certificate === 'string' ? cfg.ca_certificate.trim() : '';
    const requiresCa = sslmode === 'verify-ca' || sslmode === 'verify-full';
    if (!host || !database) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: 'PostgreSQL sources require both `host` and `database`',
        hint: 'Fill in the Host and Database fields.',
        latency_ms: 1,
      });
    } else if (!Number.isInteger(port) || port < 1 || port > 65535) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: 'PostgreSQL `port` must be an integer between 1 and 65535',
        hint: 'Use 5432 or your custom PostgreSQL port.',
        latency_ms: 1,
      });
    } else if (
      requiresCa &&
      (!caCert ||
        !caCert.includes('-----BEGIN CERTIFICATE-----') ||
        !caCert.includes('-----END CERTIFICATE-----'))
    ) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: `PostgreSQL \`ca_certificate\` PEM is required for sslmode \`${sslmode}\``,
        hint: 'Paste one or more PEM-encoded CA certificates (-----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----).',
        latency_ms: 1,
      });
    } else {
      steps.push({
        name: 'Configuration valid',
        status: 'pass',
        message: 'Required PostgreSQL fields verified',
        hint: null,
        latency_ms: 1,
      });
    }
  } else {
    steps.push({
      name: 'Configuration valid',
      status: 'fatal',
      message: `Unsupported source kind \`${kind}\``,
      hint: 'Choose mssql-bak or postgres.',
      latency_ms: 1,
    });
  }

  steps.push(probeSecretStep(secretId, 'connection', kind, canReadKeys));

  let workerDispatched = false;
  if (steps[0]?.status === 'pass' && steps[1]?.status !== 'fatal') {
    workerDispatched = true;
    if (kind === 'postgres') {
      steps.push({
        name: 'Worker discovery',
        status: 'warning',
        message:
          'unbak-worker currently discovers local .bak files only; live PostgreSQL snapshot discovery is not yet enabled.',
        hint: 'You can still save this PostgreSQL source, or register a local SQL Server .bak source to run worker snapshot discovery.',
        latency_ms: 1,
      });
      const host = typeof cfg.host === 'string' ? cfg.host.trim() : '';
      const port = cfg.port === undefined || cfg.port === null ? 5432 : Number(cfg.port);
      const sshStep = buildMockSshTunnelStep(cfg, sshTunnelSecretId, canReadKeys);
      if (sshStep) {
        steps.push(sshStep);
      }
      if (sshStep?.status === 'fatal') {
        steps.push({
          name: 'TLS & Credentials',
          status: 'skipped',
          message: 'Skipped until SSH tunnel succeeds',
          hint: null,
          latency_ms: 0,
        });
        steps.push({
          name: 'Read Access',
          status: 'skipped',
          message: 'Skipped until authentication succeeds',
          hint: null,
          latency_ms: 0,
        });
      } else if (host.includes('unreachable')) {
        steps.push({
          name: 'TLS & Credentials',
          status: 'fatal',
          message: `TCP handshake to ${host}:${port} timed out after 3000 ms`,
          hint: 'Verify firewall rules, security groups, and that the host is listening.',
          latency_ms: 3000,
        });
        steps.push({
          name: 'Read Access',
          status: 'skipped',
          message: 'Skipped until authentication succeeds',
          hint: null,
          latency_ms: 0,
        });
      } else {
        steps.push({
          name: 'TLS & Credentials',
          status: 'pass',
          message: `Pure-Rust TLS 1.3 handshake and SCRAM-SHA-256 auth verified for ${host}:${port}`,
          hint: null,
          latency_ms: 42,
        });
        const walSlot = typeof cfg.replication_slot === 'string' ? cfg.replication_slot.trim() : '';
        const walPub = typeof cfg.publication_name === 'string' ? cfg.publication_name.trim() : '';
        const hasWalConfig = walSlot.length > 0 && walPub.length > 0;
        if (hasWalConfig && !/^[a-z0-9_]{1,63}$/.test(walSlot)) {
          steps.push({
            name: 'Read Access',
            status: 'fatal',
            message: 'Invalid PostgreSQL `replication_slot` identifier',
            hint: 'Use a valid PostgreSQL replication slot name (`[a-z0-9_]{1,63}`).',
            latency_ms: 14,
          });
        } else if (hasWalConfig && !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(walPub)) {
          steps.push({
            name: 'Read Access',
            status: 'fatal',
            message: 'Invalid PostgreSQL `publication_name` identifier',
            hint: 'Use a valid PostgreSQL identifier (`[A-Za-z_][A-Za-z0-9_]{0,62}`).',
            latency_ms: 14,
          });
        } else {
          steps.push({
            name: 'Read Access',
            status: 'pass',
            message: hasWalConfig
              ? 'Verified `SELECT 1`, schema visibility, and logical replication (`wal_level = logical`, `REPLICATION` privilege, publication)'
              : 'Verified SELECT 1 and schema visibility on PostgreSQL',
            hint: null,
            latency_ms: 14,
          });
        }
      }
    } else if (kind === 'mssql-bak') {
      const uri = typeof cfg.uri === 'string' ? cfg.uri.trim() : '';
      if (mssqlIsLocal) {
        steps.push({
          name: 'Worker discovery',
          status: 'pass',
          message: 'Ready for local .bak snapshot discovery.',
          hint: null,
          latency_ms: 1,
        });
      } else {
        steps.push({
          name: 'Worker discovery',
          status: 'warning',
          message:
            'unbak-worker currently discovers local .bak files only; cloud object-store URI discovery is not yet enabled.',
          hint: "Place a synthetic .bak file inside the worker's --allowed-backup-dir and use a relative path (e.g. sample.bak) or a confined file:/// URI for local discovery.",
          latency_ms: 1,
        });
      }
      steps.push({
        name: 'TLS & Credentials',
        status: 'pass',
        message: `Verified authenticated storage access for ${uri}`,
        hint: null,
        latency_ms: 18,
      });
      steps.push({
        name: 'Read Access',
        status: 'pass',
        message: 'Object-store LIST/HEAD readability verified by worker',
        hint: null,
        latency_ms: 12,
      });
    }
  }

  return finalizeMockProbe(
    steps,
    workerDispatched ? { job_id: crypto.randomUUID(), worker_id: 'worker-local-1' } : undefined,
  );
}

function runMockSinkProbe(
  kind: string,
  config: unknown,
  objectStoreUrl: string | null,
  secretId: string | null,
  canReadKeys = true,
  sshTunnelSecretId: string | null = null,
): ConnectionTestResponse {
  const steps: ProbeStepResult[] = [];
  const cfg =
    config && typeof config === 'object' && !Array.isArray(config)
      ? (config as Record<string, unknown>)
      : {};
  const forbidden = findForbiddenCredentialKey(cfg);

  if (forbidden) {
    steps.push({
      name: 'Configuration valid',
      status: 'fatal',
      message: `Inline credential key \`${forbidden}\` is not allowed in config`,
      hint: 'Remove inline secrets and attach a Secret Key reference instead.',
      latency_ms: 1,
    });
  } else if (kind === 'clickhouse') {
    const endpoint = typeof cfg.endpoint === 'string' ? cfg.endpoint.trim() : '';
    const database = typeof cfg.database === 'string' ? cfg.database.trim() : '';
    if (!endpoint || !database) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: 'ClickHouse sinks require both `endpoint` and `database`',
        hint: 'Provide an http(s):// ClickHouse endpoint and target database.',
        latency_ms: 1,
      });
    } else if (!/^https?:\/\//.test(endpoint)) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: 'ClickHouse `endpoint` must start with http:// or https://',
        hint: 'Example: http://clickhouse.synthetic.example:8123',
        latency_ms: 1,
      });
    } else {
      steps.push({
        name: 'Configuration valid',
        status: 'pass',
        message: 'Required ClickHouse fields verified',
        hint: null,
        latency_ms: 1,
      });
    }
  } else if (kind === 'iceberg') {
    const url = (objectStoreUrl ?? '').trim();
    const namespace = typeof cfg.namespace === 'string' ? cfg.namespace.trim() : '';
    if (!url || !namespace) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: 'Iceberg sinks require both `object_store_url` and `namespace`',
        hint: 'Provide a warehouse URL (s3://, gs://, az://, abfss://, or file://) and namespace.',
        latency_ms: 1,
      });
    } else if (!/^(s3|gs|az|abfss|file):\/\//.test(url)) {
      steps.push({
        name: 'Configuration valid',
        status: 'fatal',
        message: 'Object store URL must use s3://, gs://, az://, abfss://, or file://',
        hint: 'Update the Object Store URL scheme and retry.',
        latency_ms: 1,
      });
    } else {
      steps.push({
        name: 'Configuration valid',
        status: 'pass',
        message: 'Required Apache Iceberg fields verified',
        hint: null,
        latency_ms: 1,
      });
    }
  } else {
    steps.push({
      name: 'Configuration valid',
      status: 'fatal',
      message: `Unsupported sink engine \`${kind}\``,
      hint: 'Choose clickhouse or iceberg.',
      latency_ms: 1,
    });
  }

  steps.push(probeSecretStep(secretId, 'sink', kind, canReadKeys));

  let workerDispatched = false;
  if (steps[0]?.status === 'pass' && steps[1]?.status !== 'fatal') {
    workerDispatched = true;
    if (kind === 'clickhouse') {
      const endpoint = typeof cfg.endpoint === 'string' ? cfg.endpoint.trim() : '';
      const database = typeof cfg.database === 'string' ? cfg.database.trim() : 'default';
      const sshStep = buildMockSshTunnelStep(cfg, sshTunnelSecretId, canReadKeys);
      if (sshStep) {
        steps.push(sshStep);
      }
      if (sshStep?.status === 'fatal') {
        steps.push({
          name: 'TLS & Credentials',
          status: 'skipped',
          message: 'Skipped until SSH tunnel succeeds',
          hint: null,
          latency_ms: 0,
        });
        steps.push({
          name: 'Target Database',
          status: 'skipped',
          message: 'Skipped until authentication succeeds',
          hint: null,
          latency_ms: 0,
        });
      } else if (endpoint.includes('unreachable')) {
        steps.push({
          name: 'TLS & Credentials',
          status: 'fatal',
          message: `ClickHouse request to ${endpoint} timed out after 3000 ms`,
          hint: 'Check network reachability and ClickHouse HTTP port.',
          latency_ms: 3000,
        });
        steps.push({
          name: 'Target Database',
          status: 'skipped',
          message: 'Skipped until authentication succeeds',
          hint: null,
          latency_ms: 0,
        });
      } else {
        steps.push({
          name: 'TLS & Credentials',
          status: 'pass',
          message: `Authenticated to ClickHouse ${endpoint} and verified SELECT 1`,
          hint: null,
          latency_ms: 36,
        });
        steps.push({
          name: 'Target Database',
          status: 'pass',
          message: `Target ClickHouse database \`${database}\` is visible`,
          hint: null,
          latency_ms: 11,
        });
      }
    } else if (kind === 'iceberg') {
      steps.push({
        name: 'TLS & Credentials',
        status: 'pass',
        message: 'Verified Iceberg catalog and credentials on worker',
        hint: null,
        latency_ms: 21,
      });
      steps.push({
        name: 'Warehouse Write Access',
        status: 'pass',
        message: `Verified non-destructive read/write probe in ${objectStoreUrl}`,
        hint: null,
        latency_ms: 28,
      });
    }
  }

  return finalizeMockProbe(
    steps,
    workerDispatched ? { job_id: crypto.randomUUID(), worker_id: 'worker-local-1' } : undefined,
  );
}

function findPolicy(id: string) {
  const policy = state.policies.find((p) => p.id === id);
  if (!policy) throw notFound('policy', id);
  return policy;
}

function findVersion(policyId: string, v: number) {
  const pv = state.policyVersions.find((x) => x.policy_id === policyId && x.version === v);
  if (!pv) throw notFound('policy version', `${policyId}@v${v}`);
  return pv;
}

function latestApprovedVersionOf(policyId: string): number | null {
  const approvedVersions = state.policyVersions
    .filter((v) => v.policy_id === policyId && v.state === 'approved')
    .map((v) => v.version);
  return approvedVersions.length > 0 ? Math.max(...approvedVersions) : null;
}

function mockColumnRulesEqual(a: PolicyColumnRule, b: PolicyColumnRule): boolean {
  return (
    a.action === b.action &&
    (a.key_name ?? null) === (b.key_name ?? null) &&
    (a.preset_id ?? null) === (b.preset_id ?? null) &&
    (a.output_name ?? null) === (b.output_name ?? null) &&
    (a.comment ?? null) === (b.comment ?? null) &&
    (a.classification ?? null) === (b.classification ?? null) &&
    JSON.stringify(a.transform_params ?? null) === JSON.stringify(b.transform_params ?? null)
  );
}

function computeMockPolicyInheritance(policy: Policy): PolicyInheritanceStatusResponse {
  if (!policy.parent_policy_id) {
    return {
      policy_id: policy.id,
      parent_policy_id: null,
      parent_policy_name: null,
      inherited_parent_version: null,
      parent_latest_approved_version: null,
      parent_update_available: false,
      pending_new_parent_rules: 0,
      pending_updated_parent_rules: 0,
      local_override_count: 0,
      parent_definition: null,
      column_origins: [],
    };
  }
  const parent = state.policies.find((p) => p.id === policy.parent_policy_id) ?? null;
  const parentLatestApproved = parent ? latestApprovedVersionOf(parent.id) : null;
  const inheritedVer = policy.inherited_parent_version ?? null;
  const parentUpdateAvailable =
    parentLatestApproved !== null && inheritedVer !== null && parentLatestApproved > inheritedVer;

  const baseParentDef =
    parent && inheritedVer !== null
      ? (state.policyVersions.find((v) => v.policy_id === parent.id && v.version === inheritedVer)
          ?.definition ?? null)
      : null;
  const latestParentDef =
    parent && parentLatestApproved !== null
      ? (state.policyVersions.find(
          (v) => v.policy_id === parent.id && v.version === parentLatestApproved,
        )?.definition ?? null)
      : null;
  const childDef =
    policy.latest_version > 0
      ? (state.policyVersions.find(
          (v) => v.policy_id === policy.id && v.version === policy.latest_version,
        )?.definition ?? null)
      : null;

  const colKey = (s: string, t: string, c: string) => `${s}.${t}.${c}`;
  const baseParentCols = new Map<string, PolicyColumnRule>();
  for (const t of baseParentDef?.tables ?? []) {
    for (const c of t.columns) {
      baseParentCols.set(colKey(t.schema_name, t.table_name, c.column), c);
    }
  }

  let pendingNewParentRules = 0;
  let pendingUpdatedParentRules = 0;
  if (parentUpdateAvailable && latestParentDef) {
    for (const t of latestParentDef.tables) {
      for (const c of t.columns) {
        const k = colKey(t.schema_name, t.table_name, c.column);
        const baseCol = baseParentCols.get(k);
        if (!baseCol) {
          pendingNewParentRules += 1;
        } else if (!mockColumnRulesEqual(baseCol, c)) {
          pendingUpdatedParentRules += 1;
        }
      }
    }
  }

  const columnOrigins: PolicyColumnOrigin[] = [];
  let localOverrideCount = 0;
  for (const t of childDef?.tables ?? []) {
    for (const c of t.columns) {
      const k = colKey(t.schema_name, t.table_name, c.column);
      const baseCol = baseParentCols.get(k) ?? null;
      let origin: PolicyColumnOrigin['origin'];
      if (!baseCol) {
        origin = 'child_only';
        localOverrideCount += 1;
      } else if (baseCol.locked_for_children) {
        origin = 'locked_by_parent';
      } else if (!mockColumnRulesEqual(baseCol, c)) {
        origin = 'overridden';
        localOverrideCount += 1;
      } else {
        origin = 'inherited';
      }
      columnOrigins.push({
        schema_name: t.schema_name,
        table_name: t.table_name,
        column: c.column,
        origin,
        parent_rule: baseCol,
        introduced_in_parent_version: null,
      });
    }
  }

  return {
    policy_id: policy.id,
    parent_policy_id: policy.parent_policy_id,
    parent_policy_name: parent?.name ?? null,
    inherited_parent_version: inheritedVer,
    parent_latest_approved_version: parentLatestApproved,
    parent_update_available: parentUpdateAvailable,
    pending_new_parent_rules: pendingNewParentRules,
    pending_updated_parent_rules: pendingUpdatedParentRules,
    local_override_count: localOverrideCount,
    parent_definition: baseParentDef,
    column_origins: columnOrigins,
  };
}

function decorateMockPolicy(policy: Policy): Policy {
  const latestApproved = latestApprovedVersionOf(policy.id);
  if (!policy.parent_policy_id) {
    return {
      ...policy,
      latest_approved_version: latestApproved,
      parent_policy_id: null,
      parent_policy_name: null,
      inherited_parent_version: null,
      parent_latest_approved_version: null,
      parent_update_available: false,
    };
  }
  const status = computeMockPolicyInheritance(policy);
  return {
    ...policy,
    latest_approved_version: latestApproved,
    parent_policy_id: status.parent_policy_id,
    parent_policy_name: status.parent_policy_name,
    inherited_parent_version: status.inherited_parent_version,
    parent_latest_approved_version: status.parent_latest_approved_version,
    parent_update_available: status.parent_update_available,
  };
}

function decorateMockPipeline(pipeline: Pipeline): Pipeline {
  const policy = state.policies.find((p) => p.id === pipeline.policy_id);
  const decoratedPolicy = policy ? decorateMockPolicy(policy) : null;
  let parentPolicyUpdateAvailable = Boolean(decoratedPolicy?.parent_update_available);
  if (!parentPolicyUpdateAvailable && pipeline.parent_pipeline_id) {
    const parentPipe = state.pipelines.find((p) => p.id === pipeline.parent_pipeline_id);
    if (parentPipe) {
      const parentPolicyLatest = latestApprovedVersionOf(parentPipe.policy_id);
      if (parentPolicyLatest !== null && parentPolicyLatest > parentPipe.policy_version) {
        parentPolicyUpdateAvailable = true;
      }
    }
  }
  return {
    ...pipeline,
    parent_pipeline_id: pipeline.parent_pipeline_id ?? null,
    parent_policy_update_available: parentPolicyUpdateAvailable,
  };
}

function parseVersion(raw: string | undefined): number {
  const v = Number(raw);
  if (!Number.isInteger(v) || v < 1) throw validation('version must be a positive integer');
  return v;
}

function findRun(id: string): Run {
  const run = state.runs.find((r) => r.id === id);
  if (!run) throw notFound('run', id);
  return run;
}

function ensureMockRunLogs(
  run: Run,
  mode: 'redacted' | 'diagnostic' = 'redacted',
): {
  entries: RunLogEntry[];
  truncated: boolean;
  droppedCount: number;
} {
  if (mode === 'diagnostic') {
    if (!run.diagnostic_logging) {
      return { entries: [], truncated: false, droppedCount: 0 };
    }
    const expiresMs = run.diagnostic_expires_at ? Date.parse(run.diagnostic_expires_at) : NaN;
    if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
      state.diagnosticRunLogs.delete(run.id);
      return { entries: [], truncated: false, droppedCount: 0 };
    }
    const existingDiag = state.diagnosticRunLogs.get(run.id);
    if (existingDiag) {
      return existingDiag;
    }
  } else {
    const existing = state.runLogs.get(run.id);
    if (existing) {
      return existing;
    }
  }

  const baseMs = Date.parse(run.started_at);
  const startMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  const redactedEntries: RunLogEntry[] = [];
  const diagnosticEntries: RunLogEntry[] = [];
  let seq = 1;
  let offsetMs = 1_100;

  const pushEntry = (
    partitionId: string,
    attempt: number,
    workerId: string,
    level: RunLogLevel,
    stage: string,
    redactedMessage: string,
    diagnosticMessage?: string,
  ) => {
    const entrySeq = seq++;
    const ts = new Date(startMs + offsetMs).toISOString();
    redactedEntries.push({
      seq: entrySeq,
      run_id: run.id,
      partition_id: partitionId,
      attempt,
      worker_id: workerId,
      level,
      stage,
      timestamp: ts,
      message: redactedMessage,
    });
    if (run.diagnostic_logging) {
      diagnosticEntries.push({
        seq: entrySeq,
        run_id: run.id,
        partition_id: partitionId,
        attempt,
        worker_id: workerId,
        level,
        stage,
        timestamp: ts,
        message: diagnosticMessage ?? redactedMessage,
      });
    }
    offsetMs += 1_250;
  };

  for (const part of run.partitions) {
    const workerId = part.lease_owner ?? 'worker-01';
    const attempts = Math.max(1, part.attempts);
    if (part.status === 'pending' && part.attempts === 0) {
      pushEntry(
        part.partition_id,
        1,
        'scheduler',
        'info',
        'plan',
        `Queued partition ${part.partition_id} awaiting worker lease`,
      );
      continue;
    }

    pushEntry(
      part.partition_id,
      1,
      workerId,
      'info',
      'lease',
      `${workerId} leased partition ${part.partition_id} (attempt 1/${part.max_attempts})`,
    );
    pushEntry(
      part.partition_id,
      1,
      workerId,
      'info',
      'execute',
      `Streaming snapshot pages for ${part.partition_id} using ${run.read_mode} read mode`,
    );

    if (attempts > 1) {
      pushEntry(
        part.partition_id,
        1,
        workerId,
        'warn',
        'execute',
        `Transient sink timeout on ${part.partition_id}; retrying attempt 2/${part.max_attempts}`,
      );
      pushEntry(
        part.partition_id,
        attempts,
        workerId,
        'info',
        'lease',
        `${workerId} re-acquired partition lease for ${part.partition_id} (attempt ${attempts}/${part.max_attempts})`,
      );
    }

    if (part.status === 'completed') {
      const rowsOut = part.write_manifest?.rows_out ?? 0;
      const bytesWritten = part.write_manifest?.bytes_written ?? 0;
      pushEntry(
        part.partition_id,
        attempts,
        workerId,
        'info',
        'complete',
        `Completed partition ${part.partition_id} (${rowsOut} rows out, ${bytesWritten} bytes written)`,
        run.diagnostic_logging
          ? `Completed partition ${part.partition_id} (${rowsOut} rows out, ${bytesWritten} bytes written; sample BirthDate='1984-13-42' verified)`
          : undefined,
      );
    } else if (part.status === 'failed') {
      const redactedFail = part.error_detail
        ? `Partition ${part.partition_id} failed: ${part.error_detail} (value=<redacted>)`
        : `Failed to parse DOB value <redacted> in column [BirthDate] for ${part.partition_id}: Month must be between 1 and 12`;
      const diagnosticFail = part.error_detail
        ? `Partition ${part.partition_id} failed: ${part.error_detail} (value='1984-13-42')`
        : `Failed to parse DOB value '1984-13-42' in column [BirthDate] for ${part.partition_id}: Month must be between 1 and 12`;
      pushEntry(
        part.partition_id,
        attempts,
        workerId,
        'error',
        'fail',
        redactedFail,
        diagnosticFail,
      );
    } else if (run.status === 'aborted') {
      pushEntry(
        part.partition_id,
        attempts,
        workerId,
        'warn',
        'cancelled',
        `Partition ${part.partition_id} execution cancelled after run abort`,
      );
    }
  }

  const redactedBuf = { entries: redactedEntries, truncated: false, droppedCount: 0 };
  state.runLogs.set(run.id, redactedBuf);
  if (run.diagnostic_logging) {
    const diagnosticBuf = { entries: diagnosticEntries, truncated: false, droppedCount: 0 };
    state.diagnosticRunLogs.set(run.id, diagnosticBuf);
    if (mode === 'diagnostic') {
      return diagnosticBuf;
    }
  }
  return redactedBuf;
}

function resolveMockActor(userId: string): {
  displayName: string | null;
  username: string | null;
} {
  const found = state.users.find((u) => u.id === userId);
  return found
    ? { displayName: found.display_name, username: found.username }
    : { displayName: null, username: null };
}

function enrichMockPolicyVersion<T extends { author_id: string }>(pv: T) {
  const actor = resolveMockActor(pv.author_id);
  return {
    ...pv,
    ...(actor.displayName !== null ? { author_display_name: actor.displayName } : {}),
    ...(actor.username !== null ? { author_username: actor.username } : {}),
  };
}

function enrichMockApprovalRecord<T extends { approver_id: string }>(approval: T) {
  const actor = resolveMockActor(approval.approver_id);
  return {
    ...approval,
    ...(actor.displayName !== null ? { approver_display_name: actor.displayName } : {}),
    ...(actor.username !== null ? { approver_username: actor.username } : {}),
  };
}

async function decide(
  ctx: ResolverContext,
  decision: 'approved' | 'rejected',
  body: ApprovalDecisionRequest,
) {
  requirePermission(ctx.caller, 'policies:approve');
  const policyId = ctx.params.id ?? '';
  const policy = findPolicy(policyId);
  const pv = findVersion(policyId, parseVersion(ctx.params.v));
  if (pv.state !== 'in_review') {
    throw conflict(`policy version v${pv.version} is not in review (state ${pv.state})`);
  }
  if (pv.author_id === ctx.caller.id) {
    throw new MockHttpError(
      403,
      'four_eyes_violation',
      'four-eyes approval required: policy author cannot approve their own policy version',
    );
  }
  const now = new Date().toISOString();
  if (decision === 'approved') {
    for (const other of state.policyVersions) {
      if (other.policy_id === policyId && other.state === 'approved') other.state = 'retired';
    }
  }
  pv.state = decision;
  pv.finalized_at = now;
  const latestPv = state.policyVersions.find(
    (v) => v.policy_id === policyId && v.version === policy.latest_version,
  );
  policy.latest_version_state = latestPv?.state ?? null;
  if (decision === 'approved') {
    policy.latest_approved_version = pv.version;
  }
  const approval = {
    id: nextMockId(MOCK_ID_KIND.approval),
    policy_version_id: pv.id,
    approver_id: ctx.caller.id,
    decision,
    comment: body.comment ?? '',
    created_at: now,
  };
  state.approvals.push(approval);
  if (decision === 'approved') {
    for (const sc of state.schemaChanges) {
      if (sc.connection_id !== policy.connection_id || sc.status !== 'unresolved') continue;
      const impacted =
        sc.affected_policies.some((p) => p.policy_id === policy.id) ||
        pv.definition.tables.some(
          (t) =>
            t.schema_name.toLowerCase() === sc.schema_name.toLowerCase() &&
            t.table_name.toLowerCase() === sc.table_name.toLowerCase() &&
            (sc.column_name === null ||
              t.columns.some((c) => c.column.toLowerCase() === sc.column_name?.toLowerCase())),
        );
      if (impacted) {
        sc.status = 'resolved';
        sc.resolved_by = ctx.caller.id;
        sc.resolved_at = now;
        sc.resolution_note = `Auto-resolved by approval of policy "${policy.name}" v${pv.version}`;
      }
    }
  }
  await appendMockAuditEntry(state, {
    actor_id: ctx.caller.id,
    actor_role: primaryRoleOf(ctx.caller),
    action: decision === 'approved' ? 'policy.version.approve' : 'policy.version.reject',
    resource_kind: 'policy_version',
    resource_id: pv.id,
    metadata: { policy_id: policyId, version: pv.version },
  });
  emitMockEvent(ctx.caller, {
    kind: decision === 'approved' ? 'policy_version_approved' : 'policy_version_rejected',
    resourceKind: 'policy_version',
    resourceId: pv.id,
    parentId: policyId,
    summary: `${ctx.caller.username} ${decision} policy v${pv.version}`,
    severity: decision === 'approved' ? 'success' : 'warning',
  });
  return {
    approval: enrichMockApprovalRecord(approval),
    policy_version: enrichMockPolicyVersion(pv),
  };
}

function resolveMockScheduleEntries(
  inputs: readonly PipelineScheduleEntryInput[],
  existing: readonly PipelineScheduleEntry[],
  forceNewIds = false,
): PipelineScheduleEntry[] {
  if (inputs.length > 10) {
    throw validation('at most 10 schedule configurations are allowed per pipeline');
  }
  const existingById = new Map(existing.map((entry) => [entry.id, entry]));
  const seenPairs = new Set<string>();
  const resolved: PipelineScheduleEntry[] = [];
  for (const input of inputs) {
    const rawTz = input.timezone;
    let entryTz: string | null = null;
    if (rawTz !== null && rawTz !== undefined && rawTz.trim() !== '') {
      const trimmedTz = rawTz.trim();
      if (!isValidTimeZone(trimmedTz)) {
        throw badRequest(`invalid IANA timezone \`${trimmedTz}\``);
      }
      entryTz = trimmedTz;
    }
    const validated = validateCronExpression(input.cron ?? '', new Date(), entryTz);
    if (!validated.valid) {
      throw badRequest(validated.error);
    }
    const pairKey = `${validated.normalized}|${entryTz ?? 'UTC'}`;
    if (seenPairs.has(pairKey)) {
      throw validation(
        `duplicate schedule configuration: \`${validated.normalized}\` (${entryTz ?? 'UTC'}) already exists on this pipeline`,
      );
    }
    seenPairs.add(pairKey);
    const trimmedLabel = input.label?.trim() ? input.label.trim() : null;
    if (trimmedLabel && trimmedLabel.length > 120) {
      throw validation('schedule label must be at most 120 characters');
    }
    const prev = !forceNewIds && input.id ? existingById.get(input.id) : undefined;
    const enabled = Boolean(input.enabled);
    resolved.push({
      id: forceNewIds
        ? nextMockId(MOCK_ID_KIND.pipeline)
        : (prev?.id ?? nextMockId(MOCK_ID_KIND.pipeline)),
      label: trimmedLabel,
      cron: validated.normalized,
      timezone: entryTz,
      enabled,
      next_run_at: enabled ? validated.nextRunIso : null,
      last_scheduled_at: forceNewIds ? null : (prev?.last_scheduled_at ?? null),
    });
  }
  return resolved;
}

function projectMockSchedules(schedules: readonly PipelineScheduleEntry[]): {
  schedule_cron: string | null;
  schedule_timezone: string | null;
  schedule_enabled: boolean;
  next_run_at: string | null;
} {
  if (schedules.length === 0) {
    return {
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
    };
  }
  const enabledEntries = schedules
    .filter((entry) => entry.enabled && entry.next_run_at !== null)
    .sort((a, b) => (a.next_run_at ?? '').localeCompare(b.next_run_at ?? ''));
  const primary = enabledEntries[0] ?? schedules[0];
  if (!primary) {
    return {
      schedule_cron: null,
      schedule_timezone: null,
      schedule_enabled: false,
      next_run_at: null,
    };
  }
  return {
    schedule_cron: primary.cron,
    schedule_timezone: primary.timezone ?? null,
    schedule_enabled: enabledEntries.length > 0,
    next_run_at: enabledEntries[0]?.next_run_at ?? null,
  };
}

function normalizeMockPostJobScripts(inputs: PostJobScriptInput[]): PostJobScript[] {
  const seenNames = new Set<string>();
  return inputs.map((item, idx) => {
    const name = item.name.trim();
    const sql = item.sql.trim();
    if (!name) throw validation(`post-job script #${idx + 1} name must be non-empty`);
    if (!sql) throw validation(`post-job script \`${name}\` SQL must be non-empty`);
    const lower = name.toLowerCase();
    if (seenNames.has(lower)) {
      throw validation(`duplicate post-job script name \`${name}\``);
    }
    seenNames.add(lower);
    const timeout = item.timeout_secs ?? 120;
    if (timeout < 1 || timeout > 3600) {
      throw validation(`post-job script \`${name}\` timeout_secs must be between 1 and 3600`);
    }
    return {
      id: item.id ?? nextMockId(MOCK_ID_KIND.pipeline),
      name,
      sql: item.sql,
      enabled: item.enabled ?? true,
      timeout_secs: timeout,
      on_failure: item.on_failure ?? 'fail_run',
    };
  });
}

/** Advance a mock run one step per poll, standing in for workers and the commit step. */
function advanceRun(run: Run): 'committed' | 'progressed' | 'unchanged' {
  if (run.status === 'planned') {
    run.status = 'running';
    return 'progressed';
  }
  if (run.status !== 'running') return 'unchanged';
  const next = run.partitions.find((p) => p.status !== 'completed');
  if (next) {
    const idx = run.partitions.indexOf(next);
    const isClearOnly = Boolean(run.clear_only);
    const rows = isClearOnly ? 0 : 25_000 + idx * 1_250;
    const rowsOut = isClearOnly ? 0 : rows - 40;
    const bytesWritten = isClearOnly ? 0 : rows * 96;
    const finishedMs = Date.now();
    const durationMs = isClearOnly ? 1_200 + idx * 400 : 18_000 + idx * 4_500;
    const startedMs = next.started_at ? Date.parse(next.started_at) : finishedMs - durationMs;
    const workerId = idx % 2 === 0 ? 'worker-prod-east-1' : 'worker-prod-east-2';
    next.status = 'completed';
    next.lease_owner = workerId;
    next.started_at = new Date(startedMs).toISOString();
    next.finished_at = new Date(finishedMs).toISOString();
    if (idx === 1 && run.partitions.length >= 2 && (next.attempt_history ?? []).length === 0) {
      const failEndMs = startedMs + Math.round(durationMs * 0.3);
      const retryStartMs = startedMs + Math.round(durationMs * 0.42);
      next.attempts = 2;
      next.attempt_history = [
        {
          attempt: 1,
          worker_id: 'worker-prod-east-1',
          started_at: new Date(startedMs).toISOString(),
          finished_at: new Date(failEndMs).toISOString(),
          outcome: 'failed',
          error_kind: 'transient_connection_reset',
        },
        {
          attempt: 2,
          worker_id: workerId,
          started_at: new Date(retryStartMs).toISOString(),
          finished_at: new Date(finishedMs).toISOString(),
          outcome: 'completed',
          error_kind: null,
        },
      ];
    } else {
      next.attempts = Math.max(1, next.attempts);
      next.attempt_history = [
        ...(next.attempt_history ?? []),
        {
          attempt: next.attempts,
          worker_id: workerId,
          started_at: next.started_at,
          finished_at: next.finished_at,
          outcome: 'completed',
          error_kind: null,
        },
      ];
    }
    const dlqActive = !isClearOnly && run.dead_letter_policy?.mode === 'quarantine_continue';
    const partRejected = dlqActive && idx === 1 ? 31 : dlqActive && idx === 3 ? 11 : 0;
    const partReason = idx === 1 ? 'Transform: invalid date format' : 'Sink: UTF-8 encoding error';
    const partPrefix = (
      run.dead_letter_policy?.uri_prefix ?? 's3://clinical-dlq-prod/unbak'
    ).replace(/\/+$/, '');
    const partArtifact =
      partRejected > 0
        ? [
            {
              uri: `${partPrefix}/run-${run.id.slice(0, 8)}/part-${String(idx + 1).padStart(2, '0')}-dlq.parquet.enc`,
              row_count: partRejected,
              byte_size: idx === 1 ? 14_540 : 5_939,
              key_id: run.dead_letter_policy?.encryption_key_id ?? 'dlq-kek',
              key_version: run.dead_letter_policy?.encryption_key_version ?? 3,
            },
          ]
        : [];
    const partReasons = partRejected > 0 ? { [partReason]: partRejected } : {};

    next.rows_rejected = partRejected;
    next.rejection_reasons = partReasons;
    next.dead_letter_artifacts = partArtifact;
    next.write_manifest = {
      partition_id: next.partition_id,
      rows_in: rows,
      rows_out: rowsOut,
      bytes_written: bytesWritten,
      artifact_ids: isClearOnly ? [] : [`part-${next.partition_id}`],
      rows_rejected: partRejected,
      rejection_reasons: partReasons,
      dead_letter_artifacts: partArtifact,
    };
    run.rows_in += rows;
    run.rows_out += rowsOut;
    run.rows_rejected = (run.rows_rejected ?? 0) + partRejected;
    if (partRejected > 0) {
      run.rejection_reasons = {
        ...(run.rejection_reasons ?? {}),
        [partReason]: ((run.rejection_reasons ?? {})[partReason] ?? 0) + partRejected,
      };
    }
    run.bytes_written += bytesWritten;
    run.partitions_total = run.partitions.length;
    run.partitions_completed = run.partitions.filter((p) => p.status === 'completed').length;
    return 'progressed';
  }
  const commitEndMs = Date.now();
  const lastPartEndMs = run.partitions.reduce((max, p) => {
    const ts = p.finished_at ? Date.parse(p.finished_at) : 0;
    return ts > max ? ts : max;
  }, Date.parse(run.started_at));
  const commitStartMs = Math.min(commitEndMs, Math.max(lastPartEndMs, commitEndMs - 4_000));
  run.status = 'committed';
  run.data_committed = true;
  run.commit_id = `${run.clear_only ? 'clear' : 'commit'}-${run.id.slice(-6)}`;
  run.commit_started_at = run.commit_started_at ?? new Date(commitStartMs).toISOString();
  run.commit_finished_at = new Date(commitEndMs).toISOString();
  let runEndMs = commitEndMs;
  const pipeline = state.pipelines.find((p) => p.id === run.pipeline_id);
  const pv = state.policyVersions.find((v) => v.id === run.policy_version_id);
  if (
    !run.clear_only &&
    pipeline &&
    run.post_job_results.length === 0 &&
    pipeline.post_job_scripts.length > 0
  ) {
    const sink = state.sinks.find((s) => s.id === pipeline.sink_id);
    const destinationKind = sink?.kind ?? 'clickhouse';
    run.post_job_started_at = new Date(commitEndMs).toISOString();
    let cursorMs = commitEndMs;
    run.post_job_results = pipeline.post_job_scripts.map((script, idx): PostJobScriptExecution => {
      const durMs = script.enabled ? 1_200 + idx * 950 : 0;
      const scriptStartMs = cursorMs;
      const scriptEndMs = scriptStartMs + durMs;
      cursorMs = scriptEndMs;
      return {
        script_id: script.id,
        script_name: script.name,
        destination_kind: destinationKind,
        status: script.enabled ? 'succeeded' : 'skipped',
        on_failure: script.on_failure,
        duration_ms: durMs,
        output_summary: script.enabled
          ? `Executed ${Math.max(1, script.sql.split(';').filter((s) => s.trim()).length)} statement(s) cleanly.`
          : 'Script disabled; skipped.',
        error_summary: null,
        started_at: new Date(scriptStartMs).toISOString(),
        finished_at: new Date(scriptEndMs).toISOString(),
      };
    });
    runEndMs = cursorMs;
  }
  run.finished_at = new Date(runEndMs).toISOString();
  if (!pipeline || !pv) return 'committed';
  const report: ComplianceReport = {
    id: nextMockId(MOCK_ID_KIND.report),
    run_id: run.id,
    policy_version_id: pv.id,
    approver_ids: state.approvals
      .filter((a) => a.policy_version_id === pv.id && a.decision === 'approved')
      .map((a) => a.approver_id),
    column_summary: pv.definition.tables.flatMap((t) =>
      t.columns.map((c) => ({
        table: `${t.schema_name}.${t.table_name}`,
        column: c.column,
        rule: c.action,
        classification: c.classification ?? 'unclassified',
      })),
    ),
    row_rule_hits: Object.fromEntries(
      pv.definition.tables.flatMap((t) =>
        (t.rows ?? []).map((_rule, idx) => [`${t.schema_name}.${t.table_name}#${idx + 1}`, 40]),
      ),
    ),
    key_versions: run.key_versions,
    rows_in: run.rows_in,
    rows_out: run.rows_out,
    rows_rejected: run.rows_rejected ?? 0,
    rejection_reasons: run.rejection_reasons ?? {},
    dead_letter_artifacts: run.partitions.flatMap((p) => p.dead_letter_artifacts ?? []),
    leak_scan_passed: true,
    fuzzy_pages_measured: 0,
    snapshot_hash: 'sha256:synthetic-snapshot',
    report_hash: `sha256:${definitionHash(pv.definition).slice(6)}${run.id.slice(-8)}`,
    created_at: run.finished_at,
  };
  state.reports.push(report);
  const policyObj = state.policies.find((p) => p.id === pv.policy_id);
  const policyEnv = policyObj?.environment ?? 'prod-analytics';
  const privacyColumns: RunPrivacyReportColumn[] = pv.definition.tables
    .flatMap((t) => {
      const tableRef = `${t.schema_name}.${t.table_name}`;
      const mode = t.mode ?? 'de_identify';
      const emitsRows = mode === 'de_identify' || mode === 'incremental';
      return t.columns.map((c): RunPrivacyReportColumn => {
        const cls = c.classification ?? 'unclassified';
        const isSensitive = cls !== 'unclassified' && cls !== 'public';
        const params = c.transform_params;
        const consistent =
          params?.consistent === true ||
          Boolean(params?.consistent_with) ||
          Boolean(params?.link_group);
        const dp = params?.differential_privacy === true;
        let privacyRank = 6;
        let rationale = isSensitive
          ? 'Sensitive column passed through unchanged'
          : 'Column passed through unchanged';
        if (!emitsRows) {
          privacyRank = 1;
          rationale = 'Table mode emits zero source rows';
        } else if (
          c.action === 'drop' ||
          c.action === 'null' ||
          c.action === 'constant' ||
          ((c.action === 'categorical' || c.action === 'continuous') && dp)
        ) {
          privacyRank = 1;
          rationale =
            c.action === 'drop'
              ? 'Column removed from output'
              : c.action === 'null'
                ? 'All values replaced with NULL'
                : c.action === 'constant'
                  ? 'All values replaced with a fixed constant literal'
                  : 'Differentially private synthesis';
        } else if (
          c.action === 'sequential_integer' ||
          ((c.action === 'fake' ||
            c.action === 'random_number' ||
            c.action === 'random_boolean' ||
            c.action === 'random_timestamp' ||
            c.action === 'custom_categorical' ||
            c.action === 'character_scramble') &&
            !consistent) ||
          (c.action === 'redact' && (params?.keep_last ?? 0) === 0)
        ) {
          privacyRank = 2;
          rationale = c.action === 'redact' ? 'Full-field redaction' : 'Data-free synthetic value';
        } else if (
          c.action === 'tokenize' ||
          c.action === 'template' ||
          c.action === 'algebraic' ||
          c.action === 'cross_table_sum' ||
          ((c.action === 'fake' ||
            c.action === 'random_number' ||
            c.action === 'random_boolean' ||
            c.action === 'random_timestamp' ||
            c.action === 'custom_categorical' ||
            c.action === 'character_scramble') &&
            consistent)
        ) {
          privacyRank = 3;
          rationale =
            c.action === 'tokenize'
              ? 'Deterministic keyed tokenization'
              : 'Consistent synthetic generator';
        } else if (
          c.action === 'date_shift' ||
          c.action === 'generalize' ||
          c.action === 'noise' ||
          c.action === 'categorical' ||
          c.action === 'continuous' ||
          c.action === 'event_timestamps' ||
          c.action === 'geo'
        ) {
          privacyRank = 4;
          rationale =
            c.action === 'date_shift'
              ? 'Consistent date perturbation'
              : 'Distribution-preserving or perturbation transform';
        } else if (
          c.action === 'redact' ||
          c.action === 'json_mask' ||
          c.action === 'xml_mask' ||
          c.action === 'html_mask' ||
          c.action === 'csv_mask' ||
          c.action === 'regex_mask' ||
          c.action === 'find_and_replace' ||
          c.action === 'array_map'
        ) {
          privacyRank = 5;
          rationale = 'Partial path-targeted masking';
        }
        const privacyStatus = !isSensitive
          ? 'not_sensitive'
          : emitsRows && (c.action === 'keep' || c.action === 'cast')
            ? 'at_risk'
            : 'protected';
        return {
          table: tableRef,
          column: c.column,
          classification: cls,
          privacy_status: privacyStatus,
          action: c.action,
          privacy_rank: privacyRank,
          rationale,
        };
      });
    })
    .sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  const rankCounts = {
    rank_1: privacyColumns.filter((c) => c.privacy_rank === 1).length,
    rank_2: privacyColumns.filter((c) => c.privacy_rank === 2).length,
    rank_3: privacyColumns.filter((c) => c.privacy_rank === 3).length,
    rank_4: privacyColumns.filter((c) => c.privacy_rank === 4).length,
    rank_5: privacyColumns.filter((c) => c.privacy_rank === 5).length,
    rank_6: privacyColumns.filter((c) => c.privacy_rank === 6).length,
  };
  const privacyReport: RunPrivacyReport = {
    id: nextMockId(MOCK_ID_KIND.report),
    run_id: run.id,
    policy_id: pv.policy_id,
    policy_version_id: pv.id,
    policy_version: pv.version,
    environment: policyEnv,
    snapshot_hash: report.snapshot_hash,
    total_columns: privacyColumns.length,
    at_risk_columns: privacyColumns.filter((c) => c.privacy_status === 'at_risk').length,
    protected_columns: privacyColumns.filter((c) => c.privacy_status === 'protected').length,
    not_sensitive_columns: privacyColumns.filter((c) => c.privacy_status === 'not_sensitive')
      .length,
    rank_counts: rankCounts,
    columns: privacyColumns,
    report_hash:
      `${definitionHash(pv.definition).replace(/^(?:sha256|fnv1a):/, '')}${run.id.replaceAll('-', '')}`
        .padEnd(64, '0')
        .slice(0, 64),
    created_at: run.finished_at,
  };
  state.privacyReports.push(privacyReport);
  for (const t of pv.definition.tables) {
    for (const c of t.columns) {
      state.lineage.push({
        id: nextMockId(MOCK_ID_KIND.lineage),
        run_id: run.id,
        policy_version_id: pv.id,
        source_table: `${t.schema_name}.${t.table_name}`,
        source_column: c.column,
        dest_table: `${t.schema_name.toLowerCase()}_${t.table_name.toLowerCase()}`,
        dest_column: c.column,
        rule: c.action,
        created_at: run.finished_at ?? new Date().toISOString(),
      });
    }
  }
  return 'committed';
}

function qualifiedTableName(schemaName: string, tableName: string): string {
  return schemaName ? `${schemaName}.${tableName}` : tableName;
}

function partitionsFor(
  pipelineId: string,
  partitionCount: number,
  selectedTables?: readonly string[] | null,
) {
  const pipeline = state.pipelines.find((p) => p.id === pipelineId);
  if (!pipeline) throw notFound('pipeline', pipelineId);
  const pv = findVersion(pipeline.policy_id, pipeline.policy_version);
  const selectedSet = selectedTables ? new Set(selectedTables) : null;
  const activeTables = selectedSet
    ? pv.definition.tables.filter((t) =>
        selectedSet.has(qualifiedTableName(t.schema_name, t.table_name)),
      )
    : pv.definition.tables;
  const perTable = selectedSet
    ? Math.max(1, partitionCount)
    : Math.max(1, Math.floor(partitionCount / Math.max(1, activeTables.length)));
  return {
    pipeline,
    pv,
    activeTables,
    specs: activeTables.flatMap((t) =>
      Array.from({ length: perTable }, (_, i) => ({
        schema: t.schema_name,
        table: t.table_name,
        partitionId: `${t.schema_name}.${t.table_name}#${i}`,
      })),
    ),
  };
}

async function verifyMockAuditEntries() {
  const pqc = await ensureMockPqc(state);
  const keysById = new Map<string, string>();
  keysById.set(pqc.auditKeyId, pqc.auditSummary.public_key_b64);
  for (const retired of pqc.retiredSigningKeys) {
    if (retired.purpose === 'audit_signing') {
      keysById.set(retired.key_id, retired.public_key_b64);
    }
  }

  let chainValid = true;
  let pqcValid = true;
  let signedEntries = 0;
  let error: string | null = null;
  let expectedPrev = GENESIS_AUDIT_HASH;

  for (let i = 0; i < state.auditEntries.length; i += 1) {
    const entry = state.auditEntries[i]!;
    if (entry.seq !== i + 1 || entry.prev_hash !== expectedPrev) {
      chainValid = false;
      pqcValid = false;
      error = error ?? `hash chain mismatch at sequence ${entry.seq}`;
    }
    expectedPrev = entry.entry_hash;

    if (!entry.pqc_key_id || !entry.pqc_signature_b64) {
      pqcValid = false;
      error = error ?? `audit entry seq ${entry.seq} missing ML-DSA-65 signature`;
      continue;
    }
    signedEntries += 1;
    const vk = keysById.get(entry.pqc_key_id);
    if (!vk || !verifyAuditEntrySignature(vk, entry.entry_hash, entry.pqc_signature_b64)) {
      pqcValid = false;
      error = error ?? `audit entry seq ${entry.seq} failed ML-DSA-65 verification`;
    }
  }

  return {
    chain_valid: chainValid,
    pqc_signatures_valid: pqcValid,
    entries_checked: state.auditEntries.length,
    signed_entries: signedEntries,
    algorithm: PQC_SIG_ALGORITHM,
    error,
  };
}

function computeMockSubsetEstimate(
  policyId: string,
  connectionId: string,
  snapshotId: string | null,
  definition: PolicyDefinition,
): PolicySubsetEstimateResponse {
  const catalog = snapshotId ? state.catalogs.get(snapshotId) : undefined;
  const catalogTables = catalog?.tables ?? [];
  const catalogByKey = new Map(catalogTables.map((t) => [`${t.schema_name}.${t.table_name}`, t]));

  const subsetting = definition.subsetting ?? null;
  const targets = subsetting?.targets ?? [];
  const primarySamplePercent = targets[0]?.sample_percent ?? 100;
  const proportionalRatio = Math.max(0, Math.min(1, primarySamplePercent / 100));
  const hasRootPredicate = targets.some((t) => Boolean(t.root_predicate?.trim()));

  // Check latest committed run for this policy and connection for run calibration.
  const policyVersionById = new Map(
    state.policyVersions.filter((pv) => pv.policy_id === policyId).map((pv) => [pv.id, pv]),
  );
  let calibratedRunId: string | null = null;
  let calibratedSamplePercent: number | null = null;
  const runStatsByTable = new Map<string, { rows_in: number; rows_out: number }>();

  const candidateRuns = [...state.runs]
    .filter(
      (r) =>
        (r.status === 'committed' || r.data_committed) &&
        policyVersionById.has(r.policy_version_id),
    )
    .sort((a, b) => b.started_at.localeCompare(a.started_at));

  for (const run of candidateRuns) {
    if (run.snapshot_id) {
      const snap = state.snapshots.find((s) => s.id === run.snapshot_id);
      if (snap && snap.connection_id !== connectionId) continue;
    }
    const perTable = new Map<string, { rows_in: number; rows_out: number }>();
    for (const part of run.partitions) {
      if (part.status !== 'completed' || !part.write_manifest) continue;
      const key = `${part.table_schema}.${part.table_name}`;
      const prev = perTable.get(key) ?? { rows_in: 0, rows_out: 0 };
      prev.rows_in += part.write_manifest.rows_in;
      prev.rows_out += part.write_manifest.rows_out;
      perTable.set(key, prev);
    }
    if ([...perTable.values()].some((s) => s.rows_in > 0)) {
      calibratedRunId = run.id;
      const pv = policyVersionById.get(run.policy_version_id);
      const pvTargets = pv?.definition.subsetting?.targets ?? [];
      calibratedSamplePercent =
        pvTargets.length === 1 && targets.length === 1
          ? (pvTargets[0]?.sample_percent ?? null)
          : null;
      for (const [k, v] of perTable) {
        runStatsByTable.set(k, v);
      }
      break;
    }
  }

  interface StepEntry {
    schema_name: string;
    table_name: string;
    table_ref: string;
    wave_index: number;
    mode: TableMode;
    role: SubsetEstimateRole;
    samplePercent?: number;
    parentRefs: string[];
    childRefs: string[];
  }

  const steps: StepEntry[] = [];
  let waveCount: number;

  if (subsetting) {
    const preview = buildSubsetGraphPreview(
      definition.tables,
      catalogTables,
      subsetting,
      definition.virtual_foreign_keys,
    );
    if (!preview.valid) {
      throw validation(preview.error ?? 'invalid subsetting configuration');
    }
    waveCount = preview.waves.length;
    for (const wave of preview.waves) {
      for (const step of wave.steps) {
        const dotIdx = step.table.indexOf('.');
        const schemaName = dotIdx >= 0 ? step.table.slice(0, dotIdx) : 'dbo';
        const tableName = dotIdx >= 0 ? step.table.slice(dotIdx + 1) : step.table;
        steps.push({
          schema_name: schemaName,
          table_name: tableName,
          table_ref: step.table,
          wave_index: wave.index,
          mode: step.mode,
          role: step.role,
          samplePercent: step.samplePercent,
          parentRefs: step.incomingEdges
            .filter((e) => e.direction === 'parent_to_child')
            .map((e) => e.fromTable),
          childRefs: step.incomingEdges
            .filter((e) => e.direction === 'child_to_lookup')
            .map((e) => e.fromTable),
        });
      }
    }
  } else {
    waveCount = definition.tables.length > 0 ? 1 : 0;
    const sortedTables = [...definition.tables].sort((a, b) =>
      `${a.schema_name}.${a.table_name}`.localeCompare(`${b.schema_name}.${b.table_name}`),
    );
    for (const tbl of sortedTables) {
      const mode = tbl.mode ?? 'de_identify';
      steps.push({
        schema_name: tbl.schema_name,
        table_name: tbl.table_name,
        table_ref: `${tbl.schema_name}.${tbl.table_name}`,
        wave_index: 0,
        mode,
        role:
          mode === 'truncate'
            ? 'truncate'
            : mode === 'preserve_destination'
              ? 'preserve_destination'
              : mode === 'incremental'
                ? 'incremental'
                : 'full',
        parentRefs: [],
        childRefs: [],
      });
    }
  }

  let usedRunCalibration = false;
  let sumSourceRows = 0;
  let anySourceRows = false;
  let sumOutputRows = 0;
  let anyOutputRows = false;
  let sumSourceBytes = 0;
  let anySourceBytes = false;
  let sumOutputBytes = 0;
  let anyOutputBytes = false;
  const missingStatsTables: string[] = [];

  const ratioToPct = (r: number) => Math.round(Math.max(0, Math.min(1, r)) * 1000) / 10;
  const scaleCount = (source: number, r: number) =>
    Math.min(source, Math.max(0, Math.round(source * Math.max(0, Math.min(1, r)))));

  const estimatedRatios = new Map<string, number>();

  const tables: TableSubsetEstimate[] = steps.map((step) => {
    const catTbl = catalogByKey.get(step.table_ref);
    const sourceRows = catTbl?.estimated_rows ?? null;
    const sourceBytes = catTbl?.estimated_bytes ?? null;
    if (sourceRows == null || sourceBytes == null) {
      missingStatsTables.push(step.table_ref);
    }

    let ratio: number;
    let calibrated = false;
    if (step.role === 'truncate' || step.role === 'preserve_destination') {
      ratio = 0.0;
    } else if (step.role === 'full' || step.role === 'incremental') {
      ratio = 1.0;
    } else if (step.role === 'root') {
      const ownRatio = Math.max(0, Math.min(1, (step.samplePercent ?? primarySamplePercent) / 100));
      if (step.parentRefs.length > 0) {
        let parentRatio = 1.0;
        for (const pRef of step.parentRefs) {
          parentRatio *= estimatedRatios.get(pRef) ?? proportionalRatio;
        }
        ratio = Math.max(0, Math.min(1, 1 - (1 - ownRatio) * (1 - parentRatio)));
      } else {
        ratio = ownRatio;
      }
    } else {
      const stats = runStatsByTable.get(step.table_ref);
      if (stats && stats.rows_in > 0) {
        const observed = Math.max(0, Math.min(1, stats.rows_out / stats.rows_in));
        ratio =
          calibratedSamplePercent &&
          calibratedSamplePercent > 0 &&
          calibratedSamplePercent !== primarySamplePercent
            ? Math.max(0, Math.min(1, observed * (primarySamplePercent / calibratedSamplePercent)))
            : observed;
        calibrated = true;
        usedRunCalibration = true;
      } else if (step.role === 'downstream' && step.parentRefs.length > 0) {
        let product = 1.0;
        for (const pRef of step.parentRefs) {
          product *= estimatedRatios.get(pRef) ?? proportionalRatio;
        }
        ratio = Math.max(0, Math.min(1, product));
      } else if (step.role === 'upstream_lookup' && step.childRefs.length > 0) {
        let complement = 1.0;
        for (const cRef of step.childRefs) {
          const r = estimatedRatios.get(cRef) ?? proportionalRatio;
          complement *= 1 - Math.max(0, Math.min(1, r));
        }
        ratio = Math.max(0, Math.min(1, 1 - complement));
      } else {
        ratio = proportionalRatio;
      }
    }
    estimatedRatios.set(step.table_ref, ratio);

    const estRows =
      step.role === 'truncate' || step.role === 'preserve_destination'
        ? 0
        : sourceRows != null
          ? scaleCount(sourceRows, ratio)
          : null;
    const estBytes =
      step.role === 'truncate' || step.role === 'preserve_destination'
        ? 0
        : sourceBytes != null
          ? scaleCount(sourceBytes, ratio)
          : null;

    if (sourceRows != null) {
      sumSourceRows += sourceRows;
      anySourceRows = true;
    }
    if (estRows != null) {
      sumOutputRows += estRows;
      anyOutputRows = true;
    }
    if (sourceBytes != null) {
      sumSourceBytes += sourceBytes;
      anySourceBytes = true;
    }
    if (estBytes != null) {
      sumOutputBytes += estBytes;
      anyOutputBytes = true;
    }

    return {
      schema_name: step.schema_name,
      table_name: step.table_name,
      table_ref: step.table_ref,
      wave_index: step.wave_index,
      mode: step.mode,
      role: step.role,
      source_rows: sourceRows,
      source_bytes: sourceBytes,
      estimated_output_rows: estRows,
      estimated_output_bytes: estBytes,
      row_retention_pct: ratioToPct(ratio),
      calibrated,
    };
  });

  const isEmpty = tables.length === 0;
  const totalSourceRows = isEmpty ? 0 : anySourceRows ? sumSourceRows : null;
  const totalOutputRows = isEmpty ? 0 : anyOutputRows ? sumOutputRows : null;
  const totalSourceBytes = isEmpty ? 0 : anySourceBytes ? sumSourceBytes : null;
  const totalOutputBytes = isEmpty ? 0 : anyOutputBytes ? sumOutputBytes : null;

  const calcReduction = (src: number | null, out: number | null): number | null => {
    if (src == null || out == null) return null;
    if (src === 0) return 0;
    return ratioToPct(1 - Math.min(out, src) / src);
  };

  const caveats: string[] = [];
  if (hasRootPredicate) {
    caveats.push(
      'Root filter predicate is active: row and byte estimates are approximations because predicate selectivity is not evaluated against source backup pages.',
    );
  }
  if (!snapshotId || catalogTables.length === 0) {
    caveats.push(
      'No discovered catalog snapshot statistics are available for this connection; row and byte totals are unknown until discovery completes.',
    );
  } else if (missingStatsTables.length > 0) {
    const count = missingStatsTables.length;
    const previewNames = missingStatsTables.slice(0, 3).join(', ');
    const suffix = count > 3 ? ` and ${count - 3} more` : '';
    caveats.push(
      `Partial catalog coverage: ${count} table${count === 1 ? '' : 's'} (${previewNames}${suffix}) ${count === 1 ? 'is' : 'are'} missing row or byte statistics and ${count === 1 ? 'is' : 'are'} excluded from totals rather than counted as 0.`,
    );
  }

  const provenance: SubsetEstimateProvenance = usedRunCalibration
    ? 'run_calibrated'
    : 'catalog_heuristic';

  return {
    policy_id: policyId,
    snapshot_id: snapshotId,
    provenance,
    calibrated_run_id: usedRunCalibration ? calibratedRunId : null,
    subsetting_enabled: Boolean(subsetting),
    total_source_rows: totalSourceRows,
    total_estimated_output_rows: totalOutputRows,
    total_source_bytes: totalSourceBytes,
    total_estimated_output_bytes: totalOutputBytes,
    row_reduction_pct: calcReduction(totalSourceRows, totalOutputRows),
    byte_reduction_pct: calcReduction(totalSourceBytes, totalOutputBytes),
    tables_with_missing_stats: missingStatsTables.length,
    wave_count: waveCount,
    tables,
    caveats,
  };
}

/**
 * Mirrors `prefers_fake_in_lower_env` in `crates/unbak-server/src/privacy.rs`.
 */
function prefersFakeInLowerEnv(columnName: string): boolean {
  const lower = columnName.trim().toLowerCase();
  return (
    lower.includes('email') ||
    lower.includes('first_name') ||
    lower.includes('last_name') ||
    lower.includes('full_name') ||
    lower === 'name' ||
    lower.endsWith('_name') ||
    lower.includes('address') ||
    lower.includes('street') ||
    lower.includes('city')
  );
}

/**
 * Mirrors `resolve_recommended_action` in `crates/unbak-server/src/privacy.rs` and
 * deny-by-default unclassified handling in `crates/unbak-server/src/store_memory.rs`.
 */
function resolveMockDriftDefaultAction(
  label: ClassificationLabel | null,
  logicalType: string,
  columnName: string,
  environment: PolicyEnvironment,
): ColumnAction {
  if (!label) return 'drop';
  if (label === 'public') return 'keep';
  if (label === 'secret' || label === 'free_text_possible_phi') return 'drop';
  if (label === 'phi.direct') return 'tokenize';
  if (label === 'pii') {
    if (environment === 'lower-env' && prefersFakeInLowerEnv(columnName)) {
      return 'fake';
    }
    return 'tokenize';
  }
  if (label === 'phi.quasi') {
    const lowerType = logicalType.trim().toLowerCase();
    return lowerType.includes('date') || lowerType.includes('timestamp')
      ? 'date_shift'
      : 'generalize';
  }
  return 'redact';
}

const MOCK_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_PIPELINE_HEALTH_STATUSES = new Set<PipelineHealthStatus>([
  'failing',
  'running',
  'healthy',
  'paused',
  'never_run',
]);

function parseMockOptionalUuid(raw: string | null, fieldName: string): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!MOCK_UUID_RE.test(trimmed)) {
    throw badRequest(`invalid UUID \`${trimmed}\` in \`${fieldName}\` query parameter`);
  }
  return trimmed.toLowerCase();
}

const MOCK_ACTIVE_RUN_STATUSES = new Set<Run['status']>([
  'planned',
  'running',
  'committing',
  'post_job',
]);

function classifyMockPipelineHealth(
  pipeline: Pipeline,
  pipelineRunsDesc: readonly Run[],
): PipelineHealthStatus {
  const hasActiveRun = pipelineRunsDesc.some((r) => MOCK_ACTIVE_RUN_STATUSES.has(r.status));
  if (hasActiveRun) return 'running';
  const latestRun = pipelineRunsDesc[0];
  if (latestRun?.status === 'failed' || Boolean(pipeline.auto_disabled_at)) {
    return 'failing';
  }
  if (pipeline.schedule_cron && !pipeline.schedule_enabled) {
    return 'paused';
  }
  if (!latestRun) {
    return 'never_run';
  }
  return 'healthy';
}

function filterMockPipelines(url: URL): Pipeline[] {
  const q = url.searchParams.get('q')?.trim().toLowerCase() ?? '';
  const scheduleStatus = url.searchParams.get('schedule_status') as PipelineScheduleStatus | null;
  const rawHealthStatus = url.searchParams.get('health_status')?.trim() ?? '';
  let healthStatus: PipelineHealthStatus | null = null;
  if (rawHealthStatus) {
    if (!VALID_PIPELINE_HEALTH_STATUSES.has(rawHealthStatus as PipelineHealthStatus)) {
      throw badRequest(`invalid health_status \`${rawHealthStatus}\``);
    }
    healthStatus = rawHealthStatus as PipelineHealthStatus;
  }
  const connectionId = parseMockOptionalUuid(
    url.searchParams.get('connection_id'),
    'connection_id',
  );
  const sinkId = parseMockOptionalUuid(url.searchParams.get('sink_id'), 'sink_id');
  const rawTagIds = url.searchParams.get('tag_ids') ?? '';
  const requiredTagIds = Array.from(
    new Set(
      rawTagIds
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
  for (const tid of requiredTagIds) {
    if (!MOCK_UUID_RE.test(tid)) {
      throw badRequest(`invalid UUID \`${tid}\` in \`tag_ids\` query parameter`);
    }
  }
  return state.pipelines.filter((p) => {
    if (q && !p.name.toLowerCase().includes(q)) return false;
    if (connectionId && p.connection_id.toLowerCase() !== connectionId) return false;
    if (sinkId && p.sink_id.toLowerCase() !== sinkId) return false;
    if (requiredTagIds.length > 0) {
      const assigned = new Set(p.tags.map((t) => t.id));
      if (!requiredTagIds.every((id) => assigned.has(id))) return false;
    }
    if (scheduleStatus === 'active' && !(p.schedule_cron && p.schedule_enabled)) return false;
    if (scheduleStatus === 'paused' && !(p.schedule_cron && !p.schedule_enabled)) return false;
    if (scheduleStatus === 'manual' && p.schedule_cron) return false;
    if (healthStatus) {
      const runsDesc = state.runs
        .filter((r) => r.pipeline_id === p.id)
        .slice()
        .sort((a, b) => {
          const cmp = Date.parse(b.started_at) - Date.parse(a.started_at);
          return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
        });
      if (classifyMockPipelineHealth(p, runsDesc) !== healthStatus) return false;
    }
    return true;
  });
}

export const handlers: HttpHandler[] = [
  // --- Post-Quantum Cryptography --------------------------------------------------------------
  route(
    'get',
    '/crypto/pqc-keys',
    async () => {
      const pqc = await ensureMockPqc(state);
      return pqcPublicKeysDto(pqc);
    },
    { public: true },
  ),
  route(
    'post',
    '/crypto/pqc-challenge',
    async () => {
      const pqc = await ensureMockPqc(state);
      const nowMs = Date.now();
      for (const [token, entry] of pqc.pendingChallenges) {
        if (entry.expiresAtMs <= nowMs) pqc.pendingChallenges.delete(token);
      }
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const challenge = toBase64Url(raw);
      const expiresAtMs = nowMs + PQC_CHALLENGE_TTL_MS;
      pqc.pendingChallenges.set(challenge, { keyId: pqc.kemKeyId, expiresAtMs });
      return {
        challenge,
        key_id: pqc.kemKeyId,
        expires_at: new Date(expiresAtMs).toISOString(),
      };
    },
    { public: true },
  ),
  route('post', '/crypto/pqc-keys/rotate', async ({ request, caller }) => {
    requirePermission(caller, 'keys:manage');
    const body = await jsonBody<RotatePqcKeysRequest>(request);
    if (!body.reason?.trim()) throw validation('rotation reason must be non-empty');
    const rotateKem = body.rotate_kem ?? true;
    const rotateSigning = body.rotate_signing ?? true;
    if (!rotateKem && !rotateSigning) {
      throw validation('at least one of rotate_kem or rotate_signing must be true');
    }

    const pqc = await ensureMockPqc(state);
    const now = new Date().toISOString();

    if (rotateKem) {
      pqc.kemVersion += 1;
      const nextKem = await generateMlKem768Keypair();
      pqc.kemKeyId = `pqc-kem-v${pqc.kemVersion}`;
      pqc.kemSecretKey = nextKem.secretKey;
      pqc.kemSummary = {
        key_id: pqc.kemKeyId,
        purpose: 'credential_kem',
        algorithm: PQC_KEM_ALGORITHM,
        standard: 'NIST FIPS 203',
        public_key_b64: nextKem.publicKeyB64,
        fingerprint_sha256: nextKem.fingerprintSha256,
        active: true,
        created_at: now,
        rotated_at: null,
      };
      pqc.pendingChallenges.clear();
    }

    if (rotateSigning) {
      pqc.retiredSigningKeys.push({ ...pqc.auditSummary, active: false, rotated_at: now });
      pqc.retiredSigningKeys.push({ ...pqc.tokenSummary, active: false, rotated_at: now });
      pqc.sigVersion += 1;
      const [nextAudit, nextToken] = await Promise.all([
        generateMlDsa65Keypair(),
        generateMlDsa65Keypair(),
      ]);
      pqc.auditKeyId = `pqc-audit-v${pqc.sigVersion}`;
      pqc.auditSecretKey = nextAudit.secretKey;
      pqc.auditSummary = {
        key_id: pqc.auditKeyId,
        purpose: 'audit_signing',
        algorithm: PQC_SIG_ALGORITHM,
        standard: 'NIST FIPS 204',
        public_key_b64: nextAudit.publicKeyB64,
        fingerprint_sha256: nextAudit.fingerprintSha256,
        active: true,
        created_at: now,
        rotated_at: null,
      };
      pqc.tokenKeyId = `pqc-token-v${pqc.sigVersion}`;
      pqc.tokenSecretKey = nextToken.secretKey;
      pqc.tokenSummary = {
        key_id: pqc.tokenKeyId,
        purpose: 'token_signing',
        algorithm: PQC_SIG_ALGORITHM,
        standard: 'NIST FIPS 204',
        public_key_b64: nextToken.publicKeyB64,
        fingerprint_sha256: nextToken.fingerprintSha256,
        active: true,
        created_at: now,
        rotated_at: null,
      };
    }

    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'pqc.keys.rotate',
      resource_kind: 'pqc_key',
      resource_id: pqc.auditKeyId,
      metadata: {
        reason: body.reason.trim(),
        rotate_kem: rotateKem,
        rotate_signing: rotateSigning,
        credential_kem_key_id: pqc.kemKeyId,
        audit_signing_key_id: pqc.auditKeyId,
        token_signing_key_id: pqc.tokenKeyId,
        high_risk: true,
      },
    });
    emitMockEvent(caller, {
      kind: 'pqc_keys_rotated',
      resourceKind: 'pqc_key',
      resourceId: pqc.kemKeyId,
      summary: `${caller.username} rotated NIST PQC keys (KEM ${pqc.kemKeyId}, Audit ${pqc.auditKeyId})`,
      severity: 'warning',
    });
    return pqcPublicKeysDto(pqc);
  }),

  // --- auth -----------------------------------------------------------------------------------
  route(
    'post',
    '/auth/login',
    async ({ request }) => {
      const body = await jsonBody<LoginRequest>(request);
      const { password, transport } = await resolvePasswordInput(
        `auth.login:${body.username}`,
        body.pqc_encrypted_password,
        body.password,
      );
      const u = state.users.find((c) => c.username === body.username);
      if (!u || !u.active || u.password !== password) {
        throw unauthorized('invalid username or password');
      }
      const token = `unbak_pqt_mock_${u.username}_${state.tokens.size + 1}`;
      state.tokens.set(token, u.id);
      const expiresAt = new Date(Date.now() + 12 * 3600 * 1000).toISOString();
      registerMockInteractiveSession(token, u.id, {
        device: 'Chrome 134 on macOS',
        clientIp: '10.24.8.14',
        expiresAt,
      });
      const profile = toProfile(u, state);
      await appendMockAuditEntry(state, {
        actor_id: profile.id,
        actor_role: primaryRoleOf(profile),
        action: 'auth.login',
        resource_kind: 'user',
        resource_id: profile.id,
        metadata: {
          username: profile.username,
          transport_crypto: transport,
          token_signature_algorithm: PQC_SIG_ALGORITHM,
        },
      });
      return {
        access_token: token,
        token_type: 'Bearer',
        expires_at: expiresAt,
        pqc_transport: transport,
        token_signature_algorithm: PQC_SIG_ALGORITHM,
        user: profile,
      };
    },
    { public: true },
  ),
  route('get', '/auth/me', ({ request, caller }) => {
    const requestedWs = request.headers.get('x-unbak-workspace')?.trim() || DEFAULT_WORKSPACE_ID;
    const ws = state.workspaces.find((w) => w.id === requestedWs && w.status === 'active');
    if (!ws) {
      throw notFound('workspace', requestedWs);
    }
    const isPlatformAdmin = Boolean(caller.is_platform_admin);
    const wsRoles = ws.members[caller.id] ?? (ws.id === DEFAULT_WORKSPACE_ID ? caller.roles : []);
    if (!isPlatformAdmin && wsRoles.length === 0) {
      throw forbidden('You are not a member of this workspace');
    }
    const effectiveRoles = isPlatformAdmin ? caller.roles : wsRoles;
    const storedUser = state.users.find((candidate) => candidate.id === caller.id);
    const globalPerms = new Set(
      storedUser ? toProfile(storedUser, state).permissions : caller.permissions,
    );
    return {
      ...caller,
      roles: effectiveRoles,
      permissions: isPlatformAdmin
        ? caller.permissions
        : resolveEffectivePermissions(
            effectiveRoles,
            caller.permission_overrides,
            state.roles,
          ).filter((perm) => {
            if (perm === 'system:settings_manage' || perm === 'worker:execute') {
              return false;
            }
            if (perm === 'users:manage' || perm === 'roles:manage') {
              return globalPerms.has(perm);
            }
            return true;
          }),
      active_workspace_id: ws.id,
      is_platform_admin: isPlatformAdmin,
    };
  }),
  route('get', '/system/status', () => {
    const activeCount = mockWorkers.filter((w) => w.status === 'online').length;
    const staleCount = mockWorkers.filter((w) => w.status === 'stale').length;
    const fleetStatus: WorkerFleetStatus =
      staleCount > 0 ? 'degraded' : activeCount > 0 ? 'healthy' : 'offline';
    let lastWorkerSeenAt: string | null = null;
    for (const worker of mockWorkers) {
      if (!lastWorkerSeenAt || Date.parse(worker.last_seen_at) > Date.parse(lastWorkerSeenAt)) {
        lastWorkerSeenAt = worker.last_seen_at;
      }
    }
    return {
      storage_mode: 'in_memory',
      ephemeral: true,
      ignored_database_url: false,
      active_workers_count: activeCount,
      stale_workers_count: staleCount,
      fleet_status: fleetStatus,
      last_worker_seen_at: lastWorkerSeenAt,
    };
  }),
  route('get', '/system/workers', () => mockWorkers.map((w) => ({ ...w }))),
  route('get', '/system/settings', () => buildMockRuntimeSettingsResponse()),
  route('put', '/system/settings/{key}', async ({ params, request, caller }) => {
    requirePermission(caller, 'system:settings_manage');
    const key = params.key ?? '';
    const body = await jsonBody<UpdateRuntimeEnvironmentSettingRequest>(request);
    const normalized = validateAndNormalizeMockRuntimeSetting(key, body.value ?? null);
    mockRuntimeSettingOverrides.set(key, {
      value: normalized,
      updated_at: new Date().toISOString(),
      updated_by: caller.id,
    });
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'system.settings.override',
      resource_kind: 'runtime_setting',
      resource_id: key,
      metadata: { key, value: normalized },
    });
    const entry = buildMockRuntimeSettingsResponse().settings.find((item) => item.key === key);
    if (!entry) throw notFound('runtime_setting', key);
    return entry;
  }),
  route('delete', '/system/settings/{key}', async ({ params, caller }) => {
    requirePermission(caller, 'system:settings_manage');
    const key = params.key ?? '';
    const snapshot = buildMockRuntimeSettingsResponse();
    const entry = snapshot.settings.find((item) => item.key === key);
    if (!entry) {
      throw notFound('runtime_setting', key);
    }
    if (entry.reload_mode === 'restart_only') {
      throw badRequest(`setting \`${key}\` is restart-only and cannot be modified at runtime`);
    }
    mockRuntimeSettingOverrides.delete(key);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'system.settings.reset',
      resource_kind: 'runtime_setting',
      resource_id: key,
      metadata: { key },
    });
    const updated = buildMockRuntimeSettingsResponse().settings.find((item) => item.key === key);
    if (!updated) throw notFound('runtime_setting', key);
    return updated;
  }),
  route('get', '/auth/tokens', ({ caller }) => {
    const nowMs = Date.now();
    return state.personalTokens
      .filter((tok) => tok.user_id === caller.id)
      .sort(
        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id),
      )
      .map((tok) => toApiTokenSummary(tok, nowMs));
  }),
  route(
    'post',
    '/auth/tokens',
    async ({ request, caller }) => {
      const body = await jsonBody<CreateApiTokenRequest>(request);
      const name = body.name?.trim() ?? '';
      if (!name) {
        throw validation('token name must be non-empty');
      }
      if (name.length > 80) {
        throw validation('token name must be at most 80 characters');
      }
      if (!ALLOWED_API_TOKEN_TTL_DAYS.has(body.expires_in_days)) {
        throw validation('expires_in_days must be one of 7, 30, 90, 180, or 365 days');
      }
      let normalizedScopes: Permission[] | null = null;
      if (body.scopes !== undefined && body.scopes !== null) {
        if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
          throw validation('scopes must contain at least one permission when provided');
        }
        const callerSet = new Set(caller.permissions);
        const missing: string[] = [];
        const deduped: Permission[] = [];
        const seen = new Set<Permission>();
        for (const perm of body.scopes) {
          if (!callerSet.has(perm)) {
            if (!missing.includes(perm)) missing.push(perm);
          } else if (!seen.has(perm)) {
            seen.add(perm);
            deduped.push(perm);
          }
        }
        if (missing.length > 0) {
          throw validation(
            `cannot grant scopes outside your effective permissions: ${missing.join(', ')}`,
          );
        }
        normalizedScopes = deduped;
      }
      const nowMs = Date.now();
      const activeCount = state.personalTokens.filter(
        (tok) => tok.user_id === caller.id && personalTokenStatus(tok, nowMs) === 'active',
      ).length;
      if (activeCount >= MAX_ACTIVE_API_TOKENS_PER_USER) {
        throw conflict(
          `maximum of ${MAX_ACTIVE_API_TOKENS_PER_USER} active personal API tokens per user reached`,
        );
      }
      const pqc = await ensureMockPqc(state);
      const id = nextMockId(MOCK_ID_KIND.apiToken);
      const createdAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + body.expires_in_days * 24 * 3600 * 1000).toISOString();
      const rawToken = `unbak_pqt_${btoa(
        JSON.stringify({
          v: 1,
          uid: caller.id,
          exp: Math.floor(Date.parse(expiresAt) / 1000),
          kid: pqc.tokenKeyId,
        }),
      )
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '')}.${id.replaceAll('-', '')}`;
      const stored = {
        id,
        user_id: caller.id,
        name,
        raw_token: rawToken,
        pqc_key_id: pqc.tokenKeyId,
        scopes: normalizedScopes,
        created_at: createdAt,
        last_used_at: null,
        expires_at: expiresAt,
        revoked_at: null,
      };
      state.personalTokens.push(stored);
      state.tokens.set(rawToken, caller.id);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'auth.token.create',
        resource_kind: 'api_token',
        resource_id: id,
        metadata: {
          token_id: id,
          name,
          scopes: stored.scopes,
          expires_at: expiresAt,
          pqc_key_id: stored.pqc_key_id,
          token_signature_algorithm: PQC_SIG_ALGORITHM,
        },
      });
      return {
        token: toApiTokenSummary(stored, nowMs),
        access_token: rawToken,
        token_type: 'Bearer',
        token_signature_algorithm: PQC_SIG_ALGORITHM,
      };
    },
    { status: 201 },
  ),
  route('delete', '/auth/tokens/{id}', async ({ params, caller }) => {
    const tokenId = params.id ?? '';
    const existing = state.personalTokens.find(
      (tok) => tok.id === tokenId && tok.user_id === caller.id,
    );
    if (!existing) {
      throw notFound('api_token', tokenId);
    }
    if (!existing.revoked_at) {
      existing.revoked_at = new Date().toISOString();
      state.tokens.delete(existing.raw_token);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'auth.token.revoke',
        resource_kind: 'api_token',
        resource_id: existing.id,
        metadata: {
          token_id: existing.id,
          name: existing.name,
          expires_at: existing.expires_at,
        },
      });
    }
    return {
      id: existing.id,
      name: existing.name,
      revoked_at: existing.revoked_at,
      status: 'revoked' as const,
    };
  }),
  route('get', '/auth/applications', ({ caller }) => {
    requirePermission(caller, 'users:manage');
    const nowMs = Date.now();
    return [...state.oauthApplications]
      .sort(
        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id.localeCompare(a.id),
      )
      .map((app): OAuthApplicationSummary => {
        const prevExpires =
          app.previous_secret_expires_at && Date.parse(app.previous_secret_expires_at) > nowMs
            ? app.previous_secret_expires_at
            : null;
        return {
          id: app.id,
          name: app.name,
          description: app.description,
          client_id: app.client_id,
          scopes: [...app.scopes],
          token_ttl_minutes: app.token_ttl_minutes,
          status: app.revoked_at ? 'revoked' : 'active',
          created_by: app.created_by,
          created_by_username: app.created_by_username,
          created_at: app.created_at,
          updated_at: app.updated_at,
          last_used_at: app.last_used_at,
          revoked_at: app.revoked_at,
          previous_secret_expires_at: prevExpires,
        };
      });
  }),
  route(
    'post',
    '/auth/applications',
    async ({ request, caller }) => {
      requirePermission(caller, 'users:manage');
      const body = await jsonBody<CreateOAuthApplicationRequest>(request);
      const name = body.name?.trim() ?? '';
      if (!name) throw validation('application name must be non-empty');
      if (name.length > 80) throw validation('application name must be at most 80 characters');
      const description = body.description?.trim() ?? '';
      if (description.length > 240) {
        throw validation('application description must be at most 240 characters');
      }
      const scopes = Array.from(new Set(body.scopes ?? []));
      if (scopes.length === 0) {
        throw validation('application must request at least one permission scope');
      }
      if (scopes.includes('users:manage') || scopes.includes('roles:manage')) {
        throw validation('OAuth2 applications cannot hold users:manage or roles:manage scopes');
      }
      const ttl = body.token_ttl_minutes ?? 15;
      if (ttl < 5 || ttl > 60) {
        throw validation('token_ttl_minutes must be between 5 and 60 minutes');
      }
      if (
        state.oauthApplications.some(
          (a) => !a.revoked_at && a.name.toLowerCase() === name.toLowerCase(),
        )
      ) {
        throw conflict(`an active OAuth2 application named \`${name}\` already exists`);
      }
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      const clientId = `unbak_app_${id.replace(/-/g, '').slice(0, 12)}`;
      const clientSecret = `unbak_sec_${crypto.randomUUID().replace(/-/g, '')}`;
      const record: MockOAuthApplication = {
        id,
        name,
        description,
        client_id: clientId,
        client_secret: clientSecret,
        previous_client_secret: null,
        previous_secret_expires_at: null,
        scopes,
        token_ttl_minutes: ttl,
        created_by: caller.id,
        created_by_username: caller.username,
        created_at: now,
        updated_at: now,
        last_used_at: null,
        revoked_at: null,
      };
      state.oauthApplications.unshift(record);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'auth.application.create',
        resource_kind: 'oauth_application',
        resource_id: record.id,
        metadata: {
          application_id: record.id,
          name: record.name,
          client_id: record.client_id,
          scopes: record.scopes,
          token_ttl_minutes: record.token_ttl_minutes,
        },
      });
      return {
        application: {
          id: record.id,
          name: record.name,
          description: record.description,
          client_id: record.client_id,
          scopes: [...record.scopes],
          token_ttl_minutes: record.token_ttl_minutes,
          status: 'active' as const,
          created_by: record.created_by,
          created_by_username: record.created_by_username,
          created_at: record.created_at,
          updated_at: record.updated_at,
          last_used_at: record.last_used_at,
          revoked_at: record.revoked_at,
          previous_secret_expires_at: null,
        },
        client_id: record.client_id,
        client_secret: clientSecret,
      };
    },
    { status: 201 },
  ),
  route('patch', '/auth/applications/{id}', async ({ params, request, caller }) => {
    requirePermission(caller, 'users:manage');
    const appId = params.id ?? '';
    const app = state.oauthApplications.find((a) => a.id === appId);
    if (!app) throw notFound('oauth_application', appId);
    if (app.revoked_at) throw conflict('cannot update a revoked OAuth2 application');
    const body = await jsonBody<UpdateOAuthApplicationRequest>(request);
    if (body.name !== undefined && body.name !== null) {
      const name = body.name.trim();
      if (!name) throw validation('application name must be non-empty');
      if (name.length > 80) throw validation('application name must be at most 80 characters');
      if (
        state.oauthApplications.some(
          (a) => a.id !== appId && !a.revoked_at && a.name.toLowerCase() === name.toLowerCase(),
        )
      ) {
        throw conflict(`an active OAuth2 application named \`${name}\` already exists`);
      }
      app.name = name;
    }
    if (body.description !== undefined && body.description !== null) {
      const desc = body.description.trim();
      if (desc.length > 240) {
        throw validation('application description must be at most 240 characters');
      }
      app.description = desc;
    }
    if (body.scopes !== undefined && body.scopes !== null) {
      const scopes = Array.from(new Set(body.scopes));
      if (scopes.length === 0) {
        throw validation('application must request at least one permission scope');
      }
      if (scopes.includes('users:manage') || scopes.includes('roles:manage')) {
        throw validation('OAuth2 applications cannot hold users:manage or roles:manage scopes');
      }
      app.scopes = scopes;
    }
    if (body.token_ttl_minutes !== undefined && body.token_ttl_minutes !== null) {
      if (body.token_ttl_minutes < 5 || body.token_ttl_minutes > 60) {
        throw validation('token_ttl_minutes must be between 5 and 60 minutes');
      }
      app.token_ttl_minutes = body.token_ttl_minutes;
    }
    app.updated_at = new Date().toISOString();
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'auth.application.update',
      resource_kind: 'oauth_application',
      resource_id: app.id,
      metadata: {
        application_id: app.id,
        name: app.name,
        client_id: app.client_id,
        scopes: app.scopes,
        token_ttl_minutes: app.token_ttl_minutes,
      },
    });
    return {
      id: app.id,
      name: app.name,
      description: app.description,
      client_id: app.client_id,
      scopes: [...app.scopes],
      token_ttl_minutes: app.token_ttl_minutes,
      status: 'active' as const,
      created_by: app.created_by,
      created_by_username: app.created_by_username,
      created_at: app.created_at,
      updated_at: app.updated_at,
      last_used_at: app.last_used_at,
      revoked_at: app.revoked_at,
      previous_secret_expires_at: app.previous_secret_expires_at,
    };
  }),
  route('post', '/auth/applications/{id}/rotate-secret', async ({ params, request, caller }) => {
    requirePermission(caller, 'users:manage');
    const appId = params.id ?? '';
    const app = state.oauthApplications.find((a) => a.id === appId);
    if (!app) throw notFound('oauth_application', appId);
    if (app.revoked_at) throw conflict('cannot rotate secret for a revoked OAuth2 application');
    const body = await jsonBody<RotateOAuthApplicationSecretRequest>(request).catch(() => ({
      overlap_minutes: 0,
    }));
    const overlapMinutes = body.overlap_minutes ?? 0;
    if (overlapMinutes > 60) {
      throw validation('overlap_minutes must be between 0 and 60 minutes');
    }
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const nextSecret = `unbak_sec_${crypto.randomUUID().replace(/-/g, '')}`;
    if (overlapMinutes > 0) {
      app.previous_client_secret = app.client_secret;
      app.previous_secret_expires_at = new Date(nowMs + overlapMinutes * 60_000).toISOString();
    } else {
      app.previous_client_secret = null;
      app.previous_secret_expires_at = null;
    }
    app.client_secret = nextSecret;
    app.updated_at = now;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'auth.application.rotate_secret',
      resource_kind: 'oauth_application',
      resource_id: app.id,
      metadata: {
        application_id: app.id,
        name: app.name,
        client_id: app.client_id,
        overlap_minutes: overlapMinutes,
      },
    });
    return {
      application: {
        id: app.id,
        name: app.name,
        description: app.description,
        client_id: app.client_id,
        scopes: [...app.scopes],
        token_ttl_minutes: app.token_ttl_minutes,
        status: 'active' as const,
        created_by: app.created_by,
        created_by_username: app.created_by_username,
        created_at: app.created_at,
        updated_at: app.updated_at,
        last_used_at: app.last_used_at,
        revoked_at: app.revoked_at,
        previous_secret_expires_at: app.previous_secret_expires_at,
      },
      client_id: app.client_id,
      client_secret: nextSecret,
      rotated_at: now,
      previous_secret_expires_at: app.previous_secret_expires_at,
    };
  }),
  route('delete', '/auth/applications/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'users:manage');
    const appId = params.id ?? '';
    const app = state.oauthApplications.find((a) => a.id === appId);
    if (!app) throw notFound('oauth_application', appId);
    if (!app.revoked_at) {
      const now = new Date().toISOString();
      app.revoked_at = now;
      app.updated_at = now;
      app.previous_client_secret = null;
      app.previous_secret_expires_at = null;
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'auth.application.revoke',
        resource_kind: 'oauth_application',
        resource_id: app.id,
        metadata: {
          application_id: app.id,
          name: app.name,
          client_id: app.client_id,
        },
      });
    }
    return {
      id: app.id,
      name: app.name,
      client_id: app.client_id,
      revoked_at: app.revoked_at,
      revoked_tokens: 0,
      status: 'revoked' as const,
    };
  }),
  route('post', '/auth/change-password', async ({ request, caller }) => {
    const body = await jsonBody<ChangePasswordRequest>(request);
    const { password: currentPassword, transport: currentTransport } = await resolvePasswordInput(
      `auth.change-password.current:${caller.id}`,
      body.pqc_encrypted_current_password,
      body.current_password,
    );
    const { password: newPassword, transport: newTransport } = await resolvePasswordInput(
      `auth.change-password.new:${caller.id}`,
      body.pqc_encrypted_new_password,
      body.new_password,
    );

    if (newPassword.length < 8 || newPassword.length > 256) {
      throw validation('password must be between 8 and 256 characters');
    }

    const u = state.users.find((candidate) => candidate.id === caller.id);
    if (!u || !u.active) {
      throw unauthorized('invalid or expired bearer token');
    }
    if (u.password !== currentPassword) {
      throw unauthorized('current password is incorrect');
    }
    if (newPassword === currentPassword) {
      throw validation('new password must be different from current password');
    }

    const transport =
      currentTransport === PQC_CREDENTIAL_ENVELOPE_ALGORITHM &&
      newTransport === PQC_CREDENTIAL_ENVELOPE_ALGORITHM
        ? PQC_CREDENTIAL_ENVELOPE_ALGORITHM
        : 'plaintext-over-tls';

    u.password = newPassword;
    const revokeApiTokens = Boolean(body.revoke_api_tokens);
    const { revokedSessions, revokedApiTokens } = revokeUserTokens(u.id, revokeApiTokens);
    const token = `unbak_pqt_mock_${u.username}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    state.tokens.set(token, u.id);
    registerMockInteractiveSession(token, u.id);
    const profile = toProfile(u, state);

    await appendMockAuditEntry(state, {
      actor_id: profile.id,
      actor_role: primaryRoleOf(profile),
      action: 'auth.password_changed',
      resource_kind: 'user',
      resource_id: profile.id,
      metadata: {
        username: profile.username,
        revoked_sessions: revokedSessions,
        revoked_api_tokens: revokedApiTokens,
        transport_crypto: transport,
        token_signature_algorithm: PQC_SIG_ALGORITHM,
      },
    });
    emitMockEvent(profile, {
      kind: 'user_sessions_revoked',
      resourceKind: 'user',
      resourceId: profile.id,
      summary: `${profile.username} changed their password and revoked ${revokedSessions} active session(s) and ${revokedApiTokens} personal API token(s)`,
      severity: 'warning',
      affectedUserIds: [profile.id],
      revokedUserIds: [profile.id],
      excludeOriginTabFromRevocation: true,
      revocationReason: 'Your password was changed in another session. Sign in again.',
    });

    return {
      access_token: token,
      token_type: 'Bearer',
      expires_at: new Date(Date.now() + 12 * 3600 * 1000).toISOString(),
      pqc_transport: transport,
      token_signature_algorithm: PQC_SIG_ALGORITHM,
      revoked_sessions: revokedSessions,
      revoked_api_tokens: revokedApiTokens,
      user: profile,
    };
  }),
  route('post', '/auth/logout', async ({ request, caller }) => {
    const header = request.headers.get('Authorization');
    if (header?.startsWith('Bearer ')) {
      const rawToken = header.slice('Bearer '.length);
      state.tokens.delete(rawToken);
      state.sessions.delete(rawToken);
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'auth.logout',
      resource_kind: 'user',
      resource_id: caller.id,
      metadata: {
        username: caller.username,
      },
    });
    return { logged_out: true };
  }),
  route('get', '/auth/sessions', ({ request, caller }) => {
    const header = request.headers.get('Authorization');
    const currentRaw = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    const nowMs = Date.now();
    return [...state.sessions.values()]
      .filter((sess) => sess.user_id === caller.id && Date.parse(sess.expires_at) > nowMs)
      .map((sess) => ({
        id: sess.id,
        device: sess.device,
        client_ip: sess.client_ip,
        created_at: sess.created_at,
        last_seen_at: sess.last_seen_at,
        expires_at: sess.expires_at,
        is_current: sess.raw_token === currentRaw,
      }))
      .sort((a, b) => {
        if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
        return Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at);
      });
  }),
  route('delete', '/auth/sessions/{id}', async ({ params, caller }) => {
    const sessionId = params.id ?? '';
    const nowMs = Date.now();
    let matchedToken: string | null = null;
    let matchedDevice = 'Unknown browser';
    for (const [rawToken, sess] of state.sessions.entries()) {
      if (
        sess.id === sessionId &&
        sess.user_id === caller.id &&
        Date.parse(sess.expires_at) > nowMs
      ) {
        matchedToken = rawToken;
        matchedDevice = sess.device;
        break;
      }
    }
    if (!matchedToken) {
      throw notFound('session', sessionId);
    }
    state.tokens.delete(matchedToken);
    state.sessions.delete(matchedToken);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'auth.session_revoked',
      resource_kind: 'session',
      resource_id: sessionId,
      metadata: {
        username: caller.username,
        session_id: sessionId,
        device: matchedDevice,
      },
    });
    emitMockEvent(caller, {
      kind: 'user_sessions_revoked',
      resourceKind: 'session',
      resourceId: sessionId,
      parentId: caller.id,
      summary: `${caller.username} revoked an active session`,
      severity: 'warning',
      affectedUserIds: [caller.id],
    });
    return { id: sessionId, revoked: true };
  }),
  route('post', '/auth/logout-all', async ({ request, caller }) => {
    const header = request.headers.get('Authorization');
    const currentRaw = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    const nowMs = Date.now();
    const toRevoke: string[] = [];
    for (const [rawToken, sess] of state.sessions.entries()) {
      if (
        sess.user_id === caller.id &&
        rawToken !== currentRaw &&
        Date.parse(sess.expires_at) > nowMs
      ) {
        toRevoke.push(rawToken);
      }
    }
    for (const rawToken of toRevoke) {
      state.tokens.delete(rawToken);
      state.sessions.delete(rawToken);
    }
    const revokedCount = toRevoke.length;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'auth.sessions_revoked_other',
      resource_kind: 'user',
      resource_id: caller.id,
      metadata: {
        username: caller.username,
        revoked_count: revokedCount,
      },
    });
    emitMockEvent(caller, {
      kind: 'user_sessions_revoked',
      resourceKind: 'user',
      resourceId: caller.id,
      summary: `${caller.username} signed out ${revokedCount} other active session(s)`,
      severity: 'warning',
      affectedUserIds: [caller.id],
      excludeOriginTabFromRevocation: true,
    });
    return { revoked_count: revokedCount };
  }),
  // --- user invitations & self-service password reset -----------------------------------------
  route('get', '/users/invitations', ({ caller }) => {
    requirePermission(caller, 'users:manage');
    return {
      invitations: [...state.invitations]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
        .map(toPublicInvitation),
      smtp_configured: state.smtpSettings.configured,
      default_expiry_hours: 72,
    };
  }),
  route(
    'post',
    '/users/invitations',
    async ({ request, caller }) => {
      requirePermission(caller, 'users:manage');
      if (state.oidcConfig.enabled && state.oidcConfig.require_sso_auth) {
        throw forbidden(
          'local user invitations are disabled because SSO authentication is required',
        );
      }
      const body = await jsonBody<CreateUserInvitationRequest>(request);
      const email = body.email?.trim().toLowerCase() ?? '';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw validation('email must be a valid email address');
      }
      const displayName = body.display_name?.trim() ?? '';
      if (!displayName) throw validation('display_name must be non-empty');
      const username = body.username?.trim() ?? '';
      if (!/^[A-Za-z0-9._-]{2,64}$/.test(username)) {
        throw validation('username must be 2–64 ASCII letters, digits, `.`, `_`, or `-`');
      }
      if (state.users.some((u) => u.username === username)) {
        throw conflict(`username \`${username}\` already exists`);
      }
      if (
        state.invitations.some(
          (inv) =>
            inv.status === 'pending' &&
            Date.parse(inv.expires_at) > Date.now() &&
            (inv.username === username || inv.email === email),
        )
      ) {
        throw conflict('a pending invitation already exists for that email or username');
      }
      const roles = validateRolesList(body.roles ?? []);
      const overrides = validateOverrides(body.permission_overrides ?? []);
      const grantedPerms = resolveEffectivePermissions(roles, overrides, state.roles);
      requirePermissionSubset(
        delegablePermissionsFor(caller.permissions),
        grantedPerms,
        'privilege escalation blocked: cannot invite a user with permissions you do not hold',
      );
      const hours = body.expires_in_hours ?? 72;
      if (hours < 1 || hours > 168) {
        throw validation('expires_in_hours must be between 1 and 168');
      }
      const id = nextMockId(MOCK_ID_KIND.user);
      const rawToken = `unbak_inv_${id.replaceAll('-', '')}.${Math.random().toString(36).slice(2, 14)}`;
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
      const smtpActive = state.smtpSettings.configured;
      const inv = {
        id,
        email,
        display_name: displayName,
        username,
        roles,
        permission_overrides: overrides,
        status: 'pending' as const,
        delivery_status: smtpActive ? ('email_sent' as const) : ('manual_link' as const),
        delivery_error: null,
        invited_by: caller.id,
        invited_by_username: caller.username,
        created_at: nowIso,
        expires_at: expiresAt,
        redeemed_at: null,
        revoked_at: null,
        last_sent_at: smtpActive ? nowIso : null,
        raw_token: rawToken,
      };
      state.invitations.unshift(inv);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'user.invitation.create',
        resource_kind: 'user_invitation',
        resource_id: id,
        metadata: {
          email,
          username,
          roles,
          delivery_status: inv.delivery_status,
        },
      });
      return {
        invitation: toPublicInvitation(inv),
        invite_path: `/invite/${rawToken}`,
        smtp_configured: smtpActive,
      };
    },
    { status: 201 },
  ),
  route('post', '/users/invitations/{id}/resend', async ({ params, caller }) => {
    requirePermission(caller, 'users:manage');
    if (state.oidcConfig.enabled && state.oidcConfig.require_sso_auth) {
      throw forbidden('local user invitations are disabled because SSO authentication is required');
    }
    const id = params.id ?? '';
    const inv = state.invitations.find((item) => item.id === id);
    if (!inv) throw notFound('invitation', id);
    if (inv.status !== 'pending') {
      throw conflict(`cannot resend invitation in status \`${inv.status}\``);
    }
    const rawToken = `unbak_inv_${inv.id.replaceAll('-', '')}.${Math.random().toString(36).slice(2, 14)}`;
    const nowIso = new Date().toISOString();
    inv.raw_token = rawToken;
    inv.expires_at = new Date(Date.now() + 72 * 3600 * 1000).toISOString();
    inv.delivery_status = state.smtpSettings.configured ? 'email_sent' : 'manual_link';
    inv.delivery_error = null;
    inv.last_sent_at = state.smtpSettings.configured ? nowIso : null;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'user.invitation.resend',
      resource_kind: 'user_invitation',
      resource_id: inv.id,
      metadata: {
        email: inv.email,
        username: inv.username,
        delivery_status: inv.delivery_status,
      },
    });
    return {
      invitation: toPublicInvitation(inv),
      invite_path: `/invite/${rawToken}`,
      smtp_configured: state.smtpSettings.configured,
    };
  }),
  route('post', '/users/invitations/{id}/revoke', async ({ params, caller }) => {
    requirePermission(caller, 'users:manage');
    const id = params.id ?? '';
    const inv = state.invitations.find((item) => item.id === id);
    if (!inv) throw notFound('invitation', id);
    if (inv.status !== 'pending') {
      throw conflict(`cannot revoke invitation in status \`${inv.status}\``);
    }
    inv.status = 'revoked';
    inv.revoked_at = new Date().toISOString();
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'user.invitation.revoke',
      resource_kind: 'user_invitation',
      resource_id: inv.id,
      metadata: { email: inv.email, username: inv.username },
    });
    return { invitation: toPublicInvitation(inv) };
  }),
  route(
    'get',
    '/invitations/{token}',
    ({ params }) => {
      if (state.oidcConfig.enabled && state.oidcConfig.require_sso_auth) {
        throw forbidden(
          'local invitation activation is disabled because SSO authentication is required',
        );
      }
      const token = params.token ?? '';
      const inv = state.invitations.find((item) => item.raw_token === token);
      if (!inv) throw notFound('invitation', 'token');
      if (inv.status === 'revoked') throw conflict('this invitation has been revoked');
      if (inv.status === 'redeemed') throw conflict('this invitation has already been redeemed');
      if (Date.parse(inv.expires_at) <= Date.now()) {
        throw conflict('this invitation has expired');
      }
      return {
        valid: true,
        invitation_id: inv.id,
        email: inv.email,
        display_name: inv.display_name,
        username: inv.username,
        roles: [...inv.roles],
        invited_by_username: inv.invited_by_username,
        expires_at: inv.expires_at,
      };
    },
    { public: true },
  ),
  route(
    'post',
    '/invitations/{token}/accept',
    async ({ params, request }) => {
      if (state.oidcConfig.enabled && state.oidcConfig.require_sso_auth) {
        throw forbidden(
          'local invitation activation is disabled because SSO authentication is required',
        );
      }
      const token = params.token ?? '';
      const inv = state.invitations.find((item) => item.raw_token === token);
      if (!inv) throw notFound('invitation', 'token');
      if (inv.status !== 'pending' || Date.parse(inv.expires_at) <= Date.now()) {
        throw conflict('invitation is no longer valid');
      }
      const body = await jsonBody<AcceptInvitationRequest>(request);
      const { password, transport } = await resolvePasswordInput(
        `auth.invite.accept:${inv.id}`,
        body.pqc_encrypted_password,
        body.password,
      );
      if (password.length < 8 || password.length > 256) {
        throw validation('password must be between 8 and 256 characters');
      }
      if (state.users.some((u) => u.username === inv.username)) {
        throw conflict(`username \`${inv.username}\` already exists`);
      }
      const nowIso = new Date().toISOString();
      const created = {
        id: nextMockId(MOCK_ID_KIND.user),
        username: inv.username,
        display_name: inv.display_name,
        email: inv.email,
        roles: [...inv.roles],
        permission_overrides: inv.permission_overrides.map((ov) => ({ ...ov })),
        active: true,
        provisioning_source: 'local' as const,
        created_at: nowIso,
        password,
      };
      state.users.push(created);
      inv.status = 'redeemed';
      inv.redeemed_at = nowIso;

      const accessToken = `unbak_pqt_mock_${created.username}_${state.tokens.size + 1}`;
      state.tokens.set(accessToken, created.id);
      const expiresAt = new Date(Date.now() + 12 * 3600 * 1000).toISOString();
      registerMockInteractiveSession(accessToken, created.id, {
        device: 'Chrome 134 on macOS',
        clientIp: '10.24.8.14',
        expiresAt,
      });
      const profile = toProfile(created, state);
      await appendMockAuditEntry(state, {
        actor_id: profile.id,
        actor_role: primaryRoleOf(profile),
        action: 'user.invitation.redeem',
        resource_kind: 'user_invitation',
        resource_id: inv.id,
        metadata: {
          username: profile.username,
          email: inv.email,
          transport_crypto: transport,
        },
      });
      return {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_at: expiresAt,
        pqc_transport: transport,
        token_signature_algorithm: PQC_SIG_ALGORITHM,
        user: profile,
      };
    },
    { public: true },
  ),
  route(
    'get',
    '/auth/oidc/status',
    () => ({
      enabled: state.oidcConfig.enabled,
      provider_label: state.oidcConfig.enabled ? state.oidcConfig.provider_label : null,
      require_sso_auth: state.oidcConfig.enabled ? state.oidcConfig.require_sso_auth : false,
    }),
    { public: true },
  ),
  route(
    'post',
    '/auth/oidc/exchange',
    async ({ request }) => {
      if (!state.oidcConfig.enabled) {
        throw notFound('oidc', 'provider');
      }
      const body = await jsonBody<OidcExchangeRequest>(request);
      const code = body.code?.trim() ?? '';
      if (!code) {
        throw unauthorized('invalid or expired OIDC exchange code');
      }
      const username = state.oidcExchangeCodes.get(code);
      if (!username) {
        throw unauthorized('invalid or expired OIDC exchange code');
      }
      state.oidcExchangeCodes.delete(code);
      const user = state.users.find((u) => u.username === username && u.active);
      if (!user) {
        throw unauthorized('account is inactive or unknown');
      }
      await ensureMockPqc(state);
      const rawToken = `unbak_pqt_oidc_${user.username}_${state.tokens.size + 1}`;
      const expiresAt = new Date(
        Date.now() + state.oidcConfig.session_ttl_hours * 3600 * 1000,
      ).toISOString();
      state.tokens.set(rawToken, user.id);
      registerMockInteractiveSession(rawToken, user.id, { expiresAt });
      const profile = toProfile(user, state);
      await appendMockAuditEntry(state, {
        actor_id: user.id,
        actor_role: primaryRoleOf(profile),
        action: 'auth.oidc.login',
        resource_kind: 'user',
        resource_id: user.id,
        metadata: {
          issuer: state.oidcConfig.issuer_url,
          username: user.username,
          roles: profile.roles,
        },
      });
      return {
        access_token: rawToken,
        token_type: 'Bearer',
        expires_at: expiresAt,
        pqc_transport: 'oidc_pkce_s256',
        token_signature_algorithm: PQC_SIG_ALGORITHM,
        user: profile,
      };
    },
    { public: true },
  ),
  route('get', '/auth/oidc/config', ({ caller }) => {
    requirePermission(caller, 'users:manage');
    return {
      ...state.oidcConfig,
      scopes: [...state.oidcConfig.scopes],
      role_mapping: { ...state.oidcConfig.role_mapping },
    };
  }),
  route(
    'get',
    '/auth/signup/status',
    () => ({
      enabled:
        state.signupSettings.enabled &&
        !(state.oidcConfig.enabled && state.oidcConfig.require_sso_auth),
    }),
    { public: true },
  ),
  route(
    'post',
    '/auth/signup',
    async ({ request }) => {
      if (state.oidcConfig.enabled && state.oidcConfig.require_sso_auth) {
        throw forbidden('self-service signup is disabled because SSO authentication is required');
      }
      if (!state.signupSettings.enabled) {
        throw forbidden(
          'Self-service registration is currently disabled. Contact a workspace administrator for an invitation.',
        );
      }
      const body = await jsonBody<SignupRequest>(request);
      const displayName = body.display_name?.trim() ?? '';
      if (!displayName || displayName.length > 128) {
        throw validation('display_name must be between 1 and 128 characters');
      }
      const username = body.username?.trim() ?? '';
      if (username.length < 2 || username.length > 64 || !/^[A-Za-z0-9._-]+$/.test(username)) {
        throw validation(
          'username must be 2-64 characters containing only ASCII letters, digits, `.`, `_`, or `-`',
        );
      }
      const email = body.email?.trim() ?? '';
      const atIdx = email.lastIndexOf('@');
      if (atIdx <= 0 || atIdx !== email.indexOf('@') || !email.slice(atIdx + 1).includes('.')) {
        throw validation('email must be a valid email address');
      }
      const domain = email.slice(atIdx + 1).toLowerCase();
      if (!state.signupSettings.allowed_domains.includes(domain)) {
        throw forbidden(
          'Self-service registration could not be completed for the supplied details. Contact a workspace administrator for an invitation.',
        );
      }
      const { password, transport } = await resolvePasswordInput(
        `auth.signup:${username}`,
        body.pqc_encrypted_password,
        body.password,
      );
      if (password.length < 8 || password.length > 256) {
        throw validation('password must be between 8 and 256 characters');
      }
      const roleRec = state.roles.find((r) => r.name === state.signupSettings.default_role);
      if (!roleRec || roleRec.name !== 'viewer') {
        throw forbidden(
          'Self-service registration is unavailable because the configured default role is not permitted.',
        );
      }
      if (
        state.users.some(
          (u) =>
            u.username.toLowerCase() === username.toLowerCase() ||
            (u.email?.toLowerCase() ?? '') === email.toLowerCase(),
        )
      ) {
        throw forbidden(
          'Self-service registration could not be completed for the supplied details. Contact a workspace administrator for an invitation.',
        );
      }

      const nowIso = new Date().toISOString();
      const created = {
        id: nextMockId(MOCK_ID_KIND.user),
        username,
        display_name: displayName,
        email,
        roles: [roleRec.name],
        permission_overrides: [] as PermissionOverride[],
        active: true,
        provisioning_source: 'local' as const,
        created_at: nowIso,
        password,
      };
      state.users.push(created);

      const accessToken = `unbak_pqt_mock_${created.username}_${state.tokens.size + 1}`;
      state.tokens.set(accessToken, created.id);
      const expiresAt = new Date(Date.now() + 8 * 3600 * 1000).toISOString();
      registerMockInteractiveSession(accessToken, created.id, {
        device: 'Chrome 134 on macOS',
        clientIp: '10.24.8.14',
        expiresAt,
      });
      const profile = toProfile(created, state);
      await appendMockAuditEntry(state, {
        actor_id: profile.id,
        actor_role: primaryRoleOf(profile),
        action: 'user.signup',
        resource_kind: 'user',
        resource_id: profile.id,
        metadata: {
          user_id: profile.id,
          username: profile.username,
          email_domain: domain,
          roles: profile.roles,
          transport_crypto: transport,
          high_risk: false,
        },
      });
      return {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_at: expiresAt,
        pqc_transport: transport,
        token_signature_algorithm: PQC_SIG_ALGORITHM,
        user: profile,
      };
    },
    { public: true, status: 201 },
  ),
  route(
    'get',
    '/auth/password-reset/status',
    () => ({
      smtp_configured:
        state.smtpSettings.configured &&
        !(state.oidcConfig.enabled && state.oidcConfig.require_sso_auth),
    }),
    { public: true },
  ),
  route(
    'post',
    '/auth/password-reset/request',
    async ({ request }) => {
      if (state.oidcConfig.enabled && state.oidcConfig.require_sso_auth) {
        throw forbidden('local password reset is disabled because SSO authentication is required');
      }
      const body = await jsonBody<RequestPasswordResetRequest>(request);
      const identifier = body.identifier?.trim().toLowerCase() ?? '';
      if (!identifier) {
        throw validation('identifier must be non-empty');
      }
      if (!state.smtpSettings.configured) {
        return {
          accepted: false,
          smtp_configured: false,
          message:
            'Self-service password reset is unavailable because workspace SMTP is not configured. Contact your workspace administrator to reset your password.',
        };
      }
      const matched = state.users.find(
        (u) =>
          u.active &&
          (u.username.toLowerCase() === identifier ||
            (u.email?.toLowerCase() ?? '') === identifier),
      );
      if (matched && matched.email) {
        const id = nextMockId(MOCK_ID_KIND.user);
        const rawToken = `unbak_rst_${id.replaceAll('-', '')}.${Math.random().toString(36).slice(2, 14)}`;
        state.passwordResets.push({
          id,
          user_id: matched.id,
          username: matched.username,
          display_name: matched.display_name,
          expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
          used_at: null,
          raw_token: rawToken,
        });
        await appendMockAuditEntry(state, {
          actor_id: matched.id,
          actor_role: primaryRoleOf(toProfile(matched, state)),
          action: 'auth.password_reset.request',
          resource_kind: 'user',
          resource_id: matched.id,
          metadata: { username: matched.username },
        });
      }
      return {
        accepted: true,
        smtp_configured: true,
        message:
          'If an active account with a verified email matches that identifier, a password reset link has been sent.',
      };
    },
    { public: true },
  ),
  route(
    'get',
    '/auth/password-reset/{token}',
    ({ params }) => {
      if (state.oidcConfig.enabled && state.oidcConfig.require_sso_auth) {
        throw forbidden('local password reset is disabled because SSO authentication is required');
      }
      const token = params.token ?? '';
      const reset = state.passwordResets.find((item) => item.raw_token === token);
      if (!reset) throw notFound('password_reset', 'token');
      if (reset.used_at || Date.parse(reset.expires_at) <= Date.now()) {
        throw conflict('this password reset link is expired or has already been used');
      }
      return {
        valid: true,
        reset_id: reset.id,
        username: reset.username,
        display_name: reset.display_name,
        expires_at: reset.expires_at,
      };
    },
    { public: true },
  ),
  route(
    'post',
    '/auth/password-reset/{token}/confirm',
    async ({ params, request }) => {
      if (state.oidcConfig.enabled && state.oidcConfig.require_sso_auth) {
        throw forbidden('local password reset is disabled because SSO authentication is required');
      }
      const token = params.token ?? '';
      const reset = state.passwordResets.find((item) => item.raw_token === token);
      if (!reset) throw notFound('password_reset', 'token');
      if (reset.used_at || Date.parse(reset.expires_at) <= Date.now()) {
        throw conflict('this password reset link is expired or has already been used');
      }
      const body = await jsonBody<ConfirmPasswordResetRequest>(request);
      const { password, transport } = await resolvePasswordInput(
        `auth.password-reset.confirm:${reset.id}`,
        body.pqc_encrypted_password,
        body.password,
      );
      if (password.length < 8 || password.length > 256) {
        throw validation('password must be between 8 and 256 characters');
      }
      const user = state.users.find((u) => u.id === reset.user_id);
      if (!user || !user.active) {
        throw conflict('account is inactive or no longer exists');
      }
      user.password = password;
      reset.used_at = new Date().toISOString();
      const revoked = revokeUserTokens(user.id, true).total;
      await appendMockAuditEntry(state, {
        actor_id: user.id,
        actor_role: primaryRoleOf(toProfile(user, state)),
        action: 'auth.password_reset.confirm',
        resource_kind: 'user',
        resource_id: user.id,
        metadata: {
          username: user.username,
          revoked_sessions: revoked,
          transport_crypto: transport,
        },
      });
      return {
        reset: true,
        username: user.username,
        revoked_sessions: revoked,
      };
    },
    { public: true },
  ),

  // --- permissions, users & roles (Admin RBAC) ------------------------------------------------
  route('get', '/permissions', () => [...PERMISSION_CATALOG]),
  route('get', '/users', ({ caller }) => {
    requirePermission(caller, 'users:manage');
    return [...state.users]
      .sort((a, b) => a.username.localeCompare(b.username))
      .map((u) => toProfile(u, state));
  }),
  route(
    'post',
    '/users',
    async ({ request, caller }) => {
      requirePermission(caller, 'users:manage');
      const body = await jsonBody<CreateUserRequest>(request);
      const username = body.username?.trim() ?? '';
      if (!/^[A-Za-z0-9._-]{2,64}$/.test(username)) {
        throw validation('username must be 2–64 ASCII letters, digits, `.`, `_`, or `-`');
      }
      const displayName = body.display_name?.trim() ?? '';
      if (!displayName) throw validation('display_name must be non-empty');
      if (state.users.some((u) => u.username === username)) {
        throw conflict(`username \`${username}\` already exists`);
      }
      const { password, transport } = await resolvePasswordInput(
        `users.create:${username}`,
        body.pqc_encrypted_password,
        body.password,
      );
      if (password.length < 8 || password.length > 256) {
        throw validation('password must be between 8 and 256 characters');
      }
      const roles = validateRolesList(body.roles ?? []);
      const overrides = validateOverrides(body.permission_overrides ?? []);
      const grantedPerms = resolveEffectivePermissions(roles, overrides, state.roles);
      requirePermissionSubset(
        delegablePermissionsFor(caller.permissions),
        grantedPerms,
        'privilege escalation blocked: cannot grant permissions you do not hold',
      );
      const rawEmail = body.email?.trim() ?? '';
      const normalizedEmail = rawEmail ? rawEmail.toLowerCase() : null;
      if (normalizedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        throw validation('email must be a valid email address');
      }
      const created = {
        id: nextMockId(MOCK_ID_KIND.user),
        username,
        display_name: displayName,
        email: normalizedEmail,
        roles,
        permission_overrides: overrides,
        active: true,
        provisioning_source: 'local' as const,
        created_at: new Date().toISOString(),
        password,
      };
      state.users.push(created);
      const profile = toProfile(created, state);
      const highRisk = profile.permissions.some((p) => HIGH_RISK_PERMISSIONS.has(p));
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'user.create',
        resource_kind: 'user',
        resource_id: profile.id,
        metadata: {
          username: profile.username,
          roles: profile.roles,
          override_count: profile.permission_overrides.length,
          transport_crypto: transport,
          high_risk: highRisk,
        },
      });
      emitMockEvent(caller, {
        kind: 'user_created',
        resourceKind: 'user',
        resourceId: profile.id,
        summary: `${caller.username} created user ${profile.username}`,
        severity: 'success',
        affectedUserIds: [profile.id],
      });
      return profile;
    },
    { status: 201 },
  ),
  route('patch', '/users/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'users:manage');
    const userId = params.id ?? '';
    const existing = state.users.find((u) => u.id === userId);
    if (!existing) throw notFound('user', userId);
    const body = await jsonBody<UpdateUserRequest>(request);

    const prevPerms = resolveEffectivePermissions(
      existing.roles,
      existing.permission_overrides,
      state.roles,
    );
    const nextActive = body.active ?? existing.active;
    const nextRoles = body.roles ? validateRolesList(body.roles) : [...existing.roles];
    const nextOverrides = body.permission_overrides
      ? validateOverrides(body.permission_overrides)
      : existing.permission_overrides.map((ov) => ({ ...ov }));
    const nextPerms = resolveEffectivePermissions(nextRoles, nextOverrides, state.roles);

    if (userId === caller.id) {
      const escalated = nextPerms.filter((p) => !prevPerms.includes(p));
      if (escalated.length > 0) {
        throw forbidden(
          `self-escalation blocked: cannot grant yourself new permission(s) [${escalated.join(', ')}]`,
        );
      }
      requirePermissionSubset(
        caller.permissions,
        nextPerms,
        'privilege escalation blocked: cannot grant permissions you do not hold',
      );
    } else {
      const delegable = delegablePermissionsFor(caller.permissions);
      requirePermissionSubset(
        delegable,
        prevPerms,
        'target-dominance violation: cannot modify a user with permissions you do not hold',
      );
      requirePermissionSubset(
        delegable,
        nextPerms,
        'privilege escalation blocked: cannot grant permissions you do not hold',
      );
    }

    if (userId === caller.id) {
      if (!nextActive) {
        throw conflict('self-lockout protection: cannot deactivate your own account');
      }
      if (!hasFullAdminPermissions(nextPerms)) {
        throw conflict(
          'self-lockout protection: cannot remove your own users:manage or roles:manage permissions',
        );
      }
    }

    if (
      countActiveFullAdmins() > 0 &&
      countActiveFullAdmins({
        overrideUser: {
          id: userId,
          active: nextActive,
          roles: nextRoles,
          overrides: nextOverrides,
        },
      }) === 0
    ) {
      throw conflict(
        'last-admin protection: at least one active user with users:manage and roles:manage must remain',
      );
    }

    if (body.display_name !== undefined && body.display_name !== null) {
      if (!body.display_name.trim()) throw validation('display_name must be non-empty');
      existing.display_name = body.display_name.trim();
    }
    if (body.email !== undefined && body.email !== null) {
      const trimmed = body.email.trim();
      if (!trimmed) {
        existing.email = null;
      } else {
        const normalized = trimmed.toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
          throw validation('email must be a valid email address');
        }
        existing.email = normalized;
      }
    }
    existing.active = nextActive;
    existing.roles = nextRoles;
    existing.permission_overrides = nextOverrides;

    const downgraded = !nextActive || prevPerms.some((p) => !nextPerms.includes(p));
    const newlyGrantedHighRisk = nextPerms.some(
      (p) => HIGH_RISK_PERMISSIONS.has(p) && !prevPerms.includes(p),
    );
    const highRisk =
      newlyGrantedHighRisk ||
      touchesApproverPermissions(prevPerms) ||
      touchesApproverPermissions(nextPerms);
    const revokedSessions = downgraded ? revokeUserTokens(userId, true).total : 0;

    const updated = toProfile(existing, state);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'user.update',
      resource_kind: 'user',
      resource_id: userId,
      metadata: {
        username: updated.username,
        active: updated.active,
        roles: updated.roles,
        revoked_sessions: revokedSessions,
        high_risk: highRisk,
      },
    });
    emitMockEvent(caller, {
      kind: 'user_updated',
      resourceKind: 'user',
      resourceId: userId,
      summary: `${caller.username} updated access for ${updated.username}${updated.active ? '' : ' (deactivated)'}`,
      severity: updated.active ? 'info' : 'warning',
      affectedUserIds: [userId],
      revokedUserIds: downgraded ? [userId] : [],
      updatedProfiles: downgraded ? [] : [updated],
    });
    return updated;
  }),
  route('delete', '/users/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'users:manage');
    const userId = params.id ?? '';
    if (userId === caller.id) {
      throw conflict('self-lockout protection: cannot delete your own account');
    }
    const idx = state.users.findIndex((u) => u.id === userId);
    if (idx === -1) throw notFound('user', userId);
    const targetUser = state.users[idx]!;
    const targetPrevPerms = resolveEffectivePermissions(
      targetUser.roles,
      targetUser.permission_overrides,
      state.roles,
    );
    requirePermissionSubset(
      delegablePermissionsFor(caller.permissions),
      targetPrevPerms,
      'target-dominance violation: cannot delete a user with permissions you do not hold',
    );
    if (countActiveFullAdmins() > 0 && countActiveFullAdmins({ excludeUserId: userId }) === 0) {
      throw conflict('last-admin protection: cannot delete the last active administrator');
    }
    const [removed] = state.users.splice(idx, 1);
    const revoked = revokeUserTokens(userId, true).total;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'user.delete',
      resource_kind: 'user',
      resource_id: userId,
      metadata: { username: removed?.username, revoked_sessions: revoked, high_risk: true },
    });
    emitMockEvent(caller, {
      kind: 'user_deleted',
      resourceKind: 'user',
      resourceId: userId,
      summary: `${caller.username} deleted user ${removed?.username ?? userId}`,
      severity: 'warning',
      affectedUserIds: [userId],
      revokedUserIds: [userId],
    });
    return { user_id: userId, deleted: true };
  }),
  route('post', '/users/{id}/reset-password', async ({ request, params, caller }) => {
    requirePermission(caller, 'users:manage');
    const userId = params.id ?? '';
    const existing = state.users.find((u) => u.id === userId);
    if (!existing) throw notFound('user', userId);
    const targetPrevPerms = resolveEffectivePermissions(
      existing.roles,
      existing.permission_overrides,
      state.roles,
    );
    requirePermissionSubset(
      userId === caller.id ? caller.permissions : delegablePermissionsFor(caller.permissions),
      targetPrevPerms,
      'target-dominance violation: cannot reset password for a user with permissions you do not hold',
    );
    const body = await jsonBody<ResetPasswordRequest>(request);
    const { password, transport } = await resolvePasswordInput(
      `users.reset-password:${userId}`,
      body.pqc_encrypted_password,
      body.password,
    );
    if (password.length < 8 || password.length > 256) {
      throw validation('password must be between 8 and 256 characters');
    }
    existing.password = password;
    const revoked = revokeUserTokens(userId, true).total;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'user.password_reset',
      resource_kind: 'user',
      resource_id: userId,
      metadata: {
        username: existing.username,
        revoked_sessions: revoked,
        transport_crypto: transport,
        high_risk: true,
      },
    });
    emitMockEvent(caller, {
      kind: 'user_password_reset',
      resourceKind: 'user',
      resourceId: userId,
      summary: `${caller.username} reset password for ${existing.username} and revoked sessions`,
      severity: 'warning',
      affectedUserIds: [userId],
      revokedUserIds: [userId],
    });
    return { user_id: userId, revoked_count: revoked };
  }),
  route('post', '/users/{id}/revoke-sessions', async ({ params, caller }) => {
    requirePermission(caller, 'users:manage');
    const userId = params.id ?? '';
    const existing = state.users.find((u) => u.id === userId);
    if (!existing) throw notFound('user', userId);
    const targetPrevPerms = resolveEffectivePermissions(
      existing.roles,
      existing.permission_overrides,
      state.roles,
    );
    requirePermissionSubset(
      userId === caller.id ? caller.permissions : delegablePermissionsFor(caller.permissions),
      targetPrevPerms,
      'target-dominance violation: cannot revoke sessions for a user with permissions you do not hold',
    );
    const highRisk = targetPrevPerms.some((p) => HIGH_RISK_PERMISSIONS.has(p));
    const revoked = revokeUserTokens(userId, true).total;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'user.sessions_revoke',
      resource_kind: 'user',
      resource_id: userId,
      metadata: { username: existing.username, revoked_count: revoked, high_risk: highRisk },
    });
    emitMockEvent(caller, {
      kind: 'user_sessions_revoked',
      resourceKind: 'user',
      resourceId: userId,
      summary: `${caller.username} revoked active sessions for ${existing.username}`,
      severity: 'warning',
      affectedUserIds: [userId],
      revokedUserIds: [userId],
    });
    return { user_id: userId, revoked_count: revoked };
  }),
  route('get', '/scim/tokens', ({ caller }) => {
    requirePermission(caller, 'users:manage');
    return state.scimTokens.map((t) => ({ ...t }));
  }),
  route('post', '/scim/tokens', async ({ request, caller }) => {
    requirePermission(caller, 'users:manage');
    requirePermission(caller, 'roles:manage');
    const body = (await request.json()) as { name?: string };
    const name = (body.name ?? '').trim();
    if (!name || name.length > 120) {
      throw badRequest('SCIM token name must be 1..=120 characters');
    }
    const id = nextMockId(MOCK_ID_KIND.user);
    const suffix = id.replace(/-/g, '').slice(0, 24);
    const bearerToken = `scim_live_${suffix}`;
    const tokenSummary = {
      id,
      name,
      token_prefix: `scim_live_${suffix.slice(0, 4)}...`,
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
      active: true,
    };
    state.scimTokens.unshift(tokenSummary);
    state.scimActivity.unshift({
      seq: (state.scimActivity[0]?.seq ?? 100) + 1,
      timestamp: tokenSummary.created_at,
      action: 'scim.token.created',
      event_label: 'SCIM token generated',
      target: name,
      outcome: `Prefix ${tokenSummary.token_prefix}`,
      actor: caller.username,
    });
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'scim.token.created',
      resource_kind: 'scim_token',
      resource_id: id,
      metadata: { name, token_prefix: tokenSummary.token_prefix },
    });
    return {
      token: { ...tokenSummary },
      bearer_token: bearerToken,
      token_type: 'Bearer',
    };
  }),
  route('delete', '/scim/tokens/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'users:manage');
    requirePermission(caller, 'roles:manage');
    const tokenId = params.id ?? '';
    const existing = state.scimTokens.find((t) => t.id === tokenId);
    if (!existing) throw notFound('scim_token', tokenId);
    if (existing.active) {
      existing.active = false;
      existing.revoked_at = new Date().toISOString();
      state.scimActivity.unshift({
        seq: (state.scimActivity[0]?.seq ?? 100) + 1,
        timestamp: existing.revoked_at,
        action: 'scim.token.revoked',
        event_label: 'SCIM token revoked',
        target: existing.name,
        outcome: `Prefix ${existing.token_prefix} revoked`,
        actor: caller.username,
      });
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'scim.token.revoked',
        resource_kind: 'scim_token',
        resource_id: tokenId,
        metadata: { name: existing.name, token_prefix: existing.token_prefix },
      });
    }
    return { ...existing };
  }),
  route('get', '/scim/groups', ({ caller }) => {
    requirePermission(caller, 'users:manage');
    return state.scimGroups.map((g) => ({ ...g }));
  }),
  route('put', '/scim/groups/{id}/mapping', async ({ params, request, caller }) => {
    requirePermission(caller, 'users:manage');
    const groupId = params.id ?? '';
    const existing = state.scimGroups.find((g) => g.id === groupId);
    if (!existing) throw notFound('scim_group', groupId);
    const body = (await request.json()) as { mapped_role?: string | null };
    const mappedRole = body.mapped_role ? body.mapped_role.trim() : null;
    if (mappedRole && !state.roles.some((r) => r.name === mappedRole)) {
      throw badRequest(`Unknown role: ${mappedRole}`);
    }
    existing.mapped_role = mappedRole;
    existing.updated_at = new Date().toISOString();
    state.scimActivity.unshift({
      seq: (state.scimActivity[0]?.seq ?? 100) + 1,
      timestamp: existing.updated_at,
      action: 'scim.group.mapping_updated',
      event_label: 'Group role mapping updated',
      target: existing.display_name,
      outcome: mappedRole ? `Mapped to ${mappedRole}` : 'Role mapping cleared',
      actor: caller.username,
    });
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'scim.group.mapping_updated',
      resource_kind: 'scim_group',
      resource_id: groupId,
      metadata: { display_name: existing.display_name, mapped_role: mappedRole },
    });
    return { ...existing };
  }),
  route('get', '/scim/activity', ({ request, caller }) => {
    requirePermission(caller, 'users:manage');
    const url = new URL(request.url);
    const limitParam = Number(url.searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(200, limitParam)) : 50;
    return state.scimActivity.slice(0, limit).map((a) => ({ ...a }));
  }),
  route('get', '/roles', ({ caller }) => {
    requireAnyPermission(caller, ['users:manage', 'roles:manage']);
    return state.roles
      .map(roleRecordWithCounts)
      .sort((a, b) => Number(b.built_in) - Number(a.built_in) || a.name.localeCompare(b.name));
  }),
  route(
    'post',
    '/roles',
    async ({ request, caller }) => {
      requirePermission(caller, 'roles:manage');
      const body = await jsonBody<CreateRoleRequest>(request);
      const slug = body.name?.trim() ?? '';
      if (!/^[a-z][a-z0-9_]{1,47}$/.test(slug)) {
        throw validation('role slug must be 2–48 lowercase letters, digits, or `_`');
      }
      const displayName = body.display_name?.trim() ?? '';
      if (!displayName) throw validation('role display_name must be non-empty');
      const perms = [...new Set(body.permissions ?? [])];
      if (perms.length === 0) throw validation('role must grant at least one permission');
      if (state.roles.some((r) => r.name === slug)) {
        throw conflict(`role \`${slug}\` already exists`);
      }
      const now = new Date().toISOString();
      const created: RoleRecord = {
        id: nextMockId(MOCK_ID_KIND.role),
        name: slug,
        display_name: displayName,
        description: body.description?.trim() ?? '',
        built_in: false,
        permissions: perms,
        user_count: 0,
        created_at: now,
        updated_at: now,
      };
      state.roles.push(created);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'role.create',
        resource_kind: 'role',
        resource_id: created.id,
        metadata: { name: created.name, permissions: created.permissions },
      });
      emitMockEvent(caller, {
        kind: 'role_created',
        resourceKind: 'role',
        resourceId: created.id,
        summary: `${caller.username} created custom role "${created.display_name}"`,
        severity: 'success',
      });
      return roleRecordWithCounts(created);
    },
    { status: 201 },
  ),
  route('patch', '/roles/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'roles:manage');
    const roleId = params.id ?? '';
    const role = state.roles.find((r) => r.id === roleId);
    if (!role) throw notFound('role', roleId);
    const body = await jsonBody<UpdateRoleRequest>(request);

    let revokedTotal = 0;
    const revokedUserIds: string[] = [];
    if (body.permissions !== undefined && body.permissions !== null) {
      const nextPerms = [...new Set(body.permissions)];
      if (nextPerms.length === 0) throw validation('role must retain at least one permission');
      if (role.name === 'admin' && !hasFullAdminPermissions(nextPerms)) {
        throw validation(
          'built-in admin role must retain users:manage and roles:manage permissions',
        );
      }
      if (
        countActiveFullAdmins() > 0 &&
        countActiveFullAdmins({ overrideRole: { id: roleId, permissions: nextPerms } }) === 0
      ) {
        throw conflict(
          'last-admin protection: editing this role would leave zero active administrators',
        );
      }
      const shrunk = role.permissions.some((p) => !nextPerms.includes(p));
      role.permissions = nextPerms;
      role.updated_at = new Date().toISOString();
      if (shrunk) {
        for (const u of state.users) {
          if (u.roles.includes(role.name)) {
            revokedTotal += revokeUserTokens(u.id, true).total;
            revokedUserIds.push(u.id);
          }
        }
      }
    }
    if (body.display_name !== undefined && body.display_name !== null) {
      if (!body.display_name.trim()) throw validation('role display_name must be non-empty');
      role.display_name = body.display_name.trim();
      role.updated_at = new Date().toISOString();
    }
    if (body.description !== undefined && body.description !== null) {
      role.description = body.description.trim();
      role.updated_at = new Date().toISOString();
    }
    const updated = roleRecordWithCounts(role);
    const affectedProfiles =
      revokedUserIds.length === 0
        ? state.users.filter((u) => u.roles.includes(role.name)).map((u) => toProfile(u, state))
        : [];
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'role.update',
      resource_kind: 'role',
      resource_id: roleId,
      metadata: {
        name: updated.name,
        permissions: updated.permissions,
        revoked_sessions: revokedTotal,
      },
    });
    emitMockEvent(caller, {
      kind: 'role_updated',
      resourceKind: 'role',
      resourceId: roleId,
      summary: `${caller.username} updated permissions for role "${updated.display_name}"`,
      severity: 'warning',
      revokedUserIds,
      updatedProfiles: affectedProfiles,
    });
    return updated;
  }),
  route('delete', '/roles/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'roles:manage');
    const roleId = params.id ?? '';
    const idx = state.roles.findIndex((r) => r.id === roleId);
    if (idx === -1) throw notFound('role', roleId);
    const role = state.roles[idx]!;
    if (role.built_in) throw conflict(`built-in role \`${role.name}\` cannot be deleted`);
    const assigned = state.users.filter((u) => u.roles.includes(role.name)).length;
    if (assigned > 0) {
      throw conflict(
        `role \`${role.name}\` is still assigned to ${assigned} user(s); reassign them before deleting`,
      );
    }
    const groupCount = state.groups.filter((g) => g.roles.includes(role.name)).length;
    if (groupCount > 0) {
      throw conflict(
        `role \`${role.name}\` is still bound to ${groupCount} user group(s); remove it from those groups before deleting`,
      );
    }
    state.roles.splice(idx, 1);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'role.delete',
      resource_kind: 'role',
      resource_id: roleId,
      metadata: { name: role.name },
    });
    emitMockEvent(caller, {
      kind: 'role_deleted',
      resourceKind: 'role',
      resourceId: roleId,
      summary: `${caller.username} deleted custom role "${role.display_name}"`,
      severity: 'warning',
    });
    return { role_id: roleId, deleted: true };
  }),

  // --- workspaces -----------------------------------------------------------------------------
  route('get', '/workspaces', ({ request, caller }) => {
    const url = new URL(request.url);
    const includeArchived = url.searchParams.get('include_archived') === 'true';
    const isPlatformAdmin = Boolean(caller.is_platform_admin);
    const toSummary = (w: MockWorkspace): WorkspaceSummary => {
      const roles = w.members[caller.id] ?? (isPlatformAdmin ? ['admin'] : []);
      const isDefault = w.id === DEFAULT_WORKSPACE_ID;
      return {
        id: w.id,
        slug: w.slug,
        display_name: w.display_name,
        description: w.description,
        status: w.status,
        created_at: w.created_at,
        updated_at: w.updated_at,
        archived_at: w.archived_at,
        roles,
        primary_role: roles[0] ?? (isPlatformAdmin ? 'admin' : 'viewer'),
        member_count: Object.keys(w.members).length,
        connection_count: isDefault ? state.connections.length : 0,
        pipeline_count: isDefault ? state.pipelines.length : 0,
      };
    };
    return state.workspaces
      .filter((w) => (includeArchived && isPlatformAdmin ? true : w.status === 'active'))
      .filter((w) => isPlatformAdmin || (w.members[caller.id]?.length ?? 0) > 0)
      .map(toSummary);
  }),
  route('post', '/workspaces', async ({ request, caller }) => {
    if (!caller.is_platform_admin) {
      throw forbidden('Platform administrator role required');
    }
    const body = await jsonBody<CreateWorkspaceRequest>(request);
    const slug = body.slug?.trim().toLowerCase() ?? '';
    if (!/^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]?$/.test(slug)) {
      throw validation('workspace slug must be lowercase alphanumeric and hyphens');
    }
    const displayName = body.display_name?.trim() ?? '';
    if (!displayName) throw validation('workspace display_name must be non-empty');
    if (state.workspaces.some((w) => w.slug === slug)) {
      throw conflict(`workspace \`${slug}\` already exists`);
    }
    const now = new Date().toISOString();
    const created: MockWorkspace = {
      id: nextMockId(MOCK_ID_KIND.workspace),
      slug,
      display_name: displayName,
      description: body.description?.trim() ?? '',
      status: 'active',
      created_at: now,
      updated_at: now,
      archived_at: null,
      members: { [caller.id]: ['admin'] },
      groups: {},
    };
    state.workspaces.push(created);
    return {
      id: created.id,
      slug: created.slug,
      display_name: created.display_name,
      description: created.description,
      status: created.status,
      created_at: created.created_at,
      updated_at: created.updated_at,
      archived_at: created.archived_at,
    };
  }),
  route('get', '/workspaces/{id}', ({ params, caller }) => {
    const w = state.workspaces.find((item) => item.id === (params.id ?? ''));
    if (!w) throw notFound('workspace', params.id ?? '');
    const isPlatformAdmin = Boolean(caller.is_platform_admin);
    if (!isPlatformAdmin && !w.members[caller.id]?.length) {
      throw forbidden('Not a member of this workspace');
    }
    const roles = w.members[caller.id] ?? (isPlatformAdmin ? ['admin'] : []);
    const isDefault = w.id === DEFAULT_WORKSPACE_ID;
    const detail: WorkspaceDetail = {
      workspace: {
        id: w.id,
        slug: w.slug,
        display_name: w.display_name,
        description: w.description,
        status: w.status,
        created_at: w.created_at,
        updated_at: w.updated_at,
        archived_at: w.archived_at,
        roles,
        primary_role: roles[0] ?? (isPlatformAdmin ? 'admin' : 'viewer'),
        member_count: Object.keys(w.members).length,
        connection_count: isDefault ? state.connections.length : 0,
        pipeline_count: isDefault ? state.pipelines.length : 0,
      },
      members: Object.entries(w.members).map(([uid, memberRoles]) => {
        const u = state.users.find((x) => x.id === uid);
        return {
          user_id: uid,
          username: u?.username ?? uid,
          display_name: u?.display_name ?? uid,
          roles: memberRoles,
          added_at: w.created_at,
        };
      }),
      group_bindings: Object.entries(w.groups).map(([gid, groupRoles]) => {
        const g = state.groups.find((x) => x.id === gid);
        return {
          group_id: gid,
          group_slug: g?.slug ?? gid,
          group_display_name: g?.display_name ?? gid,
          roles: groupRoles,
          member_count: g?.members.length ?? 0,
          added_at: w.created_at,
        };
      }),
    };
    return detail;
  }),
  route('patch', '/workspaces/{id}', async ({ params, request, caller }) => {
    if (!caller.is_platform_admin) {
      throw forbidden('Platform administrator role required');
    }
    const w = state.workspaces.find((item) => item.id === (params.id ?? ''));
    if (!w) throw notFound('workspace', params.id ?? '');
    const body = await jsonBody<UpdateWorkspaceRequest>(request);
    if (body.display_name !== undefined && body.display_name !== null) {
      w.display_name = body.display_name.trim();
    }
    if (body.description !== undefined && body.description !== null) {
      w.description = body.description.trim();
    }
    if (body.status !== undefined && body.status !== null) {
      if (w.id === DEFAULT_WORKSPACE_ID && body.status === 'archived') {
        throw validation('cannot archive the default workspace');
      }
      w.status = body.status;
      w.archived_at = body.status === 'archived' ? new Date().toISOString() : null;
    }
    w.updated_at = new Date().toISOString();
    return {
      id: w.id,
      slug: w.slug,
      display_name: w.display_name,
      description: w.description,
      status: w.status,
      created_at: w.created_at,
      updated_at: w.updated_at,
      archived_at: w.archived_at,
    };
  }),
  route('put', '/workspaces/{id}/members/{user_id}', async ({ params, request, caller }) => {
    if (!caller.is_platform_admin) {
      throw forbidden('Platform administrator role required');
    }
    const w = state.workspaces.find((item) => item.id === (params.id ?? ''));
    if (!w) throw notFound('workspace', params.id ?? '');
    const body = await jsonBody<SetWorkspaceMemberRolesRequest>(request);
    const uid = params.user_id ?? '';
    w.members[uid] = [...body.roles];
    w.updated_at = new Date().toISOString();
    const callerRoles = w.members[caller.id] ?? ['admin'];
    const isDefault = w.id === DEFAULT_WORKSPACE_ID;
    return {
      workspace: {
        id: w.id,
        slug: w.slug,
        display_name: w.display_name,
        description: w.description,
        status: w.status,
        created_at: w.created_at,
        updated_at: w.updated_at,
        archived_at: w.archived_at,
        roles: callerRoles,
        primary_role: callerRoles[0] ?? 'admin',
        member_count: Object.keys(w.members).length,
        connection_count: isDefault ? state.connections.length : 0,
        pipeline_count: isDefault ? state.pipelines.length : 0,
      },
      members: Object.entries(w.members).map(([id, roles]) => {
        const u = state.users.find((x) => x.id === id);
        return {
          user_id: id,
          username: u?.username ?? id,
          display_name: u?.display_name ?? id,
          roles,
          added_at: w.created_at,
        };
      }),
      group_bindings: Object.entries(w.groups).map(([gid, roles]) => {
        const g = state.groups.find((x) => x.id === gid);
        return {
          group_id: gid,
          group_slug: g?.slug ?? gid,
          group_display_name: g?.display_name ?? gid,
          roles,
          member_count: g?.members.length ?? 0,
          added_at: w.created_at,
        };
      }),
    };
  }),
  route('delete', '/workspaces/{id}/members/{user_id}', ({ params, caller }) => {
    if (!caller.is_platform_admin) {
      throw forbidden('Platform administrator role required');
    }
    const w = state.workspaces.find((item) => item.id === (params.id ?? ''));
    if (!w) throw notFound('workspace', params.id ?? '');
    delete w.members[params.user_id ?? ''];
    w.updated_at = new Date().toISOString();
    return { removed: true, principal_id: params.user_id ?? '', workspace_id: w.id };
  }),
  route('put', '/workspaces/{id}/groups/{group_id}', async ({ params, request, caller }) => {
    if (!caller.is_platform_admin) {
      throw forbidden('Platform administrator role required');
    }
    const w = state.workspaces.find((item) => item.id === (params.id ?? ''));
    if (!w) throw notFound('workspace', params.id ?? '');
    const body = await jsonBody<SetWorkspaceGroupRolesRequest>(request);
    const gid = params.group_id ?? '';
    w.groups[gid] = [...body.roles];
    w.updated_at = new Date().toISOString();
    const callerRoles = w.members[caller.id] ?? ['admin'];
    const isDefault = w.id === DEFAULT_WORKSPACE_ID;
    return {
      workspace: {
        id: w.id,
        slug: w.slug,
        display_name: w.display_name,
        description: w.description,
        status: w.status,
        created_at: w.created_at,
        updated_at: w.updated_at,
        archived_at: w.archived_at,
        roles: callerRoles,
        primary_role: callerRoles[0] ?? 'admin',
        member_count: Object.keys(w.members).length,
        connection_count: isDefault ? state.connections.length : 0,
        pipeline_count: isDefault ? state.pipelines.length : 0,
      },
      members: Object.entries(w.members).map(([id, roles]) => {
        const u = state.users.find((x) => x.id === id);
        return {
          user_id: id,
          username: u?.username ?? id,
          display_name: u?.display_name ?? id,
          roles,
          added_at: w.created_at,
        };
      }),
      group_bindings: Object.entries(w.groups).map(([id, roles]) => {
        const g = state.groups.find((x) => x.id === id);
        return {
          group_id: id,
          group_slug: g?.slug ?? id,
          group_display_name: g?.display_name ?? id,
          roles,
          member_count: g?.members.length ?? 0,
          added_at: w.created_at,
        };
      }),
    };
  }),
  route('delete', '/workspaces/{id}/groups/{group_id}', ({ params, caller }) => {
    if (!caller.is_platform_admin) {
      throw forbidden('Platform administrator role required');
    }
    const w = state.workspaces.find((item) => item.id === (params.id ?? ''));
    if (!w) throw notFound('workspace', params.id ?? '');
    delete w.groups[params.group_id ?? ''];
    w.updated_at = new Date().toISOString();
    return { removed: true, principal_id: params.group_id ?? '', workspace_id: w.id };
  }),

  // --- user groups ----------------------------------------------------------------------------
  route('get', '/groups', ({ caller }) => {
    requireAnyPermission(caller, ['users:manage', 'roles:manage']);
    return state.groups
      .map(toGroupRecord)
      .sort((a, b) => a.display_name.localeCompare(b.display_name));
  }),
  route('get', '/groups/{id}', ({ params, caller }) => {
    requireAnyPermission(caller, ['users:manage', 'roles:manage']);
    const group = state.groups.find((g) => g.id === (params.id ?? ''));
    if (!group) throw notFound('group', params.id ?? '');
    return toGroupRecord(group);
  }),
  route(
    'post',
    '/groups',
    async ({ request, caller }) => {
      requirePermission(caller, 'users:manage');
      const body = await jsonBody<CreateGroupRequest>(request);
      const slug = body.slug?.trim().toLowerCase() ?? '';
      if (!/^[a-z][a-z0-9_-]{1,63}$/.test(slug)) {
        throw validation('group slug must be 2–64 lowercase letters, digits, `_`, or `-`');
      }
      const displayName = body.display_name?.trim() ?? '';
      if (!displayName) throw validation('group display_name must be non-empty');
      if (state.groups.some((g) => g.slug === slug)) {
        throw conflict(`group \`${slug}\` already exists`);
      }
      const externalClaim = body.external_claim?.trim() ? body.external_claim.trim() : null;
      if (externalClaim && state.groups.some((g) => g.external_claim === externalClaim)) {
        throw conflict(`external_claim \`${externalClaim}\` is already bound to another group`);
      }
      const roles = [...new Set((body.roles ?? []).map((r) => r.trim()).filter(Boolean))];
      if (roles.length > 0) {
        requirePermission(caller, 'roles:manage');
        for (const r of roles) {
          if (!state.roles.some((known) => known.name === r)) {
            throw validation(`unknown role \`${r}\``);
          }
        }
      }
      const now = new Date().toISOString();
      const created = {
        id: nextMockId(MOCK_ID_KIND.group),
        slug,
        display_name: displayName,
        description: body.description?.trim() ?? '',
        external_claim: externalClaim,
        roles,
        members: [],
        created_at: now,
        updated_at: now,
      };
      state.groups.push(created);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'group.create',
        resource_kind: 'group',
        resource_id: created.id,
        metadata: { slug: created.slug, roles: created.roles },
      });
      emitMockEvent(caller, {
        kind: 'group_created',
        resourceKind: 'group',
        resourceId: created.id,
        summary: `${caller.username} created user group "${created.display_name}"`,
        severity: 'success',
      });
      return toGroupRecord(created);
    },
    { status: 201 },
  ),
  route('patch', '/groups/{id}', async ({ request, params, caller }) => {
    const body = await jsonBody<UpdateGroupRequest>(request);
    const updatesMetadata =
      (body.display_name !== undefined && body.display_name !== null) ||
      (body.description !== undefined && body.description !== null) ||
      (body.external_claim !== undefined && body.external_claim !== null);
    const updatesRoles = body.roles !== undefined && body.roles !== null;
    if (updatesMetadata || !updatesRoles) {
      requirePermission(caller, 'users:manage');
    }
    if (updatesRoles) {
      requirePermission(caller, 'roles:manage');
    }
    const groupId = params.id ?? '';
    const group = state.groups.find((g) => g.id === groupId);
    if (!group) throw notFound('group', groupId);

    let nextDisplayName: string | undefined;
    if (body.display_name !== undefined && body.display_name !== null) {
      const next = body.display_name.trim();
      if (!next) throw validation('group display_name must be non-empty');
      nextDisplayName = next;
    }
    let nextDescription: string | undefined;
    if (body.description !== undefined && body.description !== null) {
      nextDescription = body.description.trim();
    }
    let hasNextClaim = false;
    let nextClaim: string | null = null;
    if (body.external_claim !== undefined) {
      nextClaim = body.external_claim?.trim() ? body.external_claim.trim() : null;
      if (
        nextClaim &&
        state.groups.some((g) => g.id !== groupId && g.external_claim === nextClaim)
      ) {
        throw conflict(`external_claim \`${nextClaim}\` is already bound to another group`);
      }
      hasNextClaim = true;
    }

    let nextRoles: string[] | undefined;
    if (updatesRoles) {
      nextRoles = [...new Set(body.roles!.map((r) => r.trim()).filter(Boolean))];
      for (const r of nextRoles) {
        if (!state.roles.some((known) => known.name === r)) {
          throw validation(`unknown role \`${r}\``);
        }
      }
      const callerIsMember = group.members.some((m) => m.user_id === caller.id);
      if (
        callerIsMember &&
        nextRoles.some((r) => !group.roles.includes(r) && roleGrantsSodPrivilege(r))
      ) {
        throw forbidden(
          'separation-of-duties policy: you cannot attach approver, samples:unmask, or policies:approve to a group you belong to',
        );
      }
    }

    const removedAnyRole =
      nextRoles !== undefined && group.roles.some((r) => !nextRoles.includes(r));

    if (nextDisplayName !== undefined) {
      group.display_name = nextDisplayName;
    }
    if (nextDescription !== undefined) {
      group.description = nextDescription;
    }
    if (hasNextClaim) {
      group.external_claim = nextClaim;
    }
    if (nextRoles !== undefined) {
      group.roles = nextRoles;
    }
    group.updated_at = new Date().toISOString();

    let revokedSessions = 0;
    const revokedUserIds: string[] = [];
    if (removedAnyRole) {
      for (const m of group.members) {
        revokedSessions += revokeUserTokens(m.user_id, true).total;
        revokedUserIds.push(m.user_id);
      }
    }
    const updatedProfiles =
      nextRoles !== undefined && !removedAnyRole
        ? group.members
            .map((m) => state.users.find((u) => u.id === m.user_id))
            .filter((u): u is MockState['users'][number] => u !== undefined)
            .map((u) => toProfile(u, state))
        : [];

    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'group.update',
      resource_kind: 'group',
      resource_id: groupId,
      metadata: {
        slug: group.slug,
        external_claim: group.external_claim,
        roles: group.roles,
        revoked_sessions: revokedSessions,
      },
    });
    emitMockEvent(caller, {
      kind: 'group_updated',
      resourceKind: 'group',
      resourceId: groupId,
      summary: `${caller.username} updated user group "${group.display_name}"`,
      severity: removedAnyRole ? 'warning' : 'info',
      revokedUserIds,
      updatedProfiles,
    });
    return toGroupRecord(group);
  }),
  route('delete', '/groups/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'users:manage');
    const groupId = params.id ?? '';
    const idx = state.groups.findIndex((g) => g.id === groupId);
    if (idx === -1) throw notFound('group', groupId);
    const group = state.groups[idx]!;
    state.groups.splice(idx, 1);
    let revokedSessions = 0;
    const revokedUserIds: string[] = [];
    for (const m of group.members) {
      revokedSessions += revokeUserTokens(m.user_id, true).total;
      revokedUserIds.push(m.user_id);
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'group.delete',
      resource_kind: 'group',
      resource_id: groupId,
      metadata: { slug: group.slug, revoked_sessions: revokedSessions },
    });
    emitMockEvent(caller, {
      kind: 'group_deleted',
      resourceKind: 'group',
      resourceId: groupId,
      summary: `${caller.username} deleted user group "${group.display_name}"`,
      severity: 'warning',
      revokedUserIds,
    });
    return { group_id: groupId, deleted: true, revoked_sessions: revokedSessions };
  }),
  route('post', '/groups/{id}/members', async ({ request, params, caller }) => {
    requirePermission(caller, 'users:manage');
    const groupId = params.id ?? '';
    const group = state.groups.find((g) => g.id === groupId);
    if (!group) throw notFound('group', groupId);
    const body = await jsonBody<AddGroupMemberRequest>(request);
    const target = state.users.find((u) => u.id === body.user_id);
    if (!target) throw notFound('user', body.user_id ?? '');
    if (body.user_id === caller.id && group.roles.some(roleGrantsSodPrivilege)) {
      throw forbidden(
        'separation-of-duties policy: you cannot add yourself to a group granting approver, samples:unmask, or policies:approve',
      );
    }
    if (!group.members.some((m) => m.user_id === target.id)) {
      group.members.push({
        user_id: target.id,
        source: 'local',
        added_at: new Date().toISOString(),
      });
      group.updated_at = new Date().toISOString();
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'group.member.add',
      resource_kind: 'group',
      resource_id: groupId,
      metadata: { slug: group.slug, user_id: target.id },
    });
    emitMockEvent(caller, {
      kind: 'group_updated',
      resourceKind: 'group',
      resourceId: groupId,
      summary: `${caller.username} added ${target.username} to "${group.display_name}"`,
      severity: 'info',
      updatedProfiles: [toProfile(target, state)],
    });
    return toGroupRecord(group);
  }),
  route('delete', '/groups/{id}/members/{user_id}', async ({ params, caller }) => {
    requirePermission(caller, 'users:manage');
    const groupId = params.id ?? '';
    const userId = params.user_id ?? '';
    const group = state.groups.find((g) => g.id === groupId);
    if (!group) throw notFound('group', groupId);
    const idx = group.members.findIndex((m) => m.user_id === userId);
    if (idx === -1) throw notFound('group_member', userId);
    group.members.splice(idx, 1);
    group.updated_at = new Date().toISOString();
    const revoked = revokeUserTokens(userId, true).total;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'group.member.remove',
      resource_kind: 'group',
      resource_id: groupId,
      metadata: { slug: group.slug, user_id: userId, revoked_sessions: revoked },
    });
    emitMockEvent(caller, {
      kind: 'group_updated',
      resourceKind: 'group',
      resourceId: groupId,
      summary: `${caller.username} removed a member from "${group.display_name}"`,
      severity: 'warning',
      revokedUserIds: [userId],
    });
    return toGroupRecord(group);
  }),
  route('put', '/groups/{id}/roles', async ({ request, params, caller }) => {
    requirePermission(caller, 'roles:manage');
    const groupId = params.id ?? '';
    const group = state.groups.find((g) => g.id === groupId);
    if (!group) throw notFound('group', groupId);
    const body = await jsonBody<SetGroupRolesRequest>(request);
    const nextRoles = [...new Set((body.roles ?? []).map((r) => r.trim()).filter(Boolean))];
    for (const r of nextRoles) {
      if (!state.roles.some((known) => known.name === r)) {
        throw validation(`unknown role \`${r}\``);
      }
    }
    const callerIsMember = group.members.some((m) => m.user_id === caller.id);
    if (
      callerIsMember &&
      nextRoles.some((r) => !group.roles.includes(r) && roleGrantsSodPrivilege(r))
    ) {
      throw forbidden(
        'separation-of-duties policy: you cannot attach approver, samples:unmask, or policies:approve to a group you belong to',
      );
    }
    const removedAny = group.roles.some((r) => !nextRoles.includes(r));
    group.roles = nextRoles;
    group.updated_at = new Date().toISOString();
    let revokedSessions = 0;
    const revokedUserIds: string[] = [];
    if (removedAny) {
      for (const m of group.members) {
        revokedSessions += revokeUserTokens(m.user_id, true).total;
        revokedUserIds.push(m.user_id);
      }
    }
    const updatedProfiles = removedAny
      ? []
      : group.members
          .map((m) => state.users.find((u) => u.id === m.user_id))
          .filter((u): u is MockState['users'][number] => u !== undefined)
          .map((u) => toProfile(u, state));
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'group.roles.update',
      resource_kind: 'group',
      resource_id: groupId,
      metadata: { slug: group.slug, roles: nextRoles, revoked_sessions: revokedSessions },
    });
    emitMockEvent(caller, {
      kind: 'group_updated',
      resourceKind: 'group',
      resourceId: groupId,
      summary: `${caller.username} updated roles for "${group.display_name}"`,
      severity: removedAny ? 'warning' : 'info',
      revokedUserIds,
      updatedProfiles,
    });
    return toGroupRecord(group);
  }),

  // --- audit log ------------------------------------------------------------------------------
  route('get', '/audit', async ({ url, caller }) => {
    requirePermission(caller, 'audit:read');
    const rawOrder = url.searchParams.get('order');
    let order: 'asc' | 'desc' = 'asc';
    if (rawOrder !== null) {
      const normalized = rawOrder.trim().toLowerCase();
      if (normalized === 'asc' || normalized === 'desc') {
        order = normalized;
      } else {
        throw badRequest('unsupported audit sort order; expected `asc` or `desc`');
      }
    }
    const report = await verifyMockAuditEntries();
    const filtered = filterMockAuditEntries(url);
    const ordered = order === 'desc' ? [...filtered].reverse() : filtered;
    const rawLimit = url.searchParams.get('limit');
    const rawOffset = url.searchParams.get('offset');
    const parsedLimit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : 100;
    const effectiveLimit = Number.isFinite(parsedLimit)
      ? Math.min(500, Math.max(1, parsedLimit))
      : 100;
    const parsedOffset = rawOffset !== null ? Number.parseInt(rawOffset, 10) : 0;
    const effectiveOffset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;
    const total = ordered.length;
    const start = Math.min(effectiveOffset, total);
    const end = Math.min(start + effectiveLimit, total);
    const entries = ordered.slice(start, end).map((e) => ({ ...e }));
    return {
      chain_valid: report.chain_valid,
      pqc_verified: report.pqc_signatures_valid,
      entries,
      total,
      limit: effectiveLimit,
      offset: effectiveOffset,
      has_more: effectiveOffset + entries.length < total,
    };
  }),
  http.get(`${API_BASE}/audit/export`, async ({ request }) => {
    try {
      const caller = authenticate(request);
      requirePermission(caller, 'audit:read');
      const url = new URL(request.url);
      const rawFormat = (url.searchParams.get('format') ?? 'csv').trim().toLowerCase();
      if (rawFormat !== 'csv' && rawFormat !== 'json') {
        throw badRequest('unsupported audit export format; expected `csv` or `json`');
      }
      const filtered = filterMockAuditEntries(url);
      const rawLimit = url.searchParams.get('limit');
      const parsedLimit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : 10_000;
      const cap = Number.isFinite(parsedLimit)
        ? Math.min(10_000, Math.max(1, parsedLimit))
        : 10_000;
      const entries = filtered.slice(0, cap).map((e) => ({ ...e }));
      const truncated = filtered.length > entries.length;

      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'audit.export',
        resource_kind: 'audit_log',
        resource_id: rawFormat,
        metadata: {
          format: rawFormat,
          exported_count: entries.length,
          total_matching: filtered.length,
          truncated,
          actor_id: url.searchParams.get('actor_id')?.trim() || null,
          actor_role: url.searchParams.get('actor_role')?.trim() || null,
          action: url.searchParams.get('action')?.trim() || null,
          status: url.searchParams.get('status')?.trim().toLowerCase() || null,
          resource_kind: url.searchParams.get('resource_kind')?.trim() || null,
          resource_id: url.searchParams.get('resource_id')?.trim() || null,
          from: url.searchParams.get('from')?.trim() || null,
          to: url.searchParams.get('to')?.trim() || null,
        },
      });

      if (rawFormat === 'json') {
        return new HttpResponse(JSON.stringify(entries), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="unbak-audit-log.json"',
            'Cache-Control': 'no-store',
            'X-Audit-Export-Truncated': truncated ? 'true' : 'false',
          },
        });
      }

      const csvBody = toCsv(
        [
          'seq',
          'id',
          'occurred_at',
          'actor_id',
          'actor_role',
          'action',
          'status',
          'error_message',
          'resource_kind',
          'resource_id',
          'metadata',
          'prev_hash',
          'entry_hash',
          'pqc_key_id',
          'pqc_algorithm',
          'pqc_signature_b64',
        ],
        entries.map((entry) => [
          entry.seq,
          entry.id,
          entry.occurred_at,
          entry.actor_id ?? '',
          entry.actor_role,
          entry.action,
          entry.status ?? 'succeeded',
          entry.error_message ?? '',
          entry.resource_kind,
          entry.resource_id,
          JSON.stringify(entry.metadata ?? {}),
          entry.prev_hash,
          entry.entry_hash,
          entry.pqc_key_id ?? '',
          entry.pqc_algorithm ?? '',
          entry.pqc_signature_b64 ?? '',
        ]),
      );
      return new HttpResponse(csvBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="unbak-audit-log.csv"',
          'Cache-Control': 'no-store',
          'X-Audit-Export-Truncated': truncated ? 'true' : 'false',
        },
      });
    } catch (err) {
      if (err instanceof MockHttpError) {
        return HttpResponse.json(
          { error: { code: err.code, message: err.message } },
          { status: err.status },
        );
      }
      throw err;
    }
  }),
  route('get', '/audit/verify', async ({ caller }) => {
    requirePermission(caller, 'audit:read');
    return verifyMockAuditEntries();
  }),
  route('get', '/usage/summary', ({ caller, url }) => {
    requirePermission(caller, 'catalog:read');
    const now = new Date();
    const rawTo = url.searchParams.get('to')?.trim();
    const rawFrom = url.searchParams.get('from')?.trim();
    const toDate = rawTo ? new Date(rawTo) : now;
    if (Number.isNaN(toDate.getTime())) {
      throw badRequest('invalid `to` timestamp');
    }
    const fromDate = rawFrom
      ? new Date(rawFrom)
      : new Date(toDate.getTime() - 30 * 24 * 60 * 60 * 1000);
    if (Number.isNaN(fromDate.getTime())) {
      throw badRequest('invalid `from` timestamp');
    }
    if (fromDate.getTime() > toDate.getTime()) {
      throw badRequest('`from` must be less than or equal to `to`');
    }
    const pipelineIdFilter = url.searchParams.get('pipeline_id')?.trim() || null;
    const connectionIdFilter = url.searchParams.get('connection_id')?.trim() || null;
    const sinkIdFilter = url.searchParams.get('sink_id')?.trim() || null;
    const includeNonCommitted =
      url.searchParams.get('include_non_committed')?.trim().toLowerCase() === 'true';

    const pipelinesById = new Map(state.pipelines.map((p) => [p.id, p]));
    const matchingRuns = state.runs.filter((run) => {
      if (!includeNonCommitted && run.status !== 'committed') return false;
      const startedMs = Date.parse(run.started_at);
      if (Number.isNaN(startedMs)) return false;
      if (startedMs < fromDate.getTime() || startedMs > toDate.getTime()) return false;
      if (pipelineIdFilter && run.pipeline_id !== pipelineIdFilter) return false;
      const pipeline = run.pipeline_id ? pipelinesById.get(run.pipeline_id) : undefined;
      if (connectionIdFilter) {
        const snap = run.snapshot_id
          ? state.snapshots.find((s) => s.id === run.snapshot_id)
          : undefined;
        const runConnId = pipeline?.connection_id ?? snap?.connection_id ?? null;
        if (runConnId !== connectionIdFilter) return false;
      }
      if (sinkIdFilter) {
        if (!pipeline || pipeline.sink_id !== sinkIdFilter) return false;
      }
      return true;
    });

    const pipelineMap = new Map<string, PipelineUsageRollup>();
    const tableMap = new Map<string, TableUsageRollup>();
    let totalRowsIn = 0;
    let totalRowsOut = 0;
    let totalBytesWritten = 0;

    for (const run of matchingRuns) {
      totalRowsIn += run.rows_in;
      totalRowsOut += run.rows_out;
      totalBytesWritten += run.bytes_written;

      const pipeline = run.pipeline_id ? pipelinesById.get(run.pipeline_id) : undefined;
      const resolvedId = pipeline?.id ?? null;
      const resolvedName = pipeline?.name ?? run.pipeline_name ?? 'Deleted pipeline';
      const pipeMode: PlannedReadMode = 'streaming';
      const pipeKey = resolvedId ? `id:${resolvedId}` : `deleted:${resolvedName}`;
      const existingPipe = pipelineMap.get(pipeKey);
      if (existingPipe) {
        existingPipe.run_count += 1;
        existingPipe.rows_in += run.rows_in;
        existingPipe.rows_out += run.rows_out;
        existingPipe.bytes_written += run.bytes_written;
        if (!existingPipe.last_run_at || run.started_at > existingPipe.last_run_at) {
          existingPipe.last_run_at = run.started_at;
        }
      } else {
        pipelineMap.set(pipeKey, {
          pipeline_id: resolvedId,
          pipeline_name: resolvedName,
          connection_id: pipeline?.connection_id ?? null,
          sink_id: pipeline?.sink_id ?? null,
          read_mode: pipeMode,
          deleted: !pipeline,
          run_count: 1,
          rows_in: run.rows_in,
          rows_out: run.rows_out,
          bytes_written: run.bytes_written,
          last_run_at: run.started_at,
        });
      }

      const runTableSeen = new Set<string>();
      for (const part of run.partitions) {
        if (!part.write_manifest) continue;
        const mode: PlannedReadMode = 'streaming';
        const tblKey = `${part.table_schema}\0${part.table_name}\0${mode}`;
        const existingTbl = tableMap.get(tblKey);
        const firstForRun = !runTableSeen.has(tblKey);
        runTableSeen.add(tblKey);
        if (existingTbl) {
          if (firstForRun) existingTbl.run_count += 1;
          existingTbl.rows_in += part.write_manifest.rows_in;
          existingTbl.rows_out += part.write_manifest.rows_out;
          existingTbl.bytes_written += part.write_manifest.bytes_written;
          if (!existingTbl.last_run_at || run.started_at > existingTbl.last_run_at) {
            existingTbl.last_run_at = run.started_at;
          }
        } else {
          tableMap.set(tblKey, {
            table_schema: part.table_schema,
            table_name: part.table_name,
            read_mode: mode,
            run_count: 1,
            rows_in: part.write_manifest.rows_in,
            rows_out: part.write_manifest.rows_out,
            bytes_written: part.write_manifest.bytes_written,
            last_run_at: run.started_at,
          });
        }
      }
    }

    const pipelines = [...pipelineMap.values()].sort(
      (a, b) =>
        b.bytes_written - a.bytes_written ||
        b.rows_out - a.rows_out ||
        a.pipeline_name.localeCompare(b.pipeline_name),
    );
    const tables = [...tableMap.values()].sort(
      (a, b) =>
        b.bytes_written - a.bytes_written ||
        b.rows_out - a.rows_out ||
        a.table_schema.localeCompare(b.table_schema) ||
        a.table_name.localeCompare(b.table_name),
    );

    const response: UsageSummaryResponse = {
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      include_non_committed: includeNonCommitted,
      total_runs: matchingRuns.length,
      rows_in: totalRowsIn,
      rows_out: totalRowsOut,
      bytes_written: totalBytesWritten,
      pipelines,
      tables,
    };
    return response;
  }),
  http.get(`${API_BASE}/usage/export`, async ({ request }) => {
    try {
      const caller = authenticate(request);
      requirePermission(caller, 'catalog:read');
      const url = new URL(request.url);
      const now = new Date();
      const rawTo = url.searchParams.get('to')?.trim();
      const rawFrom = url.searchParams.get('from')?.trim();
      const toDate = rawTo ? new Date(rawTo) : now;
      if (Number.isNaN(toDate.getTime())) {
        throw badRequest('invalid `to` timestamp');
      }
      const fromDate = rawFrom
        ? new Date(rawFrom)
        : new Date(toDate.getTime() - 30 * 24 * 60 * 60 * 1000);
      if (Number.isNaN(fromDate.getTime())) {
        throw badRequest('invalid `from` timestamp');
      }
      if (fromDate.getTime() > toDate.getTime()) {
        throw badRequest('`from` must be less than or equal to `to`');
      }
      const pipelineIdFilter = url.searchParams.get('pipeline_id')?.trim() || null;
      const connectionIdFilter = url.searchParams.get('connection_id')?.trim() || null;
      const sinkIdFilter = url.searchParams.get('sink_id')?.trim() || null;
      const includeNonCommitted =
        url.searchParams.get('include_non_committed')?.trim().toLowerCase() === 'true';

      const pipelinesById = new Map(state.pipelines.map((p) => [p.id, p]));
      const matchingRuns = state.runs
        .filter((run) => {
          if (!includeNonCommitted && run.status !== 'committed') return false;
          const startedMs = Date.parse(run.started_at);
          if (Number.isNaN(startedMs)) return false;
          if (startedMs < fromDate.getTime() || startedMs > toDate.getTime()) return false;
          if (pipelineIdFilter && run.pipeline_id !== pipelineIdFilter) return false;
          const pipeline = run.pipeline_id ? pipelinesById.get(run.pipeline_id) : undefined;
          if (connectionIdFilter) {
            const snap = run.snapshot_id
              ? state.snapshots.find((s) => s.id === run.snapshot_id)
              : undefined;
            const runConnId = pipeline?.connection_id ?? snap?.connection_id ?? null;
            if (runConnId !== connectionIdFilter) return false;
          }
          if (sinkIdFilter) {
            if (!pipeline || pipeline.sink_id !== sinkIdFilter) return false;
          }
          return true;
        })
        .sort((a, b) => b.started_at.localeCompare(a.started_at));

      const exportRows: (string | number)[][] = [];
      for (const run of matchingRuns) {
        const pipeline = run.pipeline_id ? pipelinesById.get(run.pipeline_id) : undefined;
        const pipelineName = pipeline?.name ?? run.pipeline_name ?? 'Deleted pipeline';
        const pipelineDeleted = pipeline ? 'false' : 'true';
        const perTable = new Map<
          string,
          {
            schema: string;
            table: string;
            mode: string;
            rowsIn: number;
            rowsOut: number;
            bytes: number;
          }
        >();
        for (const part of run.partitions) {
          if (!part.write_manifest) continue;
          const mode = 'streaming';
          const key = `${part.table_schema}\0${part.table_name}\0${mode}`;
          const prev = perTable.get(key) ?? {
            schema: part.table_schema,
            table: part.table_name,
            mode,
            rowsIn: 0,
            rowsOut: 0,
            bytes: 0,
          };
          prev.rowsIn += part.write_manifest.rows_in;
          prev.rowsOut += part.write_manifest.rows_out;
          prev.bytes += part.write_manifest.bytes_written;
          perTable.set(key, prev);
        }
        if (perTable.size === 0) {
          exportRows.push([
            run.id,
            run.started_at,
            run.finished_at ?? '',
            run.status,
            pipeline?.id ?? '',
            pipelineName,
            pipelineDeleted,
            '',
            '',
            '',
            run.rows_in,
            run.rows_out,
            run.bytes_written,
          ]);
        } else {
          for (const t of perTable.values()) {
            exportRows.push([
              run.id,
              run.started_at,
              run.finished_at ?? '',
              run.status,
              pipeline?.id ?? '',
              pipelineName,
              pipelineDeleted,
              t.schema,
              t.table,
              t.mode,
              t.rowsIn,
              t.rowsOut,
              t.bytes,
            ]);
          }
        }
      }

      const cap = 10_000;
      const truncated = exportRows.length > cap;
      const cappedRows = exportRows.slice(0, cap);

      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'usage.export',
        resource_kind: 'usage_report',
        resource_id: 'csv',
        metadata: {
          format: 'csv',
          exported_count: cappedRows.length,
          total_matching: exportRows.length,
          truncated,
          from: fromDate.toISOString(),
          to: toDate.toISOString(),
          pipeline_id: pipelineIdFilter,
          connection_id: connectionIdFilter,
          sink_id: sinkIdFilter,
          include_non_committed: includeNonCommitted,
        },
      });

      const csvBody = toCsv(
        [
          'run_id',
          'pipeline_name',
          'read_mode',
          'table_schema',
          'table_name',
          'status',
          'started_at',
          'finished_at',
          'rows_in',
          'rows_out',
          'bytes_written',
        ],
        cappedRows,
      );

      return new HttpResponse(csvBody, {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="unbak-usage-report.csv"',
          'Cache-Control': 'no-store',
          'X-Usage-Export-Truncated': truncated ? 'true' : 'false',
        },
      });
    } catch (err) {
      if (err instanceof MockHttpError) {
        return HttpResponse.json(
          { error: { code: err.code, message: err.message } },
          { status: err.status },
        );
      }
      throw err;
    }
  }),

  // --- connections, sinks, snapshots, catalog -------------------------------------------------
  route('get', '/connections', ({ caller }) => {
    requirePermission(caller, 'catalog:read');
    return state.connections.map((connection) => {
      const latest = [...state.snapshots]
        .filter((s) => s.connection_id === connection.id)
        .sort((a, b) => b.discovered_at.localeCompare(a.discovered_at))[0];
      return {
        ...connection,
        latest_snapshot_id: latest?.id ?? null,
      };
    });
  }),
  route('get', '/connections/overview', ({ request, caller }) => {
    requirePermission(caller, 'catalog:read');
    const url = new URL(request.url);
    const parseLimit = (raw: string | null, fallback: number, max: number) => {
      if (raw === null) return fallback;
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed)) return fallback;
      return Math.min(Math.max(parsed, 1), max);
    };
    const snapshotLimit = parseLimit(url.searchParams.get('snapshot_limit'), 20, 100);
    const discoveryJobLimit = parseLimit(url.searchParams.get('discovery_job_limit'), 5, 100);
    return state.connections.map((connection) => {
      const allSnapshots = state.snapshots
        .filter((s) => s.connection_id === connection.id)
        .sort((a, b) => a.discovered_at.localeCompare(b.discovered_at) || a.id.localeCompare(b.id));
      const snapshots = allSnapshots.slice(-snapshotLimit);
      const latest = allSnapshots.at(-1);
      const discoveryJobs = state.discoveryJobs
        .filter((j) => j.connection_id === connection.id)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        .slice(0, discoveryJobLimit);
      return {
        connection: {
          ...connection,
          latest_snapshot_id: latest?.id ?? null,
        },
        snapshots,
        total_snapshot_count: allSnapshots.length,
        has_more_snapshots: allSnapshots.length > snapshots.length,
        discovery_jobs: discoveryJobs,
      };
    });
  }),
  route('get', '/governance/readiness', ({ caller }) => {
    requirePermission(caller, 'catalog:read');
    return {
      has_connections: state.connections.length > 0,
      has_snapshots: state.snapshots.length > 0,
      has_approver: state.users.some(
        (u) =>
          u.active &&
          resolveEffectivePermissions(u.roles, u.permission_overrides, state.roles).includes(
            'policies:approve',
          ),
      ),
    };
  }),
  route('post', '/onboarding/sample-dataset', ({ caller }): SeedSampleDatasetResponse => {
    requirePermission(caller, 'connections:manage');
    const SAMPLE_CONN_ID = '5a000000-0000-4000-8000-000000000001';
    const SAMPLE_SINK_ID = '5a000000-0000-4000-8000-000000000002';
    const SAMPLE_SNAP_ID = '5a000000-0000-4000-8000-000000000003';
    const SAMPLE_JOB_ID = '5a000000-0000-4000-8000-000000000004';
    const now = new Date().toISOString();

    let created = false;
    let conn = state.connections.find((c) => c.id === SAMPLE_CONN_ID);
    if (!conn) {
      conn = {
        id: SAMPLE_CONN_ID,
        name: 'sample-clinical-bak',
        kind: 'mssql-bak',
        config: {
          path: '/synthetic/ClinicalDW_full_20261201.bak',
          description: 'Synthetic healthcare dataset · 4 tables · 5 classification suggestions',
        },
        secret_id: null,
        created_by: caller.id,
        created_at: now,
        latest_snapshot_id: SAMPLE_SNAP_ID,
        is_sample: true,
      };
      state.connections.push(conn);
      created = true;
    }

    let sink = state.sinks.find((s) => s.id === SAMPLE_SINK_ID);
    if (!sink) {
      sink = {
        id: SAMPLE_SINK_ID,
        name: 'sample-clickhouse-sandbox',
        kind: 'clickhouse',
        object_store_url: null,
        config: {
          endpoint: 'http://clickhouse.synthetic.example:8123',
          database: 'clinical_sandbox',
        },
        secret_id: null,
        created_by: caller.id,
        created_at: now,
        is_sample: true,
      };
      state.sinks.push(sink);
      created = true;
    }

    let snap = state.snapshots.find((s) => s.id === SAMPLE_SNAP_ID);
    if (!snap) {
      snap = {
        id: SAMPLE_SNAP_ID,
        connection_id: SAMPLE_CONN_ID,
        snapshot_key: 'ClinicalDW_full_20261201.bak',
        database_name: 'ClinicalDW',
        backup_lsn: '42000000012400001',
        content_hash: 'ae1c282b4f276eb20d75e3757904966a7e6ed12b27a4c1cea1938064cdfdfdc6',
        discovered_at: now,
        is_sample: true,
      };
      state.snapshots.push(snap);
      created = true;
    }

    if (!state.discoveryJobs.some((j) => j.id === SAMPLE_JOB_ID)) {
      state.discoveryJobs.push({
        id: SAMPLE_JOB_ID,
        connection_id: SAMPLE_CONN_ID,
        status: 'completed',
        requested_by: caller.id,
        lease_owner: 'sample-seeder',
        snapshot_id: SAMPLE_SNAP_ID,
        tables_discovered: 4,
        suggestions_registered: 5,
        error_detail: null,
        trigger_source: 'manual',
        created_at: now,
        started_at: now,
        finished_at: now,
      });
    }

    if (!state.catalogs.has(SAMPLE_SNAP_ID)) {
      state.catalogs.set(SAMPLE_SNAP_ID, {
        snapshotId: SAMPLE_SNAP_ID,
        tables: [
          {
            id: '5a000000-0000-4000-8001-000000000001',
            schema_name: 'dbo',
            table_name: 'patients',
            primary_key: ['patient_id'],
            estimated_rows: 125000,
            estimated_bytes: 64000000,
            description: 'Synthetic patient demographics table',
            columns: [
              {
                id: '5a000000-0000-4000-8002-000000000001',
                ordinal: 0,
                name: 'patient_id',
                native_type: 'BIGINT',
                logical_type: 'Int64',
                nullable: false,
                is_primary_key: true,
                description: 'Surrogate patient primary key',
                classification_label: null,
              },
              {
                id: '5a000000-0000-4000-8002-000000000002',
                ordinal: 1,
                name: 'ssn',
                native_type: 'CHAR(11)',
                logical_type: 'Utf8',
                nullable: true,
                is_primary_key: false,
                description: 'Synthetic SSN',
                classification_label: 'phi.direct',
              },
              {
                id: '5a000000-0000-4000-8002-000000000003',
                ordinal: 2,
                name: 'email',
                native_type: 'NVARCHAR(256)',
                logical_type: 'Utf8',
                nullable: true,
                is_primary_key: false,
                description: 'Synthetic email',
                classification_label: 'pii',
              },
              {
                id: '5a000000-0000-4000-8002-000000000004',
                ordinal: 3,
                name: 'date_of_birth',
                native_type: 'DATE',
                logical_type: 'Date32',
                nullable: false,
                is_primary_key: false,
                description: 'Synthetic date of birth',
                classification_label: 'phi.quasi',
              },
              {
                id: '5a000000-0000-4000-8002-000000000005',
                ordinal: 4,
                name: 'zip_code',
                native_type: 'VARCHAR(10)',
                logical_type: 'Utf8',
                nullable: true,
                is_primary_key: false,
                description: 'Synthetic postal ZIP code',
                classification_label: 'phi.quasi',
              },
            ],
            foreign_keys: [],
          },
          {
            id: '5a000000-0000-4000-8001-000000000002',
            schema_name: 'dbo',
            table_name: 'encounters',
            primary_key: ['encounter_id'],
            estimated_rows: 340000,
            estimated_bytes: 192000000,
            description: 'Synthetic clinical encounters',
            columns: [
              {
                id: '5a000000-0000-4000-8002-000000000006',
                ordinal: 0,
                name: 'encounter_id',
                native_type: 'BIGINT',
                logical_type: 'Int64',
                nullable: false,
                is_primary_key: true,
                description: 'Surrogate encounter primary key',
                classification_label: null,
              },
              {
                id: '5a000000-0000-4000-8002-000000000007',
                ordinal: 1,
                name: 'clinical_notes',
                native_type: 'NVARCHAR(MAX)',
                logical_type: 'Utf8',
                nullable: true,
                is_primary_key: false,
                description: 'Synthetic free-text clinical notes',
                classification_label: 'free_text_possible_phi',
              },
            ],
            foreign_keys: [],
          },
          {
            id: '5a000000-0000-4000-8001-000000000003',
            schema_name: 'dbo',
            table_name: 'lab_results',
            primary_key: ['lab_result_id'],
            estimated_rows: 890000,
            estimated_bytes: 310000000,
            description: 'Synthetic laboratory observations',
            columns: [
              {
                id: '5a000000-0000-4000-8002-000000000008',
                ordinal: 0,
                name: 'lab_result_id',
                native_type: 'BIGINT',
                logical_type: 'Int64',
                nullable: false,
                is_primary_key: true,
                description: 'Surrogate lab result primary key',
                classification_label: null,
              },
            ],
            foreign_keys: [],
          },
          {
            id: '5a000000-0000-4000-8001-000000000004',
            schema_name: 'dbo',
            table_name: 'claims',
            primary_key: ['claim_id'],
            estimated_rows: 215000,
            estimated_bytes: 98000000,
            description: 'Synthetic billing claims',
            columns: [
              {
                id: '5a000000-0000-4000-8002-000000000009',
                ordinal: 0,
                name: 'claim_id',
                native_type: 'BIGINT',
                logical_type: 'Int64',
                nullable: false,
                is_primary_key: true,
                description: 'Surrogate claim primary key',
                classification_label: null,
              },
            ],
            foreign_keys: [],
          },
        ],
      });
    }

    if (!state.suggestions.some((s) => s.snapshot_id === SAMPLE_SNAP_ID)) {
      state.suggestions.push(
        {
          id: '5a000000-0000-4000-8003-000000000001',
          snapshot_id: SAMPLE_SNAP_ID,
          column_id: '5a000000-0000-4000-8002-000000000002',
          table_ref: 'dbo.patients',
          column_name: 'ssn',
          suggested_label: 'phi.direct',
          recommended_action: 'tokenize',
          detector: 'hipaa18.ssn',
          score: 0.99,
          match_rate: 0.98,
          evidence_hash: 'sample-ssn-hash',
          masked_samples: ['***-**-6789', '***-**-4321'],
          status: 'pending',
          approved_classification: null,
        },
        {
          id: '5a000000-0000-4000-8003-000000000002',
          snapshot_id: SAMPLE_SNAP_ID,
          column_id: '5a000000-0000-4000-8002-000000000003',
          table_ref: 'dbo.patients',
          column_name: 'email',
          suggested_label: 'pii',
          recommended_action: 'fake',
          detector: 'hipaa18.email',
          score: 0.96,
          match_rate: 0.95,
          evidence_hash: 'sample-email-hash',
          masked_samples: ['j***@example.org', 'm***@example.org'],
          status: 'pending',
          approved_classification: null,
        },
        {
          id: '5a000000-0000-4000-8003-000000000003',
          snapshot_id: SAMPLE_SNAP_ID,
          column_id: '5a000000-0000-4000-8002-000000000004',
          table_ref: 'dbo.patients',
          column_name: 'date_of_birth',
          suggested_label: 'phi.quasi',
          recommended_action: 'date_shift',
          detector: 'hipaa18.dob',
          score: 0.94,
          match_rate: 1.0,
          evidence_hash: 'sample-dob-hash',
          masked_samples: ['1984-**-**', '1971-**-**'],
          status: 'pending',
          approved_classification: null,
        },
        {
          id: '5a000000-0000-4000-8003-000000000004',
          snapshot_id: SAMPLE_SNAP_ID,
          column_id: '5a000000-0000-4000-8002-000000000005',
          table_ref: 'dbo.patients',
          column_name: 'zip_code',
          suggested_label: 'phi.quasi',
          recommended_action: 'generalize',
          detector: 'hipaa18.zip',
          score: 0.91,
          match_rate: 0.97,
          evidence_hash: 'sample-zip-hash',
          masked_samples: ['021**', '941**'],
          status: 'pending',
          approved_classification: null,
        },
        {
          id: '5a000000-0000-4000-8003-000000000005',
          snapshot_id: SAMPLE_SNAP_ID,
          column_id: '5a000000-0000-4000-8002-000000000007',
          table_ref: 'dbo.encounters',
          column_name: 'clinical_notes',
          suggested_label: 'free_text_possible_phi',
          recommended_action: 'redact',
          detector: 'hipaa18.free_text',
          score: 0.87,
          match_rate: 0.42,
          evidence_hash: 'sample-notes-hash',
          masked_samples: ['[REDACTED FREE TEXT]'],
          status: 'pending',
          approved_classification: null,
        },
      );
    }

    if (created) {
      emitMockEvent(caller, {
        kind: 'connection_created',
        resourceKind: 'connection',
        resourceId: conn.id,
        summary: `${caller.username} loaded sample source "${conn.name}"`,
        severity: 'success',
      });
      emitMockEvent(caller, {
        kind: 'sink_created',
        resourceKind: 'sink',
        resourceId: sink.id,
        summary: `${caller.username} loaded sample sink "${sink.name}"`,
        severity: 'success',
      });
      emitMockEvent(caller, {
        kind: 'snapshot_discovered',
        resourceKind: 'snapshot',
        resourceId: snap.id,
        parentId: conn.id,
        summary: `${caller.username} seeded sample snapshot "${snap.snapshot_key}"`,
        severity: 'success',
      });
    }

    return {
      created,
      connection: conn,
      sink,
      snapshot: snap,
      tables_count: 4,
      suggestions_count: 5,
    };
  }),
  route(
    'delete',
    '/onboarding/sample-dataset',
    async ({ caller, url }): Promise<DeleteSampleDatasetResponse> => {
      requirePermission(caller, 'connections:manage');
      const cascade = url.searchParams.get('cascade') === 'true';
      if (cascade) {
        requirePermission(caller, 'policies:author');
        requirePermission(caller, 'pipelines:manage');
      }

      const sampleConnIds = new Set(
        state.connections.filter((c) => c.is_sample === true).map((c) => c.id),
      );
      const sampleSinkIds = new Set(
        state.sinks.filter((s) => s.is_sample === true).map((s) => s.id),
      );
      const sampleSnapIds = new Set(
        state.snapshots
          .filter((s) => s.is_sample === true || sampleConnIds.has(s.connection_id))
          .map((s) => s.id),
      );

      const dependentPolicies = state.policies.filter(
        (p) => sampleConnIds.has(p.connection_id) || sampleSinkIds.has(p.sink_id),
      );
      const dependentPolicyIds = new Set(dependentPolicies.map((p) => p.id));
      const dependentPipelines = state.pipelines.filter(
        (pl) =>
          sampleConnIds.has(pl.connection_id) ||
          sampleSinkIds.has(pl.sink_id) ||
          dependentPolicyIds.has(pl.policy_id),
      );
      const dependentPipelineIds = new Set(dependentPipelines.map((pl) => pl.id));

      if (!cascade && (dependentPolicyIds.size > 0 || dependentPipelineIds.size > 0)) {
        throw conflict(
          `cannot remove sample dataset while referenced by ${dependentPolicyIds.size} policy(ies) and ${dependentPipelineIds.size} pipeline(s); pass cascade=true to remove sample-bound dependents`,
        );
      }

      const isActiveRunStatus = (status: string) =>
        status === 'planned' ||
        status === 'running' ||
        status === 'committing' ||
        status === 'post_job';

      if (cascade) {
        for (const pipeline of dependentPipelines) {
          const activeRun = state.runs.find(
            (r) => r.pipeline_id === pipeline.id && isActiveRunStatus(r.status),
          );
          if (activeRun) {
            throw conflict(
              `cannot remove sample dataset while pipeline \`${pipeline.name}\` has active run \`${activeRun.id}\` (${activeRun.status})`,
            );
          }
        }
        const dependentPolicyVersionIds = new Set(
          state.policyVersions
            .filter((pv) => dependentPolicyIds.has(pv.policy_id))
            .map((pv) => pv.id),
        );
        for (const policy of dependentPolicies) {
          const policyVersionIds = new Set(
            state.policyVersions.filter((pv) => pv.policy_id === policy.id).map((pv) => pv.id),
          );
          const activeRun = state.runs.find(
            (r) => policyVersionIds.has(r.policy_version_id) && isActiveRunStatus(r.status),
          );
          if (activeRun) {
            throw conflict(
              `cannot remove sample dataset while policy \`${policy.name}\` has active run \`${activeRun.id}\` (${activeRun.status})`,
            );
          }
        }

        // Delete in foreign-key order: pipelines -> approvals -> policy_versions -> policies.
        for (const pipeline of dependentPipelines) {
          for (const run of state.runs) {
            if (run.pipeline_id === pipeline.id) {
              if (!run.pipeline_name) {
                run.pipeline_name = pipeline.name;
              }
              run.pipeline_id = null;
            }
          }
        }
        state.pipelines = state.pipelines.filter((pl) => !dependentPipelineIds.has(pl.id));
        state.approvals = state.approvals.filter(
          (a) => !dependentPolicyVersionIds.has(a.policy_version_id),
        );
        state.policyVersions = state.policyVersions.filter(
          (pv) => !dependentPolicyIds.has(pv.policy_id),
        );
        state.policies = state.policies.filter((p) => !dependentPolicyIds.has(p.id));
        if (dependentPipelineIds.size > 0) {
          const nowIso = new Date().toISOString();
          for (const channel of state.notificationChannels) {
            const currentIds = channel.pipeline_ids ?? [];
            if (currentIds.length === 0) continue;
            const remaining = currentIds.filter((pid) => !dependentPipelineIds.has(pid));
            if (remaining.length < currentIds.length) {
              channel.pipeline_ids = remaining;
              channel.updated_at = nowIso;
              if (remaining.length === 0) {
                const wasEnabled = channel.enabled;
                channel.enabled = false;
                if (wasEnabled) {
                  channel.auto_paused_reason = 'scoped_pipeline_deleted';
                }
              }
            }
          }
        }
      }

      const suggestionsDeleted = state.suggestions.filter((s) =>
        sampleSnapIds.has(s.snapshot_id),
      ).length;

      state.connections = state.connections.filter((c) => !sampleConnIds.has(c.id));
      state.sinks = state.sinks.filter((s) => !sampleSinkIds.has(s.id));
      state.snapshots = state.snapshots.filter((s) => !sampleSnapIds.has(s.id));
      state.discoveryJobs = state.discoveryJobs.filter((j) => !sampleConnIds.has(j.connection_id));
      state.suggestions = state.suggestions.filter((s) => !sampleSnapIds.has(s.snapshot_id));
      for (const snapId of sampleSnapIds) {
        state.catalogs.delete(snapId);
      }

      for (const connId of sampleConnIds) {
        emitMockEvent(caller, {
          kind: 'connection_deleted',
          resourceKind: 'connection',
          resourceId: connId,
          summary: `${caller.username} removed sample source connection`,
          severity: 'info',
        });
      }
      for (const sinkId of sampleSinkIds) {
        emitMockEvent(caller, {
          kind: 'sink_deleted',
          resourceKind: 'sink',
          resourceId: sinkId,
          summary: `${caller.username} removed sample target sink`,
          severity: 'info',
        });
      }

      const connectionsDeleted = sampleConnIds.size;
      const sinksDeleted = sampleSinkIds.size;
      const snapshotsDeleted = sampleSnapIds.size;
      const policiesDeleted = cascade ? dependentPolicyIds.size : 0;
      const pipelinesDeleted = cascade ? dependentPipelineIds.size : 0;
      const deleted =
        connectionsDeleted > 0 ||
        sinksDeleted > 0 ||
        snapshotsDeleted > 0 ||
        suggestionsDeleted > 0 ||
        policiesDeleted > 0 ||
        pipelinesDeleted > 0;

      if (deleted) {
        await appendMockAuditEntry(state, {
          actor_id: caller.id,
          actor_role: primaryRoleOf(caller),
          action: 'onboarding.sample_dataset.delete',
          resource_kind: 'sample_dataset',
          resource_id: [...sampleConnIds][0] ?? 'sample-dataset',
          metadata: {
            cascade,
            connections_deleted: connectionsDeleted,
            sinks_deleted: sinksDeleted,
            snapshots_deleted: snapshotsDeleted,
            suggestions_deleted: suggestionsDeleted,
            policies_deleted: policiesDeleted,
            pipelines_deleted: pipelinesDeleted,
          },
        });
      }

      return {
        deleted,
        connections_deleted: connectionsDeleted,
        sinks_deleted: sinksDeleted,
        snapshots_deleted: snapshotsDeleted,
        suggestions_deleted: suggestionsDeleted,
        policies_deleted: policiesDeleted,
        pipelines_deleted: pipelinesDeleted,
      };
    },
  ),
  route('get', '/connections/credential-keys', ({ caller }) => {
    requireAnyPermission(caller, ['connections:manage', 'keys:read']);
    return state.secrets.filter((secret) => ALLOWED_CREDENTIAL_SECRET_PURPOSES.has(secret.purpose));
  }),
  route(
    'post',
    '/connections',
    async ({ request, caller }) => {
      requirePermission(caller, 'connections:manage');
      const body = await jsonBody<CreateConnectionRequest>(request);
      if (!body.name?.trim() || !body.kind?.trim()) {
        throw validation('connection name and kind must be non-empty');
      }
      assertNoInlineCredentials(body.config);
      if (state.connections.some((c) => c.name === body.name.trim())) {
        throw conflict(`connection \`${body.name.trim()}\` already exists`);
      }
      if (body.secret_id) {
        assertAllowedConnectorSecret(
          body.secret_id,
          'connection',
          body.kind.trim(),
          caller.permissions.includes('keys:read'),
        );
      }
      if (body.ssh_tunnel_secret_id) {
        assertAllowedSshTunnelSecret(
          body.ssh_tunnel_secret_id,
          caller.permissions.includes('keys:read'),
        );
      }
      const created = {
        id: nextMockId(MOCK_ID_KIND.connection),
        name: body.name.trim(),
        kind: body.kind.trim(),
        config: body.config ?? {},
        secret_id: body.secret_id ?? null,
        ssh_tunnel_secret_id: body.ssh_tunnel_secret_id ?? null,
        worker_zone: body.worker_zone?.trim().toLowerCase() || null,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.connections.push(created);
      emitMockEvent(caller, {
        kind: 'connection_created',
        resourceKind: 'connection',
        resourceId: created.id,
        summary: `${caller.username} registered source connection "${created.name}"`,
        severity: 'success',
      });
      return created;
    },
    { status: 201 },
  ),
  route('patch', '/connections/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'connections:manage');
    const id = params.id ?? '';
    const existing = state.connections.find((c) => c.id === id);
    if (!existing) throw notFound('connection', id);
    const body = await jsonBody<UpdateConnectionRequest>(request);
    if (body.name !== undefined && body.name !== null) {
      const trimmed = body.name.trim();
      if (!trimmed) throw validation('connection name must be non-empty');
      if (state.connections.some((c) => c.id !== id && c.name === trimmed)) {
        throw conflict(`connection \`${trimmed}\` already exists`);
      }
      existing.name = trimmed;
    }
    if (body.kind !== undefined && body.kind !== null) {
      const trimmed = body.kind.trim();
      if (!trimmed) throw validation('connection kind must be non-empty');
      existing.kind = trimmed;
    }
    if (body.config !== undefined) {
      assertNoInlineCredentials(body.config);
      existing.config = body.config ?? {};
    }
    if ('secret_id' in body) {
      if (body.secret_id) {
        assertAllowedConnectorSecret(
          body.secret_id,
          'connection',
          existing.kind,
          caller.permissions.includes('keys:read'),
        );
        existing.secret_id = body.secret_id;
      } else {
        existing.secret_id = null;
      }
    }
    if ('ssh_tunnel_secret_id' in body) {
      if (body.ssh_tunnel_secret_id) {
        assertAllowedSshTunnelSecret(
          body.ssh_tunnel_secret_id,
          caller.permissions.includes('keys:read'),
        );
        existing.ssh_tunnel_secret_id = body.ssh_tunnel_secret_id;
      } else {
        existing.ssh_tunnel_secret_id = null;
      }
    }
    if ('worker_zone' in body) {
      existing.worker_zone = body.worker_zone?.trim().toLowerCase() || null;
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'connection.update',
      resource_kind: 'connection',
      resource_id: existing.id,
      metadata: { name: existing.name, kind: existing.kind },
    });
    emitMockEvent(caller, {
      kind: 'connection_updated',
      resourceKind: 'connection',
      resourceId: existing.id,
      summary: `${caller.username} updated source connection "${existing.name}"`,
      severity: 'info',
    });
    return { ...existing };
  }),
  route('delete', '/connections/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'connections:manage');
    const id = params.id ?? '';
    const idx = state.connections.findIndex((c) => c.id === id);
    if (idx === -1) throw notFound('connection', id);
    const conn = state.connections[idx]!;
    const snapCount = state.snapshots.filter((s) => s.connection_id === id).length;
    if (snapCount > 0) {
      throw conflict(
        `connection \`${conn.name}\` cannot be deleted while ${snapCount} snapshot(s) reference it`,
      );
    }
    const pipeCount = state.pipelines.filter((p) => p.connection_id === id).length;
    if (pipeCount > 0) {
      throw conflict(
        `connection \`${conn.name}\` cannot be deleted while ${pipeCount} pipeline(s) reference it`,
      );
    }
    const blockingPolicies = state.policies
      .filter((p) => p.connection_id === id)
      .map((p) => (p.archived_at ? `${p.name} (archived)` : p.name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (blockingPolicies.length > 0) {
      if (caller.permissions.includes('catalog:read')) {
        const summary =
          blockingPolicies.length <= 3
            ? blockingPolicies.join(', ')
            : `${blockingPolicies.slice(0, 3).join(', ')}, +${blockingPolicies.length - 3} more`;
        throw conflict(
          `connection \`${conn.name}\` is referenced by ${blockingPolicies.length} policy(ies) (${summary}) and cannot be deleted`,
        );
      }
      throw conflict(
        `connection \`${conn.name}\` is referenced by ${blockingPolicies.length} policy(ies) and cannot be deleted`,
      );
    }
    const leasedDiscoveryCount = state.discoveryJobs.filter(
      (j) => j.connection_id === id && j.status === 'leased',
    ).length;
    if (leasedDiscoveryCount > 0) {
      throw conflict(
        `connection \`${conn.name}\` cannot be deleted while ${leasedDiscoveryCount} active discovery job(s) reference it`,
      );
    }
    state.connections.splice(idx, 1);
    state.discoveryJobs = state.discoveryJobs.filter((j) => j.connection_id !== id);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'connection.delete',
      resource_kind: 'connection',
      resource_id: conn.id,
      metadata: { name: conn.name, kind: conn.kind },
    });
    emitMockEvent(caller, {
      kind: 'connection_deleted',
      resourceKind: 'connection',
      resourceId: conn.id,
      summary: `${caller.username} deleted source connection "${conn.name}"`,
      severity: 'warning',
    });
    return { connection_id: conn.id, deleted: true };
  }),
  route('post', '/connections/test', async ({ request, caller }) => {
    requirePermission(caller, 'connections:manage');
    const body = await jsonBody<TestConnectionRequest>(request);
    return runMockConnectionProbe(
      body.kind,
      body.config,
      body.secret_id ?? null,
      caller.permissions.includes('keys:read'),
      body.ssh_tunnel_secret_id ?? null,
    );
  }),
  route('post', '/connections/{id}/test', ({ params, caller }) => {
    requirePermission(caller, 'connections:manage');
    const id = params.id ?? '';
    const conn = state.connections.find((c) => c.id === id);
    if (!conn) throw notFound('connection', id);
    return runMockConnectionProbe(
      conn.kind,
      conn.config,
      conn.secret_id ?? null,
      caller.permissions.includes('keys:read'),
      conn.ssh_tunnel_secret_id ?? null,
    );
  }),
  route('get', '/sinks', ({ caller }) => {
    requirePermission(caller, 'catalog:read');
    return state.sinks;
  }),
  route(
    'post',
    '/sinks',
    async ({ request, caller }) => {
      requirePermission(caller, 'connections:manage');
      const body = await jsonBody<CreateSinkRequest>(request);
      if (!body.name?.trim() || !body.kind?.trim()) {
        throw validation('sink name and kind must be non-empty');
      }
      assertNoInlineCredentials(body.config);
      if (state.sinks.some((s) => s.name === body.name.trim())) {
        throw conflict(`sink \`${body.name.trim()}\` already exists`);
      }
      if (body.object_store_url && !/^(s3|gs|az|abfss|file):\/\//.test(body.object_store_url)) {
        throw validation('object store URL must use s3://, gs://, az://, abfss:// or file://');
      }
      if (body.secret_id) {
        assertAllowedConnectorSecret(
          body.secret_id,
          'sink',
          body.kind.trim(),
          caller.permissions.includes('keys:read'),
        );
      }
      if (body.ssh_tunnel_secret_id) {
        assertAllowedSshTunnelSecret(
          body.ssh_tunnel_secret_id,
          caller.permissions.includes('keys:read'),
        );
      }
      const created = {
        id: nextMockId(MOCK_ID_KIND.sink),
        name: body.name.trim(),
        kind: body.kind.trim(),
        config: body.config ?? {},
        object_store_url: body.object_store_url ?? null,
        secret_id: body.secret_id ?? null,
        ssh_tunnel_secret_id: body.ssh_tunnel_secret_id ?? null,
        worker_zone: body.worker_zone?.trim().toLowerCase() || null,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.sinks.push(created);
      emitMockEvent(caller, {
        kind: 'sink_created',
        resourceKind: 'sink',
        resourceId: created.id,
        summary: `${caller.username} registered target sink "${created.name}"`,
        severity: 'success',
      });
      return created;
    },
    { status: 201 },
  ),
  route('patch', '/sinks/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'connections:manage');
    const id = params.id ?? '';
    const existing = state.sinks.find((s) => s.id === id);
    if (!existing) throw notFound('sink', id);
    const body = await jsonBody<UpdateSinkRequest>(request);
    if (body.name !== undefined && body.name !== null) {
      const trimmed = body.name.trim();
      if (!trimmed) throw validation('sink name must be non-empty');
      if (state.sinks.some((s) => s.id !== id && s.name === trimmed)) {
        throw conflict(`sink \`${trimmed}\` already exists`);
      }
      existing.name = trimmed;
    }
    if (body.kind !== undefined && body.kind !== null) {
      const trimmed = body.kind.trim();
      if (!trimmed) throw validation('sink kind must be non-empty');
      existing.kind = trimmed;
    }
    if (body.config !== undefined) {
      assertNoInlineCredentials(body.config);
      existing.config = body.config ?? {};
    }
    if ('object_store_url' in body) {
      if (body.object_store_url) {
        if (!/^(s3|gs|az|abfss|file):\/\//.test(body.object_store_url)) {
          throw validation('object store URL must use s3://, gs://, az://, abfss:// or file://');
        }
        existing.object_store_url = body.object_store_url;
      } else {
        existing.object_store_url = null;
      }
    }
    if ('secret_id' in body) {
      if (body.secret_id) {
        assertAllowedConnectorSecret(
          body.secret_id,
          'sink',
          existing.kind,
          caller.permissions.includes('keys:read'),
        );
        existing.secret_id = body.secret_id;
      } else {
        existing.secret_id = null;
      }
    }
    if ('ssh_tunnel_secret_id' in body) {
      if (body.ssh_tunnel_secret_id) {
        assertAllowedSshTunnelSecret(
          body.ssh_tunnel_secret_id,
          caller.permissions.includes('keys:read'),
        );
        existing.ssh_tunnel_secret_id = body.ssh_tunnel_secret_id;
      } else {
        existing.ssh_tunnel_secret_id = null;
      }
    }
    if ('worker_zone' in body) {
      existing.worker_zone = body.worker_zone?.trim().toLowerCase() || null;
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'sink.update',
      resource_kind: 'sink',
      resource_id: existing.id,
      metadata: { name: existing.name, kind: existing.kind },
    });
    emitMockEvent(caller, {
      kind: 'sink_updated',
      resourceKind: 'sink',
      resourceId: existing.id,
      summary: `${caller.username} updated target sink "${existing.name}"`,
      severity: 'info',
    });
    return { ...existing };
  }),
  route('delete', '/sinks/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'connections:manage');
    const id = params.id ?? '';
    const idx = state.sinks.findIndex((s) => s.id === id);
    if (idx === -1) throw notFound('sink', id);
    const sink = state.sinks[idx]!;
    const pipeCount = state.pipelines.filter((p) => p.sink_id === id).length;
    if (pipeCount > 0) {
      throw conflict(
        `sink \`${sink.name}\` cannot be deleted while ${pipeCount} pipeline(s) reference it`,
      );
    }
    const blockingPolicies = state.policies
      .filter((p) => p.sink_id === id)
      .map((p) => (p.archived_at ? `${p.name} (archived)` : p.name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (blockingPolicies.length > 0) {
      if (caller.permissions.includes('catalog:read')) {
        const summary =
          blockingPolicies.length <= 3
            ? blockingPolicies.join(', ')
            : `${blockingPolicies.slice(0, 3).join(', ')}, +${blockingPolicies.length - 3} more`;
        throw conflict(
          `sink \`${sink.name}\` is referenced by ${blockingPolicies.length} policy(ies) (${summary}) and cannot be deleted`,
        );
      }
      throw conflict(
        `sink \`${sink.name}\` is referenced by ${blockingPolicies.length} policy(ies) and cannot be deleted`,
      );
    }
    state.sinks.splice(idx, 1);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'sink.delete',
      resource_kind: 'sink',
      resource_id: sink.id,
      metadata: { name: sink.name, kind: sink.kind },
    });
    emitMockEvent(caller, {
      kind: 'sink_deleted',
      resourceKind: 'sink',
      resourceId: sink.id,
      summary: `${caller.username} deleted target sink "${sink.name}"`,
      severity: 'warning',
    });
    return { sink_id: sink.id, deleted: true };
  }),
  route('post', '/sinks/test', async ({ request, caller }) => {
    requirePermission(caller, 'connections:manage');
    const body = await jsonBody<TestSinkRequest>(request);
    return runMockSinkProbe(
      body.kind,
      body.config,
      body.object_store_url ?? null,
      body.secret_id ?? null,
      caller.permissions.includes('keys:read'),
      body.ssh_tunnel_secret_id ?? null,
    );
  }),
  route('get', '/sinks/{id}/policy-tables', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const id = params.id ?? '';
    if (!state.sinks.some((s) => s.id === id)) throw notFound('sink', id);
    const seen = new Set<string>();
    const entries: SinkPolicyTablesEntry[] = [];
    for (const pipe of state.pipelines) {
      if (pipe.sink_id !== id || pipe.policy_version <= 0) continue;
      const key = `${pipe.policy_id}:${pipe.policy_version}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const pv = state.policyVersions.find(
        (v) => v.policy_id === pipe.policy_id && v.version === pipe.policy_version,
      );
      if (!pv) continue;
      entries.push({
        policy_id: pipe.policy_id,
        policy_version: pipe.policy_version,
        state: pv.state,
        tables: pv.definition.tables.map((t) => ({
          schema_name: t.schema_name,
          table_name: t.table_name,
        })),
      });
    }
    entries.sort(
      (a, b) => a.policy_id.localeCompare(b.policy_id) || a.policy_version - b.policy_version,
    );
    return entries;
  }),
  route('post', '/sinks/{id}/test', ({ params, caller }) => {
    requirePermission(caller, 'connections:manage');
    const id = params.id ?? '';
    const sink = state.sinks.find((s) => s.id === id);
    if (!sink) throw notFound('sink', id);
    return runMockSinkProbe(
      sink.kind,
      sink.config,
      sink.object_store_url ?? null,
      sink.secret_id ?? null,
      caller.permissions.includes('keys:read'),
      sink.ssh_tunnel_secret_id ?? null,
    );
  }),
  route('get', '/probe-jobs/{job_id}', ({ params, caller }) => {
    requirePermission(caller, 'connections:manage');
    const jobId = params.job_id ?? '';
    throw notFound('probe_job', jobId);
  }),
  route('get', '/connections/{id}/snapshots', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const id = params.id ?? '';
    if (!state.connections.some((c) => c.id === id)) throw notFound('connection', id);
    return state.snapshots.filter((s) => s.connection_id === id);
  }),

  // --- envelope-encrypted keys & secrets (ADR 0008) -------------------------------------------
  route('get', '/keys/metadata', ({ caller }) => {
    requireAnyPermission(caller, ['keys:read', 'keys:manage']);
    return {
      active_kek_id: 'kek-primary-2026',
      external_backends: [
        {
          backend: 'aws_secrets_manager' as const,
          label: 'AWS Secrets Manager',
          configured: true,
          healthy: true,
          message: 'Configured via AWS Secrets Manager (us-east-1)',
        },
        {
          backend: 'gcp_secret_manager' as const,
          label: 'Google Cloud Secret Manager',
          configured: false,
          healthy: false,
          message: 'Not configured',
        },
        {
          backend: 'azure_key_vault' as const,
          label: 'Azure Key Vault',
          configured: false,
          healthy: false,
          message: 'Not configured',
        },
        {
          backend: 'hashicorp_vault' as const,
          label: 'HashiCorp Vault',
          configured: true,
          healthy: true,
          message: 'Configured via HashiCorp Vault KV v2',
        },
      ],
    };
  }),
  route('post', '/keys/validate-external-ref', async ({ request, caller }) => {
    requirePermission(caller, 'keys:manage');
    const body = await jsonBody<ValidateExternalSecretRefRequest>(request);
    const backend = body.storage_backend;
    const ref = body.external_ref?.trim() ?? '';
    if (backend === 'internal_envelope') {
      throw validation('storage_backend must be an external secret store backend');
    }
    if (!ref || ref.includes(' ')) {
      return {
        storage_backend: backend,
        valid: false,
        syntax_valid: false,
        readable: false,
        message: 'External secret reference must be non-empty and contain no spaces.',
        hint: 'Check the reference format required by the selected secret manager provider.',
      };
    }
    const isConfigured = backend === 'aws_secrets_manager' || backend === 'hashicorp_vault';
    if (!isConfigured) {
      return {
        storage_backend: backend,
        valid: false,
        syntax_valid: true,
        readable: false,
        message: `${backend} is not configured on this server`,
        hint: 'Configure the external secret backend environment variables or Helm values.',
      };
    }
    if (ref.includes('denied')) {
      return {
        storage_backend: backend,
        valid: false,
        syntax_valid: true,
        readable: false,
        message: 'Access denied reading from external secret store',
        hint: 'Grant read-only secret access to the Unbak workload identity.',
      };
    }
    const label = backend === 'aws_secrets_manager' ? 'AWS Secrets Manager' : 'HashiCorp Vault';
    return {
      storage_backend: backend,
      valid: true,
      syntax_valid: true,
      readable: true,
      message: `Read access verified against ${label} — Unbak can resolve this reference at runtime without storing secret bytes.`,
      hint: null,
    };
  }),
  route('get', '/keys', ({ caller }) => {
    requirePermission(caller, 'keys:read');
    return state.secrets.map((secret) => ({
      ...secret,
      used_by: computeMockSecretUsedBy(secret.id),
    }));
  }),
  route(
    'post',
    '/keys',
    async ({ request, caller }) => {
      requirePermission(caller, 'keys:manage');
      const body = await jsonBody<CreateSecretRequest>(request);
      const name = body.name?.trim() ?? '';
      const purpose = body.purpose?.trim() ?? '';
      const storageBackend = body.storage_backend ?? 'internal_envelope';
      const externalRef = body.external_ref?.trim() || null;
      const isExternal = storageBackend !== 'internal_envelope';
      const kekId = isExternal ? '' : body.kek_id?.trim() || 'kek-primary-2026';
      if (!name || !purpose) {
        throw validation('secret name and purpose must be non-empty');
      }
      const hasPqc = body.pqc_encrypted_secret != null;
      const hasCt = body.ciphertext_hex != null;
      const hasDek = body.wrapped_dek_hex != null;
      if (isExternal) {
        if (['tokenization', 'date_shift', 'fake_seed'].includes(purpose)) {
          throw validation(
            `secret purpose \`${purpose}\` must use internal_envelope storage (ADR 0008)`,
          );
        }
        if (hasPqc || hasCt || hasDek) {
          throw validation(
            'external secret references cannot include pqc_encrypted_secret, ciphertext_hex, or wrapped_dek_hex',
          );
        }
        if (!externalRef) {
          throw validation(
            'external_ref must be provided when storage_backend is an external secret store',
          );
        }
      } else {
        if (externalRef) {
          throw validation(
            'external_ref is only allowed when storage_backend is an external secret store',
          );
        }
        if (hasPqc && (hasCt || hasDek)) {
          throw validation(
            'pqc_encrypted_secret cannot be combined with ciphertext_hex or wrapped_dek_hex',
          );
        }
        if (hasCt !== hasDek) {
          throw validation(
            'ciphertext_hex and wrapped_dek_hex must either both be provided or both be omitted',
          );
        }
        if (body.pqc_encrypted_secret != null) {
          const { password: plaintext } = await resolvePasswordInput(
            `keys.create:${name}:${purpose}`,
            body.pqc_encrypted_secret,
            null,
          );
          if (!plaintext) {
            throw validation('decrypted secret value must be non-empty');
          }
        }
        const hexRe = /^[0-9a-fA-F]+$/;
        if (
          body.ciphertext_hex != null &&
          (body.ciphertext_hex.length % 2 !== 0 || !hexRe.test(body.ciphertext_hex))
        ) {
          throw validation('invalid hex ciphertext');
        }
        if (
          body.wrapped_dek_hex != null &&
          (body.wrapped_dek_hex.length % 2 !== 0 || !hexRe.test(body.wrapped_dek_hex))
        ) {
          throw validation('invalid hex wrapped_dek');
        }
      }
      if (state.secrets.some((s) => s.name === name)) {
        throw conflict(`secret "${name}" already exists`);
      }
      const created: SecretRef = {
        id: nextMockId(MOCK_ID_KIND.secret),
        name,
        purpose,
        storage_backend: storageBackend,
        external_ref: isExternal ? externalRef : null,
        kek_id: kekId,
        algorithm: isExternal ? 'EXTERNAL' : 'AES-256-GCM',
        version: 1,
        created_by: caller.id,
        created_at: new Date().toISOString(),
        rotated_at: null,
        used_by: [],
      };
      state.secrets.push(created);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'key.create',
        resource_kind: 'secret',
        resource_id: created.id,
        metadata: {
          name: created.name,
          purpose: created.purpose,
          kek_id: created.kek_id,
          version: created.version,
        },
      });
      emitMockEvent(caller, {
        kind: 'key_created',
        resourceKind: 'secret',
        resourceId: created.id,
        summary: `${caller.username} created envelope key "${created.name}"`,
        severity: 'success',
      });
      return created;
    },
    { status: 201 },
  ),
  route('post', '/keys/{id}/rotate', async ({ request, params, caller }) => {
    requirePermission(caller, 'keys:manage');
    const body = await jsonBody<RotateSecretRequest>(request);
    if (!body.kek_id?.trim() || !body.reason?.trim()) {
      throw validation('kek_id and reason must be non-empty');
    }
    const secret = state.secrets.find((s) => s.id === params.id);
    if (!secret) throw notFound('secret', params.id ?? '');
    if (secret.storage_backend && secret.storage_backend !== 'internal_envelope') {
      throw validation(
        'external secret references are rotated in the external secret store, not via Unbak KEK rotation',
      );
    }
    secret.kek_id = body.kek_id.trim();
    secret.version += 1;
    secret.rotated_at = new Date().toISOString();
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'key.rotate',
      resource_kind: 'secret',
      resource_id: secret.id,
      metadata: {
        name: secret.name,
        kek_id: secret.kek_id,
        version: secret.version,
        reason: body.reason.trim(),
      },
    });
    emitMockEvent(caller, {
      kind: 'key_rotated',
      resourceKind: 'secret',
      resourceId: secret.id,
      summary: `${caller.username} rotated envelope key "${secret.name}" to v${secret.version}`,
      severity: 'warning',
    });
    return { ...secret, used_by: computeMockSecretUsedBy(secret.id) };
  }),
  route('patch', '/keys/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'keys:manage');
    const body = await jsonBody<UpdateSecretRequest>(request);
    const reason = body.reason?.trim() ?? '';
    if (!reason) {
      throw validation('reason must be non-empty');
    }
    const nextName = body.name != null ? body.name.trim() : null;
    if (body.name != null && !nextName) {
      throw validation('secret name must be non-empty');
    }
    const nextKekId = body.kek_id != null ? body.kek_id.trim() : null;
    if (body.kek_id != null && !nextKekId) {
      throw validation('kek_id must be non-empty when provided');
    }
    if (!nextName && !nextKekId && body.pqc_encrypted_secret == null) {
      throw validation('at least one of name, kek_id, or pqc_encrypted_secret must be provided');
    }
    const secret = state.secrets.find((s) => s.id === params.id);
    if (!secret) throw notFound('secret', params.id ?? '');
    if (nextName && state.secrets.some((s) => s.id !== secret.id && s.name === nextName)) {
      throw conflict(`secret "${nextName}" already exists`);
    }
    if (nextName && nextName !== secret.name) {
      const policyRefs = computeMockSecretUsedBy(secret.id).filter(
        (u) => u.resource_kind === 'policy',
      );
      if (policyRefs.length > 0) {
        const names = policyRefs.map((u) => `policy: ${u.resource_name}`).join(', ');
        throw conflict(`secret "${secret.name}" is referenced by ${names} and cannot be renamed`);
      }
    }
    let valueUpdated = false;
    if (body.pqc_encrypted_secret != null) {
      if (
        secret.purpose === 'tokenization' ||
        secret.purpose === 'date_shift' ||
        secret.purpose === 'fake_seed' ||
        secret.purpose === 'audit_signing' ||
        secret.purpose === 'token_signing' ||
        secret.purpose === 'credential_kem'
      ) {
        throw validation(
          `secret purpose "${secret.purpose}" is server-generated and does not accept uploaded secret values; use rotate for KEK re-wrapping or update only the logical name`,
        );
      }
      const { password: plaintext } = await resolvePasswordInput(
        `keys.update:${secret.id}:${secret.purpose}`,
        body.pqc_encrypted_secret,
        null,
      );
      if (!plaintext) {
        throw validation('decrypted secret value must be non-empty');
      }
      valueUpdated = true;
    }
    const previousName = secret.name;
    const kekChanged = nextKekId != null && nextKekId !== secret.kek_id;
    if (nextName) {
      secret.name = nextName;
    }
    if (valueUpdated || kekChanged) {
      if (nextKekId) {
        secret.kek_id = nextKekId;
      }
      secret.version += 1;
      secret.rotated_at = new Date().toISOString();
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'key.update',
      resource_kind: 'secret',
      resource_id: secret.id,
      metadata: {
        name: secret.name,
        previous_name: previousName !== secret.name ? previousName : null,
        purpose: secret.purpose,
        kek_id: secret.kek_id,
        version: secret.version,
        value_updated: valueUpdated,
        reason,
      },
    });
    emitMockEvent(caller, {
      kind: 'key_updated',
      resourceKind: 'secret',
      resourceId: secret.id,
      summary: `${caller.username} updated envelope key "${secret.name}" (v${secret.version})`,
      severity: 'info',
    });
    return { ...secret, used_by: computeMockSecretUsedBy(secret.id) };
  }),
  route('delete', '/keys/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'keys:manage');
    const id = params.id ?? '';
    const idx = state.secrets.findIndex((s) => s.id === id);
    if (idx < 0) throw notFound('secret', id);
    const existing = state.secrets[idx]!;
    const usedBy = computeMockSecretUsedBy(id);
    if (usedBy.length > 0) {
      const refs = usedBy.map((u) => `${u.resource_kind}: ${u.resource_name}`).join(', ');
      throw conflict(`secret "${existing.name}" is referenced by ${refs} and cannot be deleted`);
    }
    state.secrets.splice(idx, 1);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'key.delete',
      resource_kind: 'secret',
      resource_id: id,
      metadata: {
        name: existing.name,
        purpose: existing.purpose,
        kek_id: existing.kek_id,
        version: existing.version,
      },
    });
    emitMockEvent(caller, {
      kind: 'key_deleted',
      resourceKind: 'secret',
      resourceId: id,
      summary: `${caller.username} deleted envelope key ${id}`,
      severity: 'warning',
    });
    return { secret_id: id, deleted: true };
  }),
  route('get', '/connections/{id}/discovery-jobs', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const id = params.id ?? '';
    const conn = state.connections.find((c) => c.id === id);
    if (!conn) throw notFound('connection', id);
    return state.discoveryJobs
      .filter((j) => j.connection_id === id)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }),
  route('post', '/connections/{id}/discovery-jobs/{job_id}/cancel', async ({ params, caller }) => {
    requirePermission(caller, 'connections:manage');
    const id = params.id ?? '';
    const jobId = params.job_id ?? '';
    const conn = state.connections.find((c) => c.id === id);
    if (!conn) throw notFound('connection', id);
    const job = state.discoveryJobs.find((j) => j.id === jobId && j.connection_id === id);
    if (!job) throw notFound('discovery_job', jobId);
    if (job.status !== 'pending' && job.status !== 'leased') {
      throw conflict('discovery job is already finished and cannot be cancelled');
    }
    const previousStatus = job.status;
    job.status = 'cancelled';
    job.lease_expires_at = null;
    job.finished_at = new Date().toISOString();
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'discovery.cancel',
      resource_kind: 'discovery_job',
      resource_id: job.id,
      metadata: {
        connection_id: id,
        previous_status: previousStatus,
        lease_owner: job.lease_owner,
      },
    });
    emitMockEvent(caller, {
      kind: 'discovery_job_updated',
      resourceKind: 'discovery_job',
      resourceId: job.id,
      parentId: id,
      summary: `${caller.username} cancelled a snapshot discovery scan for "${conn.name}"`,
      severity: 'warning',
    });
    return { ...job };
  }),
  route(
    'post',
    '/connections/{id}/discover',
    async ({ params, caller }) => {
      requirePermission(caller, 'connections:manage');
      const id = params.id ?? '';
      const conn = state.connections.find((c) => c.id === id);
      if (!conn) throw notFound('connection', id);
      const hasActive = state.discoveryJobs.some(
        (j) => j.connection_id === id && (j.status === 'pending' || j.status === 'leased'),
      );
      if (hasActive) {
        throw conflict('a discovery scan is already pending or in progress for this connection');
      }
      const now = new Date().toISOString();
      const job: DiscoveryJob = {
        id: nextMockId(MOCK_ID_KIND.discoveryJob),
        connection_id: id,
        status: 'pending',
        trigger_source: 'manual',
        requested_by: caller.id,
        lease_owner: null,
        lease_expires_at: null,
        snapshot_id: null,
        tables_discovered: 0,
        suggestions_registered: 0,
        error_detail: null,
        created_at: now,
        started_at: null,
        finished_at: null,
      };
      state.discoveryJobs.unshift(job);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'discovery.enqueue',
        resource_kind: 'discovery_job',
        resource_id: job.id,
        metadata: { connection_id: id },
      });
      emitMockEvent(caller, {
        kind: 'discovery_job_updated',
        resourceKind: 'discovery_job',
        resourceId: job.id,
        parentId: id,
        summary: `${caller.username} queued a snapshot discovery scan for "${conn.name}"`,
        severity: 'info',
      });

      // Simulate asynchronous worker lease -> complete progression without mutating inside GET.
      const enqueuedState = state;
      scheduleMockTask(() => {
        if (state !== enqueuedState || job.status !== 'pending') return;
        job.status = 'leased';
        job.lease_owner = 'worker-local-1';
        job.lease_expires_at = new Date(Date.now() + 60_000).toISOString();
        job.started_at = new Date().toISOString();
        emitMockEvent(caller, {
          kind: 'discovery_job_updated',
          resourceKind: 'discovery_job',
          resourceId: job.id,
          parentId: id,
          summary: `Worker "worker-local-1" started snapshot discovery for "${conn.name}"`,
          severity: 'info',
        });

        scheduleMockTask(() => {
          void (async () => {
            if (state !== enqueuedState || job.status !== 'leased') return;
            const finishedAt = new Date().toISOString();
            const existingSnap = state.snapshots.find((s) => s.connection_id === id);
            const snapId = nextMockId(MOCK_ID_KIND.snapshot);
            const snapKey = `snap-${finishedAt.slice(0, 10)}-scan-${snapId.slice(-4)}`;
            const newSnap = {
              id: snapId,
              connection_id: id,
              snapshot_key: snapKey,
              database_name: existingSnap?.database_name ?? conn.name,
              backup_lsn: existingSnap?.backup_lsn ?? '00000024:000001a8:0001',
              content_hash: `sha256:synthetic-${snapId.slice(-8)}`,
              discovered_at: finishedAt,
            };
            state.snapshots.push(newSnap);

            const templateCatalog = existingSnap ? state.catalogs.get(existingSnap.id) : undefined;
            const tables =
              templateCatalog && templateCatalog.tables.length > 0
                ? templateCatalog.tables
                : [
                    {
                      id: nextMockId(MOCK_ID_KIND.table),
                      schema_name: 'dbo',
                      table_name: 'discovered_records',
                      primary_key: ['record_id'],
                      estimated_rows: 1200,
                      estimated_bytes: 98_304,
                      description: 'Synthetic table discovered by unbak-worker.',
                      columns: [
                        {
                          id: nextMockId(MOCK_ID_KIND.column),
                          ordinal: 0,
                          name: 'record_id',
                          native_type: 'bigint',
                          logical_type: 'Int64',
                          nullable: false,
                          is_primary_key: true,
                          unsupported_reason: null,
                          classification_label: null,
                          description: null,
                        },
                        {
                          id: nextMockId(MOCK_ID_KIND.column),
                          ordinal: 1,
                          name: 'contact_email',
                          native_type: 'varchar(128)',
                          logical_type: 'Utf8',
                          nullable: true,
                          is_primary_key: false,
                          unsupported_reason: null,
                          classification_label: null,
                          description: null,
                        },
                      ],
                      foreign_keys: [],
                    },
                  ];
            state.catalogs.set(snapId, { snapshotId: snapId, tables });

            const existingSuggestions = existingSnap
              ? state.suggestions.filter((s) => s.snapshot_id === existingSnap.id)
              : [];
            const fallbackTable = tables[0];
            const fallbackCol = fallbackTable?.columns[1] ?? fallbackTable?.columns[0];
            const newSuggestions =
              existingSuggestions.length > 0
                ? existingSuggestions.map((s) => ({
                    ...s,
                    id: nextMockId(MOCK_ID_KIND.suggestion),
                    snapshot_id: snapId,
                    status: 'pending' as const,
                    approved_classification: null,
                    masked_samples: [...s.masked_samples],
                  }))
                : fallbackTable && fallbackCol
                  ? [
                      {
                        id: nextMockId(MOCK_ID_KIND.suggestion),
                        snapshot_id: snapId,
                        column_id: fallbackCol.id,
                        table_ref: `${fallbackTable.schema_name}.${fallbackTable.table_name}`,
                        column_name: fallbackCol.name,
                        suggested_label: 'pii' as const,
                        recommended_action: recommendedV1Action('pii'),
                        detector: 'pii.email',
                        score: 0.96,
                        match_rate: 0.98,
                        evidence_hash: `sha256:mock-${snapId.slice(-8)}`,
                        masked_samples: ['a***@example.invalid', 'b***@example.invalid'],
                        status: 'pending' as const,
                        approved_classification: null,
                      },
                    ]
                  : [];
            state.suggestions.push(...newSuggestions);

            job.status = 'completed';
            job.lease_expires_at = null;
            job.snapshot_id = snapId;
            job.tables_discovered = tables.length;
            job.suggestions_registered = newSuggestions.length;
            job.finished_at = finishedAt;

            await appendMockAuditEntry(state, {
              actor_id: caller.id,
              actor_role: primaryRoleOf(caller),
              action: 'discovery.complete',
              resource_kind: 'discovery_job',
              resource_id: job.id,
              metadata: {
                connection_id: id,
                snapshot_id: snapId,
                snapshot_key: snapKey,
                worker_id: 'worker-local-1',
                tables_discovered: tables.length,
                suggestions_registered: newSuggestions.length,
              },
            });
            emitMockEvent(caller, {
              kind: 'snapshot_discovered',
              resourceKind: 'snapshot',
              resourceId: snapId,
              parentId: id,
              summary: `worker-local-1 discovered snapshot "${snapKey}" for "${conn.name}"`,
              severity: 'success',
            });
          })();
        }, 250);
      }, 150);

      return job;
    },
    { status: 202 },
  ),
  route('get', '/snapshots/{id}/catalog', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const id = params.id ?? '';
    const snapshot = state.snapshots.find((s) => s.id === id);
    const catalog = state.catalogs.get(id);
    if (!snapshot || !catalog) throw notFound('snapshot', id);
    return { snapshot, tables: catalog.tables, json_schemas: catalog.json_schemas ?? [] };
  }),

  // --- classifications ------------------------------------------------------------------------
  route('get', '/snapshots/{id}/classifications', ({ params, request, caller }) => {
    requirePermission(caller, 'catalog:read');
    const id = params.id ?? '';
    if (!state.snapshots.some((s) => s.id === id)) throw notFound('snapshot', id);
    const includeSamples = caller.permissions.includes('samples:view_masked');

    const url = new URL(request.url);
    const statusParam = url.searchParams.get('status') ?? '';
    const tableRefParam = url.searchParams.get('table_ref') ?? '';
    const labelParam = url.searchParams.get('label') ?? '';
    const rawMinScore = url.searchParams.get('min_score');
    const minScore =
      rawMinScore !== null && rawMinScore !== '' && Number.isFinite(Number(rawMinScore))
        ? Number(rawMinScore)
        : 0;
    const searchTerm = (url.searchParams.get('search') ?? '').trim().toLowerCase();
    const rawLimit = url.searchParams.get('limit');
    const parsedLimit =
      rawLimit !== null && rawLimit !== '' && Number.isFinite(Number(rawLimit))
        ? Math.trunc(Number(rawLimit))
        : 100;
    const limit = Math.min(500, Math.max(1, parsedLimit));
    const rawOffset = url.searchParams.get('offset');
    const parsedOffset =
      rawOffset !== null && rawOffset !== '' && Number.isFinite(Number(rawOffset))
        ? Math.trunc(Number(rawOffset))
        : 0;
    const offset = Math.max(0, parsedOffset);

    const snapshotSuggestions = state.suggestions.filter((s) => s.snapshot_id === id);

    const snapshotTotal = snapshotSuggestions.length;
    const hasReviewed = snapshotSuggestions.some((s) => s.status !== 'pending');
    const tables = [...new Set(snapshotSuggestions.map((s) => s.table_ref))].sort();

    const filtered = snapshotSuggestions.filter((s) => {
      if (statusParam && s.status !== statusParam) return false;
      if (tableRefParam && s.table_ref !== tableRefParam) return false;
      if (labelParam) {
        const effectiveLabel = s.approved_classification?.label ?? s.suggested_label;
        if (effectiveLabel !== labelParam) return false;
      }
      if (minScore > 0 && Math.round(s.score * 100) < minScore) return false;
      if (searchTerm) {
        const qualified = `${s.table_ref}.${s.column_name}`.toLowerCase();
        if (!qualified.includes(searchTerm)) return false;
      }
      return true;
    });

    const items = filtered.slice(offset, offset + limit).map((s) => {
      const effectiveLabel = s.approved_classification?.label ?? s.suggested_label;
      return {
        ...s,
        recommended_action: recommendedV1Action(effectiveLabel),
        masked_samples: includeSamples ? s.masked_samples : [],
      };
    });

    return {
      items,
      total: filtered.length,
      snapshot_total: snapshotTotal,
      has_reviewed: hasReviewed,
      tables,
      limit,
      offset,
      has_more: offset + items.length < filtered.length,
    };
  }),
  route('post', '/classifications/{id}/review', async ({ request, params, caller }) => {
    requirePermission(caller, 'classifications:review');
    const body = await jsonBody<ReviewClassificationRequest>(request);
    const suggestion = state.suggestions.find((s) => s.id === params.id);
    if (!suggestion) throw notFound('classification suggestion', params.id ?? '');
    if (body.decision === 'override' && !body.label) {
      throw validation('override decision requires a label');
    }
    const label = body.decision === 'override' ? body.label! : suggestion.suggested_label;
    const record = {
      id: nextMockId(MOCK_ID_KIND.classification),
      column_id: suggestion.column_id,
      suggestion_id: suggestion.id,
      label,
      rationale: body.rationale ?? null,
      reviewed_by: caller.id,
      version: 1,
      created_at: new Date().toISOString(),
    };
    suggestion.status =
      body.decision === 'accept'
        ? 'accepted'
        : body.decision === 'reject'
          ? 'rejected'
          : 'overridden';
    if (body.decision !== 'reject') {
      suggestion.approved_classification = record;
      const column = state.catalogs
        .get(suggestion.snapshot_id)
        ?.tables.flatMap((t) => t.columns)
        .find((c) => c.id === suggestion.column_id);
      if (column) column.classification_label = label;
    }
    const reviewedSnapshot = state.snapshots.find((s) => s.id === suggestion.snapshot_id);
    emitMockEvent(caller, {
      kind: 'classification_reviewed',
      resourceKind: 'classification',
      resourceId: record.id,
      parentId: suggestion.column_id,
      routeContext: {
        connection_id: reviewedSnapshot?.connection_id ?? null,
        snapshot_id: suggestion.snapshot_id,
      },
      summary: `${caller.username} ${suggestion.status} ${suggestion.table_ref}.${suggestion.column_name} (${label})`,
      severity: 'info',
    });
    return record;
  }),
  route('post', '/samples/{id}/unmask', async ({ request, params, caller }) => {
    requirePermission(caller, 'samples:unmask');
    const body = await jsonBody<UnmaskSampleRequest>(request);
    if (!body.reason?.trim()) throw validation('unmasking samples requires a non-empty reason');
    const samples = state.unmaskedSamples.get(params.id ?? '');
    if (!samples) throw notFound('sample', params.id ?? '');
    const suggestion = state.suggestions.find((s) => s.id === params.id);
    const suggestionSnapshotId = suggestion?.snapshot_id ?? null;
    const suggestionConnectionId = suggestionSnapshotId
      ? (state.snapshots.find((s) => s.id === suggestionSnapshotId)?.connection_id ?? null)
      : null;
    // SECURITY: never broadcast unmasked sample values — metadata only.
    emitMockEvent(caller, {
      kind: 'sample_unmasked',
      resourceKind: 'sample',
      resourceId: params.id ?? '',
      ...(suggestionSnapshotId
        ? {
            routeContext: {
              connection_id: suggestionConnectionId,
              snapshot_id: suggestionSnapshotId,
            },
          }
        : {}),
      summary: `${caller.username} performed an audited sample unmask`,
      severity: 'warning',
    });
    return {
      sample_id: params.id ?? '',
      unmasked_samples: [...samples],
      audit_entry_id: nextAuditId(state),
      accessed_at: new Date().toISOString(),
    };
  }),

  // --- classification rule packs --------------------------------------------------------------
  route('get', '/classification-rules', ({ caller }) => {
    requirePermission(caller, 'catalog:read');
    return state.rulePacks;
  }),
  route(
    'post',
    '/classification-rules',
    async ({ request, caller }) => {
      requirePermission(caller, 'classifications:rules_manage');
      const body = await jsonBody<CreateClassificationRulePackRequest>(request);
      const name = body.name?.trim() ?? '';
      const version = body.version?.trim() || '1.0.0';
      const description = body.description?.trim() ?? '';
      validateMockRulePack(name, body.rules);
      if (state.rulePacks.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        throw conflict(`classification rule pack \`${name}\` already exists`);
      }
      const now = new Date().toISOString();
      const created: ClassificationRulePackRecord = {
        id: nextMockId(MOCK_ID_KIND.rulePack),
        name,
        version,
        description,
        built_in: false,
        enabled: body.enabled ?? true,
        rules: body.rules.map((r) => ({
          ...r,
          id: r.id.trim(),
          description: r.description.trim(),
          preferred_types: [...(r.preferred_types ?? [])],
          required_types: [...(r.required_types ?? [])],
        })),
        created_by: caller.id,
        created_at: now,
        updated_at: now,
      };
      state.rulePacks.push(created);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: caller.roles[0] ?? 'data_steward',
        action: 'classification_rule_pack.create',
        resource_kind: 'classification_rule_pack',
        resource_id: created.id,
        metadata: { name: created.name, version: created.version, enabled: created.enabled },
      });
      emitMockEvent(caller, {
        kind: 'classification_rule_pack_created',
        resourceKind: 'classification_rule_pack',
        resourceId: created.id,
        summary: `${caller.username} created rule pack ${created.name}`,
        severity: 'info',
      });
      return created;
    },
    { status: 201 },
  ),
  route('patch', '/classification-rules/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'classifications:rules_manage');
    const pack = state.rulePacks.find((p) => p.id === params.id);
    if (!pack) throw notFound('classification_rule_pack', params.id ?? '');
    if (pack.built_in) {
      throw forbidden(`built-in rule pack \`${pack.name}\` is read-only`);
    }
    const body = await jsonBody<UpdateClassificationRulePackRequest>(request);
    const nextName = body.name !== undefined && body.name !== null ? body.name.trim() : pack.name;
    const nextVersion =
      body.version !== undefined && body.version !== null ? body.version.trim() : pack.version;
    const nextDescription =
      body.description !== undefined && body.description !== null
        ? body.description.trim()
        : pack.description;
    const nextEnabled =
      body.enabled !== undefined && body.enabled !== null ? body.enabled : pack.enabled;
    const nextRules = body.rules !== undefined && body.rules !== null ? body.rules : pack.rules;
    validateMockRulePack(nextName, nextRules);
    if (
      state.rulePacks.some(
        (p) => p.id !== pack.id && p.name.toLowerCase() === nextName.toLowerCase(),
      )
    ) {
      throw conflict(`classification rule pack \`${nextName}\` already exists`);
    }
    pack.name = nextName;
    pack.version = nextVersion || '1.0.0';
    pack.description = nextDescription;
    pack.enabled = nextEnabled;
    pack.rules = nextRules.map((r) => ({
      ...r,
      id: r.id.trim(),
      description: r.description.trim(),
      preferred_types: [...(r.preferred_types ?? [])],
      required_types: [...(r.required_types ?? [])],
    }));
    pack.updated_at = new Date().toISOString();
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: caller.roles[0] ?? 'data_steward',
      action: 'classification_rule_pack.update',
      resource_kind: 'classification_rule_pack',
      resource_id: pack.id,
      metadata: { name: pack.name, version: pack.version, enabled: pack.enabled },
    });
    emitMockEvent(caller, {
      kind: 'classification_rule_pack_updated',
      resourceKind: 'classification_rule_pack',
      resourceId: pack.id,
      summary: `${caller.username} updated rule pack ${pack.name}`,
      severity: 'info',
    });
    return { ...pack };
  }),
  route('delete', '/classification-rules/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'classifications:rules_manage');
    const idx = state.rulePacks.findIndex((p) => p.id === params.id);
    if (idx === -1) throw notFound('classification_rule_pack', params.id ?? '');
    const pack = state.rulePacks[idx]!;
    if (pack.built_in) {
      throw forbidden(`built-in rule pack \`${pack.name}\` cannot be deleted`);
    }
    state.rulePacks.splice(idx, 1);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: caller.roles[0] ?? 'data_steward',
      action: 'classification_rule_pack.delete',
      resource_kind: 'classification_rule_pack',
      resource_id: pack.id,
      metadata: { name: pack.name },
    });
    emitMockEvent(caller, {
      kind: 'classification_rule_pack_deleted',
      resourceKind: 'classification_rule_pack',
      resourceId: pack.id,
      summary: `${caller.username} deleted rule pack ${pack.name}`,
      severity: 'warning',
    });
    return { id: pack.id, deleted: true };
  }),

  // --- policies -------------------------------------------------------------------------------
  route('get', '/approvals/queue', ({ url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const rawShowAll = url.searchParams.getAll('show_all');
    if (rawShowAll.length > 1) {
      throw validation('invalid query parameter format');
    }
    let showAll = false;
    if (rawShowAll.length === 1) {
      if (rawShowAll[0] === 'true') showAll = true;
      else if (rawShowAll[0] === 'false') showAll = false;
      else throw validation('invalid query parameter format');
    }

    const includeIds = new Set<string>();
    for (const id of url.searchParams.getAll('include_policy_id')) {
      if (!UUID_RE.test(id)) {
        throw validation('invalid query parameter format');
      }
      includeIds.add(id);
    }

    const rawVersionIds = url.searchParams.getAll('version_id');
    if (rawVersionIds.length > 1) {
      throw validation('invalid query parameter format');
    }
    let versionId: string | null = null;
    if (rawVersionIds.length === 1) {
      const candidate = rawVersionIds[0] ?? '';
      if (!UUID_RE.test(candidate)) {
        throw validation('invalid query parameter format');
      }
      versionId = candidate;
    }

    const rawIncludeDefs = url.searchParams.getAll('include_definitions');
    if (rawIncludeDefs.length > 1) {
      throw validation('invalid query parameter format');
    }
    let includeDefinitions = true;
    if (rawIncludeDefs.length === 1) {
      if (rawIncludeDefs[0] === 'true') includeDefinitions = true;
      else if (rawIncludeDefs[0] === 'false') includeDefinitions = false;
      else throw validation('invalid query parameter format');
    }

    const rawLimit = url.searchParams.getAll('limit');
    if (rawLimit.length > 1) {
      throw validation('invalid query parameter format');
    }
    let limit: number | null = null;
    if (rawLimit.length === 1) {
      const parsed = Number(rawLimit[0]);
      if (!Number.isInteger(parsed) || parsed < 1 || !/^\d+$/.test(rawLimit[0] ?? '')) {
        throw validation('invalid query parameter format');
      }
      limit = parsed;
    }

    const rawOffset = url.searchParams.getAll('offset');
    if (rawOffset.length > 1) {
      throw validation('invalid query parameter format');
    }
    let offset = 0;
    if (rawOffset.length === 1) {
      const parsed = Number(rawOffset[0]);
      if (!Number.isInteger(parsed) || parsed < 0 || !/^\d+$/.test(rawOffset[0] ?? '')) {
        throw validation('invalid query parameter format');
      }
      offset = parsed;
    }

    const buildMockExport = (policy: (typeof state.policies)[number], version: number) => {
      const pv = state.policyVersions.find(
        (x) => x.policy_id === policy.id && x.version === version,
      );
      if (!pv) return null;
      const enriched = enrichMockPolicyVersion(pv);
      const approvals = state.approvals
        .filter((a) => a.policy_version_id === pv.id)
        .map(enrichMockApprovalRecord);
      if (includeDefinitions) {
        return {
          export_version: '1',
          policy,
          version: enriched,
          approvals,
        };
      }
      return {
        export_version: '1',
        version: {
          id: enriched.id,
          policy_id: enriched.policy_id,
          version: enriched.version,
          state: enriched.state,
          author_id: enriched.author_id,
          author_display_name: enriched.author_display_name,
          author_username: enriched.author_username,
          definition_hash: enriched.definition_hash,
          created_at: enriched.created_at,
          submitted_at: enriched.submitted_at,
          finalized_at: enriched.finalized_at,
        },
        approvals,
        table_count: pv.definition.tables.length,
      };
    };

    const matchedVersion = versionId
      ? (state.policyVersions.find((pv) => pv.id === versionId) ?? null)
      : null;

    const entries: {
      policy: (typeof state.policies)[number];
      current: NonNullable<ReturnType<typeof buildMockExport>>;
      previous: ReturnType<typeof buildMockExport>;
    }[] = [];

    const orderedPolicies = [...state.policies].sort((a, b) => a.id.localeCompare(b.id));
    for (const rawPolicy of orderedPolicies) {
      if (rawPolicy.latest_version === 0) continue;
      const matchedVerForPolicy =
        matchedVersion && matchedVersion.policy_id === rawPolicy.id ? matchedVersion.version : null;
      const explicitlyRequested = includeIds.has(rawPolicy.id) || matchedVerForPolicy !== null;
      if (rawPolicy.archived_at && !explicitlyRequested) continue;
      const approvedVersions = state.policyVersions
        .filter((v) => v.policy_id === rawPolicy.id && v.state === 'approved')
        .map((v) => v.version);
      const latestApproved = approvedVersions.length > 0 ? Math.max(...approvedVersions) : null;
      const policy = {
        ...rawPolicy,
        latest_approved_version: latestApproved,
      };
      const includeLatest =
        showAll ||
        policy.latest_version_state === 'in_review' ||
        includeIds.has(policy.id) ||
        matchedVerForPolicy === policy.latest_version;

      const resolveBaselineVer = (targetVer: number): number | null => {
        if (latestApproved != null && latestApproved > 0 && latestApproved < targetVer) {
          return latestApproved;
        }
        return targetVer > 1 ? targetVer - 1 : null;
      };

      if (includeLatest) {
        const current = buildMockExport(policy, policy.latest_version);
        if (current) {
          const baseVer = resolveBaselineVer(policy.latest_version);
          const previous = baseVer !== null ? buildMockExport(policy, baseVer) : null;
          entries.push({ policy, current, previous });
        }
      }

      if (matchedVerForPolicy !== null && matchedVerForPolicy !== policy.latest_version) {
        const current = buildMockExport(policy, matchedVerForPolicy);
        if (current) {
          const baseVer = resolveBaselineVer(matchedVerForPolicy);
          const previous = baseVer !== null ? buildMockExport(policy, baseVer) : null;
          entries.push({ policy, current, previous });
        }
      }
    }

    const start = Math.min(offset, entries.length);
    const end = limit !== null ? Math.min(start + limit, entries.length) : entries.length;
    return entries.slice(start, end);
  }),
  route('get', '/policies', ({ url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const includeArchived = url.searchParams.get('include_archived') === 'true';
    const matching = includeArchived
      ? state.policies
      : state.policies.filter((p) => !p.archived_at);
    return matching.map((policy) => decorateMockPolicy(policy));
  }),
  route(
    'post',
    '/policies',
    async ({ request, caller }) => {
      requirePermission(caller, 'policies:author');
      const body = await jsonBody<CreatePolicyRequest>(request);
      if (!body.name?.trim()) throw validation('policy name must be non-empty');
      if (state.policies.some((p) => !p.archived_at && p.name === body.name)) {
        throw conflict(`policy named \`${body.name}\` already exists`);
      }
      if (!state.connections.some((c) => c.id === body.connection_id)) {
        throw notFound('connection', body.connection_id);
      }
      if (!state.sinks.some((s) => s.id === body.sink_id)) throw notFound('sink', body.sink_id);
      const created = {
        id: nextMockId(MOCK_ID_KIND.policy),
        name: body.name,
        description: body.description ?? '',
        environment: body.environment,
        target_mode: body.target_mode,
        connection_id: body.connection_id,
        sink_id: body.sink_id,
        latest_version: 0,
        latest_version_state: null,
        latest_approved_version: null,
        created_by: caller.id,
        created_at: new Date().toISOString(),
        archived_at: null,
        archived_by: null,
      };
      state.policies.push(created);
      emitMockEvent(caller, {
        kind: 'policy_created',
        resourceKind: 'policy',
        resourceId: created.id,
        summary: `${caller.username} created policy "${created.name}"`,
        severity: 'success',
      });
      return created;
    },
    { status: 201 },
  ),
  route('patch', '/policies/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'policies:author');
    const body = await jsonBody<UpdatePolicyRequest>(request);
    const policy = findPolicy(params.id ?? '');
    if (policy.archived_at) {
      throw conflict(`archived policy \`${policy.name}\` cannot be modified`);
    }
    if (body.name !== undefined && body.name !== null) {
      if (!body.name.trim()) throw validation('policy name must be non-empty');
      if (
        state.policies.some((p) => p.id !== policy.id && !p.archived_at && p.name === body.name)
      ) {
        throw conflict(`policy named \`${body.name}\` already exists`);
      }
    }
    const nextConn = body.connection_id ?? policy.connection_id;
    const nextSink = body.sink_id ?? policy.sink_id;
    const nextEnv = body.environment ?? policy.environment;
    const nextMode = body.target_mode ?? policy.target_mode;
    const bindingsChanged =
      nextConn !== policy.connection_id ||
      nextSink !== policy.sink_id ||
      nextEnv !== policy.environment ||
      nextMode !== policy.target_mode;
    if (bindingsChanged) {
      if (policy.latest_version !== 0) {
        throw conflict(
          `policy \`${policy.name}\` cannot change connection, sink, environment, or target_mode after versions exist`,
        );
      }
      const blockingPipeline = state.pipelines.find((pl) => pl.policy_id === policy.id);
      if (blockingPipeline) {
        throw conflict(
          `policy \`${policy.name}\` cannot change bindings while referenced by pipeline \`${blockingPipeline.name}\``,
        );
      }
      if (!state.connections.some((c) => c.id === nextConn)) throw notFound('connection', nextConn);
      if (!state.sinks.some((s) => s.id === nextSink)) throw notFound('sink', nextSink);
    }
    if (body.name !== undefined && body.name !== null) policy.name = body.name;
    if (body.description !== undefined && body.description !== null) {
      policy.description = body.description;
    }
    policy.connection_id = nextConn;
    policy.sink_id = nextSink;
    policy.environment = nextEnv;
    policy.target_mode = nextMode;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'policy.update',
      resource_kind: 'policy',
      resource_id: policy.id,
      metadata: { name: policy.name, environment: policy.environment },
    });
    emitMockEvent(caller, {
      kind: 'policy_updated',
      resourceKind: 'policy',
      resourceId: policy.id,
      summary: `${caller.username} updated policy "${policy.name}"`,
      severity: 'info',
    });
    return { ...policy };
  }),
  route(
    'post',
    '/policies/{id}/clone',
    async ({ request, params, caller }) => {
      requirePermission(caller, 'policies:author');
      const body = await jsonBody<ClonePolicyRequest>(request);
      if (!body.name?.trim()) throw validation('policy name must be non-empty');
      const source = findPolicy(params.id ?? '');
      if (state.policies.some((p) => !p.archived_at && p.name === body.name)) {
        throw conflict(`policy named \`${body.name}\` already exists`);
      }
      const targetSinkId = body.sink_id ?? source.sink_id;
      if (!state.sinks.some((s) => s.id === targetSinkId)) throw notFound('sink', targetSinkId);
      const targetEnv = body.environment ?? source.environment;
      const targetMode = body.target_mode ?? source.target_mode;
      const targetDesc = body.description ?? source.description;
      const copyRules = body.copy_rules ?? true;
      const isLinkedChild = body.inheritance_mode === 'linked_child';

      if (isLinkedChild) {
        if (source.archived_at) {
          throw conflict(`cannot create linked child from archived policy \`${source.name}\``);
        }
        if (source.parent_policy_id) {
          throw validation('nested child policies (depth > 1) are not supported');
        }
      }

      let copiedDef = null;
      let copiedFromVersion: number | null = null;
      if (isLinkedChild) {
        const approvedVersions = state.policyVersions
          .filter((v) => v.policy_id === source.id && v.state === 'approved')
          .map((v) => v.version);
        const latestApproved = approvedVersions.length > 0 ? Math.max(...approvedVersions) : null;
        const verNum = body.source_version ?? latestApproved;
        if (verNum === null) {
          throw conflict(
            `parent policy \`${source.name}\` must have an approved version before creating a linked child`,
          );
        }
        const pv = findVersion(source.id, verNum);
        const problem = validatePolicyDefinition(targetEnv, pv.definition);
        if (problem) throw validation(problem);
        copiedDef = structuredClone(pv.definition);
        copiedFromVersion = verNum;
      } else if (copyRules) {
        const verNum =
          body.source_version ?? (source.latest_version > 0 ? source.latest_version : null);
        if (verNum !== null) {
          const pv = findVersion(source.id, verNum);
          const problem = validatePolicyDefinition(targetEnv, pv.definition);
          if (problem) throw validation(problem);
          copiedDef = structuredClone(pv.definition);
          copiedFromVersion = verNum;
        }
      }

      const now = new Date().toISOString();
      const newPolicyId = nextMockId(MOCK_ID_KIND.policy);
      if (copiedDef) {
        state.policyVersions.push({
          id: nextMockId(MOCK_ID_KIND.policyVersion),
          policy_id: newPolicyId,
          version: 1,
          definition: copiedDef,
          definition_hash: definitionHash(copiedDef),
          state: 'draft',
          author_id: caller.id,
          created_at: now,
          submitted_at: null,
          finalized_at: null,
        });
      }
      const cloned: Policy = {
        id: newPolicyId,
        name: body.name,
        description: targetDesc,
        environment: targetEnv,
        target_mode: targetMode,
        connection_id: source.connection_id,
        sink_id: targetSinkId,
        latest_version: copiedDef ? 1 : 0,
        latest_version_state: copiedDef ? ('draft' as const) : null,
        parent_policy_id: isLinkedChild ? source.id : null,
        inherited_parent_version: isLinkedChild ? copiedFromVersion : null,
        created_by: caller.id,
        created_at: now,
        archived_at: null,
        archived_by: null,
      };
      state.policies.push(cloned);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'policy.clone',
        resource_kind: 'policy',
        resource_id: cloned.id,
        metadata: {
          name: cloned.name,
          source_policy_id: source.id,
          source_version: copiedFromVersion,
          copy_rules: copyRules,
          inheritance_mode: isLinkedChild ? 'linked_child' : 'detached',
        },
      });
      emitMockEvent(caller, {
        kind: 'policy_created',
        resourceKind: 'policy',
        resourceId: cloned.id,
        parentId: source.id,
        summary: `${caller.username} cloned policy "${cloned.name}"`,
        severity: 'success',
      });
      return decorateMockPolicy(cloned);
    },
    { status: 201 },
  ),
  route('get', '/policies/{id}/inheritance', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const policy = findPolicy(params.id ?? '');
    return computeMockPolicyInheritance(policy);
  }),
  route(
    'post',
    '/policies/{id}/sync-parent',
    async ({ request, params, caller }) => {
      requirePermission(caller, 'policies:author');
      const policy = findPolicy(params.id ?? '');
      if (policy.archived_at) throw conflict('cannot sync an archived policy');
      if (!policy.parent_policy_id) throw validation('policy is not linked to a parent policy');
      const parent = findPolicy(policy.parent_policy_id);
      const body = await jsonBody<SyncPolicyWithParentRequest>(request).catch(
        (): SyncPolicyWithParentRequest => ({}),
      );
      const latestParentApproved = latestApprovedVersionOf(parent.id);
      const targetParentVersion = body.parent_version ?? latestParentApproved;
      if (targetParentVersion === null) {
        throw conflict(`parent policy \`${parent.name}\` has no approved version`);
      }
      const fromParentVersion = policy.inherited_parent_version ?? targetParentVersion;
      const baseParentDef =
        policy.inherited_parent_version !== null && policy.inherited_parent_version !== undefined
          ? findVersion(parent.id, policy.inherited_parent_version).definition
          : { tables: [] };
      const targetParentDef = findVersion(parent.id, targetParentVersion).definition;
      const childDef =
        policy.latest_version > 0
          ? findVersion(policy.id, policy.latest_version).definition
          : { tables: [] };

      const mergedTables = structuredClone(targetParentDef.tables);
      const conflicts: PolicyInheritanceConflict[] = [];
      let addedParentRules = 0;
      let updatedParentRules = 0;
      let keptOverrides = 0;

      const colKey = (s: string, t: string, c: string) => `${s}.${t}.${c}`;
      const baseCols = new Map<string, PolicyColumnRule>();
      for (const t of baseParentDef.tables) {
        for (const c of t.columns) baseCols.set(colKey(t.schema_name, t.table_name, c.column), c);
      }
      const childCols = new Map<string, PolicyColumnRule>();
      for (const t of childDef.tables) {
        for (const c of t.columns) childCols.set(colKey(t.schema_name, t.table_name, c.column), c);
      }

      for (const t of mergedTables) {
        for (let i = 0; i < t.columns.length; i += 1) {
          const targetCol = t.columns[i];
          if (!targetCol) continue;
          const k = colKey(t.schema_name, t.table_name, targetCol.column);
          const baseCol = baseCols.get(k);
          const childCol = childCols.get(k);
          const childOverrode =
            childCol !== undefined && (!baseCol || !mockColumnRulesEqual(childCol, baseCol));
          if (!baseCol) {
            addedParentRules += 1;
          } else if (!mockColumnRulesEqual(baseCol, targetCol)) {
            updatedParentRules += 1;
          }
          if (childOverrode && childCol) {
            if (targetCol.locked_for_children) {
              conflicts.push({
                kind: 'locked_by_parent',
                schema_name: t.schema_name,
                table_name: t.table_name,
                column: targetCol.column,
                message: `Parent locked ${t.schema_name}.${t.table_name}.${targetCol.column}; local override was replaced with the mandatory parent rule.`,
              });
            } else {
              t.columns[i] = { ...structuredClone(childCol), locked_for_children: false };
              keptOverrides += 1;
            }
          }
        }
      }

      const mergedDef: PolicyDefinition = {
        ...structuredClone(childDef),
        tables: mergedTables,
      };
      const nextVersionNum = policy.latest_version + 1;
      const now = new Date().toISOString();
      const newVersion = {
        id: nextMockId(MOCK_ID_KIND.policyVersion),
        policy_id: policy.id,
        version: nextVersionNum,
        definition: mergedDef,
        definition_hash: definitionHash(mergedDef),
        state: 'draft' as const,
        author_id: caller.id,
        created_at: now,
        submitted_at: null,
        finalized_at: null,
      };
      state.policyVersions.push(newVersion);
      policy.latest_version = nextVersionNum;
      policy.latest_version_state = 'draft';
      policy.inherited_parent_version = targetParentVersion;

      const response: SyncPolicyWithParentResponse = {
        policy: decorateMockPolicy(policy),
        version: newVersion,
        from_parent_version: fromParentVersion,
        to_parent_version: targetParentVersion,
        added_parent_rules: addedParentRules,
        updated_parent_rules: updatedParentRules,
        kept_overrides: keptOverrides,
        conflicts,
      };
      return response;
    },
    { status: 201 },
  ),
  route('post', '/policies/{id}/detach', ({ params, caller }) => {
    requirePermission(caller, 'policies:author');
    const policy = findPolicy(params.id ?? '');
    if (policy.archived_at) throw conflict('cannot detach an archived policy');
    if (!policy.parent_policy_id) throw validation('policy is not linked to a parent policy');
    policy.parent_policy_id = null;
    policy.inherited_parent_version = null;
    return decorateMockPolicy(policy);
  }),
  route('post', '/policies/{id}/archive', async ({ params, caller }) => {
    requirePermission(caller, 'policies:author');
    const policy = findPolicy(params.id ?? '');
    if (policy.archived_at) {
      throw conflict(`policy \`${policy.name}\` is already archived`);
    }
    const blockingPipeline = state.pipelines.find((pl) => pl.policy_id === policy.id);
    if (blockingPipeline) {
      throw conflict(
        `policy \`${policy.name}\` cannot be archived while referenced by pipeline \`${blockingPipeline.name}\``,
      );
    }
    const policyVersionIds = new Set(
      state.policyVersions.filter((pv) => pv.policy_id === policy.id).map((pv) => pv.id),
    );
    const activeRun = state.runs.find(
      (r) =>
        policyVersionIds.has(r.policy_version_id) &&
        (r.status === 'planned' ||
          r.status === 'running' ||
          r.status === 'committing' ||
          r.status === 'post_job'),
    );
    if (activeRun) {
      throw conflict(
        `policy \`${policy.name}\` cannot be archived while run \`${activeRun.id}\` is ${activeRun.status}`,
      );
    }
    policy.archived_at = new Date().toISOString();
    policy.archived_by = caller.id;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'policy.archive',
      resource_kind: 'policy',
      resource_id: policy.id,
      metadata: { name: policy.name },
    });
    emitMockEvent(caller, {
      kind: 'policy_archived',
      resourceKind: 'policy',
      resourceId: policy.id,
      summary: `${caller.username} archived policy "${policy.name}"`,
      severity: 'warning',
    });
    return { ...policy };
  }),
  route('post', '/policies/{id}/restore', async ({ params, caller }) => {
    requirePermission(caller, 'policies:author');
    const policy = findPolicy(params.id ?? '');
    if (!policy.archived_at) {
      throw conflict(`policy \`${policy.name}\` is not archived`);
    }
    if (
      state.policies.some((p) => p.id !== policy.id && !p.archived_at && p.name === policy.name)
    ) {
      throw conflict(
        `cannot restore policy \`${policy.name}\` because an active policy with the same name already exists`,
      );
    }
    policy.archived_at = null;
    policy.archived_by = null;
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'policy.restore',
      resource_kind: 'policy',
      resource_id: policy.id,
      metadata: { name: policy.name },
    });
    emitMockEvent(caller, {
      kind: 'policy_restored',
      resourceKind: 'policy',
      resourceId: policy.id,
      summary: `${caller.username} restored policy "${policy.name}"`,
      severity: 'success',
    });
    return { ...policy };
  }),
  route('get', '/policies/{id}/versions', ({ params, url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const policy = findPolicy(params.id ?? '');
    const rawState = url.searchParams.get('state');
    const validStates: readonly PolicyVersionState[] = [
      'draft',
      'in_review',
      'approved',
      'retired',
      'rejected',
    ];
    if (rawState !== null && !validStates.includes(rawState as PolicyVersionState)) {
      throw validation(`invalid policy version state \`${rawState}\``);
    }
    const rawIncludeDef = url.searchParams.get('include_definition');
    if (rawIncludeDef !== null && rawIncludeDef !== 'true' && rawIncludeDef !== 'false') {
      throw validation(`invalid include_definition \`${rawIncludeDef}\``);
    }
    const includeDefinition = rawIncludeDef !== 'false';
    const filterState = rawState as PolicyVersionState | null;
    return state.policyVersions
      .filter((pv) => pv.policy_id === policy.id && (!filterState || pv.state === filterState))
      .sort((a, b) => b.version - a.version)
      .map((pv) => {
        const enriched = enrichMockPolicyVersion(pv);
        if (includeDefinition) return enriched;
        const { definition: _omitted, ...summary } = enriched;
        void _omitted;
        return summary;
      });
  }),
  route(
    'post',
    '/policies/{id}/versions',
    async ({ request, params, caller }) => {
      requirePermission(caller, 'policies:author');
      const body = await jsonBody<CreatePolicyVersionRequest>(request);
      const policy = findPolicy(params.id ?? '');
      const problem = validatePolicyDefinition(policy.environment, body.definition);
      if (problem) throw validation(problem);
      policy.latest_version += 1;
      policy.latest_version_state = 'draft';
      const created = {
        id: nextMockId(MOCK_ID_KIND.policyVersion),
        policy_id: policy.id,
        version: policy.latest_version,
        definition: body.definition,
        definition_hash: definitionHash(body.definition),
        state: 'draft' as const,
        author_id: caller.id,
        created_at: new Date().toISOString(),
        submitted_at: null,
        finalized_at: null,
      };
      state.policyVersions.push(created);
      emitMockEvent(caller, {
        kind: 'policy_version_created',
        resourceKind: 'policy_version',
        resourceId: created.id,
        parentId: policy.id,
        summary: `${caller.username} saved draft ${policy.name} v${created.version}`,
        severity: 'info',
      });
      return enrichMockPolicyVersion(created);
    },
    { status: 201 },
  ),
  route('post', '/policies/{id}/versions/{v}/submit', ({ params, caller }) => {
    requirePermission(caller, 'policies:author');
    const policy = findPolicy(params.id ?? '');
    const v = parseVersion(params.v);
    const pv = findVersion(params.id ?? '', v);
    if (pv.state !== 'draft') {
      throw conflict(`policy version v${v} cannot be submitted from state ${pv.state}`);
    }
    pv.state = 'in_review';
    pv.submitted_at = new Date().toISOString();
    if (policy.latest_version === pv.version) {
      policy.latest_version_state = 'in_review';
    }
    emitMockEvent(caller, {
      kind: 'policy_version_submitted',
      resourceKind: 'policy_version',
      resourceId: pv.id,
      parentId: policy.id,
      summary: `${caller.username} submitted ${policy.name} v${pv.version} for four-eyes approval`,
      severity: 'info',
    });
    return enrichMockPolicyVersion(pv);
  }),
  route('post', '/policies/{id}/versions/{v}/approve', async (ctx) =>
    decide(ctx, 'approved', await jsonBody<ApprovalDecisionRequest>(ctx.request)),
  ),
  route('post', '/policies/{id}/versions/{v}/reject', async (ctx) =>
    decide(ctx, 'rejected', await jsonBody<ApprovalDecisionRequest>(ctx.request)),
  ),
  route('get', '/policies/{id}/export', ({ params, url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const policy = findPolicy(params.id ?? '');
    const raw = url.searchParams.get('version');
    const v =
      raw !== null
        ? parseVersion(raw)
        : Math.max(
            0,
            ...state.policyVersions
              .filter((x) => x.policy_id === policy.id && x.state === 'approved')
              .map((x) => x.version),
          ) || policy.latest_version;
    const pv = findVersion(policy.id, v);
    return {
      export_version: '1',
      policy,
      version: enrichMockPolicyVersion(pv),
      approvals: state.approvals
        .filter((a) => a.policy_version_id === pv.id)
        .map(enrichMockApprovalRecord),
    };
  }),
  route('post', '/policies/{id}/preview', async ({ params, request, caller }) => {
    requirePermission(caller, 'samples:view_masked');
    requireAnyPermission(caller, ['policies:author', 'policies:approve']);
    const body = await jsonBody<PolicyPreviewRequest>(request);
    if (body.reason && body.reason.length > 1024) {
      throw validation('reason exceeds maximum length of 1024 bytes');
    }
    if (body.row_filter && body.row_filter.length > 1024) {
      throw invalidRowFilter('row_filter exceeds maximum length of 1024 bytes');
    }
    if (body.use_unmasked) {
      requirePermission(caller, 'samples:unmask');
      if (!body.reason?.trim()) {
        throw validation('unmasked preview requires a non-empty business reason');
      }
    }

    const parsedRowFilter =
      body.row_filter && body.row_filter.trim().length > 0
        ? compileMockRowPredicate(body.row_filter.trim())
        : null;
    if (parsedRowFilter && 'error' in parsedRowFilter) {
      throw invalidRowFilter(`invalid row_filter predicate: ${parsedRowFilter.error}`);
    }

    const policy = findPolicy(params.id ?? '');
    const tableRule = body.table_rule;
    if (!tableRule?.schema_name?.trim() || !tableRule?.table_name?.trim()) {
      throw validation('table_rule schema_name and table_name must be non-empty');
    }
    if (!tableRule.columns || tableRule.columns.length === 0) {
      throw validation('table_rule must include at least one column to preview');
    }
    if (tableRule.columns.length > 64) {
      throw validation('table_rule.columns exceeds maximum of 64 columns per preview request');
    }
    const seenColumns = new Set<string>();
    for (const col of tableRule.columns) {
      if (!col.column?.trim()) {
        throw validation('table_rule.columns entries must have non-empty column names');
      }
      if (seenColumns.has(col.column)) {
        throw validation(`duplicate column \`${col.column}\` in table_rule.columns`);
      }
      seenColumns.add(col.column);
      const paramProblem = validateTransformParams(
        col.action,
        null,
        col.classification,
        col.transform_params,
        `column \`${col.column}\``,
      );
      if (paramProblem) {
        throw validation(paramProblem);
      }
    }

    const targetColumns: PolicyColumnRule[] = body.column
      ? tableRule.columns.filter((c) => c.column === body.column)
      : tableRule.columns;
    if (targetColumns.length === 0) {
      throw validation(`column \`${body.column ?? ''}\` is not in table_rule.columns`);
    }

    const rowRules = tableRule.rows ?? [];
    for (let rIdx = 0; rIdx < rowRules.length; rIdx += 1) {
      const rr = rowRules[rIdx];
      if (!rr) continue;
      for (const [colName, rawOv] of Object.entries(rr.column_overrides ?? {})) {
        const ov = normalizeRowOverride(rawOv);
        if (ov.action === 'drop') {
          throw validation(`row rule #${rIdx + 1} override on \`${colName}\` cannot use \`drop\``);
        }
        const colMeta = tableRule.columns.find((c) => c.column === colName);
        const paramProblem = validateTransformParams(
          ov.action,
          null,
          colMeta?.classification,
          ov.transform_params,
          `row rule #${rIdx + 1} override on \`${colName}\``,
        );
        if (paramProblem) {
          throw validation(paramProblem);
        }
      }
    }

    const selectedRowRuleIndex = body.row_rule_index ?? null;
    if (
      selectedRowRuleIndex !== null &&
      (!Number.isInteger(selectedRowRuleIndex) ||
        selectedRowRuleIndex < 0 ||
        selectedRowRuleIndex >= rowRules.length)
    ) {
      throw validation(
        `row_rule_index ${String(selectedRowRuleIndex)} is out of range for table_rule.rows (length ${rowRules.length})`,
      );
    }
    const selectedRowRule =
      selectedRowRuleIndex !== null ? (rowRules[selectedRowRuleIndex] ?? null) : null;

    let snapshotId: string | null = body.snapshot_id ?? null;
    if (snapshotId) {
      const snap = state.snapshots.find((s) => s.id === snapshotId);
      if (!snap) {
        throw notFound('snapshot', snapshotId);
      }
      if (snap.connection_id !== policy.connection_id) {
        throw validation(
          `snapshot \`${snapshotId}\` does not belong to policy connection \`${policy.connection_id}\``,
        );
      }
    } else {
      const snaps = state.snapshots
        .filter((s) => s.connection_id === policy.connection_id)
        .sort((a, b) => b.discovered_at.localeCompare(a.discovered_at));
      snapshotId = snaps[0]?.id ?? null;
    }

    const tableRef = `${tableRule.schema_name}.${tableRule.table_name}`;
    const catalog = snapshotId ? state.catalogs.get(snapshotId) : undefined;
    const catalogTable = catalog?.tables.find(
      (t) => `${t.schema_name}.${t.table_name}` === tableRef,
    );

    const accessedColumns: string[] = [];
    let totalUnmasked = 0;

    const results: ColumnPreviewResult[] = targetColumns.map((baseColRule) => {
      const rawOverride = selectedRowRule?.column_overrides?.[baseColRule.column];
      const overrideSpec = rawOverride ? normalizeRowOverride(rawOverride) : null;
      const colRule: PolicyColumnRule = overrideSpec
        ? {
            ...baseColRule,
            action: overrideSpec.action,
            key_name: overrideSpec.key_name ?? baseColRule.key_name ?? null,
            transform_params: overrideSpec.transform_params ?? null,
          }
        : baseColRule;

      const catCol = catalogTable?.columns.find((c) => c.name === colRule.column);
      const logicalType = catCol?.logical_type ?? 'utf8';
      const catalogLabel = (catCol?.classification_label ?? null) as ClassificationLabel | null;
      // In lower-env, reviewed catalog classifications are authoritative (matching server).
      const effectiveLabel: ClassificationLabel | null =
        policy.environment === 'lower-env'
          ? (catalogLabel ?? colRule.classification ?? null)
          : (colRule.classification ?? catalogLabel);

      const warnings = mockPreviewWarnings(
        policy.environment,
        tableRef,
        tableRule.entity_type ?? null,
        tableRule.entity_key_column ?? null,
        colRule,
        effectiveLabel,
        catalogLabel,
        catCol?.unsupported_reason ?? null,
      );
      if (selectedRowRule && overrideSpec) {
        const pred = selectedRowRule.when?.trim() ?? '';
        if (!pred) {
          warnings.push('Row rule predicate (`when`) is empty.');
        } else if ((pred.match(/'/g)?.length ?? 0) % 2 !== 0) {
          warnings.push(`Invalid row rule predicate \`${pred}\`: unterminated string literal.`);
        }
      }

      const effectiveKeyName = actionSupportsKeyName(colRule.action, colRule.transform_params)
        ? colRule.key_name?.trim() || 'ephemeral-preview-key'
        : null;

      const suggestion = snapshotId
        ? state.suggestions.find(
            (s) =>
              s.snapshot_id === snapshotId &&
              s.table_ref === tableRef &&
              s.column_name === colRule.column,
          )
        : undefined;

      // Built-in masked/unmasked catalog samples for already-classified `dbo.Patients.mrn`.
      const approvedMrn =
        tableRef === 'dbo.Patients' && colRule.column === 'mrn'
          ? {
              masked: [
                'MRN-****-4821',
                'MRN-****-1094',
                'MRN-****-7732',
                'MRN-****-3318',
                'MRN-****-9506',
              ],
              unmasked: [
                'MRN-8820-4821',
                'MRN-4190-1094',
                'MRN-6631-7732',
                'MRN-2049-3318',
                'MRN-5140-9506',
              ],
            }
          : null;

      let sampleSource: PreviewSampleSource = 'synthetic';
      let inputs: string[] = [];

      if (body.use_unmasked) {
        const unmasked = suggestion
          ? state.unmaskedSamples.get(suggestion.id)
          : approvedMrn?.unmasked;
        if (unmasked && unmasked.length > 0) {
          sampleSource = 'catalog_unmasked';
          inputs = unmasked.slice(0, 10);
          accessedColumns.push(colRule.column);
          totalUnmasked += inputs.length;
        }
      }
      if (inputs.length === 0) {
        const masked = suggestion?.masked_samples ?? approvedMrn?.masked;
        if (colRule.action === 'json_mask') {
          sampleSource = 'synthetic';
          inputs = [
            '{"patient":{"name":"Jane Doe","ssn":"123-45-6789","dob":"1984-06-15"},"encounter_id":"ENC-4012"}',
            '{"patient":{"name":"John Smith","ssn":"987-65-4321","dob":"1971-11-03"},"encounter_id":"ENC-4013"}',
            '{"patient":{"name":"Maria Garcia","ssn":"555-23-8901","dob":"1992-02-28"},"encounter_id":"ENC-4014"}',
          ];
        } else if (colRule.action === 'xml_mask') {
          sampleSource = 'synthetic';
          inputs = [
            '<record><patient><name>Jane Doe</name><ssn>123-45-6789</ssn><dob>1984-06-15</dob></patient><encounter_id>ENC-4012</encounter_id></record>',
            '<record><patient><name>John Smith</name><ssn>987-65-4321</ssn><dob>1971-11-03</dob></patient><encounter_id>ENC-4013</encounter_id></record>',
            '<record><patient><name>Maria Garcia</name><ssn>555-23-8901</ssn><dob>1992-02-28</dob></patient><encounter_id>ENC-4014</encounter_id></record>',
          ];
        } else if (colRule.action === 'html_mask') {
          sampleSource = 'synthetic';
          inputs = [
            '<div class="patient-card"><span data-mrn="MRN-10042">Jane Doe</span><br><span class="ssn">123-45-6789</span></div>',
            '<div class="patient-card"><span data-mrn="MRN-10043">John Smith</span><br><span class="ssn">987-65-4321</span></div>',
            '<div class="patient-card"><span data-mrn="MRN-10044">Maria Garcia</span><br><span class="ssn">555-23-8901</span></div>',
          ];
        } else if (colRule.action === 'csv_mask') {
          sampleSource = 'synthetic';
          inputs = [
            '"Doe, Jane",123-45-6789,1984-06-15,ENC-4012',
            '"Smith, John",987-65-4321,1971-11-03,ENC-4013',
            '"Garcia, Maria",555-23-8901,1992-02-28,ENC-4014',
          ];
        } else if (colRule.action === 'regex_mask') {
          sampleSource = 'synthetic';
          inputs = [
            'ProductId:123-BuyerId:234',
            'ProductId:456-BuyerId:789',
            'ProductId:801-BuyerId:542',
            'ProductId:912-BuyerId:305',
            'Order-NoMatch-42',
          ];
        } else if (masked && masked.length > 0) {
          sampleSource = 'catalog_masked';
          inputs = masked.slice(0, 10);
        } else {
          sampleSource = 'synthetic';
          inputs = mockSyntheticSamples(colRule.column, logicalType, effectiveLabel);
        }
      }

      const entityType = colRule.entity_type?.trim() || tableRule.entity_type?.trim() || 'patient';
      const samples = mockTransformSamples(
        policy.id,
        tableRef,
        colRule.column,
        colRule.action,
        logicalType,
        entityType,
        effectiveKeyName ?? 'ephemeral-preview-key',
        inputs,
        colRule.transform_params ?? null,
      );

      return {
        column: colRule.column,
        action: colRule.action,
        classification: effectiveLabel,
        logical_type: logicalType,
        key_name: effectiveKeyName,
        sample_source: sampleSource,
        samples,
        dropped: colRule.action === 'drop',
        warnings,
      };
    });

    const cachedTableRows = buildMockTableSampleRows(tableRef, Boolean(body.use_unmasked));
    const tableSampleSource: PreviewSampleSource = cachedTableRows
      ? body.use_unmasked
        ? 'catalog_unmasked'
        : 'catalog_masked'
      : 'synthetic';

    const sourceRows: Record<string, string | null>[] = (() => {
      if (cachedTableRows) {
        return cachedTableRows;
      }
      const colSynthetic = new Map<string, string[]>();
      let maxLen = 0;
      for (const colRule of tableRule.columns) {
        const catCol = catalogTable?.columns.find((c) => c.name === colRule.column);
        const logicalType = catCol?.logical_type ?? 'utf8';
        const catalogLabel = (catCol?.classification_label ?? null) as ClassificationLabel | null;
        const effectiveLabel: ClassificationLabel | null =
          policy.environment === 'lower-env'
            ? (catalogLabel ?? colRule.classification ?? null)
            : (colRule.classification ?? catalogLabel);
        const vals = mockSyntheticSamples(colRule.column, logicalType, effectiveLabel);
        colSynthetic.set(colRule.column, vals);
        maxLen = Math.max(maxLen, vals.length);
      }
      const rowCount = Math.min(25, Math.max(maxLen, 5));
      return Array.from({ length: rowCount }, (_, idx) => {
        const row: Record<string, string | null> = {};
        for (const colRule of tableRule.columns) {
          const vals = colSynthetic.get(colRule.column) ?? [];
          row[colRule.column] = vals.length > 0 ? (vals[idx % vals.length] ?? null) : null;
        }
        return row;
      });
    })();

    const totalCachedRows = sourceRows.length;
    const filteredSourceRows: { rowIndex: number; values: Record<string, string | null> }[] = [];
    for (let idx = 0; idx < sourceRows.length; idx += 1) {
      const values = sourceRows[idx]!;
      if (!parsedRowFilter || parsedRowFilter.evaluate(values)) {
        filteredSourceRows.push({ rowIndex: idx, values });
      }
    }
    const matchedRows = filteredSourceRows.length;

    // Pre-compile table_rule.where_filter and table_rule.rows predicates for row-aligned evaluation.
    const compiledWhereFilter =
      tableRule.where_filter && tableRule.where_filter.trim().length > 0
        ? compileMockRowPredicate(tableRule.where_filter.trim())
        : null;
    const whereFilterEvaluate =
      compiledWhereFilter && !('error' in compiledWhereFilter)
        ? compiledWhereFilter.evaluate
        : null;

    const compiledRowRules = rowRules.map((rr) => {
      const excludeFn =
        rr.exclude_when && rr.exclude_when.trim()
          ? compileMockRowPredicate(rr.exclude_when.trim())
          : null;
      const whenFn = rr.when && rr.when.trim() ? compileMockRowPredicate(rr.when.trim()) : null;
      return {
        rule: rr,
        exclude: excludeFn && !('error' in excludeFn) ? excludeFn.evaluate : null,
        when: whenFn && !('error' in whenFn) ? whenFn.evaluate : null,
      };
    });

    // Compute transitive sibling closure for template columns in topological evaluation order.
    const tableColByName = new Map(tableRule.columns.map((c) => [c.column, c]));
    const evalSet = new Set(targetColumns.map((c) => c.column));
    const evalQueue = [...targetColumns];
    const templateDeps = new Map<string, string[]>();
    while (evalQueue.length > 0) {
      const col = evalQueue.pop()!;
      const deps: string[] = [];
      const collectFrom = (tpl?: string | null) => {
        if (!tpl) return;
        const parsed = parseTemplate(tpl);
        if (!parsed.ok) return;
        for (const dep of parsed.referencedColumns) {
          if (tableColByName.has(dep) && dep !== col.column) {
            deps.push(dep);
            if (!evalSet.has(dep)) {
              evalSet.add(dep);
              evalQueue.push(tableColByName.get(dep)!);
            }
          }
        }
      };
      if (col.action === 'template') {
        collectFrom(col.transform_params?.template);
      }
      for (const rr of rowRules) {
        const rawOv = rr.column_overrides?.[col.column];
        if (rawOv) {
          const ov = normalizeRowOverride(rawOv);
          if (ov.action === 'template') {
            collectFrom(ov.transform_params?.template);
          }
        }
      }
      templateDeps.set(col.column, Array.from(new Set(deps)));
    }

    const evalColumns: PolicyColumnRule[] = (() => {
      const inDeg = new Map<string, number>();
      const children = new Map<string, string[]>();
      for (const name of evalSet) inDeg.set(name, 0);
      for (const [col, deps] of templateDeps) {
        for (const dep of deps) {
          if (!evalSet.has(dep)) continue;
          inDeg.set(col, (inDeg.get(col) ?? 0) + 1);
          const list = children.get(dep) ?? [];
          list.push(col);
          children.set(dep, list);
        }
      }
      const ready: string[] = [];
      for (const c of tableRule.columns) {
        if (evalSet.has(c.column) && (inDeg.get(c.column) ?? 0) === 0) {
          ready.push(c.column);
        }
      }
      const ordered: PolicyColumnRule[] = [];
      const visited = new Set<string>();
      while (ready.length > 0) {
        const name = ready.shift()!;
        visited.add(name);
        const col = tableColByName.get(name);
        if (col) ordered.push(col);
        for (const child of children.get(name) ?? []) {
          const next = (inDeg.get(child) ?? 1) - 1;
          inDeg.set(child, next);
          if (next === 0) ready.push(child);
        }
      }
      for (const c of tableRule.columns) {
        if (evalSet.has(c.column) && !visited.has(c.column)) {
          ordered.push(c);
        }
      }
      return ordered;
    })();

    const previewRows: PreviewRow[] = filteredSourceRows.map(({ rowIndex, values }) => {
      const excluded =
        (whereFilterEvaluate !== null && !whereFilterEvaluate(values)) ||
        compiledRowRules.some((rr) => rr.exclude?.(values) === true);
      const cells: Record<string, PreviewRowCell> = {};

      for (const baseColRule of evalColumns) {
        let effectiveColRule: PolicyColumnRule = baseColRule;
        let overridden = false;
        if (selectedRowRule) {
          const rawOv = selectedRowRule.column_overrides?.[baseColRule.column];
          if (rawOv) {
            const ov = normalizeRowOverride(rawOv);
            effectiveColRule = {
              ...baseColRule,
              action: ov.action,
              key_name: ov.key_name ?? baseColRule.key_name ?? null,
              transform_params: ov.transform_params ?? null,
            };
            overridden = true;
          }
        } else {
          for (const rr of compiledRowRules) {
            if (rr.when && rr.when(values)) {
              const rawOv = rr.rule.column_overrides?.[baseColRule.column];
              if (rawOv) {
                const ov = normalizeRowOverride(rawOv);
                effectiveColRule = {
                  ...baseColRule,
                  action: ov.action,
                  key_name: ov.key_name ?? baseColRule.key_name ?? null,
                  transform_params: ov.transform_params ?? null,
                };
                overridden = true;
              }
            }
          }
        }

        const rawVal = values[baseColRule.column] ?? null;
        const catCol = catalogTable?.columns.find((c) => c.name === baseColRule.column);
        const logicalType = catCol?.logical_type ?? 'utf8';
        const effectiveKeyName =
          effectiveColRule.action === 'tokenize' ||
          effectiveColRule.action === 'integer_key' ||
          effectiveColRule.action === 'fake' ||
          effectiveColRule.action === 'date_shift'
            ? effectiveColRule.key_name?.trim() || 'ephemeral-preview-key'
            : null;
        const entityType =
          effectiveColRule.entity_type?.trim() || tableRule.entity_type?.trim() || 'patient';

        let outputVal: string | null = null;
        if (effectiveColRule.action === 'template') {
          const preserveNulls = effectiveColRule.transform_params?.preserve_nulls !== false;
          if (rawVal === null && preserveNulls) {
            outputVal = null;
          } else {
            const rawTpl = effectiveColRule.transform_params?.template ?? '';
            const parsedTpl = parseTemplate(rawTpl);
            if (parsedTpl.ok) {
              const onNullRef = effectiveColRule.transform_params?.on_null_reference ?? 'empty';
              outputVal = evaluateTemplateRow(
                parsedTpl.segments,
                onNullRef,
                (dep) => cells[dep]?.output ?? null,
              );
            }
          }
        } else if (effectiveColRule.action === 'algebraic') {
          const preserveNulls = effectiveColRule.transform_params?.preserve_nulls === true;
          if (rawVal === null && preserveNulls) {
            outputVal = null;
          } else {
            const expr = effectiveColRule.transform_params?.expression ?? '';
            const onNull = effectiveColRule.transform_params?.algebraic_on_null ?? 'propagate_null';
            let hadNull = false;
            const substituted = expr.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (ident) => {
              const siblingRaw = cells[ident]?.output ?? cells[ident]?.input ?? null;
              if (siblingRaw === null) {
                if (onNull === 'zero') return '0';
                hadNull = true;
                return 'NaN';
              }
              const parsedNum = Number(String(siblingRaw).replace(/,/g, ''));
              return Number.isFinite(parsedNum) ? String(parsedNum) : '0';
            });
            if (hadNull) {
              outputVal = null;
            } else {
              const tokens = substituted.match(/\d+(?:\.\d+)?|[+\-*/()]/g) ?? [];
              let p = 0;
              const parseAdd = (): number => {
                let lhs = parseMul();
                while (tokens[p] === '+' || tokens[p] === '-') {
                  const op = tokens[p++];
                  const rhs = parseMul();
                  lhs = op === '+' ? lhs + rhs : lhs - rhs;
                }
                return lhs;
              };
              const parseMul = (): number => {
                let lhs = parseUnary();
                while (tokens[p] === '*' || tokens[p] === '/') {
                  const op = tokens[p++];
                  const rhs = parseUnary();
                  lhs = op === '*' ? lhs * rhs : rhs === 0 ? Number.NaN : lhs / rhs;
                }
                return lhs;
              };
              const parseUnary = (): number => {
                if (tokens[p] === '-') {
                  p += 1;
                  return -parseUnary();
                }
                if (tokens[p] === '+') {
                  p += 1;
                  return parseUnary();
                }
                if (tokens[p] === '(') {
                  p += 1;
                  const inner = parseAdd();
                  if (tokens[p] === ')') p += 1;
                  return inner;
                }
                return Number(tokens[p++] ?? 'NaN');
              };
              const val = tokens.length > 0 ? parseAdd() : Number.NaN;
              outputVal = Number.isFinite(val)
                ? Number.isInteger(val)
                  ? String(val)
                  : val.toFixed(2)
                : null;
            }
          }
        } else if (effectiveColRule.action === 'cross_table_sum') {
          const onEmpty = effectiveColRule.transform_params?.on_empty_group ?? 'zero';
          const preserveNulls = effectiveColRule.transform_params?.preserve_nulls === true;
          if (rawVal === null && preserveNulls) {
            outputVal = null;
          } else if (rowIndex === 2) {
            outputVal = onEmpty === 'null' ? null : '0.00';
          } else {
            const base = rowIndex === 0 ? 1284.5 : 640.0 + rowIndex * 185.25;
            outputVal = base.toFixed(2);
          }
        } else if (
          rawVal !== null &&
          effectiveColRule.action !== 'drop' &&
          effectiveColRule.action !== 'null'
        ) {
          // Pass rowIndex-aligned inputs so link_group fakes stay coherent across columns in the same row.
          const dummyInputs = Array.from({ length: rowIndex + 1 }, (_, i) =>
            i === rowIndex ? rawVal : `placeholder-${i}`,
          );
          const transformed = mockTransformSamples(
            policy.id,
            tableRef,
            effectiveColRule.column,
            effectiveColRule.action,
            logicalType,
            entityType,
            effectiveKeyName ?? 'ephemeral-preview-key',
            dummyInputs,
            effectiveColRule.transform_params ?? null,
          );
          outputVal = transformed[rowIndex]?.output ?? null;
        }

        cells[baseColRule.column] = {
          input: rawVal,
          output: outputVal,
          dropped: effectiveColRule.action === 'drop',
          overridden,
        };
      }

      return {
        row_index: rowIndex,
        excluded,
        cells,
      };
    });

    // Synchronize template, algebraic, and cross_table_sum sample pairs with row-aligned DAG outputs.
    for (const colResult of results) {
      if (
        colResult.action === 'template' ||
        colResult.action === 'algebraic' ||
        colResult.action === 'cross_table_sum'
      ) {
        colResult.samples = previewRows.map((row) => ({
          input: row.cells[colResult.column]?.input ?? 'NULL',
          output: row.cells[colResult.column]?.output ?? null,
        }));
      }
    }

    if (body.use_unmasked && cachedTableRows) {
      for (const col of targetColumns) {
        if (!accessedColumns.includes(col.column)) {
          accessedColumns.push(col.column);
        }
      }
      totalUnmasked = Math.max(totalUnmasked, previewRows.length * targetColumns.length);
    }

    let auditEntryId: string | null = null;
    if (body.use_unmasked) {
      const entry = await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'sample.preview_unmasked',
        resource_kind: 'policy',
        resource_id: policy.id,
        metadata: {
          table: tableRef,
          columns: accessedColumns,
          sample_count: totalUnmasked,
          reason: body.reason?.trim() ?? '',
        },
      });
      auditEntryId = entry.id;
    }

    const responseColumns = results.map((colRes) => {
      const colRule = tableRule.columns.find((c) => c.column === colRes.column);
      const partitionBy = colRule?.transform_params?.partition_by?.filter(
        (c) => c.trim().length > 0,
      );
      if (colRule?.action === 'continuous') {
        const maxPartitions = colRule.transform_params?.max_partitions ?? 1024;
        const partitionCounts = new Map<string, number>();
        if (partitionBy && partitionBy.length > 0) {
          for (const row of sourceRows) {
            const keyParts = partitionBy.map((partCol) => {
              const val = row[partCol];
              return val === undefined || val === null ? '\0NULL' : `\x01${val.length}:${val}`;
            });
            const tupleKey = keyParts.join('|');
            partitionCounts.set(tupleKey, (partitionCounts.get(tupleKey) ?? 0) + 1);
          }
        }
        const observedPartitions =
          partitionBy && partitionBy.length > 0
            ? partitionCounts.size
            : sourceRows.length > 0
              ? 1
              : 0;
        const dpEnabled = Boolean(colRule.transform_params?.differential_privacy);
        const epsilon = colRule.transform_params?.epsilon ?? 1.0;
        const minPartSize = colRule.transform_params?.min_partition_size ?? 25;
        const clipMin = colRule.transform_params?.min;
        const clipMax = colRule.transform_params?.max;
        const hasClipBounds =
          typeof clipMin === 'number' &&
          typeof clipMax === 'number' &&
          Number.isFinite(clipMin) &&
          Number.isFinite(clipMax) &&
          clipMin < clipMax;
        const dpLaplace = (seedKey: string, scale: number): number => {
          if (!Number.isFinite(scale) || scale <= 0) return 0;
          const uRaw = (Number.parseInt(deterministicHex(seedKey, 8), 16) + 0.5) / 0x100000000;
          const u = Math.max(-0.499999, Math.min(0.499999, uRaw - 0.5));
          return -scale * Math.sign(u) * Math.log(1 - 2 * Math.abs(u));
        };
        let suppressedPartitions = 0;
        if (dpEnabled && partitionBy && partitionBy.length > 0) {
          for (const count of partitionCounts.values()) {
            if (count < minPartSize) suppressedPartitions += 1;
          }
        }
        const rawNumericValues = sourceRows
          .map((row) => Number(row[colRes.column]))
          .filter((v) => Number.isFinite(v));
        const numericValues = hasClipBounds
          ? rawNumericValues.map((v) => Math.max(clipMin, Math.min(clipMax, v)))
          : rawNumericValues;
        const rawMean =
          numericValues.length > 0
            ? numericValues.reduce((acc, v) => acc + v, 0) / numericValues.length
            : 0;
        const rawVariance =
          numericValues.length > 1
            ? numericValues.reduce((acc, v) => acc + (v - rawMean) * (v - rawMean), 0) /
              (numericValues.length - 1)
            : 0;
        let reportedMean = rawMean;
        let reportedStdDev = Math.sqrt(Math.max(0, rawVariance));
        if (dpEnabled && numericValues.length > 0) {
          const range = hasClipBounds
            ? clipMax - clipMin
            : Math.max(1, Math.max(...numericValues) - Math.min(...numericValues));
          const epsMean = epsilon * 0.35;
          const epsVar = epsilon * 0.45;
          const n = Math.max(1, numericValues.length);
          const noisyMean =
            rawMean + dpLaplace(`dp-cont-mean|${colRes.column}|${epsilon}`, range / (n * epsMean));
          reportedMean = hasClipBounds
            ? Math.max(clipMin, Math.min(clipMax, noisyMean))
            : noisyMean;
          const noisyVar = Math.max(
            0,
            rawVariance +
              dpLaplace(
                `dp-cont-var|${colRes.column}|${epsilon}`,
                (range * range) / (4 * n * epsVar),
              ),
          );
          reportedStdDev = Math.sqrt(noisyVar);
        }
        const linkGroup = colRule.transform_params?.link_group?.trim();
        const correlations: { column_a: string; column_b: string; correlation: number }[] = [];
        if (linkGroup) {
          const siblingCols = tableRule.columns.filter(
            (c) =>
              c.column !== colRes.column &&
              c.action === 'continuous' &&
              c.transform_params?.link_group?.trim() === linkGroup,
          );
          for (const sib of siblingCols) {
            const pairs: [number, number][] = [];
            for (const row of sourceRows) {
              const a = Number(row[colRes.column]);
              const b = Number(row[sib.column]);
              if (Number.isFinite(a) && Number.isFinite(b)) {
                pairs.push([a, b]);
              }
            }
            if (pairs.length >= 2) {
              const meanA = pairs.reduce((acc, [a]) => acc + a, 0) / pairs.length;
              const meanB = pairs.reduce((acc, [, b]) => acc + b, 0) / pairs.length;
              let num = 0;
              let denA = 0;
              let denB = 0;
              for (const [a, b] of pairs) {
                const da = a - meanA;
                const db = b - meanB;
                num += da * db;
                denA += da * da;
                denB += db * db;
              }
              const denom = Math.sqrt(denA * denB);
              let r = denom > 0 ? Math.max(-1, Math.min(1, num / denom)) : 0;
              if (dpEnabled) {
                const epsCov = epsilon * 0.45;
                r = Math.max(
                  -1,
                  Math.min(
                    1,
                    r +
                      dpLaplace(
                        `dp-cont-corr|${colRes.column}|${sib.column}|${epsilon}`,
                        2 / (pairs.length * epsCov),
                      ),
                  ),
                );
              }
              correlations.push({ column_a: colRes.column, column_b: sib.column, correlation: r });
            } else {
              correlations.push({ column_a: colRes.column, column_b: sib.column, correlation: 0 });
            }
          }
        }
        return {
          ...colRes,
          continuous_summary: {
            observed_partitions: observedPartitions,
            max_partitions: maxPartitions,
            suppressed_partitions: suppressedPartitions,
            mean: dpEnabled && numericValues.length > 0 ? reportedMean : null,
            std_dev: dpEnabled && numericValues.length > 0 ? reportedStdDev : null,
            differential_privacy: dpEnabled,
            epsilon: dpEnabled ? epsilon : null,
            correlations: dpEnabled ? correlations : [],
          },
        };
      }
      const dpEnabled =
        colRule?.action === 'categorical' &&
        colRule.transform_params?.differential_privacy === true;
      const hasPartition =
        (colRule?.action === 'categorical' || colRule?.action === 'event_timestamps') &&
        Boolean(partitionBy && partitionBy.length > 0);
      if (!hasPartition && !dpEnabled) {
        return colRes;
      }
      const warnings = [...colRes.warnings];
      let nextCol: ColumnPreviewResult = colRes;

      if (hasPartition && partitionBy && !dpEnabled) {
        const maxPartitions =
          colRule.transform_params?.max_partitions ??
          (colRule.action === 'event_timestamps' ? 1000 : 1024);
        const counts = new Map<string, number>();
        for (const row of sourceRows) {
          const keyParts = partitionBy.map((partCol) => {
            const val = row[partCol];
            return val === undefined || val === null ? '\0NULL' : `\x01${val.length}:${val}`;
          });
          const tupleKey = keyParts.join('|');
          counts.set(tupleKey, (counts.get(tupleKey) ?? 0) + 1);
        }
        let largest = 0;
        let smallest = counts.size > 0 ? Number.MAX_SAFE_INTEGER : 0;
        for (const count of counts.values()) {
          if (count > largest) largest = count;
          if (count < smallest) smallest = count;
        }
        const observedPartitions = counts.size;
        if (observedPartitions > maxPartitions) {
          warnings.push(
            `categorical partition limit exceeded on column \`${colRes.column}\` (max_partitions = ${maxPartitions})`,
          );
        } else if (observedPartitions * 10 >= maxPartitions * 8) {
          warnings.push(
            `preview observed ${observedPartitions} of ${maxPartitions} max_partitions on column \`${colRes.column}\`; consider reducing partition columns or increasing max_partitions`,
          );
        }
        nextCol = {
          ...nextCol,
          partition_summary: {
            observed_partitions: observedPartitions,
            max_partitions: maxPartitions,
            largest_group_size: largest,
            smallest_group_size: smallest,
          },
        };
      }

      if (dpEnabled) {
        const epsilon = colRule.transform_params?.dp_epsilon ?? 1.0;
        const minCategoryCount = colRule.transform_params?.dp_min_category_count ?? 15;
        const calibratedFloor =
          epsilon > 0 ? 1 + (1 / epsilon) * Math.log(1 / (2 * 1e-5)) : minCategoryCount;
        const effectiveThreshold = Math.max(minCategoryCount, Math.ceil(calibratedFloor));
        const valueCounts = new Map<string, number>();
        for (const row of sourceRows) {
          const val = row[colRes.column];
          if (val !== undefined && val !== null) {
            valueCounts.set(val, (valueCounts.get(val) ?? 0) + 1);
          }
        }
        let survivingCategories = 0;
        for (const count of valueCounts.values()) {
          if (count >= effectiveThreshold) {
            survivingCategories += 1;
          }
        }
        const unsuitable = survivingCategories <= 1;
        if (survivingCategories === 0) {
          warnings.push(
            `differential privacy suppressed all categories on column \`${colRes.column}\` (effective_threshold=${effectiveThreshold}); output will be NULL — consider using \`tokenize\`, \`fake\`, or \`custom_categorical\` instead`,
          );
        } else if (survivingCategories === 1) {
          warnings.push(
            `differential privacy left only 1 surviving category on column \`${colRes.column}\` (effective_threshold=${effectiveThreshold}); resampled output collapses to a single value — consider using \`tokenize\`, \`fake\`, or \`custom_categorical\` instead`,
          );
        }
        nextCol = {
          ...nextCol,
          dp_summary: {
            surviving_categories: survivingCategories,
            min_category_count: minCategoryCount,
            effective_threshold: effectiveThreshold,
            unsuitable,
          },
        };
      }

      return {
        ...nextCol,
        warnings,
      };
    });

    const geoPreviews: NonNullable<PolicyPreviewResponse['geo_previews']> = [];
    const geoGroups = new Map<
      string,
      {
        latCol?: PolicyColumnRule;
        lonCol?: PolicyColumnRule;
      }
    >();
    for (const col of tableRule.columns) {
      if (col.action !== 'geo') continue;
      const group = col.transform_params?.geo_group?.trim();
      if (!group) continue;
      const entry = geoGroups.get(group) ?? {};
      if (col.transform_params?.role === 'latitude') entry.latCol = col;
      if (col.transform_params?.role === 'longitude') entry.lonCol = col;
      geoGroups.set(group, entry);
    }
    for (const [groupName, pair] of geoGroups.entries()) {
      if (!pair.latCol || !pair.lonCol) continue;
      const minCell = pair.latCol.transform_params?.min_cell_count ?? 15;
      const gridKm = pair.latCol.transform_params?.grid_size_km ?? 4.9;
      const consistent = Boolean(pair.latCol.transform_params?.consistent);
      const seedPrefix = consistent
        ? `${policy.id}|${pair.latCol.key_name ?? 'geo-hmac-v1'}|${groupName}|${gridKm}|${minCell}`
        : `${policy.id}|${groupName}|${gridKm}|${minCell}`;
      const samplePoints: Array<{
        lat: number;
        lon: number;
        sourceCount: number;
        targetCount: number;
        isFallback: boolean;
      }> = [
        { lat: 37.7749, lon: -122.4194, sourceCount: 142, targetCount: 142, isFallback: false },
        {
          lat: 37.6512,
          lon: -122.4705,
          sourceCount: Math.max(1, Math.min(4, minCell - 1)),
          targetCount: Math.max(38, minCell + 12),
          isFallback: minCell > 4,
        },
        { lat: 37.8044, lon: -122.2712, sourceCount: 96, targetCount: 96, isFallback: false },
        {
          lat: 37.5485,
          lon: -121.9886,
          sourceCount: Math.max(1, Math.min(7, minCell - 1)),
          targetCount: Math.max(54, minCell + 20),
          isFallback: minCell > 7,
        },
      ];
      for (const [idx, pt] of samplePoints.entries()) {
        const h1 = Number.parseInt(deterministicHex(`${seedPrefix}|lat|${idx}`, 6), 16) / 0xffffff;
        const h2 = Number.parseInt(deterministicHex(`${seedPrefix}|lon|${idx}`, 6), 16) / 0xffffff;
        const dLat = (gridKm / 111.32) * (h1 - 0.5);
        const dLon = (gridKm / (111.32 * Math.cos((pt.lat * Math.PI) / 180))) * (h2 - 0.5);
        const baseLat = pt.isFallback ? 37.7749 : pt.lat;
        const baseLon = pt.isFallback ? -122.4194 : pt.lon;
        geoPreviews.push({
          geo_group: groupName,
          lat_column: pair.latCol.column,
          lon_column: pair.lonCol.column,
          original_lat: pt.lat.toFixed(6),
          original_lon: pt.lon.toFixed(6),
          masked_lat: Math.max(-90, Math.min(90, baseLat + dLat)).toFixed(6),
          masked_lon: (baseLon + dLon).toFixed(6),
          source_cell_count: pt.sourceCount,
          target_cell_count: pt.targetCount,
          is_fallback: pt.isFallback,
          cell_status: pt.isFallback
            ? `Nearest grid fallback (${pt.sourceCount} rows → ${pt.targetCount} rows)`
            : `Qualifying cell (${pt.targetCount} rows)`,
        });
      }
    }

    const response: PolicyPreviewResponse = {
      policy_id: policy.id,
      snapshot_id: snapshotId,
      schema_name: tableRule.schema_name,
      table_name: tableRule.table_name,
      sample_source: tableSampleSource,
      total_cached_rows: totalCachedRows,
      matched_rows: matchedRows,
      rows: previewRows,
      columns: responseColumns,
      ...(geoPreviews.length > 0 ? { geo_previews: geoPreviews } : {}),
      audit_entry_id: auditEntryId,
    };
    return response;
  }),

  route('post', '/policies/{id}/privacy-summary', async ({ params, request, caller }) => {
    requirePermission(caller, 'catalog:read');
    const policy = state.policies.find((p) => p.id === params.id);
    if (!policy) throw notFound('policy', params.id ?? '');
    const body = await jsonBody<PolicyPrivacySummaryRequest>(request);

    let snapshotId: string | null = null;
    if (body.snapshot_id) {
      const snap = state.snapshots.find((s) => s.id === body.snapshot_id);
      if (!snap) throw notFound('snapshot', body.snapshot_id);
      if (snap.connection_id !== policy.connection_id) {
        throw validation(
          `snapshot \`${body.snapshot_id}\` does not belong to policy connection \`${policy.connection_id}\``,
        );
      }
      snapshotId = snap.id;
    } else {
      const connSnaps = state.snapshots
        .filter((s) => s.connection_id === policy.connection_id)
        .sort((a, b) => b.discovered_at.localeCompare(a.discovered_at));
      snapshotId = connSnaps[0]?.id ?? null;
    }

    let resolvedDefinition: PolicyDefinition;
    if (body.definition) {
      resolvedDefinition = body.definition;
    } else if (body.version != null) {
      const ver = state.policyVersions.find(
        (v) => v.policy_id === policy.id && v.version === body.version,
      );
      if (!ver) throw notFound('policy_version', `${policy.id}:v${body.version}`);
      resolvedDefinition = ver.definition;
    } else if (policy.latest_version > 0) {
      const latestVer = state.policyVersions.find(
        (v) => v.policy_id === policy.id && v.version === policy.latest_version,
      );
      resolvedDefinition = latestVer?.definition ?? { tables: [] };
    } else {
      resolvedDefinition = { tables: [] };
    }

    const catalog = snapshotId ? state.catalogs.get(snapshotId) : undefined;
    const catalogTables = catalog?.tables ?? [];
    const fkInheritanceMap = resolvePolicyFkInheritance(resolvedDefinition, catalogTables);
    const tableRules = new Map<
      string,
      {
        mode: TableMode;
        columns: Map<
          string,
          {
            action: ColumnAction;
            classification: ClassificationLabel | null;
            comment: string | null;
            transform_params?: TransformParams | null;
          }
        >;
      }
    >();
    for (const t of resolvedDefinition.tables) {
      const colMap = new Map<
        string,
        {
          action: ColumnAction;
          classification: ClassificationLabel | null;
          comment: string | null;
          transform_params?: TransformParams | null;
        }
      >();
      for (const c of t.columns) {
        colMap.set(c.column, {
          action: c.action,
          classification: c.classification ?? null,
          comment: c.comment?.trim() || null,
          transform_params: c.transform_params ?? null,
        });
      }
      tableRules.set(`${t.schema_name}.${t.table_name}`, {
        mode: t.mode ?? 'de_identify',
        columns: colMap,
      });
    }

    const bestSuggestionByCol = new Map<string, (typeof state.suggestions)[number]>();
    if (snapshotId) {
      const sorted = state.suggestions
        .filter((s) => s.snapshot_id === snapshotId && s.status !== 'rejected')
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      for (const s of sorted) {
        if (!bestSuggestionByCol.has(s.column_id)) {
          bestSuggestionByCol.set(s.column_id, s);
        }
      }
    }

    const SEVERITY_RANK: Record<ClassificationLabel, number> = {
      secret: 7,
      'phi.direct': 6,
      free_text_possible_phi: 5,
      pii: 4,
      'phi.quasi': 3,
      confidential: 2,
      public: 1,
    };

    const resolveMockRecommendedAction = (
      label: ClassificationLabel,
      logicalType: string,
      colName: string,
      env: PolicyEnvironment,
    ): ColumnAction => {
      const v1 = recommendedV1Action(label);
      if (v1 === 'drop') return 'drop';
      if (v1 === 'tokenize_or_fake') {
        const lower = colName.trim().toLowerCase();
        const prefersFake =
          lower.includes('email') ||
          lower.includes('first_name') ||
          lower.includes('last_name') ||
          lower.includes('full_name') ||
          lower === 'name' ||
          lower.endsWith('_name') ||
          lower.includes('address') ||
          lower.includes('street') ||
          lower.includes('city');
        return env === 'lower-env' && label === 'pii' && prefersFake ? 'fake' : 'tokenize';
      }
      if (v1 === 'generalize_or_date_shift') {
        const lt = logicalType.trim().toLowerCase();
        return lt.includes('date') || lt.includes('timestamp') || lt.includes('datetime')
          ? 'date_shift'
          : 'generalize';
      }
      if (v1 === 'review') return 'redact';
      return 'keep';
    };

    let totalColumns = 0;
    let atRiskColumns = 0;
    let protectedColumns = 0;
    let notSensitiveColumns = 0;
    const tables: TablePrivacySummary[] = [];
    const columns: ColumnPrivacyStatus[] = [];
    const grouped = new Map<ClassificationLabel, RecommendedColumnRule[]>();

    for (const tbl of catalogTables) {
      const tableRef = `${tbl.schema_name}.${tbl.table_name}`;
      const activeTable = tableRules.get(tableRef);
      const included = activeTable !== undefined;
      const emitsSourceRows = (activeTable?.mode ?? 'de_identify') === 'de_identify';
      let tblTotal = 0;
      let tblAtRisk = 0;
      let tblProtected = 0;
      let tblNotSensitive = 0;
      const atRiskNames: string[] = [];

      for (const col of tbl.columns) {
        tblTotal += 1;
        totalColumns += 1;
        const bestSug = bestSuggestionByCol.get(col.id);
        const activeRule = activeTable?.columns.get(col.name);
        const currentAction = activeRule?.action ?? null;
        const fkInheritance = fkInheritanceMap.get(fkColumnKey(tableRef, col.name)) ?? null;
        const effectiveAction =
          fkInheritance?.status === 'inherited' ? fkInheritance.inherited_action : currentAction;
        const policyComment = activeRule?.comment?.trim() || null;
        const approvedLabel = (col.classification_label ?? null) as ClassificationLabel | null;
        let effectiveLabel: ClassificationLabel | null = null;
        let labelSource: 'approved' | 'suggested' | 'policy' | 'none' = 'none';
        if (approvedLabel) {
          effectiveLabel = approvedLabel;
          labelSource = 'approved';
        } else if (bestSug) {
          effectiveLabel = bestSug.suggested_label;
          labelSource = 'suggested';
        } else if (activeRule?.classification) {
          effectiveLabel = activeRule.classification;
          labelSource = 'policy';
        }

        if (!effectiveLabel || effectiveLabel === 'public') {
          tblNotSensitive += 1;
          notSensitiveColumns += 1;
          columns.push({
            schema_name: tbl.schema_name,
            table_name: tbl.table_name,
            table_ref: tableRef,
            column_name: col.name,
            logical_type: col.logical_type,
            table_included: included,
            status: 'not_sensitive',
            label: effectiveLabel,
            label_source: labelSource,
            current_action: currentAction,
            recommended_action: null,
            detector: bestSug?.detector ?? null,
            confidence_score: bestSug?.score ?? null,
            policy_comment: policyComment,
            fk_inheritance: fkInheritance,
          });
          continue;
        }

        if (!included) {
          tblProtected += 1;
          protectedColumns += 1;
          columns.push({
            schema_name: tbl.schema_name,
            table_name: tbl.table_name,
            table_ref: tableRef,
            column_name: col.name,
            logical_type: col.logical_type,
            table_included: false,
            status: 'protected',
            label: effectiveLabel,
            label_source: labelSource,
            current_action: null,
            recommended_action: null,
            detector: bestSug?.detector ?? null,
            confidence_score: bestSug?.score ?? null,
            policy_comment: null,
          });
          continue;
        }

        const isForbiddenInLowerEnv =
          effectiveAction !== null &&
          isLowerEnvActionForbiddenWithParams(
            policy.environment,
            effectiveLabel,
            effectiveAction,
            activeRule?.transform_params,
          );
        if (
          emitsSourceRows &&
          (effectiveAction === null || effectiveAction === 'keep' || isForbiddenInLowerEnv)
        ) {
          tblAtRisk += 1;
          atRiskColumns += 1;
          atRiskNames.push(col.name);
          const v1Action = recommendedV1Action(effectiveLabel);
          const recAction = resolveMockRecommendedAction(
            effectiveLabel,
            col.logical_type,
            col.name,
            policy.environment,
          );
          columns.push({
            schema_name: tbl.schema_name,
            table_name: tbl.table_name,
            table_ref: tableRef,
            column_name: col.name,
            logical_type: col.logical_type,
            table_included: true,
            status: 'at_risk',
            label: effectiveLabel,
            label_source: labelSource,
            current_action: currentAction,
            recommended_action: recAction,
            detector: bestSug?.detector ?? null,
            confidence_score: bestSug?.score ?? null,
            policy_comment: policyComment,
            fk_inheritance: fkInheritance,
          });
          const item: RecommendedColumnRule = {
            schema_name: tbl.schema_name,
            table_name: tbl.table_name,
            table_ref: tableRef,
            column_name: col.name,
            logical_type: col.logical_type,
            label: effectiveLabel,
            label_source: labelSource === 'none' ? 'approved' : labelSource,
            current_action: currentAction,
            v1_action: v1Action,
            recommended_action: recAction,
            detector: bestSug?.detector ?? null,
            confidence_score: bestSug?.score ?? null,
            rationale: `${effectiveLabel} (${col.logical_type}) maps via v1 rule \`${v1Action}\` to \`${recAction}\` for ${policy.environment}`,
          };
          const bucket = grouped.get(effectiveLabel) ?? [];
          bucket.push(item);
          grouped.set(effectiveLabel, bucket);
        } else {
          tblProtected += 1;
          protectedColumns += 1;
          columns.push({
            schema_name: tbl.schema_name,
            table_name: tbl.table_name,
            table_ref: tableRef,
            column_name: col.name,
            logical_type: col.logical_type,
            table_included: true,
            status: 'protected',
            label: effectiveLabel,
            label_source: labelSource,
            current_action: currentAction,
            recommended_action: null,
            detector: bestSug?.detector ?? null,
            confidence_score: bestSug?.score ?? null,
            policy_comment: policyComment,
            fk_inheritance: fkInheritance,
          });
        }
      }

      tables.push({
        schema_name: tbl.schema_name,
        table_name: tbl.table_name,
        table_ref: tableRef,
        included,
        total_columns: tblTotal,
        at_risk_columns: tblAtRisk,
        protected_columns: tblProtected,
        not_sensitive_columns: tblNotSensitive,
        at_risk_column_names: atRiskNames,
      });
    }

    const recommendationGroups: SensitivityRecommendationGroup[] = [...grouped.entries()]
      .map(([label, items]) => {
        items.sort(
          (a, b) =>
            a.table_ref.localeCompare(b.table_ref) || a.column_name.localeCompare(b.column_name),
        );
        return {
          label,
          v1_action: recommendedV1Action(label),
          recommended_action: items[0]?.recommended_action ?? 'redact',
          column_count: items.length,
          items,
        };
      })
      .sort(
        (a, b) => SEVERITY_RANK[b.label] - SEVERITY_RANK[a.label] || a.label.localeCompare(b.label),
      );

    const pct = (count: number, total: number) =>
      total === 0 ? 0 : Math.round((count / total) * 1000) / 10;

    columns.sort(
      (a, b) =>
        a.table_ref.localeCompare(b.table_ref) || a.column_name.localeCompare(b.column_name),
    );

    const summary: PolicyPrivacySummaryResponse = {
      policy_id: policy.id,
      snapshot_id: snapshotId,
      environment: policy.environment,
      total_columns: totalColumns,
      at_risk_columns: atRiskColumns,
      protected_columns: protectedColumns,
      not_sensitive_columns: notSensitiveColumns,
      at_risk_pct: pct(atRiskColumns, totalColumns),
      protected_pct: pct(protectedColumns, totalColumns),
      not_sensitive_pct: pct(notSensitiveColumns, totalColumns),
      tables,
      columns,
      recommendation_groups: recommendationGroups,
      total_recommendations: recommendationGroups.reduce((acc, g) => acc + g.column_count, 0),
      similar_column_groups: computeMockSimilarColumnGroups(columns),
    };
    return summary;
  }),

  route('post', '/policies/validate-predicate', async ({ request, caller }) => {
    requirePermission(caller, 'catalog:read');
    const body = await jsonBody<ValidatePredicateRequest>(request);
    const trimmed = body.predicate?.trim() ?? '';
    if (!trimmed) {
      const res: ValidatePredicateResponse = {
        valid: false,
        error: 'Predicate must not be empty.',
        referenced_columns: [],
      };
      return res;
    }

    const localResult = validateRowPredicate(
      trimmed,
      body.columns && body.columns.length > 0 ? body.columns : undefined,
      body.table_name ?? undefined,
    );
    if (!localResult.ok) {
      const syntaxOnly =
        body.columns && body.columns.length > 0 ? validateRowPredicate(trimmed) : null;
      const res: ValidatePredicateResponse = {
        valid: false,
        error: localResult.error,
        referenced_columns: syntaxOnly?.ok ? [...syntaxOnly.referencedColumns].sort() : [],
      };
      return res;
    }

    const patterns = extractRlikePatterns(trimmed);
    for (const pattern of patterns) {
      if (pattern.length === 0) continue;
      if (/\(\?(?:[=!]|<[=!])/.test(pattern)) {
        const res: ValidatePredicateResponse = {
          valid: false,
          error:
            'invalid RLIKE regex: regex parse error: look-around, including look-ahead and look-behind, is not supported',
          referenced_columns: [],
        };
        return res;
      }
      if (/(^|[^\\])(?:\\\\)*\\[1-9]/.test(pattern)) {
        const res: ValidatePredicateResponse = {
          valid: false,
          error: 'invalid RLIKE regex: regex parse error: backreferences are not supported',
          referenced_columns: [],
        };
        return res;
      }
      if (!compileRustRegexForJs(pattern)) {
        const res: ValidatePredicateResponse = {
          valid: false,
          error: `invalid RLIKE regex: invalid pattern "${pattern}"`,
          referenced_columns: [],
        };
        return res;
      }
    }

    const res: ValidatePredicateResponse = {
      valid: true,
      referenced_columns: [...localResult.referencedColumns].sort(),
    };
    return res;
  }),

  route('post', '/policies/{id}/subset-estimate', async ({ params, request, caller }) => {
    requirePermission(caller, 'catalog:read');
    const policy = state.policies.find((p) => p.id === params.id);
    if (!policy) throw notFound('policy', params.id ?? '');
    const body = await jsonBody<PolicySubsetEstimateRequest>(request);

    let snapshotId: string | null;
    if (body.snapshot_id) {
      const snap = state.snapshots.find((s) => s.id === body.snapshot_id);
      if (!snap) throw notFound('snapshot', body.snapshot_id);
      if (snap.connection_id !== policy.connection_id) {
        throw validation(
          `snapshot \`${body.snapshot_id}\` does not belong to policy connection \`${policy.connection_id}\``,
        );
      }
      snapshotId = snap.id;
    } else {
      const connSnaps = state.snapshots
        .filter((s) => s.connection_id === policy.connection_id)
        .sort((a, b) => b.discovered_at.localeCompare(a.discovered_at));
      snapshotId = connSnaps[0]?.id ?? null;
    }

    let resolvedDefinition: PolicyDefinition;
    if (body.definition) {
      resolvedDefinition = body.definition;
    } else if (body.version != null) {
      const ver = state.policyVersions.find(
        (v) => v.policy_id === policy.id && v.version === body.version,
      );
      if (!ver) throw notFound('policy_version', `${policy.id}:v${body.version}`);
      resolvedDefinition = ver.definition;
    } else if (policy.latest_version > 0) {
      const latestVer = state.policyVersions.find(
        (v) => v.policy_id === policy.id && v.version === policy.latest_version,
      );
      resolvedDefinition = latestVer?.definition ?? { tables: [] };
    } else {
      resolvedDefinition = { tables: [] };
    }

    if (body.subsetting !== undefined && body.subsetting !== null) {
      resolvedDefinition = { ...resolvedDefinition, subsetting: body.subsetting };
    }

    return computeMockSubsetEstimate(
      policy.id,
      policy.connection_id,
      snapshotId,
      resolvedDefinition,
    );
  }),

  // ---- Transform presets ----
  route('get', '/transform-presets', ({ caller }) => {
    requirePermission(caller, 'catalog:read');
    return state.transformPresets.map((p) => ({
      ...p,
      transform_params: p.transform_params ? { ...p.transform_params } : null,
    }));
  }),
  route('get', '/transform-presets/usage', ({ url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const rawIncludeOccurrences = url.searchParams.get('include_occurrences');
    if (
      rawIncludeOccurrences !== null &&
      rawIncludeOccurrences !== 'true' &&
      rawIncludeOccurrences !== 'false'
    ) {
      throw validation('include_occurrences must be a boolean');
    }
    const includeOccurrences = rawIncludeOccurrences !== 'false';
    const filterPresetId = url.searchParams.get('preset_id')?.trim() || null;

    const normalizeKey = (value: string | null | undefined) => value?.trim() || null;
    const paramsEqual = (
      a: TransformParams | null | undefined,
      b: TransformParams | null | undefined,
    ) =>
      JSON.stringify(stripConsistentWithFromParams(a) ?? null) ===
      JSON.stringify(stripConsistentWithFromParams(b) ?? null);
    const configMatches = (
      preset: {
        action: ColumnAction;
        key_name?: string | null;
        transform_params?: TransformParams | null;
      },
      action: ColumnAction,
      keyName: string | null | undefined,
      params: TransformParams | null | undefined,
    ) =>
      preset.action === action &&
      normalizeKey(preset.key_name) === normalizeKey(keyName) &&
      paramsEqual(preset.transform_params, params);

    const activePolicies = state.policies.filter((p) => !p.archived_at);
    const latestByPolicy = activePolicies
      .map((policy) => {
        const versions = state.policyVersions
          .filter((v) => v.policy_id === policy.id)
          .sort((a, b) => b.version - a.version);
        const latest = versions[0];
        return latest ? { policy, latest } : null;
      })
      .filter(
        (
          entry,
        ): entry is {
          policy: (typeof state.policies)[number];
          latest: (typeof state.policyVersions)[number];
        } => Boolean(entry),
      );

    const targetPresets = filterPresetId
      ? state.transformPresets.filter((preset) => preset.id === filterPresetId)
      : state.transformPresets;

    return targetPresets.map((preset): TransformPresetUsage => {
      const occurrences: TransformPresetOccurrence[] = [];
      for (const { policy, latest } of latestByPolicy) {
        for (const table of latest.definition.tables) {
          for (const col of table.columns) {
            if (col.preset_id === preset.id) {
              occurrences.push({
                policy_id: policy.id,
                policy_name: policy.name,
                policy_version: latest.version,
                policy_version_state: latest.state,
                schema: table.schema_name,
                table: table.table_name,
                column: col.column,
                is_row_override: false,
                row_rule_when: null,
                is_override: !configMatches(preset, col.action, col.key_name, col.transform_params),
                action: col.action,
                key_name: col.key_name ?? null,
                transform_params: col.transform_params ? { ...col.transform_params } : null,
              });
            }
          }
          for (const row of table.rows ?? []) {
            for (const [colName, rawOv] of Object.entries(row.column_overrides ?? {})) {
              const ov = normalizeRowOverride(rawOv);
              if (ov.preset_id === preset.id) {
                occurrences.push({
                  policy_id: policy.id,
                  policy_name: policy.name,
                  policy_version: latest.version,
                  policy_version_state: latest.state,
                  schema: table.schema_name,
                  table: table.table_name,
                  column: colName,
                  is_row_override: true,
                  row_rule_when: row.when ?? null,
                  is_override: !configMatches(preset, ov.action, ov.key_name, ov.transform_params),
                  action: ov.action,
                  key_name: ov.key_name ?? null,
                  transform_params: ov.transform_params ? { ...ov.transform_params } : null,
                });
              }
            }
          }
        }
      }
      const baseline_count = occurrences.filter((o) => !o.is_override).length;
      const override_count = occurrences.filter((o) => o.is_override).length;
      const affected_policy_count = new Set(occurrences.map((o) => o.policy_id)).size;
      if (includeOccurrences) {
        occurrences.sort((a, b) => {
          const nameCmp = a.policy_name.toLowerCase().localeCompare(b.policy_name.toLowerCase());
          if (nameCmp !== 0) return nameCmp;
          if (a.schema !== b.schema) return a.schema.localeCompare(b.schema);
          if (a.table !== b.table) return a.table.localeCompare(b.table);
          if (a.column !== b.column) return a.column.localeCompare(b.column);
          return Number(a.is_row_override) - Number(b.is_row_override);
        });
      }
      return {
        preset_id: preset.id,
        baseline_count,
        override_count,
        affected_policy_count,
        occurrences: includeOccurrences ? occurrences : [],
      };
    });
  }),
  route('get', '/transform-presets/export', ({ caller }) => {
    requirePermission(caller, 'catalog:read');
    const presets: ExportedTransformPreset[] = state.transformPresets
      .filter((p) => !p.built_in)
      .map((p) => ({
        name: p.name,
        description: p.description,
        action: p.action,
        key_name: p.key_name ?? null,
        transform_params: p.transform_params ? { ...p.transform_params } : null,
      }));
    const bundle: TransformPresetExportBundle = {
      schema_version: 1,
      exported_at: new Date().toISOString(),
      presets,
    };
    return bundle;
  }),
  route('post', '/transform-presets/import', async ({ request, caller }) => {
    requirePermission(caller, 'policies:author');
    const body = await jsonBody<ImportTransformPresetsRequest>(request);
    if (body.schema_version !== 1) {
      throw validation(`unsupported transform preset bundle schema_version ${body.schema_version}`);
    }
    const conflictMode = body.on_conflict ?? 'skip';
    const items = body.presets ?? [];
    if (items.length === 0) {
      throw validation('import payload must include at least one transform preset');
    }
    const results: ImportTransformPresetItemResult[] = [];
    const imported: TransformPresetRecord[] = [];
    let createdCount = 0;
    let renamedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;

    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      const rawName = item.name?.trim() ?? '';
      if (!rawName) {
        errorCount += 1;
        results.push({
          index,
          original_name: item.name ?? '',
          status: 'error',
          final_name: null,
          preset_id: null,
          error: 'transform preset name must be non-empty',
        });
        continue;
      }
      if (rawName.length > 128) {
        errorCount += 1;
        results.push({
          index,
          original_name: rawName,
          status: 'error',
          final_name: null,
          preset_id: null,
          error: 'transform preset name exceeds 128 characters',
        });
        continue;
      }
      const description = item.description?.trim() ?? '';
      const keyName = item.key_name?.trim() || null;
      if (
        getConsistentWithFromParams(item.transform_params) !== null ||
        item.transform_params?.consistent_with !== undefined
      ) {
        errorCount += 1;
        results.push({
          index,
          original_name: rawName,
          status: 'error',
          final_name: null,
          preset_id: null,
          error:
            'workspace transform presets cannot store table-scoped `consistent_with` column bindings',
        });
        continue;
      }
      const paramProblem = validateTransformParams(
        item.action,
        null,
        null,
        item.transform_params,
        `transform preset \`${rawName}\``,
      );
      if (paramProblem) {
        errorCount += 1;
        results.push({
          index,
          original_name: rawName,
          status: 'error',
          final_name: null,
          preset_id: null,
          error: paramProblem,
        });
        continue;
      }

      const nameTaken = (candidate: string) =>
        state.transformPresets.some((p) => p.name.toLowerCase() === candidate.toLowerCase());
      let resolvedName = rawName;
      let status: ImportTransformPresetItemResult['status'] = 'created';
      if (nameTaken(resolvedName)) {
        if (conflictMode === 'skip') {
          skippedCount += 1;
          results.push({
            index,
            original_name: rawName,
            status: 'skipped',
            final_name: null,
            preset_id: null,
            error: `transform preset \`${rawName}\` already exists`,
          });
          continue;
        }
        let suffix = 2;
        while (suffix < 1000) {
          const candidate = `${rawName} (${suffix})`;
          if (!nameTaken(candidate)) {
            resolvedName = candidate;
            status = 'renamed';
            break;
          }
          suffix += 1;
        }
      }

      const now = new Date().toISOString();
      const created: TransformPresetRecord = {
        id: nextMockId(MOCK_ID_KIND.transformPreset),
        name: resolvedName,
        description,
        action: item.action,
        key_name: keyName,
        transform_params: item.transform_params ? { ...item.transform_params } : null,
        built_in: false,
        created_by: caller.id,
        updated_by: caller.id,
        created_at: now,
        updated_at: now,
      };
      state.transformPresets.push(created);
      imported.push({
        ...created,
        transform_params: created.transform_params ? { ...created.transform_params } : null,
      });
      if (status === 'renamed') renamedCount += 1;
      else createdCount += 1;
      results.push({
        index,
        original_name: rawName,
        status,
        final_name: created.name,
        preset_id: created.id,
        error: null,
      });
    }

    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'transform_preset.import',
      resource_kind: 'transform_preset',
      resource_id: imported[0]?.id ?? 'import',
      metadata: {
        created_count: createdCount,
        renamed_count: renamedCount,
        skipped_count: skippedCount,
        error_count: errorCount,
        on_conflict: conflictMode,
      },
    });
    if (imported.length > 0 && imported[0]) {
      emitMockEvent(caller, {
        kind: 'transform_preset_created',
        resourceKind: 'transform_preset',
        resourceId: imported[0].id,
        summary: `${caller.username} imported ${imported.length} transform preset(s)`,
        severity: 'info',
      });
    }
    const response: ImportTransformPresetsResponse = {
      created_count: createdCount,
      renamed_count: renamedCount,
      skipped_count: skippedCount,
      error_count: errorCount,
      imported,
      results,
    };
    return response;
  }),
  route('post', '/transform-presets/{id}/propagate', async ({ params, request, caller }) => {
    requirePermission(caller, 'policies:author');
    const id = params.id ?? '';
    const preset = state.transformPresets.find((p) => p.id === id);
    if (!preset) throw notFound('transform_preset', id);
    const body = await jsonBody<PropagateTransformPresetRequest>(request);
    const includeOverrides = Boolean(body.include_overrides);
    const filterPolicyIds =
      body.policy_ids && body.policy_ids.length > 0 ? new Set(body.policy_ids) : null;

    const normalizeKey = (value: string | null | undefined) => value?.trim() || null;
    const paramsEqual = (
      a: TransformParams | null | undefined,
      b: TransformParams | null | undefined,
    ) =>
      JSON.stringify(stripConsistentWithFromParams(a) ?? null) ===
      JSON.stringify(stripConsistentWithFromParams(b) ?? null);
    const exactParamsEqual = (
      a: TransformParams | null | undefined,
      b: TransformParams | null | undefined,
    ) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const configMatches = (
      cfg: {
        action: ColumnAction;
        key_name?: string | null;
        transform_params?: TransformParams | null;
      },
      action: ColumnAction,
      keyName: string | null | undefined,
      tParams: TransformParams | null | undefined,
    ) =>
      cfg.action === action &&
      normalizeKey(cfg.key_name) === normalizeKey(keyName) &&
      paramsEqual(cfg.transform_params, tParams);

    const prevConfigs = state.previousTransformPresetConfigs.get(preset.id) ?? [];
    const policiesResults: PropagatePolicyDraftResult[] = [];
    let draftsCreated = 0;
    let draftsUpdated = 0;
    let totalColumnsUpdated = 0;

    for (const policy of state.policies.filter((p) => !p.archived_at)) {
      if (filterPolicyIds && !filterPolicyIds.has(policy.id)) continue;
      const versions = state.policyVersions
        .filter((v) => v.policy_id === policy.id)
        .sort((a, b) => b.version - a.version);
      const latest = versions[0];
      if (!latest) continue;

      const nextDef: PolicyDefinition = structuredClone(latest.definition);
      let updatedCols = 0;

      for (const table of nextDef.tables) {
        for (const col of table.columns) {
          if (col.preset_id !== preset.id) continue;
          const nextParams = applyPresetTransformParams(
            preset.action,
            preset.transform_params,
            col.transform_params,
          );
          const alreadyMatches =
            col.action === preset.action &&
            normalizeKey(col.key_name) === normalizeKey(preset.key_name) &&
            exactParamsEqual(col.transform_params, nextParams);
          if (alreadyMatches) continue;
          const matchesPrev = prevConfigs.some((prev) =>
            configMatches(prev, col.action, col.key_name, col.transform_params),
          );
          if (!includeOverrides && !matchesPrev) {
            continue;
          }
          col.action = preset.action;
          col.key_name = preset.key_name ?? null;
          col.transform_params = nextParams;
          updatedCols += 1;
        }
        for (const row of table.rows ?? []) {
          for (const [colName, rawOv] of Object.entries(row.column_overrides ?? {})) {
            const ov = normalizeRowOverride(rawOv);
            if (ov.preset_id !== preset.id) continue;
            const nextParams = applyPresetTransformParams(
              preset.action,
              preset.transform_params,
              ov.transform_params,
            );
            const alreadyMatches =
              ov.action === preset.action &&
              normalizeKey(ov.key_name) === normalizeKey(preset.key_name) &&
              exactParamsEqual(ov.transform_params, nextParams);
            if (alreadyMatches) continue;
            const matchesPrev = prevConfigs.some((prev) =>
              configMatches(prev, ov.action, ov.key_name, ov.transform_params),
            );
            if (!includeOverrides && !matchesPrev) {
              continue;
            }
            row.column_overrides = {
              ...(row.column_overrides ?? {}),
              [colName]: {
                action: preset.action,
                key_name: preset.key_name ?? null,
                transform_params: nextParams,
                preset_id: preset.id,
              },
            };
            updatedCols += 1;
          }
        }
      }

      if (updatedCols === 0) {
        policiesResults.push({
          policy_id: policy.id,
          policy_name: policy.name,
          version_id: null,
          version: null,
          outcome: 'skipped',
          updated_columns: 0,
        });
        continue;
      }
      const problem = validatePolicyDefinition(policy.environment, nextDef);
      if (problem) throw validation(problem);

      const now = new Date().toISOString();
      if (latest.state === 'draft') {
        latest.definition = nextDef;
        latest.definition_hash = definitionHash(nextDef);
        latest.author_id = caller.id;
        draftsUpdated += 1;
        policiesResults.push({
          policy_id: policy.id,
          policy_name: policy.name,
          version_id: latest.id,
          version: latest.version,
          outcome: 'updated_draft',
          updated_columns: updatedCols,
        });
      } else {
        const createdVersion = {
          id: nextMockId(MOCK_ID_KIND.policyVersion),
          policy_id: policy.id,
          version: latest.version + 1,
          state: 'draft' as const,
          definition: nextDef,
          definition_hash: definitionHash(nextDef),
          author_id: caller.id,
          created_at: now,
          submitted_at: null,
          approved_at: null,
        };
        state.policyVersions.push(createdVersion);
        draftsCreated += 1;
        policiesResults.push({
          policy_id: policy.id,
          policy_name: policy.name,
          version_id: createdVersion.id,
          version: createdVersion.version,
          outcome: 'created_draft',
          updated_columns: updatedCols,
        });
      }
      totalColumnsUpdated += updatedCols;
    }

    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'transform_preset.propagate',
      resource_kind: 'transform_preset',
      resource_id: preset.id,
      metadata: {
        preset_name: preset.name,
        include_overrides: includeOverrides,
        drafts_created: draftsCreated,
        drafts_updated: draftsUpdated,
        total_columns_updated: totalColumnsUpdated,
      },
    });
    for (const r of policiesResults) {
      if (r.outcome === 'skipped' || !r.version_id || !r.version) continue;
      emitMockEvent(caller, {
        kind: 'policy_version_created',
        resourceKind: 'policy_version',
        resourceId: r.version_id,
        parentId: r.policy_id,
        summary: `${caller.username} propagated "${preset.name}" to ${r.policy_name} v${r.version} draft`,
        severity: 'info',
      });
    }
    const response: PropagateTransformPresetResponse = {
      preset_id: preset.id,
      preset_name: preset.name,
      include_overrides: includeOverrides,
      drafts_created: draftsCreated,
      drafts_updated: draftsUpdated,
      total_columns_updated: totalColumnsUpdated,
      policies: policiesResults,
    };
    return response;
  }),
  route(
    'post',
    '/transform-presets',
    async ({ request, caller }) => {
      requirePermission(caller, 'policies:author');
      const body = await jsonBody<CreateTransformPresetRequest>(request);
      const name = body.name?.trim() ?? '';
      if (!name) throw validation('transform preset name must be non-empty');
      if (name.length > 128) throw validation('transform preset name exceeds 128 characters');
      const description = body.description?.trim() ?? '';
      if (description.length > 512) {
        throw validation('transform preset description exceeds 512 characters');
      }
      const keyName = body.key_name?.trim() || null;
      if (
        getConsistentWithFromParams(body.transform_params) !== null ||
        body.transform_params?.consistent_with !== undefined
      ) {
        throw validation(
          'workspace transform presets cannot store table-scoped `consistent_with` column bindings',
        );
      }
      const paramProblem = validateTransformParams(
        body.action,
        null,
        null,
        body.transform_params,
        `transform preset \`${name}\``,
      );
      if (paramProblem) throw validation(paramProblem);
      if (state.transformPresets.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        throw conflict(`transform preset \`${name}\` already exists`);
      }
      const now = new Date().toISOString();
      const created: TransformPresetRecord = {
        id: nextMockId(MOCK_ID_KIND.transformPreset),
        name,
        description,
        action: body.action,
        key_name: keyName,
        transform_params: body.transform_params ? { ...body.transform_params } : null,
        built_in: false,
        created_by: caller.id,
        updated_by: caller.id,
        created_at: now,
        updated_at: now,
      };
      state.transformPresets.push(created);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'transform_preset.create',
        resource_kind: 'transform_preset',
        resource_id: created.id,
        metadata: { name: created.name, action: created.action },
      });
      emitMockEvent(caller, {
        kind: 'transform_preset_created',
        resourceKind: 'transform_preset',
        resourceId: created.id,
        summary: `${caller.username} created transform preset "${created.name}"`,
        severity: 'info',
      });
      return {
        ...created,
        transform_params: created.transform_params ? { ...created.transform_params } : null,
      };
    },
    { status: 201 },
  ),
  route('patch', '/transform-presets/{id}', async ({ params, request, caller }) => {
    requirePermission(caller, 'policies:author');
    const id = params.id ?? '';
    const existing = state.transformPresets.find((p) => p.id === id);
    if (!existing) throw notFound('transform_preset', id);
    if (existing.built_in) {
      throw forbidden(`built-in transform preset \`${existing.name}\` is read-only`);
    }
    const body = await jsonBody<UpdateTransformPresetRequest>(request);
    const nextName =
      body.name !== undefined && body.name !== null ? body.name.trim() : existing.name;
    if (!nextName) throw validation('transform preset name must be non-empty');
    if (nextName.length > 128) throw validation('transform preset name exceeds 128 characters');
    const nextDesc =
      body.description !== undefined && body.description !== null
        ? body.description.trim()
        : existing.description;
    if (nextDesc.length > 512) {
      throw validation('transform preset description exceeds 512 characters');
    }
    const nextAction = body.action ?? existing.action;
    const nextKeyName =
      body.key_name !== undefined ? body.key_name?.trim() || null : (existing.key_name ?? null);
    const nextParams =
      body.transform_params !== undefined
        ? body.transform_params
          ? { ...body.transform_params }
          : null
        : stripConsistentWithFromParams(existing.transform_params);

    if (
      getConsistentWithFromParams(nextParams) !== null ||
      nextParams?.consistent_with !== undefined
    ) {
      throw validation(
        'workspace transform presets cannot store table-scoped `consistent_with` column bindings',
      );
    }
    const paramProblem = validateTransformParams(
      nextAction,
      null,
      null,
      nextParams,
      `transform preset \`${nextName}\``,
    );
    if (paramProblem) throw validation(paramProblem);
    if (
      state.transformPresets.some(
        (p) => p.id !== existing.id && p.name.toLowerCase() === nextName.toLowerCase(),
      )
    ) {
      throw conflict(`transform preset \`${nextName}\` already exists`);
    }
    const prevConfig = {
      action: existing.action,
      key_name: existing.key_name ?? null,
      transform_params: existing.transform_params ? { ...existing.transform_params } : null,
    };
    if (
      prevConfig.action !== nextAction ||
      (prevConfig.key_name?.trim() || null) !== (nextKeyName?.trim() || null) ||
      JSON.stringify(prevConfig.transform_params) !== JSON.stringify(nextParams)
    ) {
      const history = state.previousTransformPresetConfigs.get(existing.id) ?? [];
      history.push(prevConfig);
      if (history.length > 10) history.shift();
      state.previousTransformPresetConfigs.set(existing.id, history);
    }
    existing.name = nextName;
    existing.description = nextDesc;
    existing.action = nextAction;
    existing.key_name = nextKeyName;
    existing.transform_params = nextParams;
    existing.updated_by = caller.id;
    existing.updated_at = new Date().toISOString();
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'transform_preset.update',
      resource_kind: 'transform_preset',
      resource_id: existing.id,
      metadata: { name: existing.name, action: existing.action },
    });
    emitMockEvent(caller, {
      kind: 'transform_preset_updated',
      resourceKind: 'transform_preset',
      resourceId: existing.id,
      summary: `${caller.username} updated transform preset "${existing.name}"`,
      severity: 'info',
    });
    return {
      ...existing,
      transform_params: existing.transform_params ? { ...existing.transform_params } : null,
    };
  }),
  route('delete', '/transform-presets/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'policies:author');
    const id = params.id ?? '';
    const idx = state.transformPresets.findIndex((p) => p.id === id);
    if (idx === -1) throw notFound('transform_preset', id);
    const existing = state.transformPresets[idx];
    if (!existing) throw notFound('transform_preset', id);
    if (existing.built_in) {
      throw forbidden(`built-in transform preset \`${existing.name}\` cannot be deleted`);
    }
    state.transformPresets.splice(idx, 1);
    state.previousTransformPresetConfigs.delete(existing.id);
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'transform_preset.delete',
      resource_kind: 'transform_preset',
      resource_id: existing.id,
      metadata: { name: existing.name },
    });
    emitMockEvent(caller, {
      kind: 'transform_preset_deleted',
      resourceKind: 'transform_preset',
      resourceId: existing.id,
      summary: `${caller.username} deleted transform preset "${existing.name}"`,
      severity: 'info',
    });
    return { id: existing.id, deleted: true };
  }),

  // --- schema drift ledger --------------------------------------------------------------------
  route('get', '/schema-changes', ({ url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const connectionId = url.searchParams.get('connection_id');
    const snapshotId = url.searchParams.get('snapshot_id');
    const status = url.searchParams.get('status');
    const severity = url.searchParams.get('severity');
    return state.schemaChanges
      .filter((c) => !connectionId || c.connection_id === connectionId)
      .filter((c) => !snapshotId || c.snapshot_id === snapshotId)
      .filter((c) => !status || c.status === status)
      .filter((c) => !severity || c.severity === severity)
      .slice()
      .sort(
        (a, b) =>
          b.detected_at.localeCompare(a.detected_at) ||
          a.schema_name.localeCompare(b.schema_name) ||
          a.table_name.localeCompare(b.table_name) ||
          (a.column_name ?? '').localeCompare(b.column_name ?? ''),
      );
  }),
  route('get', '/schema-changes/summary', ({ url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const connectionId = url.searchParams.get('connection_id');
    let unresolvedCount = 0;
    let unresolvedBreakingCount = 0;
    for (const change of state.schemaChanges) {
      if (connectionId && change.connection_id !== connectionId) continue;
      if (change.status !== 'unresolved') continue;
      unresolvedCount += 1;
      if (change.severity === 'breaking') {
        unresolvedBreakingCount += 1;
      }
    }
    return {
      unresolved_count: unresolvedCount,
      unresolved_breaking_count: unresolvedBreakingCount,
    };
  }),
  route('post', '/schema-changes/{id}/resolve', async ({ request, params, caller }) => {
    requirePermission(caller, 'policies:author');
    const body = await jsonBody<ResolveSchemaChangeRequest>(request);
    if (body.status !== 'acknowledged' && body.status !== 'resolved') {
      throw validation('resolution status must be acknowledged or resolved');
    }
    const change = state.schemaChanges.find((c) => c.id === params.id);
    if (!change) throw notFound('schema_change', params.id ?? '');
    const cleanNote = body.note?.trim() ? body.note.trim() : null;
    if (body.status === 'acknowledged' && change.status === 'acknowledged' && cleanNote === null) {
      return { ...change };
    }
    const now = new Date().toISOString();
    change.status = body.status;
    change.resolved_by = caller.id;
    change.resolved_at = now;
    if (cleanNote !== null) {
      change.resolution_note = cleanNote;
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action:
        body.status === 'acknowledged' ? 'schema_change.acknowledge' : 'schema_change.resolve',
      resource_kind: 'schema_change',
      resource_id: change.id,
      metadata: {
        connection_id: change.connection_id,
        snapshot_id: change.snapshot_id,
        schema_name: change.schema_name,
        table_name: change.table_name,
        column_name: change.column_name,
        status: change.status,
        note: cleanNote,
      },
    });
    return { ...change };
  }),
  route('post', '/schema-changes/preview-draft', async ({ request, caller }) => {
    requirePermission(caller, 'policies:author');
    const body = await jsonBody<PreviewSchemaChangesForDraftRequest>(request);
    if (!Array.isArray(body.schema_change_ids) || body.schema_change_ids.length === 0) {
      throw validation('schema_change_ids must contain at least one schema change ID');
    }
    const policy = findPolicy(body.policy_id);
    if (policy.archived_at) {
      throw conflict(`archived policy \`${policy.name}\` cannot be modified`);
    }

    const dedupedIds: string[] = [];
    const seenIds = new Set<string>();
    for (const id of body.schema_change_ids) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        dedupedIds.push(id);
      }
    }

    const changes = dedupedIds.map((id) => {
      const ch = state.schemaChanges.find((c) => c.id === id);
      if (!ch) throw notFound('schema_change', id);
      if (ch.status === 'resolved') {
        throw validation(`schema change \`${id}\` is already resolved`);
      }
      return ch;
    });

    const firstConnId = changes[0]?.connection_id;
    for (const ch of changes) {
      if (ch.connection_id !== firstConnId) {
        throw validation(
          'schema_change_ids cannot mix schema changes from different source connections',
        );
      }
      if (ch.connection_id !== policy.connection_id) {
        throw validation(
          `schema change \`${ch.id}\` belongs to a different source connection than target policy \`${policy.name}\``,
        );
      }
    }

    const baseVersion =
      policy.latest_approved_version ?? (policy.latest_version > 0 ? policy.latest_version : null);
    const baseDefinition =
      baseVersion !== null ? findVersion(policy.id, baseVersion).definition : null;

    const existingRuleFor = (
      schemaName: string,
      tableName: string,
      colName: string,
    ): PolicyColumnRule | null => {
      if (!baseDefinition) return null;
      const tbl = baseDefinition.tables.find(
        (t) => t.schema_name === schemaName && t.table_name === tableName,
      );
      return tbl?.columns.find((c) => c.column === colName) ?? null;
    };

    const lookupClassification = (
      snapshotId: string,
      schemaName: string,
      tableName: string,
      colName: string,
    ): ClassificationLabel | null => {
      const tableRef = `${schemaName}.${tableName}`;
      const catalogTables = state.catalogs.get(snapshotId)?.tables ?? [];
      const tbl = catalogTables.find(
        (t) => t.schema_name === schemaName && t.table_name === tableName,
      );
      const col = tbl?.columns.find((c) => c.name === colName);
      if (col?.classification_label) {
        return col.classification_label as ClassificationLabel;
      }
      const sug = state.suggestions.find(
        (s) =>
          s.snapshot_id === snapshotId && s.table_ref === tableRef && s.column_name === colName,
      );
      return sug ? sug.suggested_label : null;
    };

    const resolveDefault = (
      label: ClassificationLabel | null,
      logicalType: string,
      columnName: string,
    ): ColumnAction =>
      resolveMockDriftDefaultAction(label, logicalType, columnName, policy.environment);

    const rows: DriftPreviewRow[] = [];
    for (const ch of changes) {
      if (ch.change_kind === 'column_added') {
        if (!ch.column_name) {
          throw validation(`column_added schema change \`${ch.id}\` is missing column_name`);
        }
        const classification = lookupClassification(
          ch.snapshot_id,
          ch.schema_name,
          ch.table_name,
          ch.column_name,
        );
        rows.push({
          schema_change_id: ch.id,
          schema_name: ch.schema_name,
          table_name: ch.table_name,
          column_name: ch.column_name,
          type_hint: ch.new_native_type ?? ch.new_logical_type ?? null,
          change_kind: ch.change_kind,
          classification,
          default_action: resolveDefault(
            classification,
            ch.new_logical_type ?? ch.new_native_type ?? 'utf8',
            ch.column_name,
          ),
          forbidden_actions: [...getLowerEnvForbiddenActions(policy.environment, classification)],
          existing_rule: existingRuleFor(ch.schema_name, ch.table_name, ch.column_name),
          editable: true,
        });
      } else if (ch.change_kind === 'table_added') {
        const catTbl = (state.catalogs.get(ch.snapshot_id)?.tables ?? []).find(
          (t) => t.schema_name === ch.schema_name && t.table_name === ch.table_name,
        );
        if (catTbl && catTbl.columns.length > 0) {
          for (const col of catTbl.columns) {
            const existing = existingRuleFor(ch.schema_name, ch.table_name, col.name);
            const detected = lookupClassification(
              ch.snapshot_id,
              ch.schema_name,
              ch.table_name,
              col.name,
            );
            const classification = existing?.classification ?? detected;
            const defaultAction =
              existing?.action ?? resolveDefault(detected, col.logical_type, col.name);
            rows.push({
              schema_change_id: ch.id,
              schema_name: ch.schema_name,
              table_name: ch.table_name,
              column_name: col.name,
              type_hint: col.native_type || col.logical_type || null,
              change_kind: ch.change_kind,
              classification,
              default_action: defaultAction,
              forbidden_actions: [
                ...getLowerEnvForbiddenActions(policy.environment, classification),
              ],
              existing_rule: existing,
              editable: true,
            });
          }
        } else {
          rows.push({
            schema_change_id: ch.id,
            schema_name: ch.schema_name,
            table_name: ch.table_name,
            column_name: null,
            type_hint: null,
            change_kind: ch.change_kind,
            classification: null,
            default_action: null,
            forbidden_actions: [],
            existing_rule: null,
            editable: false,
          });
        }
      } else if (ch.change_kind === 'column_removed' && ch.column_name) {
        const existing = existingRuleFor(ch.schema_name, ch.table_name, ch.column_name);
        const classification =
          existing?.classification ??
          lookupClassification(ch.snapshot_id, ch.schema_name, ch.table_name, ch.column_name);
        rows.push({
          schema_change_id: ch.id,
          schema_name: ch.schema_name,
          table_name: ch.table_name,
          column_name: ch.column_name,
          type_hint: ch.previous_native_type ?? ch.previous_logical_type ?? null,
          change_kind: ch.change_kind,
          classification,
          default_action: null,
          forbidden_actions: [],
          existing_rule: existing,
          editable: false,
        });
      } else if (ch.change_kind === 'table_removed') {
        rows.push({
          schema_change_id: ch.id,
          schema_name: ch.schema_name,
          table_name: ch.table_name,
          column_name: null,
          type_hint: null,
          change_kind: ch.change_kind,
          classification: null,
          default_action: null,
          forbidden_actions: [],
          existing_rule: null,
          editable: false,
        });
      } else if (ch.column_name) {
        const existing = existingRuleFor(ch.schema_name, ch.table_name, ch.column_name);
        const classification =
          existing?.classification ??
          lookupClassification(ch.snapshot_id, ch.schema_name, ch.table_name, ch.column_name);
        rows.push({
          schema_change_id: ch.id,
          schema_name: ch.schema_name,
          table_name: ch.table_name,
          column_name: ch.column_name,
          type_hint:
            ch.new_native_type ??
            ch.previous_native_type ??
            ch.new_logical_type ??
            ch.previous_logical_type ??
            null,
          change_kind: ch.change_kind,
          classification,
          default_action: existing?.action ?? null,
          forbidden_actions: [...getLowerEnvForbiddenActions(policy.environment, classification)],
          existing_rule: existing,
          editable: existing !== null,
        });
      }
    }

    return {
      policy_id: policy.id,
      policy_name: policy.name,
      environment: policy.environment,
      base_version: baseVersion,
      rows,
    };
  }),
  route(
    'post',
    '/schema-changes/apply-to-draft',
    async ({ request, caller }) => {
      requirePermission(caller, 'policies:author');
      const body = await jsonBody<ApplySchemaChangesToDraftRequest>(request);
      if (!Array.isArray(body.schema_change_ids) || body.schema_change_ids.length === 0) {
        throw validation('schema_change_ids must contain at least one schema change ID');
      }
      const policy = findPolicy(body.policy_id);
      if (policy.archived_at) {
        throw conflict(`archived policy \`${policy.name}\` cannot be modified`);
      }

      const dedupedIds: string[] = [];
      const seenIds = new Set<string>();
      for (const id of body.schema_change_ids) {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          dedupedIds.push(id);
        }
      }

      const changes = dedupedIds.map((id) => {
        const ch = state.schemaChanges.find((c) => c.id === id);
        if (!ch) throw notFound('schema_change', id);
        if (ch.status === 'resolved') {
          throw validation(`schema change \`${id}\` is already resolved`);
        }
        return ch;
      });

      const firstConnId = changes[0]?.connection_id;
      for (const ch of changes) {
        if (ch.connection_id !== firstConnId) {
          throw validation(
            'schema_change_ids cannot mix schema changes from different source connections',
          );
        }
        if (ch.connection_id !== policy.connection_id) {
          throw validation(
            `schema change \`${ch.id}\` belongs to a different source connection than target policy \`${policy.name}\``,
          );
        }
      }

      const baseVersion =
        policy.latest_approved_version ??
        (policy.latest_version > 0 ? policy.latest_version : null);
      if (baseVersion === null) {
        throw conflict(`policy \`${policy.name}\` has no existing version to clone`);
      }
      const basePv = findVersion(policy.id, baseVersion);
      const definition: PolicyDefinition = structuredClone(basePv.definition);

      const overridesByCol = new Map<string, ApplyDriftColumnOverride>();
      for (const ov of body.column_overrides ?? []) {
        const key = `${ov.schema_name.trim()}.${ov.table_name.trim()}.${ov.column_name.trim()}`;
        if (overridesByCol.has(key)) {
          throw validation(`duplicate column override for \`${key}\``);
        }
        if (
          (ov.action === 'character_substitution' || ov.action === 'integer_key') &&
          !ov.key_name?.trim()
        ) {
          throw validation(
            `column \`${key}\` action \`${ov.action}\` requires a non-empty \`key_name\``,
          );
        }
        overridesByCol.set(key, {
          ...ov,
          key_name: ov.key_name?.trim() || undefined,
        });
      }

      const resolveMockDefaultAction = (
        label: ClassificationLabel | null,
        logicalType: string,
        columnName: string,
      ): ColumnAction =>
        resolveMockDriftDefaultAction(label, logicalType, columnName, policy.environment);

      const lookupClassification = (
        snapshotId: string,
        schemaName: string,
        tableName: string,
        colName: string,
      ): ClassificationLabel | null => {
        const tableRef = `${schemaName}.${tableName}`;
        const catalogTables = state.catalogs.get(snapshotId)?.tables ?? [];
        const tbl = catalogTables.find(
          (t) => t.schema_name === schemaName && t.table_name === tableName,
        );
        const col = tbl?.columns.find((c) => c.name === colName);
        if (col?.classification_label) {
          return col.classification_label as ClassificationLabel;
        }
        const sug = state.suggestions.find(
          (s) =>
            s.snapshot_id === snapshotId && s.table_ref === tableRef && s.column_name === colName,
        );
        return sug ? sug.suggested_label : null;
      };

      const buildAddedRule = (
        snapshotId: string,
        schemaName: string,
        tableName: string,
        colName: string,
        logicalType: string,
      ): PolicyColumnRule => {
        const detected = lookupClassification(snapshotId, schemaName, tableName, colName);
        const ov = overridesByCol.get(`${schemaName}.${tableName}.${colName}`);
        if (ov) {
          return {
            column: colName,
            classification:
              ov.classification ??
              detected ??
              (policy.environment === 'lower-env' ? 'confidential' : null),
            action: ov.action,
            entity_type: null,
            key_name: ov.key_name ?? null,
            ...(ov.transform_params ? { transform_params: ov.transform_params } : {}),
          };
        }
        return {
          column: colName,
          classification: detected ?? (policy.environment === 'lower-env' ? 'confidential' : null),
          action: resolveMockDefaultAction(detected, logicalType, colName),
          entity_type: null,
          key_name: null,
        };
      };

      for (const ch of changes) {
        if (ch.change_kind === 'column_added' && ch.column_name) {
          const rule = buildAddedRule(
            ch.snapshot_id,
            ch.schema_name,
            ch.table_name,
            ch.column_name,
            ch.new_logical_type ?? ch.new_native_type ?? 'utf8',
          );
          const tbl = definition.tables.find(
            (t) => t.schema_name === ch.schema_name && t.table_name === ch.table_name,
          );
          if (tbl) {
            const idx = tbl.columns.findIndex((c) => c.column === ch.column_name);
            if (idx >= 0) tbl.columns[idx] = rule;
            else tbl.columns.push(rule);
          } else {
            definition.tables.push({
              schema_name: ch.schema_name,
              table_name: ch.table_name,
              mode: 'de_identify',
              entity_type: null,
              entity_key_column: null,
              columns: [rule],
              rows: [],
            });
          }
        } else if (ch.change_kind === 'table_added') {
          const catTbl = (state.catalogs.get(ch.snapshot_id)?.tables ?? []).find(
            (t) => t.schema_name === ch.schema_name && t.table_name === ch.table_name,
          );
          const newCols = (catTbl?.columns ?? []).map((c) =>
            buildAddedRule(ch.snapshot_id, ch.schema_name, ch.table_name, c.name, c.logical_type),
          );
          if (newCols.length === 0) {
            throw validation(
              `table \`${ch.schema_name}.${ch.table_name}\` has no catalog columns in snapshot`,
            );
          }
          const existingTbl = definition.tables.find(
            (t) => t.schema_name === ch.schema_name && t.table_name === ch.table_name,
          );
          if (existingTbl) {
            for (const colRule of newCols) {
              const idx = existingTbl.columns.findIndex((c) => c.column === colRule.column);
              if (idx < 0) existingTbl.columns.push(colRule);
            }
          } else {
            definition.tables.push({
              schema_name: ch.schema_name,
              table_name: ch.table_name,
              mode: 'de_identify',
              entity_type: null,
              entity_key_column: null,
              columns: newCols,
              rows: [],
            });
          }
        } else if (ch.change_kind === 'column_removed' && ch.column_name) {
          const tblIdx = definition.tables.findIndex(
            (t) => t.schema_name === ch.schema_name && t.table_name === ch.table_name,
          );
          if (tblIdx >= 0) {
            const tbl = definition.tables[tblIdx]!;
            tbl.columns = tbl.columns.filter((c) => c.column !== ch.column_name);
            for (const row of tbl.rows ?? []) {
              if (row.column_overrides && ch.column_name in row.column_overrides) {
                delete row.column_overrides[ch.column_name];
              }
            }
            if (tbl.columns.length === 0) {
              definition.tables.splice(tblIdx, 1);
            }
          }
        } else if (ch.change_kind === 'table_removed') {
          definition.tables = definition.tables.filter(
            (t) => !(t.schema_name === ch.schema_name && t.table_name === ch.table_name),
          );
        } else if (ch.column_name) {
          const ov = overridesByCol.get(`${ch.schema_name}.${ch.table_name}.${ch.column_name}`);
          if (ov) {
            const tbl = definition.tables.find(
              (t) => t.schema_name === ch.schema_name && t.table_name === ch.table_name,
            );
            const col = tbl?.columns.find((c) => c.column === ch.column_name);
            if (col) {
              col.action = ov.action;
              if (ov.classification) col.classification = ov.classification;
              if (ov.key_name !== undefined) col.key_name = ov.key_name;
              if (ov.transform_params !== undefined) col.transform_params = ov.transform_params;
            }
          }
        }
      }

      const problem = validatePolicyDefinition(policy.environment, definition);
      if (problem) throw validation(problem);

      policy.latest_version += 1;
      policy.latest_version_state = 'draft';
      const created = {
        id: nextMockId(MOCK_ID_KIND.policyVersion),
        policy_id: policy.id,
        version: policy.latest_version,
        definition,
        definition_hash: definitionHash(definition),
        state: 'draft' as const,
        author_id: caller.id,
        created_at: new Date().toISOString(),
        submitted_at: null,
        finalized_at: null,
      };
      state.policyVersions.push(created);

      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'schema_change.apply_to_draft',
        resource_kind: 'policy_version',
        resource_id: created.id,
        metadata: {
          policy_id: policy.id,
          policy_name: policy.name,
          version: created.version,
          base_version: baseVersion,
          definition_hash: created.definition_hash,
          schema_change_ids: dedupedIds,
        },
      });

      emitMockEvent(caller, {
        kind: 'policy_version_created',
        resourceKind: 'policy_version',
        resourceId: created.id,
        parentId: policy.id,
        summary: `${caller.username} staged draft policy "${policy.name}" v${created.version} from ${dedupedIds.length} schema ${dedupedIds.length === 1 ? 'change' : 'changes'}`,
        severity: 'info',
      });

      return {
        policy_id: policy.id,
        policy_name: policy.name,
        base_version: baseVersion,
        draft_version: enrichMockPolicyVersion(created),
        applied_schema_change_ids: dedupedIds,
      };
    },
    { status: 201 },
  ),

  // --- pipelines and runs ---------------------------------------------------------------------
  route('get', '/pipeline-tags', ({ caller }) => {
    requirePermission(caller, 'catalog:read');
    return [...state.pipelineTags].sort(
      (a, b) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
    );
  }),
  route(
    'post',
    '/pipeline-tags',
    async ({ request, caller }) => {
      requirePermission(caller, 'pipelines:manage');
      const body = await jsonBody<CreatePipelineTagRequest>(request);
      const trimmedName = body.name?.trim() ?? '';
      if (!trimmedName) throw validation('pipeline tag name must be non-empty');
      if (trimmedName.length > 40) {
        throw validation('pipeline tag name must be at most 40 characters');
      }
      const allowedColors: readonly PipelineTagColor[] = [
        'blue',
        'purple',
        'emerald',
        'amber',
        'rose',
        'slate',
      ];
      if (!allowedColors.includes(body.color)) {
        throw validation('invalid pipeline tag color');
      }
      const lower = trimmedName.toLowerCase();
      if (state.pipelineTags.some((t) => t.name.toLowerCase() === lower)) {
        throw conflict(`pipeline tag \`${trimmedName}\` already exists`);
      }
      const created: PipelineTag = {
        id: nextMockId(MOCK_ID_KIND.pipelineTag),
        name: trimmedName,
        color: body.color,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.pipelineTags.push(created);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'pipeline_tag.create',
        resource_kind: 'pipeline_tag',
        resource_id: created.id,
        metadata: { name: created.name, color: created.color },
      });
      emitMockEvent(caller, {
        kind: 'pipeline_updated',
        resourceKind: 'pipeline_tag',
        resourceId: created.id,
        summary: `${caller.username} created pipeline tag "${created.name}"`,
        severity: 'success',
      });
      return created;
    },
    { status: 201 },
  ),
  route('patch', '/pipeline-tags/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'pipelines:manage');
    const tagId = params.id ?? '';
    const existing = state.pipelineTags.find((t) => t.id === tagId);
    if (!existing) throw notFound('pipeline_tag', tagId);
    const body = await jsonBody<UpdatePipelineTagRequest>(request);
    if (body.name !== undefined) {
      const trimmed = body.name.trim();
      if (!trimmed) throw validation('pipeline tag name must be non-empty');
      if (trimmed.length > 40) {
        throw validation('pipeline tag name must be at most 40 characters');
      }
      const lower = trimmed.toLowerCase();
      if (state.pipelineTags.some((t) => t.id !== tagId && t.name.toLowerCase() === lower)) {
        throw conflict(`pipeline tag \`${trimmed}\` already exists`);
      }
      existing.name = trimmed;
    }
    if (body.color !== undefined) {
      existing.color = body.color;
    }
    for (const pipe of state.pipelines) {
      if (pipe.tags.some((t) => t.id === tagId)) {
        pipe.tags = pipe.tags
          .map((t) => (t.id === tagId ? { ...existing } : t))
          .sort(
            (a, b) =>
              a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
          );
      }
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'pipeline_tag.update',
      resource_kind: 'pipeline_tag',
      resource_id: existing.id,
      metadata: { name: existing.name, color: existing.color },
    });
    emitMockEvent(caller, {
      kind: 'pipeline_updated',
      resourceKind: 'pipeline_tag',
      resourceId: existing.id,
      summary: `${caller.username} updated pipeline tag "${existing.name}"`,
      severity: 'info',
    });
    return { ...existing };
  }),
  route('delete', '/pipeline-tags/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'pipelines:manage');
    const tagId = params.id ?? '';
    const idx = state.pipelineTags.findIndex((t) => t.id === tagId);
    const removed = idx === -1 ? undefined : state.pipelineTags[idx];
    if (!removed) throw notFound('pipeline_tag', tagId);
    state.pipelineTags.splice(idx, 1);
    for (const pipe of state.pipelines) {
      pipe.tags = pipe.tags.filter((t) => t.id !== tagId);
    }
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'pipeline_tag.delete',
      resource_kind: 'pipeline_tag',
      resource_id: tagId,
      metadata: { name: removed.name, color: removed.color },
    });
    emitMockEvent(caller, {
      kind: 'pipeline_updated',
      resourceKind: 'pipeline_tag',
      resourceId: tagId,
      summary: `${caller.username} deleted pipeline tag "${removed.name}"`,
      severity: 'warning',
    });
    return { tag_id: tagId, deleted: true };
  }),
  route('get', '/pipelines', ({ request, caller }) => {
    requirePermission(caller, 'catalog:read');
    const url = new URL(request.url);
    return filterMockPipelines(url).map((p) => decorateMockPipeline(p));
  }),
  route('get', '/pipelines/health-summary', ({ request, caller }) => {
    requirePermission(caller, 'catalog:read');
    const url = new URL(request.url);
    const matching = filterMockPipelines(url);
    const counts: PipelineHealthCounts = {
      total: 0,
      failing: 0,
      running: 0,
      healthy: 0,
      paused: 0,
      never_run: 0,
    };
    const items: PipelineHealthItem[] = [];
    for (const p of matching) {
      const recentRunsDesc = state.runs
        .filter((r) => r.pipeline_id === p.id)
        .slice()
        .sort((a, b) => {
          const cmp = Date.parse(b.started_at) - Date.parse(a.started_at);
          return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
        });
      const healthStatus = classifyMockPipelineHealth(p, recentRunsDesc);
      counts.total += 1;
      counts[healthStatus] += 1;
      const recentRuns: PipelineHealthRunOutcome[] = recentRunsDesc
        .slice(0, 8)
        .reverse()
        .map((r) => ({
          run_id: r.id,
          status: r.status,
          started_at: r.started_at,
          finished_at: r.finished_at ?? null,
        }));
      const latest = recentRuns.at(-1);
      items.push({
        pipeline_id: p.id,
        health_status: healthStatus,
        recent_runs: recentRuns,
        latest_run_at: latest ? (latest.finished_at ?? latest.started_at) : null,
        latest_run_status: latest ? latest.status : null,
        consecutive_failures: p.consecutive_failures,
      });
    }
    const response: WorkspacePipelineHealthSummaryResponse = {
      counts,
      pipelines: items,
    };
    return response;
  }),
  route('post', '/pipelines/bulk-schedule', async ({ request, caller }) => {
    requirePermission(caller, 'pipelines:manage');
    const body = await jsonBody<BulkPipelineScheduleRequest>(request);
    if (!Array.isArray(body.pipeline_ids) || body.pipeline_ids.length === 0) {
      throw validation('pipeline_ids must contain at least one pipeline ID');
    }
    const seen = new Set<string>();
    const uniqueIds: string[] = [];
    for (const id of body.pipeline_ids) {
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    const updated: Pipeline[] = [];
    const skipped: BulkPipelineScheduleSkipped[] = [];
    const errors: BulkPipelineScheduleError[] = [];

    for (const pipelineId of uniqueIds) {
      const pipe = state.pipelines.find((p) => p.id === pipelineId);
      if (!pipe) {
        errors.push({
          pipeline_id: pipelineId,
          code: 'not_found',
          message: `pipeline \`${pipelineId}\` not found`,
        });
        continue;
      }
      const entries: PipelineScheduleEntry[] =
        pipe.schedules && pipe.schedules.length > 0
          ? pipe.schedules
          : pipe.schedule_cron
            ? [
                {
                  id: nextMockId(MOCK_ID_KIND.pipeline),
                  label: null,
                  cron: pipe.schedule_cron,
                  timezone: pipe.schedule_timezone ?? null,
                  enabled: pipe.schedule_enabled,
                  next_run_at: pipe.next_run_at ?? null,
                  last_scheduled_at: pipe.last_scheduled_at ?? null,
                },
              ]
            : [];
      if (entries.length === 0) {
        skipped.push({
          pipeline_id: pipelineId,
          reason: 'manual-only pipeline has no cron schedule',
        });
        continue;
      }
      const alreadyInTargetState = body.schedule_enabled
        ? entries.every((entry) => entry.enabled)
        : entries.every((entry) => !entry.enabled);
      if (alreadyInTargetState) {
        skipped.push({
          pipeline_id: pipelineId,
          reason: body.schedule_enabled
            ? 'schedule is already active'
            : 'schedule is already paused',
        });
        continue;
      }
      if (body.schedule_enabled) {
        const boundPolicy = state.policies.find((p) => p.id === pipe.policy_id);
        if (boundPolicy?.archived_at) {
          errors.push({
            pipeline_id: pipelineId,
            code: 'conflict',
            message: `cannot resume schedule for pipeline \`${pipe.name}\`: bound policy \`${boundPolicy.name}\` is archived`,
          });
          continue;
        }
        const nextEntries: PipelineScheduleEntry[] = [];
        let cronErr: string | null = null;
        for (const entry of entries) {
          const validated = validateCronExpression(entry.cron, new Date(), entry.timezone ?? null);
          if (!validated.valid) {
            cronErr = validated.error;
            break;
          }
          nextEntries.push({
            ...entry,
            enabled: true,
            next_run_at: validated.nextRunIso,
          });
        }
        if (cronErr) {
          errors.push({
            pipeline_id: pipelineId,
            code: 'bad_request',
            message: cronErr,
          });
          continue;
        }
        pipe.schedules = nextEntries;
        const earliest = [...nextEntries]
          .filter((e) => e.enabled)
          .sort((a, b) => (a.next_run_at ?? '').localeCompare(b.next_run_at ?? ''))[0];
        pipe.schedule_cron = earliest?.cron ?? null;
        pipe.schedule_timezone = earliest?.timezone ?? null;
        pipe.schedule_enabled = true;
        pipe.next_run_at = earliest?.next_run_at ?? null;
        pipe.consecutive_failures = 0;
        pipe.first_failure_at = null;
        pipe.failure_warning_sent_at = null;
        pipe.auto_disabled_at = null;
        pipe.auto_disable_reason = null;
      } else {
        pipe.schedules = entries.map((entry) => ({
          ...entry,
          enabled: false,
          next_run_at: null,
        }));
        pipe.schedule_cron = pipe.schedules[0]?.cron ?? null;
        pipe.schedule_timezone = pipe.schedules[0]?.timezone ?? null;
        pipe.schedule_enabled = false;
        pipe.next_run_at = null;
      }
      updated.push({ ...pipe });
    }

    if (updated.length > 0) {
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'pipeline.schedule.bulk_update',
        resource_kind: 'pipeline',
        resource_id: 'bulk',
        metadata: {
          schedule_enabled: body.schedule_enabled,
          updated_ids: updated.map((p) => p.id),
          skipped_ids: skipped.map((s) => s.pipeline_id),
          error_ids: errors.map((e) => e.pipeline_id),
          updated_count: updated.length,
          skipped_count: skipped.length,
          error_count: errors.length,
        },
      });
      for (const pipe of updated) {
        emitMockEvent(caller, {
          kind: 'pipeline_updated',
          resourceKind: 'pipeline',
          resourceId: pipe.id,
          summary: `${caller.username} ${body.schedule_enabled ? 'resumed' : 'paused'} schedule on pipeline "${pipe.name}" (bulk)`,
          severity: 'info',
        });
      }
    }

    return { updated, skipped, errors };
  }),
  route('get', '/pipelines/{id}/export', async ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const id = params.id ?? '';
    const pipe = state.pipelines.find((p) => p.id === id);
    if (!pipe) throw notFound('pipeline', id);
    const conn = state.connections.find((c) => c.id === pipe.connection_id);
    const sink = state.sinks.find((s) => s.id === pipe.sink_id);
    const pol = state.policies.find((p) => p.id === pipe.policy_id);
    const exportedSchedules =
      pipe.schedules && pipe.schedules.length > 0
        ? pipe.schedules.map((s) => ({
            label: s.label ?? null,
            cron: s.cron,
            timezone: s.timezone ?? null,
            enabled: s.enabled,
          }))
        : pipe.schedule_cron
          ? [
              {
                label: null,
                cron: pipe.schedule_cron,
                timezone: pipe.schedule_timezone ?? null,
                enabled: pipe.schedule_enabled,
              },
            ]
          : [];
    const exported: PipelineExport = {
      export_version: '1',
      pipeline: {
        name: pipe.name,
        connection_id: pipe.connection_id,
        sink_id: pipe.sink_id,
        policy_id: pipe.policy_id,
        policy_version: pipe.policy_version,
        target_mode: pipe.target_mode,
        drift_policy: pipe.drift_policy,
        pre_run_freshness_check_enabled: pipe.pre_run_freshness_check_enabled,
        pre_run_freshness_limit_secs: pipe.pre_run_freshness_limit_secs,
        backfill_new_columns: Boolean(pipe.backfill_new_columns),
        schedule_cron: pipe.schedule_cron ?? null,
        schedule_timezone: pipe.schedule_timezone ?? null,
        schedule_enabled: pipe.schedule_enabled,
        schedules: exportedSchedules,
        failure_warning_count: pipe.failure_warning_count ?? null,
        failure_warning_window_hours: pipe.failure_warning_window_hours,
        failure_auto_disable_count: pipe.failure_auto_disable_count ?? null,
        failure_auto_disable_window_hours: pipe.failure_auto_disable_window_hours,
        post_job_scripts: (pipe.post_job_scripts ?? []).map((s) => ({
          name: s.name,
          sql: s.sql,
          enabled: s.enabled,
          timeout_secs: s.timeout_secs,
          on_failure: s.on_failure,
        })),
        retry_max_attempts: pipe.retry_max_attempts,
        retry_initial_delay_secs: pipe.retry_initial_delay_secs,
        retry_max_delay_secs: pipe.retry_max_delay_secs,
        retry_backoff_multiplier: pipe.retry_backoff_multiplier,
        max_concurrent_partitions: pipe.max_concurrent_partitions ?? null,
        run_timeout_secs: pipe.run_timeout_secs ?? null,
        partition_timeout_secs: pipe.partition_timeout_secs ?? null,
        stall_timeout_secs: pipe.stall_timeout_secs ?? null,
        memory_limit_bytes: pipe.memory_limit_bytes ?? null,
        destination_namespace_mode: pipe.destination_namespace_mode,
        destination_namespace_format: pipe.destination_namespace_format ?? null,
        destination_table_prefix: pipe.destination_table_prefix ?? null,
        include_destination_metadata_columns: Boolean(pipe.include_destination_metadata_columns),
        dead_letter_policy: pipe.dead_letter_policy ?? null,
        tag_ids: (pipe.tags ?? []).map((t) => t.id),
      },
      references: {
        connection_name: conn?.name ?? null,
        sink_name: sink?.name ?? null,
        policy_name: pol?.name ?? null,
        tags: (pipe.tags ?? []).map((t) => ({ id: t.id, name: t.name, color: t.color })),
      },
    };
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'pipeline.export',
      resource_kind: 'pipeline',
      resource_id: pipe.id,
      metadata: {
        export_version: exported.export_version,
        name: exported.pipeline.name,
      },
    });
    return exported;
  }),
  route(
    'post',
    '/pipelines/import',
    async ({ request, caller }) => {
      requirePermission(caller, 'pipelines:manage');
      const body = await jsonBody<ImportPipelineRequest>(request);
      if (!body || typeof body !== 'object' || !body.export || typeof body.export !== 'object') {
        throw badRequest('pipeline import payload must include an export object');
      }
      if (body.export.export_version !== '1') {
        throw badRequest('export_version: unsupported pipeline export version (expected "1")');
      }
      const mode = body.mode ?? 'create';
      if (mode === 'create' && body.target_pipeline_id) {
        throw badRequest('target_pipeline_id: must be omitted when mode is `create`');
      }
      if (mode === 'update' && !body.target_pipeline_id) {
        throw badRequest('target_pipeline_id: required when mode is `update`');
      }

      const cfg = body.export.pipeline;
      if (!cfg || typeof cfg !== 'object') {
        throw badRequest('export.pipeline: missing required pipeline configuration');
      }
      const overrides = body.overrides ?? {};
      const nextName = (overrides.name ?? cfg.name ?? '').trim();
      if (!nextName) {
        throw validation('name: pipeline name must be non-empty');
      }

      const existing =
        mode === 'update'
          ? state.pipelines.find((p) => p.id === body.target_pipeline_id)
          : undefined;
      if (mode === 'update' && !existing) {
        throw notFound('pipeline', body.target_pipeline_id ?? '');
      }
      if (
        existing &&
        state.runs.some(
          (r) =>
            r.pipeline_id === existing.id &&
            (r.status === 'planned' ||
              r.status === 'running' ||
              r.status === 'committing' ||
              r.status === 'post_job'),
        )
      ) {
        throw conflict(`pipeline \`${existing.name}\` cannot be updated while a run is active`);
      }
      if (state.pipelines.some((p) => p.id !== existing?.id && p.name === nextName)) {
        throw conflict(`pipeline \`${nextName}\` already exists`);
      }

      const connectionId = overrides.connection_id ?? cfg.connection_id;
      const sinkId = overrides.sink_id ?? cfg.sink_id;
      const policyId = overrides.policy_id ?? cfg.policy_id;
      const policyVersion = overrides.policy_version ?? cfg.policy_version;
      const targetMode = cfg.target_mode;
      const driftPolicy = cfg.drift_policy;

      if (!state.connections.some((c) => c.id === connectionId)) {
        throw notFound('connection', connectionId);
      }
      if (!state.sinks.some((s) => s.id === sinkId)) {
        throw notFound('sink', sinkId);
      }
      const policy = findPolicy(policyId);
      if (policy.archived_at) {
        throw conflict(`archived policy \`${policy.name}\` cannot be bound to a pipeline`);
      }
      const pv = findVersion(policyId, policyVersion);
      if (pv.state !== 'approved') {
        throw validation(
          `pipeline requires an approved policy version (v${pv.version} is ${pv.state})`,
        );
      }
      if (connectionId !== policy.connection_id) {
        throw validation(
          `pipeline connection_id \`${connectionId}\` does not match policy \`${policy.id}\` connection_id \`${policy.connection_id}\``,
        );
      }
      if (sinkId !== policy.sink_id) {
        throw validation(
          `pipeline sink_id \`${sinkId}\` does not match policy \`${policy.id}\` sink_id \`${policy.sink_id}\``,
        );
      }
      if (targetMode !== policy.target_mode) {
        throw validation(
          `pipeline target_mode \`${targetMode}\` does not match policy \`${policy.id}\` target_mode \`${policy.target_mode}\``,
        );
      }

      const activateSchedule = Boolean(body.activate_schedule);
      const rawScheduleInputs = Array.isArray(cfg.schedules)
        ? cfg.schedules
        : cfg.schedule_cron?.trim()
          ? [
              {
                label: null,
                cron: cfg.schedule_cron.trim(),
                timezone: cfg.schedule_timezone?.trim() || null,
                enabled: activateSchedule,
              },
            ]
          : [];
      if (rawScheduleInputs.length === 0 && activateSchedule) {
        throw badRequest('cannot activate schedule when schedule_cron is not set');
      }
      const allExportedDisabled =
        rawScheduleInputs.length > 0 && rawScheduleInputs.every((s) => s.enabled === false);
      const resolvedSchedules: NonNullable<Pipeline['schedules']> = rawScheduleInputs.map(
        (entry) => {
          const entryCron = entry.cron.trim();
          const entryTz = entry.timezone?.trim() || null;
          if (entryTz && !isValidTimeZone(entryTz)) {
            throw badRequest(`invalid IANA timezone \`${entryTz}\``);
          }
          const validated = validateCronExpression(entryCron, new Date(), entryTz);
          if (!validated.valid) throw badRequest(validated.error);
          const entryEnabled = activateSchedule
            ? allExportedDisabled
              ? true
              : (entry.enabled ?? true)
            : false;
          return {
            id: crypto.randomUUID(),
            label: entry.label?.trim() || null,
            cron: validated.normalized,
            timezone: entryTz,
            enabled: entryEnabled,
            next_run_at: entryEnabled ? validated.nextRunIso : null,
            last_scheduled_at: null,
          };
        },
      );
      const earliestEnabled = resolvedSchedules
        .filter((s) => s.enabled && s.next_run_at)
        .sort((a, b) => (a.next_run_at ?? '').localeCompare(b.next_run_at ?? ''))[0];
      const primarySchedule = earliestEnabled ?? resolvedSchedules[0] ?? null;
      const rawCron = primarySchedule?.cron ?? null;
      const rawTz = primarySchedule?.timezone ?? null;
      const anyScheduleEnabled = Boolean(earliestEnabled);
      const nextRunAt = earliestEnabled?.next_run_at ?? null;

      const requestedTagIds = overrides.tag_ids ?? cfg.tag_ids ?? [];
      const resolvedTags = requestedTagIds.map((tagId) => {
        const tag = state.pipelineTags.find((t) => t.id === tagId);
        if (!tag) throw notFound('pipeline_tag', tagId);
        return { ...tag };
      });

      const nowIso = new Date().toISOString();
      const postJobScripts = (cfg.post_job_scripts ?? []).map((s) => ({
        id: s.id ?? crypto.randomUUID(),
        name: s.name,
        sql: s.sql,
        enabled: s.enabled ?? true,
        timeout_secs: s.timeout_secs ?? 60,
        on_failure: s.on_failure ?? 'fail_run',
      }));

      const importedMemoryLimitBytes = cfg.memory_limit_bytes ?? null;
      if (
        importedMemoryLimitBytes !== null &&
        (!Number.isInteger(importedMemoryLimitBytes) ||
          importedMemoryLimitBytes < 1_048_576 ||
          importedMemoryLimitBytes > 4_294_967_295)
      ) {
        throw validation('memory_limit_bytes must be between 1048576 and 4294967295');
      }

      const nextPipe: Pipeline = {
        id: existing ? existing.id : crypto.randomUUID(),
        name: nextName,
        connection_id: connectionId,
        sink_id: sinkId,
        policy_id: policyId,
        policy_version: policyVersion,
        target_mode: targetMode,
        drift_policy: driftPolicy,
        pre_run_freshness_check_enabled: cfg.pre_run_freshness_check_enabled ?? false,
        pre_run_freshness_limit_secs: cfg.pre_run_freshness_limit_secs ?? 900,
        backfill_new_columns: cfg.backfill_new_columns ?? false,
        pending_freshness_discovery_job_id: null,
        pending_freshness_scheduled_for: null,
        pending_freshness_snapshot_at: null,
        schedule_cron: rawCron,
        schedule_timezone: rawTz,
        schedule_enabled: anyScheduleEnabled,
        next_run_at: nextRunAt,
        last_scheduled_at: existing?.last_scheduled_at ?? null,
        schedules: resolvedSchedules,
        consecutive_failures: existing?.consecutive_failures ?? 0,
        first_failure_at: existing?.first_failure_at ?? null,
        failure_warning_sent_at: existing?.failure_warning_sent_at ?? null,
        auto_disabled_at:
          anyScheduleEnabled || !rawCron ? null : (existing?.auto_disabled_at ?? null),
        auto_disable_reason:
          anyScheduleEnabled || !rawCron ? null : (existing?.auto_disable_reason ?? null),
        failure_warning_count:
          cfg.failure_warning_count === undefined ? 2 : cfg.failure_warning_count,
        failure_warning_window_hours: cfg.failure_warning_window_hours ?? 96,
        failure_auto_disable_count:
          cfg.failure_auto_disable_count === undefined ? 5 : cfg.failure_auto_disable_count,
        failure_auto_disable_window_hours: cfg.failure_auto_disable_window_hours ?? 168,
        post_job_scripts: postJobScripts,
        retry_max_attempts: cfg.retry_max_attempts ?? 5,
        retry_initial_delay_secs: cfg.retry_initial_delay_secs ?? 10,
        retry_max_delay_secs: cfg.retry_max_delay_secs ?? 300,
        retry_backoff_multiplier: cfg.retry_backoff_multiplier ?? 2.0,
        max_concurrent_partitions: cfg.max_concurrent_partitions ?? null,
        run_timeout_secs: cfg.run_timeout_secs ?? null,
        partition_timeout_secs: cfg.partition_timeout_secs ?? null,
        stall_timeout_secs: cfg.stall_timeout_secs ?? null,
        memory_limit_bytes: cfg.memory_limit_bytes ?? null,
        destination_namespace_mode: cfg.destination_namespace_mode ?? 'destination_defined',
        destination_namespace_format: cfg.destination_namespace_format ?? null,
        destination_table_prefix: cfg.destination_table_prefix ?? null,
        include_destination_metadata_columns: Boolean(cfg.include_destination_metadata_columns),
        dead_letter_policy:
          cfg.dead_letter_policy === undefined
            ? (existing?.dead_letter_policy ?? { mode: 'fail_partition' })
            : (cfg.dead_letter_policy ?? { mode: 'fail_partition' }),
        tags: resolvedTags,
        created_by: existing?.created_by ?? caller.id,
        created_at: existing?.created_at ?? nowIso,
      };

      if (existing) {
        const idx = state.pipelines.findIndex((p) => p.id === existing.id);
        if (idx !== -1) state.pipelines[idx] = nextPipe;
      } else {
        state.pipelines.push(nextPipe);
      }

      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'pipeline.import',
        resource_kind: 'pipeline',
        resource_id: nextPipe.id,
        metadata: {
          mode,
          export_version: body.export.export_version,
          name: nextPipe.name,
          policy_id: nextPipe.policy_id,
          policy_version: nextPipe.policy_version,
          schedule_enabled: nextPipe.schedule_enabled,
        },
      });
      emitMockEvent(caller, {
        kind: mode === 'create' ? 'pipeline_created' : 'pipeline_updated',
        resourceKind: 'pipeline',
        resourceId: nextPipe.id,
        summary:
          mode === 'create'
            ? `${caller.username} imported pipeline "${nextPipe.name}"`
            : `${caller.username} updated pipeline "${nextPipe.name}" via JSON import`,
        severity: mode === 'create' ? 'success' : 'info',
      });
      return nextPipe;
    },
    { status: 201 },
  ),
  route(
    'post',
    '/pipelines/{id}/clone',
    async ({ request, params, caller }) => {
      requirePermission(caller, 'pipelines:manage');
      const sourceId = params.id ?? '';
      const source = state.pipelines.find((p) => p.id === sourceId);
      if (!source) throw notFound('pipeline', sourceId);

      const body = await jsonBody<ClonePipelineRequest>(request);
      const trimmedName = body.name?.trim() ?? '';
      if (!trimmedName) throw validation('pipeline name must be non-empty');
      if (state.pipelines.some((p) => p.name === trimmedName)) {
        throw conflict(`pipeline \`${trimmedName}\` already exists`);
      }

      const connectionId = body.connection_id ?? source.connection_id;
      const sinkId = body.sink_id ?? source.sink_id;
      const policyId = body.policy_id ?? source.policy_id;
      const policyVersion = body.policy_version ?? source.policy_version;
      const targetMode = body.target_mode ?? source.target_mode;
      const driftPolicy = body.drift_policy ?? source.drift_policy;

      if (!state.connections.some((c) => c.id === connectionId)) {
        throw notFound('connection', connectionId);
      }
      if (!state.sinks.some((s) => s.id === sinkId)) {
        throw notFound('sink', sinkId);
      }
      const policy = findPolicy(policyId);
      if (policy.archived_at) {
        throw conflict(`archived policy \`${policy.name}\` cannot be bound to a pipeline`);
      }
      const pv = findVersion(policyId, policyVersion);
      if (pv.state !== 'approved') {
        throw validation(
          `pipeline requires an approved policy version (v${pv.version} is ${pv.state})`,
        );
      }
      if (connectionId !== policy.connection_id) {
        throw validation(
          `pipeline connection_id \`${connectionId}\` does not match policy \`${policy.id}\` connection_id \`${policy.connection_id}\``,
        );
      }
      if (sinkId !== policy.sink_id) {
        throw validation(
          `pipeline sink_id \`${sinkId}\` does not match policy \`${policy.id}\` sink_id \`${policy.sink_id}\``,
        );
      }
      if (targetMode !== policy.target_mode) {
        throw validation(
          `pipeline target_mode \`${targetMode}\` does not match policy \`${policy.id}\` target_mode \`${policy.target_mode}\``,
        );
      }

      const desiredEnabled = body.schedule_enabled ?? false;
      let clonedSchedules: PipelineScheduleEntry[];
      if (Array.isArray(body.schedules)) {
        if (body.schedules.length === 0 && desiredEnabled) {
          throw badRequest('cannot enable schedule without a cron expression');
        }
        const anyInputEnabled = body.schedules.some((input) => Boolean(input.enabled));
        clonedSchedules = resolveMockScheduleEntries(
          body.schedules.map((input) => ({
            ...input,
            id: undefined,
            enabled: desiredEnabled ? (anyInputEnabled ? Boolean(input.enabled) : true) : false,
          })),
          [],
          true,
        );
      } else if (
        !Object.hasOwn(body, 'schedule_cron') &&
        !Object.hasOwn(body, 'schedule_timezone') &&
        (source.schedules?.length ?? 0) > 0
      ) {
        clonedSchedules = (source.schedules ?? []).map((entry) => {
          let entryNextRunAt: string | null = null;
          if (desiredEnabled) {
            const validated = validateCronExpression(
              entry.cron,
              new Date(),
              entry.timezone ?? null,
            );
            if (!validated.valid) throw badRequest(validated.error);
            entryNextRunAt = validated.nextRunIso;
          }
          return {
            id: nextMockId(MOCK_ID_KIND.pipeline),
            label: entry.label ?? null,
            cron: entry.cron,
            timezone: entry.timezone ?? null,
            enabled: desiredEnabled,
            next_run_at: entryNextRunAt,
            last_scheduled_at: null,
          };
        });
      } else {
        let nextCron = source.schedule_cron;
        let nextTimezone = source.schedule_timezone ?? null;
        if (Object.hasOwn(body, 'schedule_timezone')) {
          const rawTz = body.schedule_timezone;
          if (rawTz === null || rawTz === undefined || rawTz.trim() === '') {
            nextTimezone = null;
          } else {
            const trimmedTz = rawTz.trim();
            if (!isValidTimeZone(trimmedTz)) {
              throw badRequest(`invalid IANA timezone \`${trimmedTz}\``);
            }
            nextTimezone = trimmedTz;
          }
        }
        if (Object.hasOwn(body, 'schedule_cron')) {
          const raw = body.schedule_cron;
          if (raw === null || raw === undefined || raw.trim() === '') {
            nextCron = null;
            nextTimezone = null;
          } else {
            const validated = validateCronExpression(raw, new Date(), nextTimezone);
            if (!validated.valid) throw badRequest(validated.error);
            nextCron = validated.normalized;
          }
        }
        if (desiredEnabled && !nextCron) {
          throw badRequest('cannot enable schedule without a cron expression');
        }
        let nextRunAt: string | null = null;
        if (desiredEnabled && nextCron) {
          const validated = validateCronExpression(nextCron, new Date(), nextTimezone);
          if (!validated.valid) throw badRequest(validated.error);
          nextRunAt = validated.nextRunIso;
        }
        clonedSchedules = nextCron
          ? [
              {
                id: nextMockId(MOCK_ID_KIND.pipeline),
                label: null,
                cron: nextCron,
                timezone: nextTimezone,
                enabled: desiredEnabled,
                next_run_at: nextRunAt,
                last_scheduled_at: null,
              },
            ]
          : [];
      }
      const projectedCloneSchedule = projectMockSchedules(clonedSchedules);

      const preRunFreshnessLimitSecs =
        body.pre_run_freshness_limit_secs ?? source.pre_run_freshness_limit_secs;
      if (
        !Number.isInteger(preRunFreshnessLimitSecs) ||
        preRunFreshnessLimitSecs < 60 ||
        preRunFreshnessLimitSecs > 86400
      ) {
        throw validation('pre_run_freshness_limit_secs must be between 60 and 86400');
      }
      const preRunFreshnessCheckEnabled =
        body.pre_run_freshness_check_enabled ?? source.pre_run_freshness_check_enabled;
      const backfillNewColumns = body.backfill_new_columns ?? Boolean(source.backfill_new_columns);
      const sink = state.sinks.find((s) => s.id === sinkId);
      const nextDestMode = body.destination_namespace_mode ?? source.destination_namespace_mode;
      const nextDestFormat = Object.hasOwn(body, 'destination_namespace_format')
        ? body.destination_namespace_format?.trim() || null
        : (source.destination_namespace_format ?? null);
      const nextDestPrefix = Object.hasOwn(body, 'destination_table_prefix')
        ? body.destination_table_prefix?.trim() || null
        : (source.destination_table_prefix ?? null);
      const namingValidation = validateDestinationNamingDraft(
        {
          mode: nextDestMode,
          format: nextDestMode === 'custom' ? (nextDestFormat ?? '') : '',
          tablePrefix: nextDestPrefix ?? '',
        },
        pv.definition.tables.map((t) => ({
          schema_name: t.schema_name,
          table_name: t.table_name,
        })),
        sinkDefaultNamespace(sink),
        sinkKindFromRecord(sink),
      );
      if (!namingValidation.isValid) {
        throw badRequest(
          namingValidation.formatError ??
            namingValidation.prefixError ??
            namingValidation.rowErrors[0] ??
            'invalid destination naming configuration',
        );
      }

      const cloned: Pipeline = {
        id: nextMockId(MOCK_ID_KIND.pipeline),
        name: trimmedName,
        connection_id: connectionId,
        sink_id: sinkId,
        policy_id: policyId,
        policy_version: policyVersion,
        target_mode: targetMode,
        drift_policy: driftPolicy,
        pre_run_freshness_check_enabled: preRunFreshnessCheckEnabled,
        pre_run_freshness_limit_secs: preRunFreshnessLimitSecs,
        backfill_new_columns: backfillNewColumns,
        pending_freshness_discovery_job_id: null,
        pending_freshness_scheduled_for: null,
        pending_freshness_snapshot_at: null,
        schedule_cron: projectedCloneSchedule.schedule_cron,
        schedule_timezone: projectedCloneSchedule.schedule_timezone,
        schedule_enabled: projectedCloneSchedule.schedule_enabled,
        next_run_at: projectedCloneSchedule.next_run_at,
        last_scheduled_at: null,
        schedules: clonedSchedules,
        consecutive_failures: 0,
        first_failure_at: null,
        failure_warning_sent_at: null,
        auto_disabled_at: null,
        auto_disable_reason: null,
        failure_warning_count: source.failure_warning_count,
        failure_warning_window_hours: source.failure_warning_window_hours,
        failure_auto_disable_count: source.failure_auto_disable_count,
        failure_auto_disable_window_hours: source.failure_auto_disable_window_hours,
        post_job_scripts: source.post_job_scripts.map((s) => ({ ...s })),
        retry_max_attempts: source.retry_max_attempts,
        retry_initial_delay_secs: source.retry_initial_delay_secs,
        retry_max_delay_secs: source.retry_max_delay_secs,
        retry_backoff_multiplier: source.retry_backoff_multiplier,
        max_concurrent_partitions: source.max_concurrent_partitions ?? null,
        run_timeout_secs: source.run_timeout_secs ?? null,
        partition_timeout_secs: source.partition_timeout_secs ?? null,
        stall_timeout_secs: source.stall_timeout_secs ?? null,
        memory_limit_bytes: source.memory_limit_bytes ?? null,
        dead_letter_policy:
          body.dead_letter_policy === undefined
            ? (source.dead_letter_policy ?? { mode: 'fail_partition' })
            : (body.dead_letter_policy ?? { mode: 'fail_partition' }),
        destination_namespace_mode: nextDestMode,
        destination_namespace_format: nextDestMode === 'custom' ? nextDestFormat : null,
        destination_table_prefix: nextDestPrefix,
        include_destination_metadata_columns:
          body.include_destination_metadata_columns ??
          Boolean(source.include_destination_metadata_columns),
        tags: resolveMockPipelineTags(state, body.tag_ids ?? source.tags.map((t) => t.id)),
        parent_pipeline_id: body.link_to_parent ? sourceId : null,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.pipelines.push(cloned);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'pipeline.clone',
        resource_kind: 'pipeline',
        resource_id: cloned.id,
        metadata: {
          name: cloned.name,
          source_pipeline_id: sourceId,
          policy_id: cloned.policy_id,
          policy_version: cloned.policy_version,
          drift_policy: cloned.drift_policy,
          schedule_cron: cloned.schedule_cron,
          schedule_enabled: cloned.schedule_enabled,
        },
      });
      emitMockEvent(caller, {
        kind: 'pipeline_created',
        resourceKind: 'pipeline',
        resourceId: cloned.id,
        summary: `${caller.username} cloned pipeline "${cloned.name}"`,
        severity: 'success',
      });
      return cloned;
    },
    { status: 201 },
  ),
  route(
    'post',
    '/pipelines',
    async ({ request, caller }) => {
      requirePermission(caller, 'pipelines:manage');
      const body = await jsonBody<CreatePipelineRequest>(request);
      if (!body.name?.trim()) throw validation('pipeline name must be non-empty');
      const policy = findPolicy(body.policy_id);
      const pv = findVersion(body.policy_id, body.policy_version);
      if (pv.state !== 'approved') {
        throw validation(
          `pipeline must reference an approved policy version (v${pv.version} is ${pv.state})`,
        );
      }
      let resolvedSchedules: PipelineScheduleEntry[] = [];
      let normalizedCron: string | null = null;
      let normalizedTimezone: string | null = null;
      let scheduleEnabled = false;
      let nextRunAt: string | null = null;
      if (Array.isArray(body.schedules)) {
        resolvedSchedules = resolveMockScheduleEntries(body.schedules, []);
        const projected = projectMockSchedules(resolvedSchedules);
        normalizedCron = projected.schedule_cron;
        normalizedTimezone = projected.schedule_timezone;
        scheduleEnabled = projected.schedule_enabled;
        nextRunAt = projected.next_run_at;
      } else {
        const rawTz = body.schedule_timezone?.trim() ?? '';
        if (rawTz && !isValidTimeZone(rawTz)) {
          throw badRequest(`invalid IANA timezone \`${rawTz}\``);
        }
        const trimmedCron = body.schedule_cron?.trim() ?? '';
        if (trimmedCron) {
          normalizedTimezone = rawTz || null;
          const validated = validateCronExpression(trimmedCron, new Date(), normalizedTimezone);
          if (!validated.valid) {
            throw badRequest(validated.error);
          }
          normalizedCron = validated.normalized;
          scheduleEnabled = true;
          nextRunAt = validated.nextRunIso;
          resolvedSchedules = [
            {
              id: nextMockId(MOCK_ID_KIND.pipeline),
              label: null,
              cron: normalizedCron,
              timezone: normalizedTimezone,
              enabled: scheduleEnabled,
              next_run_at: nextRunAt,
              last_scheduled_at: null,
            },
          ];
        }
      }
      const retryMaxAttempts = body.retry_max_attempts ?? 5;
      const retryInitialDelaySecs = body.retry_initial_delay_secs ?? 10;
      const retryMaxDelaySecs = body.retry_max_delay_secs ?? 300;
      const retryBackoffMultiplier = body.retry_backoff_multiplier ?? 2;
      if (retryMaxAttempts < 1 || retryMaxAttempts > 20) {
        throw validation('retry_max_attempts must be between 1 and 20');
      }
      if (retryInitialDelaySecs < 1 || retryInitialDelaySecs > 3600) {
        throw validation('retry_initial_delay_secs must be between 1 and 3600');
      }
      if (retryMaxDelaySecs < retryInitialDelaySecs || retryMaxDelaySecs > 86400) {
        throw validation('retry_max_delay_secs must be between retry_initial_delay_secs and 86400');
      }
      if (
        !Number.isFinite(retryBackoffMultiplier) ||
        retryBackoffMultiplier < 1 ||
        retryBackoffMultiplier > 10
      ) {
        throw validation('retry_backoff_multiplier must be between 1.0 and 10.0');
      }
      const maxConcurrentPartitions = body.max_concurrent_partitions ?? null;
      const runTimeoutSecs = body.run_timeout_secs ?? null;
      const partitionTimeoutSecs = body.partition_timeout_secs ?? null;
      const stallTimeoutSecs = body.stall_timeout_secs ?? null;
      const memoryLimitBytes = body.memory_limit_bytes ?? null;
      if (
        maxConcurrentPartitions !== null &&
        (!Number.isInteger(maxConcurrentPartitions) ||
          maxConcurrentPartitions < 1 ||
          maxConcurrentPartitions > 1000)
      ) {
        throw validation('max_concurrent_partitions must be between 1 and 1000');
      }
      if (
        runTimeoutSecs !== null &&
        (!Number.isInteger(runTimeoutSecs) || runTimeoutSecs < 60 || runTimeoutSecs > 604800)
      ) {
        throw validation('run_timeout_secs must be between 60 and 604800');
      }
      if (
        partitionTimeoutSecs !== null &&
        (!Number.isInteger(partitionTimeoutSecs) ||
          partitionTimeoutSecs < 30 ||
          partitionTimeoutSecs > 86400)
      ) {
        throw validation('partition_timeout_secs must be between 30 and 86400');
      }
      if (
        runTimeoutSecs !== null &&
        partitionTimeoutSecs !== null &&
        partitionTimeoutSecs > runTimeoutSecs
      ) {
        throw validation('partition_timeout_secs must not exceed run_timeout_secs');
      }
      if (
        stallTimeoutSecs !== null &&
        (!Number.isInteger(stallTimeoutSecs) || stallTimeoutSecs < 30 || stallTimeoutSecs > 86400)
      ) {
        throw validation('stall_timeout_secs must be between 30 and 86400');
      }
      if (
        partitionTimeoutSecs !== null &&
        stallTimeoutSecs !== null &&
        stallTimeoutSecs > partitionTimeoutSecs
      ) {
        throw validation('stall_timeout_secs must not exceed partition_timeout_secs');
      }
      if (
        runTimeoutSecs !== null &&
        stallTimeoutSecs !== null &&
        stallTimeoutSecs > runTimeoutSecs
      ) {
        throw validation('stall_timeout_secs must not exceed run_timeout_secs');
      }
      if (
        memoryLimitBytes !== null &&
        (!Number.isInteger(memoryLimitBytes) ||
          memoryLimitBytes < 1_048_576 ||
          memoryLimitBytes > 4_294_967_295)
      ) {
        throw validation('memory_limit_bytes must be between 1048576 and 4294967295');
      }
      const driftPolicy =
        body.drift_policy ?? (policy.environment === 'lower-env' ? 'block_breaking' : 'warn');
      const preRunFreshnessLimitSecs = body.pre_run_freshness_limit_secs ?? 900;
      if (
        !Number.isInteger(preRunFreshnessLimitSecs) ||
        preRunFreshnessLimitSecs < 60 ||
        preRunFreshnessLimitSecs > 86400
      ) {
        throw validation('pre_run_freshness_limit_secs must be between 60 and 86400');
      }
      const preRunFreshnessCheckEnabled =
        body.pre_run_freshness_check_enabled ?? driftPolicy !== 'warn';
      const backfillNewColumns = body.backfill_new_columns ?? false;
      const sink = state.sinks.find((s) => s.id === body.sink_id);
      const destMode =
        body.destination_namespace_mode ??
        defaultNamespaceModeForSink(sink) ??
        'destination_defined';
      const destFormat =
        destMode === 'custom' ? body.destination_namespace_format?.trim() || null : null;
      const destPrefix = body.destination_table_prefix?.trim() || null;
      const namingValidation = validateDestinationNamingDraft(
        {
          mode: destMode,
          format: destFormat ?? '',
          tablePrefix: destPrefix ?? '',
        },
        pv.definition.tables.map((t) => ({
          schema_name: t.schema_name,
          table_name: t.table_name,
        })),
        sinkDefaultNamespace(sink),
        sinkKindFromRecord(sink),
      );
      if (!namingValidation.isValid) {
        throw badRequest(
          namingValidation.formatError ??
            namingValidation.prefixError ??
            namingValidation.rowErrors[0] ??
            'invalid destination naming configuration',
        );
      }
      const created: Pipeline = {
        id: nextMockId(MOCK_ID_KIND.pipeline),
        name: body.name,
        connection_id: body.connection_id,
        policy_id: body.policy_id,
        policy_version: body.policy_version,
        sink_id: body.sink_id,
        target_mode: body.target_mode,
        drift_policy: driftPolicy,
        pre_run_freshness_check_enabled: preRunFreshnessCheckEnabled,
        pre_run_freshness_limit_secs: preRunFreshnessLimitSecs,
        backfill_new_columns: backfillNewColumns,
        pending_freshness_discovery_job_id: null,
        pending_freshness_scheduled_for: null,
        pending_freshness_snapshot_at: null,
        schedule_cron: normalizedCron,
        schedule_timezone: normalizedTimezone,
        schedule_enabled: scheduleEnabled,
        next_run_at: nextRunAt,
        last_scheduled_at: null,
        schedules: resolvedSchedules,
        consecutive_failures: 0,
        first_failure_at: null,
        failure_warning_sent_at: null,
        auto_disabled_at: null,
        auto_disable_reason: null,
        failure_warning_count: 20,
        failure_warning_window_hours: 96,
        failure_auto_disable_count: 30,
        failure_auto_disable_window_hours: 168,
        post_job_scripts: normalizeMockPostJobScripts(body.post_job_scripts ?? []),
        retry_max_attempts: retryMaxAttempts,
        retry_initial_delay_secs: retryInitialDelaySecs,
        retry_max_delay_secs: retryMaxDelaySecs,
        retry_backoff_multiplier: retryBackoffMultiplier,
        max_concurrent_partitions: maxConcurrentPartitions,
        run_timeout_secs: runTimeoutSecs,
        partition_timeout_secs: partitionTimeoutSecs,
        stall_timeout_secs: stallTimeoutSecs,
        memory_limit_bytes: memoryLimitBytes,
        destination_namespace_mode: destMode,
        destination_namespace_format: destFormat,
        destination_table_prefix: destPrefix,
        include_destination_metadata_columns: Boolean(body.include_destination_metadata_columns),
        dead_letter_policy: body.dead_letter_policy ?? { mode: 'fail_partition' },
        tags: resolveMockPipelineTags(state, body.tag_ids ?? []),
        worker_zone: body.worker_zone?.trim().toLowerCase() || null,
        created_by: caller.id,
        created_at: new Date().toISOString(),
      };
      state.pipelines.push(created);
      emitMockEvent(caller, {
        kind: 'pipeline_created',
        resourceKind: 'pipeline',
        resourceId: created.id,
        summary: `${caller.username} created pipeline "${created.name}"`,
        severity: 'success',
      });
      return created;
    },
    { status: 201 },
  ),
  route('patch', '/pipelines/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'pipelines:manage');
    const pipelineId = params.id ?? '';
    const existing = state.pipelines.find((p) => p.id === pipelineId);
    if (!existing) throw notFound('pipeline', pipelineId);

    const activeRun = state.runs.find(
      (r) =>
        r.pipeline_id === pipelineId &&
        (r.status === 'planned' ||
          r.status === 'running' ||
          r.status === 'committing' ||
          r.status === 'post_job'),
    );
    if (activeRun) {
      throw conflict(
        `pipeline \`${existing.name}\` cannot be updated while run \`${activeRun.id}\` is ${activeRun.status}`,
      );
    }

    const body = await jsonBody<UpdatePipelineRequest>(request);
    let nextName = existing.name;
    if (body.name !== undefined) {
      const trimmed = body.name.trim();
      if (!trimmed) throw validation('pipeline name must be non-empty');
      if (state.pipelines.some((p) => p.id !== pipelineId && p.name === trimmed)) {
        throw conflict(`pipeline \`${trimmed}\` already exists`);
      }
      nextName = trimmed;
    }

    const nextConnectionId = body.connection_id ?? existing.connection_id;
    const nextSinkId = body.sink_id ?? existing.sink_id;
    const nextPolicyId = body.policy_id ?? existing.policy_id;
    const nextPolicyVersion = body.policy_version ?? existing.policy_version;
    const nextTargetMode = body.target_mode ?? existing.target_mode;
    const nextDriftPolicy = body.drift_policy ?? existing.drift_policy;
    const nextPreRunFreshnessCheckEnabled =
      body.pre_run_freshness_check_enabled ?? existing.pre_run_freshness_check_enabled;
    const nextPreRunFreshnessLimitSecs =
      body.pre_run_freshness_limit_secs ?? existing.pre_run_freshness_limit_secs;
    const nextBackfillNewColumns =
      body.backfill_new_columns ?? Boolean(existing.backfill_new_columns);
    if (
      !Number.isInteger(nextPreRunFreshnessLimitSecs) ||
      nextPreRunFreshnessLimitSecs < 60 ||
      nextPreRunFreshnessLimitSecs > 86400
    ) {
      throw validation('pre_run_freshness_limit_secs must be between 60 and 86400');
    }
    let nextSchedules: PipelineScheduleEntry[] | null = null;
    let nextScheduleCron = existing.schedule_cron;
    let nextScheduleTimezone = existing.schedule_timezone ?? null;
    let nextScheduleEnabled = existing.schedule_enabled;
    let nextRunAt = existing.next_run_at;
    const hasSchedulesArray = Array.isArray(body.schedules);
    const hasScalarScheduleFields =
      Object.hasOwn(body, 'schedule_cron') || Object.hasOwn(body, 'schedule_timezone');
    if (hasSchedulesArray) {
      nextSchedules = resolveMockScheduleEntries(body.schedules ?? [], existing.schedules ?? []);
      const projected = projectMockSchedules(nextSchedules);
      nextScheduleCron = projected.schedule_cron;
      nextScheduleTimezone = projected.schedule_timezone;
      nextScheduleEnabled = projected.schedule_enabled;
      nextRunAt = projected.next_run_at;
    } else if (hasScalarScheduleFields) {
      let tzProvided = false;
      if (Object.hasOwn(body, 'schedule_timezone')) {
        tzProvided = true;
        const rawTz = body.schedule_timezone;
        if (rawTz === null || rawTz === undefined || rawTz.trim() === '') {
          nextScheduleTimezone = null;
        } else {
          const trimmedTz = rawTz.trim();
          if (!isValidTimeZone(trimmedTz)) {
            throw badRequest(`invalid IANA timezone \`${trimmedTz}\``);
          }
          nextScheduleTimezone = trimmedTz;
        }
      }
      if (body.schedule_cron !== undefined) {
        const trimmedCron = body.schedule_cron?.trim() ?? '';
        if (!trimmedCron) {
          nextScheduleCron = null;
          nextScheduleTimezone = null;
          nextScheduleEnabled = false;
          nextRunAt = null;
        } else {
          const validated = validateCronExpression(trimmedCron, new Date(), nextScheduleTimezone);
          if (!validated.valid) {
            throw badRequest(validated.error);
          }
          nextScheduleCron = validated.normalized;
          nextScheduleEnabled = existing.schedule_cron === null ? true : existing.schedule_enabled;
          nextRunAt = nextScheduleEnabled ? validated.nextRunIso : null;
        }
      } else if (tzProvided) {
        if (!nextScheduleCron) {
          nextScheduleTimezone = null;
        } else if (nextScheduleEnabled) {
          const validated = validateCronExpression(
            nextScheduleCron,
            new Date(),
            nextScheduleTimezone,
          );
          if (!validated.valid) {
            throw badRequest(validated.error);
          }
          nextRunAt = validated.nextRunIso;
        }
      }

      const existingEntries = existing.schedules ?? [];
      let resolvedScalarSchedules: PipelineScheduleEntry[];
      if (!nextScheduleCron) {
        resolvedScalarSchedules = [];
      } else if (existingEntries.length > 1) {
        const projected = projectMockSchedules(existingEntries);
        const samePair =
          nextScheduleCron === projected.schedule_cron &&
          (nextScheduleTimezone ?? 'UTC') === (projected.schedule_timezone ?? 'UTC') &&
          nextScheduleEnabled === projected.schedule_enabled;
        if (samePair) {
          resolvedScalarSchedules = existingEntries.map((entry) => ({ ...entry }));
        } else {
          const scalarCron = nextScheduleCron;
          const updatedEntries = existingEntries.map((entry, idx) =>
            idx === 0
              ? {
                  ...entry,
                  cron: scalarCron,
                  timezone: nextScheduleTimezone,
                  enabled: nextScheduleEnabled,
                  next_run_at: nextRunAt,
                }
              : { ...entry },
          );
          const seenPairs = new Set<string>();
          for (const entry of updatedEntries) {
            const pairKey = `${entry.cron}|${entry.timezone ?? 'UTC'}`;
            if (seenPairs.has(pairKey)) {
              throw validation(
                `duplicate schedule configuration: \`${entry.cron}\` (${entry.timezone ?? 'UTC'}) already exists on this pipeline`,
              );
            }
            seenPairs.add(pairKey);
          }
          resolvedScalarSchedules = updatedEntries;
        }
      } else {
        resolvedScalarSchedules = [
          {
            id: existingEntries[0]?.id ?? nextMockId(MOCK_ID_KIND.pipeline),
            label: existingEntries[0]?.label ?? null,
            cron: nextScheduleCron,
            timezone: nextScheduleTimezone,
            enabled: nextScheduleEnabled,
            next_run_at: nextRunAt,
            last_scheduled_at: existingEntries[0]?.last_scheduled_at ?? null,
          },
        ];
      }
      nextSchedules = resolvedScalarSchedules;
      const projected = projectMockSchedules(resolvedScalarSchedules);
      nextScheduleCron = projected.schedule_cron;
      nextScheduleTimezone = projected.schedule_timezone;
      nextScheduleEnabled = projected.schedule_enabled;
      nextRunAt = projected.next_run_at;
    }

    if (!state.connections.some((c) => c.id === nextConnectionId)) {
      throw notFound('connection', nextConnectionId);
    }
    if (!state.sinks.some((s) => s.id === nextSinkId)) {
      throw notFound('sink', nextSinkId);
    }
    const policy = findPolicy(nextPolicyId);
    const pv = findVersion(nextPolicyId, nextPolicyVersion);
    if (pv.state !== 'approved') {
      throw validation(
        `pipeline requires an approved policy version (v${pv.version} is ${pv.state})`,
      );
    }
    if (nextConnectionId !== policy.connection_id) {
      throw validation(
        `pipeline connection_id \`${nextConnectionId}\` does not match policy \`${policy.id}\` connection_id \`${policy.connection_id}\``,
      );
    }
    if (nextSinkId !== policy.sink_id) {
      throw validation(
        `pipeline sink_id \`${nextSinkId}\` does not match policy \`${policy.id}\` sink_id \`${policy.sink_id}\``,
      );
    }
    if (nextTargetMode !== policy.target_mode) {
      throw validation(
        `pipeline target_mode \`${nextTargetMode}\` does not match policy \`${policy.id}\` target_mode \`${policy.target_mode}\``,
      );
    }

    const nextRetryMaxAttempts = body.retry_max_attempts ?? existing.retry_max_attempts;
    const nextRetryInitialDelaySecs =
      body.retry_initial_delay_secs ?? existing.retry_initial_delay_secs;
    const nextRetryMaxDelaySecs = body.retry_max_delay_secs ?? existing.retry_max_delay_secs;
    const nextRetryBackoffMultiplier =
      body.retry_backoff_multiplier ?? existing.retry_backoff_multiplier;
    if (nextRetryMaxAttempts < 1 || nextRetryMaxAttempts > 20) {
      throw validation('retry_max_attempts must be between 1 and 20');
    }
    if (nextRetryInitialDelaySecs < 1 || nextRetryInitialDelaySecs > 3600) {
      throw validation('retry_initial_delay_secs must be between 1 and 3600');
    }
    if (nextRetryMaxDelaySecs < nextRetryInitialDelaySecs || nextRetryMaxDelaySecs > 86400) {
      throw validation('retry_max_delay_secs must be between retry_initial_delay_secs and 86400');
    }
    if (
      !Number.isFinite(nextRetryBackoffMultiplier) ||
      nextRetryBackoffMultiplier < 1 ||
      nextRetryBackoffMultiplier > 10
    ) {
      throw validation('retry_backoff_multiplier must be between 1.0 and 10.0');
    }
    const nextMaxConcurrentPartitions = Object.hasOwn(body, 'max_concurrent_partitions')
      ? (body.max_concurrent_partitions ?? null)
      : (existing.max_concurrent_partitions ?? null);
    const nextRunTimeoutSecs = Object.hasOwn(body, 'run_timeout_secs')
      ? (body.run_timeout_secs ?? null)
      : (existing.run_timeout_secs ?? null);
    const nextPartitionTimeoutSecs = Object.hasOwn(body, 'partition_timeout_secs')
      ? (body.partition_timeout_secs ?? null)
      : (existing.partition_timeout_secs ?? null);
    const nextStallTimeoutSecs = Object.hasOwn(body, 'stall_timeout_secs')
      ? (body.stall_timeout_secs ?? null)
      : (existing.stall_timeout_secs ?? null);
    const nextMemoryLimitBytes = Object.hasOwn(body, 'memory_limit_bytes')
      ? (body.memory_limit_bytes ?? null)
      : (existing.memory_limit_bytes ?? null);
    if (
      nextMaxConcurrentPartitions !== null &&
      (!Number.isInteger(nextMaxConcurrentPartitions) ||
        nextMaxConcurrentPartitions < 1 ||
        nextMaxConcurrentPartitions > 1000)
    ) {
      throw validation('max_concurrent_partitions must be between 1 and 1000');
    }
    if (
      nextRunTimeoutSecs !== null &&
      (!Number.isInteger(nextRunTimeoutSecs) ||
        nextRunTimeoutSecs < 60 ||
        nextRunTimeoutSecs > 604800)
    ) {
      throw validation('run_timeout_secs must be between 60 and 604800');
    }
    if (
      nextPartitionTimeoutSecs !== null &&
      (!Number.isInteger(nextPartitionTimeoutSecs) ||
        nextPartitionTimeoutSecs < 30 ||
        nextPartitionTimeoutSecs > 86400)
    ) {
      throw validation('partition_timeout_secs must be between 30 and 86400');
    }
    if (
      nextRunTimeoutSecs !== null &&
      nextPartitionTimeoutSecs !== null &&
      nextPartitionTimeoutSecs > nextRunTimeoutSecs
    ) {
      throw validation('partition_timeout_secs must not exceed run_timeout_secs');
    }
    if (
      nextStallTimeoutSecs !== null &&
      (!Number.isInteger(nextStallTimeoutSecs) ||
        nextStallTimeoutSecs < 30 ||
        nextStallTimeoutSecs > 86400)
    ) {
      throw validation('stall_timeout_secs must be between 30 and 86400');
    }
    if (
      nextPartitionTimeoutSecs !== null &&
      nextStallTimeoutSecs !== null &&
      nextStallTimeoutSecs > nextPartitionTimeoutSecs
    ) {
      throw validation('stall_timeout_secs must not exceed partition_timeout_secs');
    }
    if (
      nextRunTimeoutSecs !== null &&
      nextStallTimeoutSecs !== null &&
      nextStallTimeoutSecs > nextRunTimeoutSecs
    ) {
      throw validation('stall_timeout_secs must not exceed run_timeout_secs');
    }
    if (
      nextMemoryLimitBytes !== null &&
      (!Number.isInteger(nextMemoryLimitBytes) ||
        nextMemoryLimitBytes < 1_048_576 ||
        nextMemoryLimitBytes > 4_294_967_295)
    ) {
      throw validation('memory_limit_bytes must be between 1048576 and 4294967295');
    }

    const sink = state.sinks.find((s) => s.id === nextSinkId);
    const nextDestMode = body.destination_namespace_mode ?? existing.destination_namespace_mode;
    const nextDestFormat = Object.hasOwn(body, 'destination_namespace_format')
      ? body.destination_namespace_format?.trim() || null
      : (existing.destination_namespace_format ?? null);
    const nextDestPrefix = Object.hasOwn(body, 'destination_table_prefix')
      ? body.destination_table_prefix?.trim() || null
      : (existing.destination_table_prefix ?? null);
    const namingValidation = validateDestinationNamingDraft(
      {
        mode: nextDestMode,
        format: nextDestMode === 'custom' ? (nextDestFormat ?? '') : '',
        tablePrefix: nextDestPrefix ?? '',
      },
      pv.definition.tables.map((t) => ({
        schema_name: t.schema_name,
        table_name: t.table_name,
      })),
      sinkDefaultNamespace(sink),
      sinkKindFromRecord(sink),
    );
    if (!namingValidation.isValid) {
      throw badRequest(
        namingValidation.formatError ??
          namingValidation.prefixError ??
          namingValidation.rowErrors[0] ??
          'invalid destination naming configuration',
      );
    }

    const previousPolicyId = existing.policy_id;
    const previousPolicyVersion = existing.policy_version;

    existing.name = nextName;
    existing.connection_id = nextConnectionId;
    existing.sink_id = nextSinkId;
    existing.policy_id = nextPolicyId;
    existing.policy_version = nextPolicyVersion;
    existing.target_mode = nextTargetMode;
    existing.drift_policy = nextDriftPolicy;
    existing.pre_run_freshness_check_enabled = nextPreRunFreshnessCheckEnabled;
    existing.pre_run_freshness_limit_secs = nextPreRunFreshnessLimitSecs;
    existing.backfill_new_columns = nextBackfillNewColumns;
    existing.schedule_cron = nextScheduleCron;
    existing.schedule_timezone = nextScheduleTimezone;
    existing.schedule_enabled = nextScheduleEnabled;
    existing.next_run_at = nextRunAt;
    if (nextSchedules !== null) {
      existing.schedules = nextSchedules;
    }
    if (body.post_job_scripts !== undefined) {
      existing.post_job_scripts = normalizeMockPostJobScripts(body.post_job_scripts);
    }
    existing.retry_max_attempts = nextRetryMaxAttempts;
    existing.retry_initial_delay_secs = nextRetryInitialDelaySecs;
    existing.retry_max_delay_secs = nextRetryMaxDelaySecs;
    existing.retry_backoff_multiplier = nextRetryBackoffMultiplier;
    existing.max_concurrent_partitions = nextMaxConcurrentPartitions;
    existing.run_timeout_secs = nextRunTimeoutSecs;
    existing.partition_timeout_secs = nextPartitionTimeoutSecs;
    existing.stall_timeout_secs = nextStallTimeoutSecs;
    existing.memory_limit_bytes = nextMemoryLimitBytes;
    existing.destination_namespace_mode = nextDestMode;
    existing.destination_namespace_format = nextDestMode === 'custom' ? nextDestFormat : null;
    existing.destination_table_prefix = nextDestPrefix;
    if (body.include_destination_metadata_columns !== undefined) {
      existing.include_destination_metadata_columns = body.include_destination_metadata_columns;
    }
    if (body.dead_letter_policy !== undefined) {
      existing.dead_letter_policy = body.dead_letter_policy ?? { mode: 'fail_partition' };
    }
    if (body.tag_ids !== undefined) {
      existing.tags = resolveMockPipelineTags(state, body.tag_ids);
    }
    if ('worker_zone' in body) {
      existing.worker_zone = body.worker_zone?.trim().toLowerCase() || null;
    }

    if (
      nextBackfillNewColumns &&
      nextPolicyId === previousPolicyId &&
      nextPolicyVersion > previousPolicyVersion
    ) {
      const oldPv = state.policyVersions.find(
        (v) => v.policy_id === previousPolicyId && v.version === previousPolicyVersion,
      );
      if (oldPv) {
        const oldTables = new Map(
          oldPv.definition.tables.map((t) => [`${t.schema_name}\u0000${t.table_name}`, t]),
        );
        const affectedTables: Array<{
          schema_name: string;
          table_name: string;
          added_columns: string[];
          renamed_columns: Array<{
            source_column: string;
            from_output_name: string;
            to_output_name: string;
          }>;
          watermark_cleared: boolean;
        }> = [];
        for (const newTable of pv.definition.tables) {
          if (newTable.mode !== 'incremental') continue;
          const oldTable = oldTables.get(`${newTable.schema_name}\u0000${newTable.table_name}`);
          if (!oldTable || oldTable.mode !== 'incremental') continue;
          const oldActive = new Map<string, string>();
          for (const col of oldTable.columns) {
            if (col.action === 'drop') continue;
            const out = col.output_name?.trim() || col.column;
            oldActive.set(col.column, out);
          }
          const oldOutputs = new Set(oldActive.values());
          const addedColumns: string[] = [];
          const renamedColumns: Array<{
            source_column: string;
            from_output_name: string;
            to_output_name: string;
          }> = [];
          for (const col of newTable.columns) {
            if (col.action === 'drop') continue;
            const newOut = col.output_name?.trim() || col.column;
            const prevOut = oldActive.get(col.column);
            if (prevOut !== undefined) {
              if (prevOut !== newOut) {
                renamedColumns.push({
                  source_column: col.column,
                  from_output_name: prevOut,
                  to_output_name: newOut,
                });
              }
            } else if (!oldOutputs.has(newOut)) {
              addedColumns.push(newOut);
            }
          }
          if (addedColumns.length > 0 || renamedColumns.length > 0) {
            const before = state.tableWatermarks.length;
            state.tableWatermarks = state.tableWatermarks.filter(
              (w) =>
                !(
                  w.pipeline_id === existing.id &&
                  w.schema_name === newTable.schema_name &&
                  w.table_name === newTable.table_name
                ),
            );
            affectedTables.push({
              schema_name: newTable.schema_name,
              table_name: newTable.table_name,
              added_columns: addedColumns.sort(),
              renamed_columns: renamedColumns.sort((a, b) =>
                a.source_column.localeCompare(b.source_column),
              ),
              watermark_cleared: state.tableWatermarks.length < before,
            });
          }
        }
        if (affectedTables.length > 0) {
          await appendMockAuditEntry(state, {
            actor_id: caller.id,
            actor_role: primaryRoleOf(caller),
            action: 'pipeline.auto_backfill_triggered',
            resource_kind: 'pipeline',
            resource_id: existing.id,
            metadata: {
              from_policy_version: previousPolicyVersion,
              to_policy_version: nextPolicyVersion,
              affected_tables: affectedTables,
            },
          });
        }
      }
    }

    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'pipeline.update',
      resource_kind: 'pipeline',
      resource_id: existing.id,
      metadata: {
        name: existing.name,
        policy_id: existing.policy_id,
        policy_version: existing.policy_version,
        target_mode: existing.target_mode,
        drift_policy: existing.drift_policy,
        schedule_cron: existing.schedule_cron,
      },
    });
    emitMockEvent(caller, {
      kind: 'pipeline_updated',
      resourceKind: 'pipeline',
      resourceId: existing.id,
      summary: `${caller.username} updated pipeline "${existing.name}"`,
      severity: 'info',
    });
    return { ...existing };
  }),
  route('delete', '/pipelines/{id}', async ({ params, caller }) => {
    requirePermission(caller, 'pipelines:manage');
    const pipelineId = params.id ?? '';
    const idx = state.pipelines.findIndex((p) => p.id === pipelineId);
    if (idx === -1) throw notFound('pipeline', pipelineId);
    const existing = state.pipelines[idx]!;

    const activeRun = state.runs.find(
      (r) =>
        r.pipeline_id === pipelineId &&
        (r.status === 'planned' ||
          r.status === 'running' ||
          r.status === 'committing' ||
          r.status === 'post_job'),
    );
    if (activeRun) {
      throw conflict(
        `pipeline \`${existing.name}\` cannot be deleted while run \`${activeRun.id}\` is ${activeRun.status}`,
      );
    }

    state.pipelines.splice(idx, 1);
    for (const run of state.runs) {
      if (run.pipeline_id === pipelineId) {
        if (!run.pipeline_name) {
          run.pipeline_name = existing.name;
        }
        run.pipeline_id = null;
      }
    }

    const prunedChannelIds: string[] = [];
    const autoPausedChannelIds: string[] = [];
    const pruneNowIso = new Date().toISOString();
    for (const channel of state.notificationChannels) {
      const currentIds = channel.pipeline_ids ?? [];
      if (currentIds.length === 0) continue;
      const remaining = currentIds.filter((pid) => pid !== pipelineId);
      if (remaining.length < currentIds.length) {
        prunedChannelIds.push(channel.id);
        channel.pipeline_ids = remaining;
        channel.updated_at = pruneNowIso;
        if (remaining.length === 0) {
          const wasEnabled = channel.enabled;
          channel.enabled = false;
          if (wasEnabled) {
            channel.auto_paused_reason = 'scoped_pipeline_deleted';
            autoPausedChannelIds.push(channel.id);
          }
        }
      }
    }

    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'pipeline.delete',
      resource_kind: 'pipeline',
      resource_id: pipelineId,
      metadata: {
        name: existing.name,
        ...(prunedChannelIds.length > 0
          ? { pruned_notification_channel_ids: prunedChannelIds }
          : {}),
        ...(autoPausedChannelIds.length > 0
          ? { auto_paused_notification_channel_ids: autoPausedChannelIds }
          : {}),
      },
    });
    emitMockEvent(caller, {
      kind: 'pipeline_deleted',
      resourceKind: 'pipeline',
      resourceId: pipelineId,
      summary: `${caller.username} deleted a pipeline`,
      severity: 'warning',
    });
    return { pipeline_id: pipelineId, deleted: true };
  }),
  route('patch', '/pipelines/{id}/schedule', async ({ request, params, caller }) => {
    requirePermission(caller, 'pipelines:manage');
    const id = params.id ?? '';
    const pipe = state.pipelines.find((p) => p.id === id);
    if (!pipe) throw notFound('pipeline', id);
    const body = await jsonBody<UpdatePipelineScheduleRequest>(request);

    let nextSchedules: PipelineScheduleEntry[];
    let nextCron: string | null;
    let nextTimezone: string | null;
    let nextEnabled: boolean;
    let nextRunAt: string | null;

    if (Array.isArray(body.schedules)) {
      if (body.schedules.length > 10) {
        throw validation('pipelines support at most 10 schedule configurations');
      }
      const existingById = new Map((pipe.schedules ?? []).map((entry) => [entry.id, entry]));
      const seenPairs = new Set<string>();
      const resolved: PipelineScheduleEntry[] = [];
      for (const input of body.schedules) {
        const rawTz = input.timezone;
        let entryTz: string | null = null;
        if (rawTz !== null && rawTz !== undefined && rawTz.trim() !== '') {
          const trimmedTz = rawTz.trim();
          if (!isValidTimeZone(trimmedTz)) {
            throw badRequest(`invalid IANA timezone \`${trimmedTz}\``);
          }
          entryTz = trimmedTz;
        }
        const validated = validateCronExpression(input.cron ?? '', new Date(), entryTz);
        if (!validated.valid) {
          throw badRequest(validated.error);
        }
        const pairKey = `${validated.normalized}|${entryTz ?? 'UTC'}`;
        if (seenPairs.has(pairKey)) {
          throw validation(
            `duplicate schedule configuration for \`${validated.normalized}\` (${entryTz ?? 'UTC'})`,
          );
        }
        seenPairs.add(pairKey);
        const trimmedLabel = input.label?.trim() ? input.label.trim() : null;
        const prev = input.id ? existingById.get(input.id) : undefined;
        resolved.push({
          id: prev?.id ?? nextMockId(MOCK_ID_KIND.pipeline),
          label: trimmedLabel,
          cron: validated.normalized,
          timezone: entryTz,
          enabled: Boolean(input.enabled),
          next_run_at: input.enabled ? validated.nextRunIso : null,
          last_scheduled_at: prev?.last_scheduled_at ?? null,
        });
      }
      nextSchedules = resolved;
      const enabledEntries = resolved
        .filter((e) => e.enabled)
        .sort((a, b) => (a.next_run_at ?? '').localeCompare(b.next_run_at ?? ''));
      const primary = enabledEntries[0] ?? resolved[0] ?? null;
      nextCron = primary?.cron ?? null;
      nextTimezone = primary?.timezone ?? null;
      nextEnabled = enabledEntries.length > 0;
      nextRunAt = enabledEntries[0]?.next_run_at ?? null;
    } else if (
      !Object.hasOwn(body, 'schedule_cron') &&
      !Object.hasOwn(body, 'schedule_timezone') &&
      typeof body.schedule_enabled === 'boolean' &&
      (pipe.schedules?.length ?? 0) > 1
    ) {
      const targetEnabled = body.schedule_enabled;
      const resolved: PipelineScheduleEntry[] = [];
      for (const entry of pipe.schedules ?? []) {
        let entryNext: string | null = null;
        if (targetEnabled) {
          const validated = validateCronExpression(entry.cron, new Date(), entry.timezone ?? null);
          if (!validated.valid) {
            throw badRequest(validated.error);
          }
          entryNext = validated.nextRunIso;
        }
        resolved.push({
          ...entry,
          enabled: targetEnabled,
          next_run_at: entryNext,
        });
      }
      nextSchedules = resolved;
      const enabledEntries = resolved
        .filter((e) => e.enabled)
        .sort((a, b) => (a.next_run_at ?? '').localeCompare(b.next_run_at ?? ''));
      const primary = enabledEntries[0] ?? resolved[0] ?? null;
      nextCron = primary?.cron ?? null;
      nextTimezone = primary?.timezone ?? null;
      nextEnabled = enabledEntries.length > 0;
      nextRunAt = enabledEntries[0]?.next_run_at ?? null;
    } else {
      nextTimezone = pipe.schedule_timezone ?? null;
      if (Object.hasOwn(body, 'schedule_timezone')) {
        const rawTz = body.schedule_timezone;
        if (rawTz === null || rawTz === undefined || rawTz.trim() === '') {
          nextTimezone = null;
        } else {
          const trimmedTz = rawTz.trim();
          if (!isValidTimeZone(trimmedTz)) {
            throw badRequest(`invalid IANA timezone \`${trimmedTz}\``);
          }
          nextTimezone = trimmedTz;
        }
      }

      nextCron = pipe.schedule_cron ?? null;
      let cronProvided = false;
      if (Object.hasOwn(body, 'schedule_cron')) {
        cronProvided = true;
        const raw = body.schedule_cron;
        if (raw === null || raw === undefined || raw.trim() === '') {
          nextCron = null;
          nextTimezone = null;
        } else {
          const validated = validateCronExpression(raw, new Date(), nextTimezone);
          if (!validated.valid) {
            throw badRequest(validated.error);
          }
          nextCron = validated.normalized;
        }
      }

      if (nextCron === null) {
        if (body.schedule_enabled === true) {
          throw badRequest('cannot enable schedule without a valid cron expression');
        }
        nextEnabled = false;
        nextTimezone = null;
      } else if (typeof body.schedule_enabled === 'boolean') {
        nextEnabled = body.schedule_enabled;
      } else if (cronProvided) {
        nextEnabled = pipe.schedule_cron === null ? true : pipe.schedule_enabled;
      } else {
        nextEnabled = pipe.schedule_enabled;
      }

      nextRunAt = null;
      if (nextCron && nextEnabled) {
        const validated = validateCronExpression(nextCron, new Date(), nextTimezone);
        if (!validated.valid) {
          throw badRequest(validated.error);
        }
        nextRunAt = validated.nextRunIso;
      }

      nextSchedules = nextCron
        ? [
            {
              id: pipe.schedules?.[0]?.id ?? nextMockId(MOCK_ID_KIND.pipeline),
              label: pipe.schedules?.[0]?.label ?? null,
              cron: nextCron,
              timezone: nextTimezone,
              enabled: nextEnabled,
              next_run_at: nextRunAt,
              last_scheduled_at: pipe.schedules?.[0]?.last_scheduled_at ?? null,
            },
          ]
        : [];
    }

    const nextWarnCount = Object.hasOwn(body, 'failure_warning_count')
      ? (body.failure_warning_count ?? null)
      : (pipe.failure_warning_count ?? null);
    const nextWarnWindowHours =
      body.failure_warning_window_hours ?? pipe.failure_warning_window_hours;
    const nextAutoDisableCount = Object.hasOwn(body, 'failure_auto_disable_count')
      ? (body.failure_auto_disable_count ?? null)
      : (pipe.failure_auto_disable_count ?? null);
    const nextAutoDisableWindowHours =
      body.failure_auto_disable_window_hours ?? pipe.failure_auto_disable_window_hours;

    if (nextWarnCount !== null && nextWarnCount < 1) {
      throw validation('failure_warning_count must be at least 1');
    }
    if (nextAutoDisableCount !== null && nextAutoDisableCount < 1) {
      throw validation('failure_auto_disable_count must be at least 1');
    }
    if (
      nextWarnCount !== null &&
      nextAutoDisableCount !== null &&
      nextWarnCount >= nextAutoDisableCount
    ) {
      throw validation(
        'failure_warning_count must be strictly less than failure_auto_disable_count',
      );
    }
    if (nextWarnWindowHours < 1) {
      throw validation('failure_warning_window_hours must be at least 1');
    }
    if (nextAutoDisableWindowHours < 1) {
      throw validation('failure_auto_disable_window_hours must be at least 1');
    }

    const nextRetryMaxAttempts = body.retry_max_attempts ?? pipe.retry_max_attempts;
    const nextRetryInitialDelaySecs =
      body.retry_initial_delay_secs ?? pipe.retry_initial_delay_secs;
    const nextRetryMaxDelaySecs = body.retry_max_delay_secs ?? pipe.retry_max_delay_secs;
    const nextRetryBackoffMultiplier =
      body.retry_backoff_multiplier ?? pipe.retry_backoff_multiplier;

    if (nextRetryMaxAttempts < 1 || nextRetryMaxAttempts > 20) {
      throw validation('retry_max_attempts must be between 1 and 20');
    }
    if (nextRetryInitialDelaySecs < 1 || nextRetryInitialDelaySecs > 3600) {
      throw validation('retry_initial_delay_secs must be between 1 and 3600');
    }
    if (nextRetryMaxDelaySecs < nextRetryInitialDelaySecs || nextRetryMaxDelaySecs > 86400) {
      throw validation('retry_max_delay_secs must be between retry_initial_delay_secs and 86400');
    }
    if (
      !Number.isFinite(nextRetryBackoffMultiplier) ||
      nextRetryBackoffMultiplier < 1 ||
      nextRetryBackoffMultiplier > 10
    ) {
      throw validation('retry_backoff_multiplier must be between 1.0 and 10.0');
    }

    const nextMaxConcurrentPartitions = Object.hasOwn(body, 'max_concurrent_partitions')
      ? (body.max_concurrent_partitions ?? null)
      : (pipe.max_concurrent_partitions ?? null);
    const nextRunTimeoutSecs = Object.hasOwn(body, 'run_timeout_secs')
      ? (body.run_timeout_secs ?? null)
      : (pipe.run_timeout_secs ?? null);
    const nextPartitionTimeoutSecs = Object.hasOwn(body, 'partition_timeout_secs')
      ? (body.partition_timeout_secs ?? null)
      : (pipe.partition_timeout_secs ?? null);
    const nextStallTimeoutSecs = Object.hasOwn(body, 'stall_timeout_secs')
      ? (body.stall_timeout_secs ?? null)
      : (pipe.stall_timeout_secs ?? null);
    const nextMemoryLimitBytes = Object.hasOwn(body, 'memory_limit_bytes')
      ? (body.memory_limit_bytes ?? null)
      : (pipe.memory_limit_bytes ?? null);
    if (
      nextMaxConcurrentPartitions !== null &&
      (!Number.isInteger(nextMaxConcurrentPartitions) ||
        nextMaxConcurrentPartitions < 1 ||
        nextMaxConcurrentPartitions > 1000)
    ) {
      throw validation('max_concurrent_partitions must be between 1 and 1000');
    }
    if (
      nextRunTimeoutSecs !== null &&
      (!Number.isInteger(nextRunTimeoutSecs) ||
        nextRunTimeoutSecs < 60 ||
        nextRunTimeoutSecs > 604800)
    ) {
      throw validation('run_timeout_secs must be between 60 and 604800');
    }
    if (
      nextPartitionTimeoutSecs !== null &&
      (!Number.isInteger(nextPartitionTimeoutSecs) ||
        nextPartitionTimeoutSecs < 30 ||
        nextPartitionTimeoutSecs > 86400)
    ) {
      throw validation('partition_timeout_secs must be between 30 and 86400');
    }
    if (
      nextRunTimeoutSecs !== null &&
      nextPartitionTimeoutSecs !== null &&
      nextPartitionTimeoutSecs > nextRunTimeoutSecs
    ) {
      throw validation('partition_timeout_secs must not exceed run_timeout_secs');
    }
    if (
      nextStallTimeoutSecs !== null &&
      (!Number.isInteger(nextStallTimeoutSecs) ||
        nextStallTimeoutSecs < 30 ||
        nextStallTimeoutSecs > 86400)
    ) {
      throw validation('stall_timeout_secs must be between 30 and 86400');
    }
    if (
      nextPartitionTimeoutSecs !== null &&
      nextStallTimeoutSecs !== null &&
      nextStallTimeoutSecs > nextPartitionTimeoutSecs
    ) {
      throw validation('stall_timeout_secs must not exceed partition_timeout_secs');
    }
    if (
      nextRunTimeoutSecs !== null &&
      nextStallTimeoutSecs !== null &&
      nextStallTimeoutSecs > nextRunTimeoutSecs
    ) {
      throw validation('stall_timeout_secs must not exceed run_timeout_secs');
    }
    if (
      nextMemoryLimitBytes !== null &&
      (!Number.isInteger(nextMemoryLimitBytes) ||
        nextMemoryLimitBytes < 1_048_576 ||
        nextMemoryLimitBytes > 4_294_967_295)
    ) {
      throw validation('memory_limit_bytes must be between 1048576 and 4294967295');
    }

    const wasEnabled = pipe.schedule_enabled;
    const wasAutoDisabled = Boolean(pipe.auto_disabled_at);

    pipe.schedules = nextSchedules;
    pipe.schedule_cron = nextCron;
    pipe.schedule_timezone = nextTimezone;
    pipe.schedule_enabled = nextEnabled;
    pipe.next_run_at = nextRunAt;
    pipe.failure_warning_count = nextWarnCount;
    pipe.failure_warning_window_hours = nextWarnWindowHours;
    pipe.failure_auto_disable_count = nextAutoDisableCount;
    pipe.failure_auto_disable_window_hours = nextAutoDisableWindowHours;
    pipe.retry_max_attempts = nextRetryMaxAttempts;
    pipe.retry_initial_delay_secs = nextRetryInitialDelaySecs;
    pipe.retry_max_delay_secs = nextRetryMaxDelaySecs;
    pipe.retry_backoff_multiplier = nextRetryBackoffMultiplier;
    pipe.max_concurrent_partitions = nextMaxConcurrentPartitions;
    pipe.run_timeout_secs = nextRunTimeoutSecs;
    pipe.partition_timeout_secs = nextPartitionTimeoutSecs;
    pipe.stall_timeout_secs = nextStallTimeoutSecs;
    pipe.memory_limit_bytes = nextMemoryLimitBytes;

    if (nextCron === null) {
      pipe.auto_disabled_at = null;
      pipe.auto_disable_reason = null;
    } else if (nextEnabled && (!wasEnabled || wasAutoDisabled)) {
      pipe.consecutive_failures = 0;
      pipe.first_failure_at = null;
      pipe.failure_warning_sent_at = null;
      pipe.auto_disabled_at = null;
      pipe.auto_disable_reason = null;
    }

    emitMockEvent(caller, {
      kind: 'pipeline_updated',
      resourceKind: 'pipeline',
      resourceId: pipe.id,
      summary: `${caller.username} updated schedule for pipeline "${pipe.name}"`,
      severity: 'info',
    });
    return { ...pipe };
  }),
  route('post', '/pipelines/{id}/dry-run', ({ params, caller }) => {
    requirePermission(caller, 'pipelines:dry_run');
    const { pipeline, pv, specs } = partitionsFor(params.id ?? '', 4);
    const warnings =
      pv.state === 'approved' ? [] : [`policy version v${pv.version} is ${pv.state}, not approved`];
    const unresolvedDrift = state.schemaChanges.filter(
      (c) => c.connection_id === pipeline.connection_id && c.status === 'unresolved',
    );
    for (const c of unresolvedDrift) {
      const target = c.column_name
        ? `${c.schema_name}.${c.table_name}.${c.column_name}`
        : `${c.schema_name}.${c.table_name}`;
      warnings.push(`${c.severity} schema drift (${c.change_kind}): ${target} [${c.id}]`);
    }
    const connSnaps = state.snapshots
      .filter((s) => s.connection_id === pipeline.connection_id)
      .sort((a, b) => b.discovered_at.localeCompare(a.discovered_at));
    const latestSnapId = connSnaps[0]?.id ?? null;
    const estimate = computeMockSubsetEstimate(
      pipeline.policy_id,
      pipeline.connection_id,
      latestSnapId,
      pv.definition,
    );
    return {
      pipeline_id: pipeline.id,
      read_mode: 'selective' as const,
      partition_count: specs.length,
      partition_ids: specs.map((s) => s.partitionId),
      estimated_rows: estimate.total_estimated_output_rows ?? 0,
      estimated_bytes: estimate.total_estimated_output_bytes ?? 0,
      warnings,
      provenance: estimate.provenance,
      caveats: estimate.caveats,
    };
  }),
  route('get', '/pipelines/{id}/watermarks', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const pipeline = state.pipelines.find((p) => p.id === params.id);
    if (!pipeline) {
      throw notFound('pipeline', params.id ?? '');
    }
    const items = state.tableWatermarks
      .filter((w) => w.pipeline_id === pipeline.id)
      .slice()
      .sort((a, b) =>
        `${a.schema_name}.${a.table_name}`.localeCompare(`${b.schema_name}.${b.table_name}`),
      );
    return { pipeline_id: pipeline.id, items };
  }),
  route('get', '/pipelines/{id}/watermarks/{schema}/{table}', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const pipeline = state.pipelines.find((p) => p.id === params.id);
    if (!pipeline) {
      throw notFound('pipeline', params.id ?? '');
    }
    const found = state.tableWatermarks.find(
      (w) =>
        w.pipeline_id === pipeline.id &&
        w.schema_name === params.schema &&
        w.table_name === params.table,
    );
    if (!found) {
      throw notFound('table_watermark', `${params.id}/${params.schema}.${params.table}`);
    }
    return { ...found };
  }),
  route('delete', '/pipelines/{id}/watermarks/{schema}/{table}', async ({ params, caller }) => {
    requirePermission(caller, 'pipelines:manage');
    const pipeline = state.pipelines.find((p) => p.id === params.id);
    if (!pipeline) {
      throw notFound('pipeline', params.id ?? '');
    }
    const before = state.tableWatermarks.length;
    state.tableWatermarks = state.tableWatermarks.filter(
      (w) =>
        !(
          w.pipeline_id === pipeline.id &&
          w.schema_name === params.schema &&
          w.table_name === params.table
        ),
    );
    const cleared = state.tableWatermarks.length < before;
    const resetAt = new Date().toISOString();
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'pipeline.watermark.reset',
      resource_kind: 'pipeline',
      resource_id: pipeline.id,
      metadata: {
        schema_name: params.schema ?? '',
        table_name: params.table ?? '',
        cleared,
      },
    });
    return {
      pipeline_id: pipeline.id,
      schema_name: params.schema ?? '',
      table_name: params.table ?? '',
      cleared,
      reset_at: resetAt,
    };
  }),
  route(
    'put',
    '/pipelines/{id}/watermarks/{schema}/{table}',
    async ({ params, request, caller }) => {
      requirePermission(caller, 'pipelines:manage');
      const pipeline = state.pipelines.find((p) => p.id === params.id);
      if (!pipeline) {
        throw notFound('pipeline', params.id ?? '');
      }
      const schemaName = (params.schema ?? '').trim();
      const tableName = (params.table ?? '').trim();
      if (!schemaName || !tableName) {
        throw badRequest('schema_name and table_name must be non-empty');
      }

      const req = await jsonBody<Partial<SetTableWatermarkRequest>>(request);
      const rawValue = typeof req?.watermark_value === 'string' ? req.watermark_value.trim() : '';
      if (!rawValue) {
        throw badRequest('watermark_value must be non-empty');
      }
      if (Array.from(rawValue).length > 128) {
        throw badRequest('watermark_value must be at most 128 characters');
      }
      const rawReason = typeof req?.reason === 'string' ? req.reason.trim() : '';
      if (rawReason.length > 500) {
        throw badRequest('reason must be at most 500 characters');
      }
      const normalizedReason = rawReason || null;

      const existingIndex = state.tableWatermarks.findIndex(
        (w) =>
          w.pipeline_id === pipeline.id &&
          w.schema_name === schemaName &&
          w.table_name === tableName,
      );
      const existing = existingIndex >= 0 ? state.tableWatermarks[existingIndex] : undefined;

      const pv = state.policyVersions.find(
        (v) => v.policy_id === pipeline.policy_id && v.version === pipeline.policy_version,
      );
      const tableRule = pv?.definition.tables.find(
        (t) => t.schema_name === schemaName && t.table_name === tableName,
      );

      const connSnapshots = state.snapshots.filter(
        (s) => s.connection_id === pipeline.connection_id,
      );
      const latestSnapshot = connSnapshots.at(-1);
      const catalogTable = latestSnapshot
        ? state.catalogs
            .get(latestSnapshot.id)
            ?.tables.find((t) => t.schema_name === schemaName && t.table_name === tableName)
        : undefined;

      const watermarkColumn =
        tableRule?.mode === 'incremental'
          ? (tableRule.incremental?.watermark_column?.trim() ?? '')
          : (existing?.watermark_column ?? '');
      if (!watermarkColumn) {
        throw badRequest(
          `table \`${schemaName}.${tableName}\` is not configured in incremental mode`,
        );
      }

      const catalogCol = catalogTable?.columns.find((c) => c.name === watermarkColumn);
      const watermarkType =
        catalogCol?.logical_type ??
        (existing && existing.watermark_column === watermarkColumn
          ? existing.watermark_type
          : 'timestamp_microsecond');
      const normalizedType = watermarkType.trim().toLowerCase();

      let canonicalValue: string;
      if (
        normalizedType === 'int8' ||
        normalizedType === 'int16' ||
        normalizedType === 'int32' ||
        normalizedType === 'int' ||
        normalizedType === 'int64' ||
        normalizedType === 'bigint' ||
        normalizedType === 'uint8' ||
        normalizedType === 'tinyint'
      ) {
        const range =
          normalizedType === 'int8'
            ? { min: -128n, max: 127n, label: '8-bit signed integer' }
            : normalizedType === 'int16'
              ? { min: -32768n, max: 32767n, label: '16-bit signed integer' }
              : normalizedType === 'int32' || normalizedType === 'int'
                ? { min: -2147483648n, max: 2147483647n, label: '32-bit signed integer' }
                : normalizedType === 'uint8' || normalizedType === 'tinyint'
                  ? { min: 0n, max: 255n, label: '8-bit unsigned integer' }
                  : {
                      min: -9223372036854775808n,
                      max: 9223372036854775807n,
                      label: '64-bit integer',
                    };
        if (!/^[+-]?\d+$/.test(rawValue)) {
          throw badRequest(`watermark_value must be a valid ${range.label}`);
        }
        const parsed = BigInt(rawValue);
        if (parsed < range.min || parsed > range.max) {
          throw badRequest(`watermark_value must be a valid ${range.label}`);
        }
        canonicalValue = parsed.toString();
      } else if (normalizedType === 'date32' || normalizedType === 'date') {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawValue);
        if (!m) {
          throw badRequest('watermark_value must be a valid ISO-8601 date (YYYY-MM-DD)');
        }
        const year = Number(m[1]);
        const month = Number(m[2]);
        const day = Number(m[3]);
        const d = new Date(Date.UTC(year, month - 1, day));
        if (
          Number.isNaN(d.getTime()) ||
          d.getUTCFullYear() !== year ||
          d.getUTCMonth() + 1 !== month ||
          d.getUTCDate() !== day
        ) {
          throw badRequest('watermark_value must be a valid ISO-8601 date (YYYY-MM-DD)');
        }
        canonicalValue = rawValue;
      } else if (normalizedType.includes('timestamp')) {
        const candidate = rawValue.replace(' ', 'T');
        const hasTz = /[tT].*(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(candidate);
        const normalizedTs = hasTz ? candidate : `${candidate}Z`;
        if (
          !/^\d{4}-\d{2}-\d{2}[tT]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(
            normalizedTs,
          )
        ) {
          throw badRequest('watermark_value is not a valid RFC 3339 or ISO-8601 UTC timestamp');
        }
        const parsedMs = Date.parse(normalizedTs);
        if (Number.isNaN(parsedMs)) {
          throw badRequest('watermark_value is not a valid RFC 3339 or ISO-8601 UTC timestamp');
        }
        canonicalValue = new Date(parsedMs).toISOString().replace(/\.000Z$/, 'Z');
      } else {
        throw badRequest(
          `column type \`${watermarkType}\` is not supported for incremental watermarks`,
        );
      }

      const updated: TableWatermark = {
        pipeline_id: pipeline.id,
        schema_name: schemaName,
        table_name: tableName,
        watermark_column: watermarkColumn,
        watermark_value: canonicalValue,
        watermark_type: watermarkType,
        last_run_id: null,
        last_delta_rows: 0,
        updated_at: new Date().toISOString(),
        reset_at: null,
        reset_by: null,
      };

      if (existingIndex >= 0) {
        state.tableWatermarks[existingIndex] = updated;
      } else {
        state.tableWatermarks.push(updated);
      }

      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'pipeline.watermark_updated',
        resource_kind: 'pipeline_table_watermark',
        resource_id: `${pipeline.id}:${schemaName}.${tableName}`,
        metadata: {
          pipeline_id: pipeline.id,
          pipeline_name: pipeline.name,
          schema_name: schemaName,
          table_name: tableName,
          watermark_column: watermarkColumn,
          watermark_type: watermarkType,
          previous_watermark: existing?.watermark_value ?? null,
          new_watermark: canonicalValue,
          reason: normalizedReason,
        },
      });

      return { ...updated };
    },
  ),
  route('get', '/pipelines/{id}/sync-summary', ({ params, url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const pipeline = state.pipelines.find((p) => p.id === params.id);
    if (!pipeline) {
      throw notFound('pipeline', params.id ?? '');
    }
    const rawLimit = url.searchParams.get('limit');
    let parsedLimit = 8;
    if (rawLimit !== null && rawLimit.trim() !== '') {
      const n = Number(rawLimit);
      if (!Number.isInteger(n) || n < 0) {
        throw validation('limit must be a non-negative integer');
      }
      parsedLimit = n;
    }
    const effectiveLimit = Math.min(30, Math.max(1, parsedLimit));

    const pipelineRuns = state.runs
      .filter((r) => r.pipeline_id === pipeline.id)
      .slice()
      .sort((a, b) => {
        const cmp = Date.parse(b.started_at) - Date.parse(a.started_at);
        return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
      })
      .slice(0, effectiveLimit);

    const runPoints: PipelineSyncRunPoint[] = [];
    const tableFreshness = new Map<string, PipelineTableFreshness>();
    const currentPolicyVersion = state.policyVersions.find(
      (v) => v.policy_id === pipeline.policy_id && v.version === pipeline.policy_version,
    );
    const incrementalTableKeys = new Set(
      (currentPolicyVersion?.definition.tables ?? [])
        .filter((t) => t.mode === 'incremental')
        .map((t) => `${t.schema_name}\u0000${t.table_name}`),
    );
    const watermarkKeys = new Set(
      state.tableWatermarks
        .filter((w) => w.pipeline_id === pipeline.id)
        .map((w) => `${w.schema_name}\u0000${w.table_name}`),
    );

    for (const run of pipelineRuns) {
      const perTable = new Map<
        string,
        {
          table_schema: string;
          table_name: string;
          totalParts: number;
          completedParts: number;
          failedParts: number;
          leasedParts: number;
          rowsOut: number;
          bytesWritten: number;
          errorKind: string | null;
          latestFinishedAt: string | null;
        }
      >();

      for (const part of run.partitions ?? []) {
        const key = `${part.table_schema}\u0000${part.table_name}`;
        let agg = perTable.get(key);
        if (!agg) {
          agg = {
            table_schema: part.table_schema,
            table_name: part.table_name,
            totalParts: 0,
            completedParts: 0,
            failedParts: 0,
            leasedParts: 0,
            rowsOut: 0,
            bytesWritten: 0,
            errorKind: null,
            latestFinishedAt: null,
          };
          perTable.set(key, agg);
        }
        agg.totalParts += 1;
        if (part.status === 'completed') {
          agg.completedParts += 1;
          if (part.write_manifest) {
            agg.rowsOut += part.write_manifest.rows_out;
            agg.bytesWritten += part.write_manifest.bytes_written;
          }
          if (
            part.finished_at &&
            (!agg.latestFinishedAt ||
              Date.parse(part.finished_at) > Date.parse(agg.latestFinishedAt))
          ) {
            agg.latestFinishedAt = part.finished_at;
          }
        } else if (part.status === 'failed') {
          agg.failedParts += 1;
          if (agg.errorKind === null && part.error_kind) {
            agg.errorKind = part.error_kind;
          }
        } else if (part.status === 'leased') {
          agg.leasedParts += 1;
        }
      }

      let tablesTotal = 0;
      let tablesSynced = 0;
      let tablesFailed = 0;

      for (const [key, stats] of perTable.entries()) {
        tablesTotal += 1;
        if (stats.failedParts > 0) {
          tablesFailed += 1;
        } else if (stats.totalParts > 0 && stats.completedParts === stats.totalParts) {
          tablesSynced += 1;
        }

        const tableCommitted =
          stats.failedParts === 0 &&
          stats.totalParts > 0 &&
          stats.completedParts === stats.totalParts &&
          (run.status === 'committed' || Boolean(run.data_committed));
        const committedTs = tableCommitted
          ? (run.finished_at ?? stats.latestFinishedAt ?? run.started_at)
          : null;

        const existing = tableFreshness.get(key);
        if (existing) {
          if (existing.last_committed_at === null && committedTs !== null) {
            existing.last_committed_at = committedTs;
          }
        } else {
          let latestStatus: TableSyncStatus;
          if (stats.failedParts > 0) {
            latestStatus = 'failed';
          } else if (tableCommitted) {
            latestStatus = 'committed';
          } else if (run.status === 'aborted') {
            latestStatus = 'aborted';
          } else if (run.status === 'failed') {
            latestStatus = 'failed';
          } else if (
            stats.leasedParts > 0 ||
            stats.completedParts > 0 ||
            run.status === 'running' ||
            run.status === 'committing' ||
            run.status === 'post_job'
          ) {
            latestStatus = 'running';
          } else {
            latestStatus = 'pending';
          }
          tableFreshness.set(key, {
            table_schema: stats.table_schema,
            table_name: stats.table_name,
            latest_status: latestStatus,
            last_committed_at: committedTs,
            rows_out: stats.rowsOut,
            bytes_written: stats.bytesWritten,
            error_kind: stats.errorKind,
            latest_run_id: run.id,
            backfill_queued: incrementalTableKeys.has(key) && !watermarkKeys.has(key),
          });
        }
      }

      const durationSecs = run.finished_at
        ? Math.max(0, Math.floor((Date.parse(run.finished_at) - Date.parse(run.started_at)) / 1000))
        : null;

      runPoints.push({
        run_id: run.id,
        status: run.status,
        started_at: run.started_at,
        finished_at: run.finished_at ?? null,
        duration_secs: durationSecs,
        rows_in: run.rows_in,
        rows_out: run.rows_out,
        bytes_written: run.bytes_written,
        tables_total: tablesTotal,
        tables_synced: tablesSynced,
        tables_failed: tablesFailed,
      });
    }

    runPoints.reverse();
    const tables = [...tableFreshness.values()].sort(
      (a, b) =>
        a.table_schema.localeCompare(b.table_schema) || a.table_name.localeCompare(b.table_name),
    );

    const response: PipelineSyncSummaryResponse = {
      pipeline_id: pipeline.id,
      limit: effectiveLimit,
      runs: runPoints,
      tables,
    };
    return response;
  }),
  route('get', '/pipelines/{id}/timeline', ({ params, url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const pipeline = state.pipelines.find((p) => p.id === params.id);
    if (!pipeline) {
      throw notFound('pipeline', params.id ?? '');
    }

    const validCategories = new Set<PipelineTimelineCategory>([
      'run',
      'config_schedule',
      'auto_pause',
      'schema_change',
    ]);
    const rawEventTypes = url.searchParams.get('event_types');
    let allowedCategories: Set<PipelineTimelineCategory> | null = null;
    if (rawEventTypes && rawEventTypes.trim() !== '') {
      allowedCategories = new Set<PipelineTimelineCategory>();
      for (const token of rawEventTypes.split(',')) {
        const normalized = token.trim().toLowerCase() as PipelineTimelineCategory;
        if (!normalized) continue;
        if (!validCategories.has(normalized)) {
          throw validation(`unsupported timeline event_type '${token.trim()}'`);
        }
        allowedCategories.add(normalized);
      }
      if (allowedCategories.size === 0) {
        allowedCategories = null;
      }
    }

    const fromParam = url.searchParams.get('from');
    const toParam = url.searchParams.get('to');
    const fromMs = fromParam ? Date.parse(fromParam) : null;
    const toMs = toParam ? Date.parse(toParam) : null;
    if (fromMs !== null && Number.isNaN(fromMs)) {
      throw validation('invalid from timestamp');
    }
    if (toMs !== null && Number.isNaN(toMs)) {
      throw validation('invalid to timestamp');
    }
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      throw validation('from must be less than or equal to to');
    }

    const rawLimit = url.searchParams.get('limit');
    const parsedLimit = rawLimit && rawLimit.trim() !== '' ? Number(rawLimit) : 25;
    const effectiveLimit = Math.min(
      100,
      Math.max(1, Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : 25),
    );
    const rawOffset = url.searchParams.get('offset');
    const parsedOffset = rawOffset && rawOffset.trim() !== '' ? Number(rawOffset) : 0;
    const offset = Math.max(0, Number.isFinite(parsedOffset) ? Math.floor(parsedOffset) : 0);

    const wantCategory = (cat: PipelineTimelineCategory) =>
      allowedCategories === null || allowedCategories.has(cat);

    const userById = new Map(state.users.map((u) => [u.id, u.username]));
    const pipelineRuns = state.runs.filter((r) => r.pipeline_id === pipeline.id);
    const runById = new Map(pipelineRuns.map((r) => [r.id, r]));
    const items: PipelineTimelineItem[] = [];

    // 1. Policy-scoped schema changes on the pipeline connection.
    if (wantCategory('schema_change')) {
      const pv = state.policyVersions.find(
        (v) => v.policy_id === pipeline.policy_id && v.version === pipeline.policy_version,
      );
      const policyTableSet = new Set(
        (pv?.definition.tables ?? []).map((t) => `${t.schema_name}\u0000${t.table_name}`),
      );
      for (const change of state.schemaChanges) {
        if (change.connection_id !== pipeline.connection_id) continue;
        const inPolicy =
          change.affected_policy_ids.includes(pipeline.policy_id) ||
          policyTableSet.has(`${change.schema_name}\u0000${change.table_name}`);
        if (!inPolicy) continue;
        const prefix =
          change.severity === 'breaking'
            ? 'Breaking schema change detected on'
            : 'Schema change detected on';
        const summary = change.details.trim()
          ? `${prefix} ${change.schema_name}.${change.table_name} (${change.details})`
          : `${prefix} ${change.schema_name}.${change.table_name}`;
        items.push({
          id: `schema_change:${change.id}`,
          occurred_at: change.detected_at,
          category: 'schema_change',
          action: 'schema_change.detected',
          summary,
          actor_display: 'System',
          actor_role: 'system',
          schema_change_id: change.id,
          metadata: {
            schema_name: change.schema_name,
            table_name: change.table_name,
            column_name: change.column_name,
            change_kind: change.change_kind,
            severity: change.severity,
            status: change.status,
          },
        });
      }
    }

    // 2. Pipeline-scoped audit events.
    const runsWithAudit = new Set<string>();
    const runStartActor = new Map<string, { display: string; role: string | null }>();
    for (const entry of state.auditEntries) {
      const actorDisplay = entry.actor_id ? (userById.get(entry.actor_id) ?? 'System') : 'System';
      const actorRole = entry.actor_role && entry.actor_role.trim() ? entry.actor_role : null;
      const meta = (entry.metadata ?? {}) as Record<string, unknown>;

      if (
        entry.action === 'run.start' ||
        entry.action === 'run.commit' ||
        entry.action === 'run.commit_rejected' ||
        entry.action === 'run.abort' ||
        entry.action === 'run.retry_failed'
      ) {
        if (entry.resource_kind !== 'run') continue;
        const matches = runById.has(entry.resource_id) || meta.pipeline_id === pipeline.id;
        if (!matches) continue;
        runsWithAudit.add(entry.resource_id);
        if (entry.action === 'run.start') {
          runStartActor.set(entry.resource_id, { display: actorDisplay, role: actorRole });
        }
        if (!wantCategory('run')) continue;
        const shortId = `run-${entry.resource_id.slice(0, 6)}`;
        const runObj = runById.get(entry.resource_id);
        let summary = `Run ${shortId} ${entry.action.replace('run.', '')}`;
        if (entry.action === 'run.start') {
          const partCount = typeof meta.partition_count === 'number' ? meta.partition_count : null;
          summary =
            partCount !== null
              ? `Run ${shortId} started (${partCount} partitions)`
              : `Run ${shortId} started`;
        } else if (entry.action === 'run.commit') {
          const rowsOut =
            typeof meta.rows_out === 'number' ? meta.rows_out : (runObj?.rows_out ?? 0);
          summary = `Run ${shortId} committed (${rowsOut.toLocaleString()} rows)`;
        } else if (entry.action === 'run.abort') {
          summary =
            typeof meta.reason === 'string' && meta.reason.trim()
              ? `Run ${shortId} aborted (${meta.reason})`
              : `Run ${shortId} aborted`;
        } else if (entry.action === 'run.commit_rejected') {
          const reason = typeof meta.reason === 'string' ? meta.reason : 'compliance gate rejected';
          summary = `Run ${shortId} commit rejected (${reason})`;
        } else if (entry.action === 'run.retry_failed') {
          const requeued =
            typeof meta.requeued_pending_count === 'number' ? meta.requeued_pending_count : 0;
          summary = `Run ${shortId} retried failed partitions (${requeued} requeued)`;
        }
        items.push({
          id: `audit:${entry.id}`,
          occurred_at: entry.occurred_at,
          category: 'run',
          action: entry.action,
          summary,
          actor_display: actorDisplay,
          actor_role: actorRole,
          run_id: entry.resource_id,
          metadata: {},
        });
      } else if (
        entry.action === 'pipeline.create' ||
        entry.action === 'pipeline.clone' ||
        entry.action === 'pipeline.update' ||
        entry.action === 'pipeline.schedule.update' ||
        entry.action === 'pipeline.schedule.deferred' ||
        entry.action === 'pipeline.schedule.skipped' ||
        entry.action.startsWith('pipeline.post_job_script.')
      ) {
        if (!wantCategory('config_schedule')) continue;
        const matches =
          (entry.resource_kind === 'pipeline' && entry.resource_id === pipeline.id) ||
          meta.pipeline_id === pipeline.id;
        if (!matches) continue;
        let summary = `Pipeline event: ${entry.action}`;
        if (entry.action === 'pipeline.create') {
          summary = `Pipeline ${pipeline.name} created`;
        } else if (entry.action === 'pipeline.clone') {
          summary = `Pipeline ${pipeline.name} cloned`;
        } else if (entry.action === 'pipeline.update') {
          summary = `Pipeline configuration updated for ${pipeline.name}`;
        } else if (entry.action === 'pipeline.schedule.update') {
          const cron = typeof meta.schedule_cron === 'string' ? meta.schedule_cron : null;
          const tz = typeof meta.schedule_timezone === 'string' ? meta.schedule_timezone : 'UTC';
          summary = cron ? `Schedule updated to ${cron} (${tz})` : 'Schedule updated';
        } else if (entry.action === 'pipeline.schedule.skipped') {
          summary = `Scheduled run skipped (${typeof meta.reason === 'string' ? meta.reason : 'schedule gate'})`;
        } else if (entry.action === 'pipeline.schedule.deferred') {
          summary = `Scheduled run deferred (${typeof meta.reason === 'string' ? meta.reason : 'freshness discovery'})`;
        }
        items.push({
          id: `audit:${entry.id}`,
          occurred_at: entry.occurred_at,
          category: 'config_schedule',
          action: entry.action,
          summary,
          actor_display: actorDisplay,
          actor_role: actorRole,
          metadata: {},
        });
      } else if (entry.action === 'pipeline.schedule.bulk_update') {
        if (!wantCategory('config_schedule')) continue;
        const updatedIds = Array.isArray(meta.updated_ids) ? meta.updated_ids : [];
        if (!updatedIds.includes(pipeline.id)) continue;
        items.push({
          id: `audit:${entry.id}`,
          occurred_at: entry.occurred_at,
          category: 'config_schedule',
          action: entry.action,
          summary:
            meta.schedule_enabled === false
              ? 'Schedule paused via bulk schedule update'
              : 'Schedule resumed via bulk schedule update',
          actor_display: actorDisplay,
          actor_role: actorRole,
          metadata: {},
        });
      } else if (entry.action === 'pipeline.schedule.auto_disabled') {
        if (!wantCategory('auto_pause')) continue;
        if (entry.resource_kind !== 'pipeline' || entry.resource_id !== pipeline.id) continue;
        const reason =
          typeof meta.reason === 'string' && meta.reason.trim()
            ? meta.reason
            : 'Schedule auto-paused after consecutive failures';
        items.push({
          id: `audit:${entry.id}`,
          occurred_at: entry.occurred_at,
          category: 'auto_pause',
          action: entry.action,
          summary: reason,
          actor_display: actorDisplay,
          actor_role: actorRole,
          run_id: typeof meta.run_id === 'string' ? meta.run_id : null,
          metadata: {},
        });
      } else if (entry.action === 'schema_change.apply_to_draft') {
        if (!wantCategory('schema_change')) continue;
        if (meta.policy_id !== pipeline.policy_id) continue;
        const version = typeof meta.version === 'number' ? meta.version : null;
        const ids = Array.isArray(meta.schema_change_ids) ? meta.schema_change_ids : [];
        items.push({
          id: `audit:${entry.id}`,
          occurred_at: entry.occurred_at,
          category: 'schema_change',
          action: entry.action,
          summary: version
            ? `Applied ${ids.length} schema change${ids.length === 1 ? '' : 's'} to policy draft v${version}`
            : `Applied ${ids.length} schema change${ids.length === 1 ? '' : 's'} to policy draft`,
          actor_display: actorDisplay,
          actor_role: actorRole,
          schema_change_id: typeof ids[0] === 'string' ? ids[0] : null,
          metadata: {},
        });
      }
    }

    // 3. Synthesize auto-pause event if pipeline is currently auto-paused and no audit entry exists.
    if (
      wantCategory('auto_pause') &&
      pipeline.auto_disabled_at &&
      !items.some((i) => i.action === 'pipeline.schedule.auto_disabled')
    ) {
      items.push({
        id: `auto-pause:${pipeline.id}`,
        occurred_at: pipeline.auto_disabled_at,
        category: 'auto_pause',
        action: 'pipeline.schedule.auto_disabled',
        summary:
          pipeline.auto_disable_reason ??
          `Schedule auto-paused after ${pipeline.consecutive_failures ?? 0} consecutive failures`,
        actor_display: 'System',
        actor_role: 'system:scheduler',
        metadata: {},
      });
    }

    // 4. Synthesize run events for failed runs or runs without audit entries.
    if (wantCategory('run')) {
      for (const run of pipelineRuns) {
        const shortId = `run-${run.id.slice(0, 6)}`;
        const actor = runStartActor.get(run.id) ?? { display: 'System', role: 'system' };
        if (run.status === 'failed') {
          const failedPart = (run.partitions ?? []).find((p) => p.status === 'failed');
          const errSuffix = failedPart?.error_kind ? `, ${failedPart.error_kind}` : '';
          const distinctTables = new Set(
            (run.partitions ?? []).map((p) => `${p.table_schema}.${p.table_name}`),
          );
          const completedTables = new Set(
            (run.partitions ?? [])
              .filter((p) => p.status === 'completed')
              .map((p) => `${p.table_schema}.${p.table_name}`),
          );
          const summary =
            distinctTables.size > 0
              ? `Run ${shortId} failed (${completedTables.size} of ${distinctTables.size} tables committed${errSuffix})`
              : `Run ${shortId} failed`;
          items.push({
            id: `run-failed:${run.id}`,
            occurred_at: run.finished_at ?? run.started_at,
            category: 'run',
            action: 'run.failed',
            summary,
            actor_display: actor.display,
            actor_role: actor.role,
            run_id: run.id,
            metadata: { status: run.status },
          });
        } else if (!runsWithAudit.has(run.id)) {
          const summary =
            run.status === 'committed'
              ? `Run ${shortId} committed (${run.rows_out.toLocaleString()} rows)`
              : run.status === 'aborted'
                ? `Run ${shortId} aborted`
                : `Run ${shortId} started`;
          items.push({
            id: `run:${run.id}`,
            occurred_at: run.finished_at ?? run.started_at,
            category: 'run',
            action:
              run.status === 'committed'
                ? 'run.commit'
                : run.status === 'aborted'
                  ? 'run.abort'
                  : 'run.start',
            summary,
            actor_display: actor.display,
            actor_role: actor.role,
            run_id: run.id,
            metadata: { status: run.status, rows_out: run.rows_out },
          });
        }
      }
    }

    const filtered = items.filter((item) => {
      const ts = Date.parse(item.occurred_at);
      if (fromMs !== null && ts < fromMs) return false;
      if (toMs !== null && ts > toMs) return false;
      return true;
    });

    filtered.sort((a, b) => {
      const cmp = Date.parse(b.occurred_at) - Date.parse(a.occurred_at);
      return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
    });

    const total = filtered.length;
    const start = Math.min(offset, total);
    const end = Math.min(start + effectiveLimit, total);
    const response: PipelineTimelineResponse = {
      pipeline_id: pipeline.id,
      items: filtered.slice(start, end),
      total,
      limit: effectiveLimit,
      offset,
      has_more: end < total,
    };
    return response;
  }),
  route(
    'post',
    '/pipelines/{id}/runs',
    async ({ request, params, caller }) => {
      requirePermission(caller, 'runs:execute');
      const body = await jsonBody<StartRunRequest>(request);
      const diagnosticLogging = Boolean(body.diagnostic_logging);
      if (diagnosticLogging) {
        requirePermission(caller, 'runs:diagnostic_logs');
      }
      const diagnosticReason =
        diagnosticLogging && typeof body.diagnostic_reason === 'string'
          ? body.diagnostic_reason.trim().slice(0, 500) || null
          : null;
      const diagnosticExpiresAt = diagnosticLogging
        ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
        : null;
      const rawSelected = body.selected_tables ?? null;
      const basePipeline = state.pipelines.find((p) => p.id === (params.id ?? ''));
      if (!basePipeline) throw notFound('pipeline', params.id ?? '');
      const basePv = findVersion(basePipeline.policy_id, basePipeline.policy_version);
      if (basePv.state !== 'approved') {
        throw validation(
          `run requires an approved policy version (v${basePv.version} is ${basePv.state})`,
        );
      }
      if (rawSelected !== null) {
        if (rawSelected.length === 0) {
          throw badRequest('selected_tables must contain at least one table');
        }
        const allowed = new Set(
          basePv.definition.tables.map((t) => qualifiedTableName(t.schema_name, t.table_name)),
        );
        const seen = new Set<string>();
        for (const tableId of rawSelected) {
          if (seen.has(tableId)) {
            throw badRequest(`duplicate table in selected_tables: \`${tableId}\``);
          }
          if (!allowed.has(tableId)) {
            throw badRequest(`unknown table in selected_tables: \`${tableId}\``);
          }
          seen.add(tableId);
        }
      }
      const { pipeline, pv, activeTables, specs } = partitionsFor(
        params.id ?? '',
        body.partition_count ?? 4,
        rawSelected,
      );
      if (pipeline.drift_policy !== 'warn') {
        const blocking = state.schemaChanges.filter((c) => {
          if (c.connection_id !== pipeline.connection_id || c.status !== 'unresolved') return false;
          if (pipeline.drift_policy === 'block_all') return true;
          return c.severity === 'breaking';
        });
        if (blocking.length > 0) {
          throw conflict(
            `pipeline run blocked by drift_policy=${pipeline.drift_policy} due to ${blocking.length} unresolved schema change(s): ${blocking.map((c) => c.id).join(', ')}`,
          );
        }
      }
      const runId = nextMockId(MOCK_ID_KIND.run);
      const uniqueTableKeys = activeTables.map((t) => `${t.schema_name}.${t.table_name}`);
      const splitIdx =
        uniqueTableKeys.length >= 2
          ? Math.ceil(uniqueTableKeys.length / 2)
          : uniqueTableKeys.length;
      const waveOrder: string[][] =
        uniqueTableKeys.length >= 2
          ? [uniqueTableKeys.slice(0, splitIdx), uniqueTableKeys.slice(splitIdx)]
          : uniqueTableKeys.length > 0
            ? [uniqueTableKeys]
            : [];
      const tableWaveMap = new Map<string, number>();
      waveOrder.forEach((tables, wIdx) => {
        for (const tKey of tables) tableWaveMap.set(tKey, wIdx);
      });
      const partitions: RunPartition[] = specs.map((s) => ({
        id: nextMockId(MOCK_ID_KIND.partition),
        run_id: runId,
        partition_id: s.partitionId,
        table_schema: s.schema,
        table_name: s.table,
        spec: {},
        status: 'pending',
        attempts: 0,
        max_attempts: pipeline.retry_max_attempts,
        lease_owner: null,
        lease_expires_at: null,
        next_attempt_at: null,
        checkpoint: null,
        error_kind: null,
        error_detail: null,
        write_manifest: null,
        started_at: null,
        finished_at: null,
        wave_index: tableWaveMap.get(`${s.schema}.${s.table}`) ?? 0,
        attempt_history: [],
      }));
      const keyNames = new Set(
        activeTables.flatMap((t) => t.columns.map((c) => c.key_name).filter(Boolean)),
      );
      const sink = state.sinks.find((s) => s.id === pipeline.sink_id);
      const destinationTargets = activeTables.map((t) => {
        const resolved = resolveDestinationTarget(
          { schema_name: t.schema_name, table_name: t.table_name },
          {
            mode: pipeline.destination_namespace_mode,
            format: pipeline.destination_namespace_format ?? '',
            tablePrefix: pipeline.destination_table_prefix ?? '',
          },
          sinkDefaultNamespace(sink),
          sinkKindFromRecord(sink),
        );
        return {
          source_schema: t.schema_name,
          source_table: t.table_name,
          destination_namespace: resolved.destinationNamespace,
          destination_table: resolved.destinationTable,
        };
      });
      const policyTablesTotal = pv.definition.tables.length;
      const run: Run = {
        id: runId,
        pipeline_id: pipeline.id,
        pipeline_name: pipeline.name,
        policy_version_id: pv.id,
        snapshot_id: body.snapshot_id ?? null,
        status: 'planned',
        read_mode: activeTables.length <= 3 ? 'selective' : 'streaming',
        partitions_total: partitions.length,
        partitions_completed: 0,
        data_committed: false,
        post_job_results: [],
        destination_namespace_mode: pipeline.destination_namespace_mode,
        destination_namespace_format: pipeline.destination_namespace_format ?? null,
        destination_table_prefix: pipeline.destination_table_prefix ?? null,
        include_destination_metadata_columns: Boolean(
          pipeline.include_destination_metadata_columns,
        ),
        dead_letter_policy: pipeline.dead_letter_policy ?? { mode: 'fail_partition' },
        destination_targets: destinationTargets,
        ...(rawSelected !== null ? { selected_tables: [...rawSelected] } : {}),
        policy_tables_total: policyTablesTotal,
        clear_only: false,
        partitions,
        rows_in: 0,
        rows_out: 0,
        rows_rejected: 0,
        rejection_reasons: {},
        bytes_written: 0,
        key_versions: Object.fromEntries([...keyNames].map((k) => [k as string, 3])),
        triggered_by: caller.id,
        started_at: new Date().toISOString(),
        finished_at: null,
        commit_started_at: null,
        commit_finished_at: null,
        post_job_started_at: null,
        wave_order: waveOrder,
        commit_id: null,
        stage_id: `stage-${runId.slice(-6)}`,
        diagnostic_logging: diagnosticLogging,
        diagnostic_expires_at: diagnosticExpiresAt,
        diagnostic_reason: diagnosticReason,
      };
      state.runs.push(run);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'run.start',
        resource_kind: 'run',
        resource_id: run.id,
        metadata: {
          pipeline_id: pipeline.id,
          policy_version_id: pv.id,
          partition_count: run.partitions.length,
          selected_tables: rawSelected,
          policy_tables_total: policyTablesTotal,
          diagnostic_logging: diagnosticLogging,
          ...(diagnosticExpiresAt ? { diagnostic_expires_at: diagnosticExpiresAt } : {}),
          ...(diagnosticReason ? { diagnostic_reason: diagnosticReason } : {}),
        },
      });
      emitMockEvent(caller, {
        kind: 'run_started',
        resourceKind: 'run',
        resourceId: run.id,
        parentId: pipeline.id,
        summary: `${caller.username} started run ${run.id.slice(-8)} on ${pipeline.name}`,
        severity: 'info',
      });
      scheduleMockRunProgress(run.id, caller);
      return run;
    },
    { status: 201 },
  ),
  route(
    'post',
    '/pipelines/{id}/clear',
    async ({ request, params, caller }) => {
      requirePermission(caller, 'runs:execute');
      let body: ClearPipelineRequest = {};
      const rawText = await request.text();
      if (rawText.trim().length > 0) {
        try {
          body = JSON.parse(rawText) as ClearPipelineRequest;
        } catch {
          throw validation('request body contains malformed JSON');
        }
      }
      const rawSelected = body.selected_tables ?? null;
      const basePipeline = state.pipelines.find((p) => p.id === (params.id ?? ''));
      if (!basePipeline) throw notFound('pipeline', params.id ?? '');
      const basePv = findVersion(basePipeline.policy_id, basePipeline.policy_version);
      if (basePv.state !== 'approved') {
        throw validation(
          `cannot clear destination with an unapproved policy version (v${basePv.version} is ${basePv.state})`,
        );
      }
      if (rawSelected !== null) {
        if (rawSelected.length === 0) {
          throw badRequest('selected_tables must contain at least one table');
        }
        const allowed = new Set(
          basePv.definition.tables.map((t) => qualifiedTableName(t.schema_name, t.table_name)),
        );
        const seen = new Set<string>();
        for (const tableId of rawSelected) {
          if (seen.has(tableId)) {
            throw badRequest(`duplicate table in selected_tables: \`${tableId}\``);
          }
          if (!allowed.has(tableId)) {
            throw badRequest(`unknown table in selected_tables: \`${tableId}\``);
          }
          seen.add(tableId);
        }
      }
      const { pipeline, pv, activeTables, specs } = partitionsFor(params.id ?? '', 1, rawSelected);
      const runId = nextMockId(MOCK_ID_KIND.run);
      const partitions: RunPartition[] = specs.map((s) => ({
        id: nextMockId(MOCK_ID_KIND.partition),
        run_id: runId,
        partition_id: s.partitionId,
        table_schema: s.schema,
        table_name: s.table,
        spec: { kind: 'clear', ordinal: 0 },
        status: 'pending',
        attempts: 0,
        max_attempts: pipeline.retry_max_attempts,
        lease_owner: null,
        lease_expires_at: null,
        next_attempt_at: null,
        checkpoint: null,
        error_kind: null,
        error_detail: null,
        write_manifest: null,
        started_at: null,
        finished_at: null,
      }));
      const sink = state.sinks.find((s) => s.id === pipeline.sink_id);
      const destinationTargets = activeTables.map((t) => {
        const resolved = resolveDestinationTarget(
          { schema_name: t.schema_name, table_name: t.table_name },
          {
            mode: pipeline.destination_namespace_mode,
            format: pipeline.destination_namespace_format ?? '',
            tablePrefix: pipeline.destination_table_prefix ?? '',
          },
          sinkDefaultNamespace(sink),
          sinkKindFromRecord(sink),
        );
        return {
          source_schema: t.schema_name,
          source_table: t.table_name,
          destination_namespace: resolved.destinationNamespace,
          destination_table: resolved.destinationTable,
        };
      });
      const policyTablesTotal = pv.definition.tables.length;
      const run: Run = {
        id: runId,
        pipeline_id: pipeline.id,
        pipeline_name: pipeline.name,
        policy_version_id: pv.id,
        snapshot_id: null,
        status: 'planned',
        read_mode: 'selective',
        partitions_total: partitions.length,
        partitions_completed: 0,
        data_committed: false,
        post_job_results: [],
        destination_namespace_mode: pipeline.destination_namespace_mode,
        destination_namespace_format: pipeline.destination_namespace_format ?? null,
        destination_table_prefix: pipeline.destination_table_prefix ?? null,
        include_destination_metadata_columns: Boolean(
          pipeline.include_destination_metadata_columns,
        ),
        destination_targets: destinationTargets,
        ...(rawSelected !== null ? { selected_tables: [...rawSelected] } : {}),
        policy_tables_total: policyTablesTotal,
        clear_only: true,
        partitions,
        rows_in: 0,
        rows_out: 0,
        bytes_written: 0,
        key_versions: {},
        triggered_by: caller.id,
        started_at: new Date().toISOString(),
        finished_at: null,
        commit_id: null,
        stage_id: `clear-${runId.slice(-6)}`,
      };
      state.runs.push(run);
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'pipeline.clear',
        resource_kind: 'run',
        resource_id: run.id,
        metadata: {
          pipeline_id: pipeline.id,
          policy_version_id: pv.id,
          partition_count: run.partitions.length,
          destination_targets: destinationTargets,
          selected_tables: rawSelected,
          policy_tables_total: policyTablesTotal,
          clear_only: true,
        },
      });
      emitMockEvent(caller, {
        kind: 'run_started',
        resourceKind: 'run',
        resourceId: run.id,
        parentId: pipeline.id,
        summary: `${caller.username} queued destination clear run ${run.id.slice(-8)} on ${pipeline.name} (${partitions.length} table(s))`,
        severity: 'warning',
      });
      scheduleMockRunProgress(run.id, caller);
      return run;
    },
    { status: 201 },
  ),
  route('get', '/runs', ({ url, caller }) => {
    requirePermission(caller, 'catalog:read');
    const pipelineId = url.searchParams.get('pipeline_id');
    const status = url.searchParams.get('status');
    const rawQuery = url.searchParams.get('q')?.trim().toLowerCase() ?? '';
    const normalizedQuery = rawQuery.startsWith('run-') ? rawQuery.slice(4) : rawQuery;
    const rawLimit = url.searchParams.get('limit');
    const rawOffset = url.searchParams.get('offset');
    const rawIncludePartitions = url.searchParams.get('include_partitions');
    const rawFrom = url.searchParams.get('from')?.trim() || null;
    const rawTo = url.searchParams.get('to')?.trim() || null;
    if (
      rawIncludePartitions !== null &&
      rawIncludePartitions !== 'true' &&
      rawIncludePartitions !== 'false'
    ) {
      throw validation('include_partitions must be a boolean');
    }
    let fromMs: number | null = null;
    let toMs: number | null = null;
    if (rawFrom) {
      const parsed = Date.parse(rawFrom);
      if (!Number.isFinite(parsed)) {
        throw validation('invalid `from` timestamp');
      }
      fromMs = parsed;
    }
    if (rawTo) {
      const parsed = Date.parse(rawTo);
      if (!Number.isFinite(parsed)) {
        throw validation('invalid `to` timestamp');
      }
      toMs = parsed;
    }
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      throw badRequest('`from` timestamp must be less than or equal to `to` timestamp');
    }
    const includePartitions = rawIncludePartitions !== 'false';
    const parsedLimit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : 50;
    const effectiveLimit = Number.isFinite(parsedLimit)
      ? Math.min(500, Math.max(1, parsedLimit))
      : 50;
    const parsedOffset = rawOffset !== null ? Number.parseInt(rawOffset, 10) : 0;
    const effectiveOffset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;

    const filtered = state.runs
      .filter((r) => !pipelineId || r.pipeline_id === pipelineId)
      .filter((r) => !status || r.status === status)
      .filter((r) => !normalizedQuery || r.id.toLowerCase().includes(normalizedQuery))
      .filter((r) => {
        if (fromMs === null && toMs === null) return true;
        const startedMs = Date.parse(r.started_at);
        if (fromMs !== null && startedMs < fromMs) return false;
        if (toMs !== null && startedMs > toMs) return false;
        return true;
      })
      .slice()
      .sort((a, b) => b.started_at.localeCompare(a.started_at) || b.id.localeCompare(a.id));

    const total = filtered.length;
    const start = Math.min(effectiveOffset, total);
    const end = Math.min(start + effectiveLimit, total);
    const runs = filtered.slice(start, end).map((run) => {
      const partitionsTotal = run.partitions.length;
      const partitionsCompleted = run.partitions.filter((p) => p.status === 'completed').length;
      const parent = run.pipeline_id
        ? state.pipelines.find((p) => p.id === run.pipeline_id)
        : undefined;
      return {
        ...run,
        connection_id: run.connection_id ?? parent?.connection_id ?? null,
        sink_id: run.sink_id ?? parent?.sink_id ?? null,
        policy_id: run.policy_id ?? parent?.policy_id ?? null,
        partitions_total: partitionsTotal,
        partitions_completed: partitionsCompleted,
        partitions: includePartitions ? run.partitions : [],
      };
    });
    return {
      runs,
      total,
      limit: effectiveLimit,
      offset: effectiveOffset,
      has_more: end < total,
    };
  }),
  route('get', '/runs/{id}', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const run = findRun(params.id ?? '');
    const parent = run.pipeline_id
      ? state.pipelines.find((p) => p.id === run.pipeline_id)
      : undefined;
    return {
      ...run,
      connection_id: run.connection_id ?? parent?.connection_id ?? null,
      sink_id: run.sink_id ?? parent?.sink_id ?? null,
      policy_id: run.policy_id ?? parent?.policy_id ?? null,
      partitions_total: run.partitions.length,
      partitions_completed: run.partitions.filter((p) => p.status === 'completed').length,
    };
  }),
  route('post', '/runs/{id}/abort', async ({ request, params, caller }) => {
    requirePermission(caller, 'runs:execute');
    const body = await jsonBody<AbortRunRequest>(request);
    if (!body.reason?.trim()) throw validation('aborting a run requires a reason');
    const run = findRun(params.id ?? '');
    if (run.status === 'committed' || run.status === 'aborted') {
      throw conflict(`run cannot be aborted from status ${run.status}`);
    }
    clearMockRunTimer(run.id);
    run.status = 'aborted';
    run.finished_at = new Date().toISOString();
    emitMockEvent(caller, {
      kind: 'run_aborted',
      resourceKind: 'run',
      resourceId: run.id,
      parentId: run.pipeline_id ?? null,
      summary: `${caller.username} aborted run ${run.id.slice(-8)}`,
      severity: 'warning',
    });
    return run;
  }),
  route('post', '/runs/{id}/retry-failed', async ({ request, params, caller }) => {
    requirePermission(caller, 'runs:execute');
    const body = await jsonBody<RetryFailedPartitionsRequest>(request);
    const additionalAttempts = body.additional_attempts ?? 3;
    if (additionalAttempts < 1 || additionalAttempts > 100) {
      throw validation('additional_attempts must be between 1 and 100');
    }
    if (body.partition_ids && body.partition_ids.length === 0) {
      throw validation('partition_ids must not be empty when specified');
    }
    const run = findRun(params.id ?? '');
    if (run.status !== 'failed' && run.status !== 'running') {
      throw conflict(`cannot retry failed partitions for run in status ${run.status}`);
    }
    if (!run.stage_id?.trim()) {
      throw conflict('cannot retry failed partitions: run has no active stage_id');
    }
    const pv = state.policyVersions.find((v) => v.id === run.policy_version_id);
    if (!pv || pv.state !== 'approved') {
      throw conflict('cannot retry failed partitions: policy version is no longer approved');
    }

    const targets = body.partition_ids
      ? body.partition_ids.map((rawId) => {
          const id = rawId.trim();
          const match = run.partitions.find((p) => p.partition_id === id || p.id === id);
          if (!match) throw notFound('run_partition', id);
          const isRetryingBackoff = match.status === 'pending' && Boolean(match.next_attempt_at);
          if (match.status !== 'failed' && !isRetryingBackoff) {
            throw conflict(`partition ${match.partition_id} is not in failed or retrying status`);
          }
          return match;
        })
      : run.partitions.filter((p) => p.status === 'failed');

    if (targets.length === 0) {
      throw conflict('run has no failed partitions to retry');
    }

    const uniqueTargets = Array.from(new Set(targets));
    for (const part of uniqueTargets) {
      const wasFailed = part.status === 'failed';
      part.status = 'pending';
      part.lease_owner = null;
      part.lease_expires_at = null;
      part.next_attempt_at = null;
      part.failure_origin = null;
      part.error_category = null;
      part.error_kind = null;
      part.error_detail = null;
      part.finished_at = null;
      if (body.reset_checkpoint) {
        part.checkpoint = null;
      }
      part.max_attempts += additionalAttempts;
      if (wasFailed) {
        part.max_attempts += additionalAttempts;
      }
    }
    run.status = 'running';
    run.finished_at = null;
    emitMockEvent(caller, {
      kind: 'run_updated',
      resourceKind: 'run',
      resourceId: run.id,
      parentId: run.pipeline_id ?? null,
      summary: `${caller.username} retried failed partitions on run ${run.id.slice(-8)}`,
      severity: 'info',
    });
    return run;
  }),
  route('post', '/runs/{id}/partitions/{partition_id}/reset-checkpoint', ({ params, caller }) => {
    requirePermission(caller, 'runs:execute');
    const run = findRun(params.id ?? '');
    if (run.status !== 'failed' && run.status !== 'running') {
      throw conflict(`cannot reset partition checkpoint for run in status ${run.status}`);
    }
    const target = (params.partition_id ?? '').trim();
    if (!target) {
      throw validation('partition_id must not be empty');
    }
    const part = run.partitions.find((p) => p.id === target || p.partition_id === target);
    if (!part) {
      throw notFound('run_partition', target);
    }
    if (part.status !== 'pending' && part.status !== 'failed') {
      throw conflict(
        `cannot reset checkpoint for partition ${part.partition_id} in status ${part.status}`,
      );
    }
    part.checkpoint = null;
    emitMockEvent(caller, {
      kind: 'run_updated',
      resourceKind: 'run',
      resourceId: run.id,
      parentId: run.pipeline_id ?? null,
      summary: `${caller.username} reset checkpoint for ${part.partition_id} on run ${run.id.slice(-8)}`,
      severity: 'warning',
    });
    return run;
  }),
  route('get', '/runs/{id}/compliance-report', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const report = state.reports.find((r) => r.run_id === params.id);
    if (!report) throw notFound('compliance report', params.id ?? '');
    return report;
  }),
  http.get(`${API_BASE}/runs/:id/privacy-report`, ({ request, params }) => {
    try {
      const caller = authenticate(request);
      requirePermission(caller, 'catalog:read');
      const runId = String(params.id ?? '');
      const url = new URL(request.url);
      const formatRaw = (url.searchParams.get('format') ?? 'json').trim().toLowerCase();
      if (formatRaw !== '' && formatRaw !== 'json' && formatRaw !== 'csv') {
        throw badRequest('unsupported privacy report format; expected `json` or `csv`');
      }
      const report = state.privacyReports.find((r) => r.run_id === runId);
      if (!report) throw notFound('privacy report', runId);
      if (formatRaw === 'csv') {
        return new HttpResponse(formatRunPrivacyReportCsv(report), {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="privacy-report-${report.run_id.slice(0, 8)}.csv"`,
          },
        });
      }
      return HttpResponse.json(report);
    } catch (err) {
      if (err instanceof MockHttpError) {
        return HttpResponse.json(
          { error: { code: err.code, message: err.message } },
          { status: err.status },
        );
      }
      throw err;
    }
  }),
  route('get', '/runs/{id}/lineage', ({ params, caller }) => {
    requirePermission(caller, 'catalog:read');
    findRun(params.id ?? '');
    return state.lineage.filter((e) => e.run_id === params.id);
  }),
  route('get', '/runs/{id}/logs', async ({ request, params, caller }) => {
    requirePermission(caller, 'catalog:read');
    const run = findRun(params.id ?? '');
    const url = new URL(request.url);
    const rawMode = (url.searchParams.get('mode') ?? 'redacted').trim().toLowerCase();
    if (rawMode !== '' && rawMode !== 'redacted' && rawMode !== 'diagnostic') {
      throw badRequest('invalid log mode; expected `redacted` or `diagnostic`');
    }
    const mode: 'redacted' | 'diagnostic' = rawMode === 'diagnostic' ? 'diagnostic' : 'redacted';
    if (mode === 'diagnostic') {
      requirePermission(caller, 'runs:diagnostic_logs');
    }
    const diagnosticEnabled = Boolean(run.diagnostic_logging);
    const expiresMs = run.diagnostic_expires_at ? Date.parse(run.diagnostic_expires_at) : NaN;
    const diagnosticExpired =
      diagnosticEnabled && Number.isFinite(expiresMs) && expiresMs <= Date.now();
    const buf = ensureMockRunLogs(run, mode);
    if (mode === 'diagnostic' && diagnosticEnabled && !diagnosticExpired) {
      await appendMockAuditEntry(state, {
        actor_id: caller.id,
        actor_role: primaryRoleOf(caller),
        action: 'run.diagnostic_logs.view',
        resource_kind: 'run',
        resource_id: run.id,
        metadata: {
          mode: 'diagnostic',
          diagnostic_enabled: diagnosticEnabled,
          diagnostic_expired: diagnosticExpired,
        },
      });
    }
    const partitionId = url.searchParams.get('partition_id')?.trim() || null;
    const rawAttempt = url.searchParams.get('attempt');
    const attempt =
      rawAttempt !== null && rawAttempt.trim() !== '' ? Number.parseInt(rawAttempt, 10) : null;
    const rawLevel = url.searchParams.get('level')?.trim().toLowerCase() || null;
    let level: RunLogLevel | null = null;
    if (rawLevel !== null) {
      if (rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'error') {
        level = rawLevel;
      } else {
        throw badRequest('invalid log level filter; expected `info`, `warn`, or `error`');
      }
    }
    const q = url.searchParams.get('q')?.trim().toLowerCase() || null;
    const rawCursor = url.searchParams.get('cursor');
    const cursor =
      rawCursor !== null && rawCursor.trim() !== '' ? Number.parseInt(rawCursor, 10) : null;
    const rawLimit = url.searchParams.get('limit');
    const parsedLimit = rawLimit !== null ? Number.parseInt(rawLimit, 10) : 200;
    const limit = Number.isFinite(parsedLimit) ? Math.min(500, Math.max(1, parsedLimit)) : 200;

    const availablePartitions = new Set<string>();
    const availableAttempts = new Set<number>();
    const matching: RunLogEntry[] = [];

    for (const entry of buf.entries) {
      availablePartitions.add(entry.partition_id);
      availableAttempts.add(entry.attempt);
      if (partitionId && entry.partition_id !== partitionId) continue;
      if (attempt !== null && Number.isFinite(attempt) && entry.attempt !== attempt) continue;
      if (level && entry.level !== level) continue;
      if (q) {
        const hay =
          `${entry.message} ${entry.stage} ${entry.partition_id} ${entry.worker_id}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      matching.push(entry);
    }

    const afterCursor =
      cursor !== null && Number.isFinite(cursor)
        ? matching.filter((e) => e.seq > cursor)
        : matching;
    const page = afterCursor.slice(0, limit).map((e) => ({ ...e }));
    const hasMore = afterCursor.length > limit;
    const nextCursor = hasMore && page.length > 0 ? page.at(-1)!.seq : null;

    const resp: RunLogsResponse = {
      run_id: run.id,
      mode,
      diagnostic_enabled: diagnosticEnabled,
      diagnostic_expired: diagnosticExpired,
      diagnostic_expires_at: run.diagnostic_expires_at ?? null,
      entries: page,
      total_retained: buf.entries.length,
      total_matching: matching.length,
      truncated: buf.truncated,
      dropped_count: buf.droppedCount,
      next_cursor: nextCursor,
      available_partitions: [...availablePartitions].sort(),
      available_attempts: [...availableAttempts].sort((a, b) => a - b),
    };
    return resp;
  }),
  http.get(`${API_BASE}/runs/:id/logs/download`, async ({ request, params }) => {
    try {
      const caller = authenticate(request);
      requirePermission(caller, 'catalog:read');
      const runId = typeof params.id === 'string' ? params.id : '';
      const run = findRun(runId);
      const url = new URL(request.url);
      const rawMode = (url.searchParams.get('mode') ?? 'redacted').trim().toLowerCase();
      if (rawMode !== '' && rawMode !== 'redacted' && rawMode !== 'diagnostic') {
        throw badRequest('invalid log mode; expected `redacted` or `diagnostic`');
      }
      const mode: 'redacted' | 'diagnostic' = rawMode === 'diagnostic' ? 'diagnostic' : 'redacted';
      if (mode === 'diagnostic') {
        requirePermission(caller, 'runs:diagnostic_logs');
      }
      const diagnosticEnabled = Boolean(run.diagnostic_logging);
      const expiresMs = run.diagnostic_expires_at ? Date.parse(run.diagnostic_expires_at) : NaN;
      const diagnosticExpired =
        diagnosticEnabled && Number.isFinite(expiresMs) && expiresMs <= Date.now();
      const buf = ensureMockRunLogs(run, mode);
      const rawFormat = (url.searchParams.get('format') ?? 'text').trim().toLowerCase();
      if (
        rawFormat !== '' &&
        rawFormat !== 'text' &&
        rawFormat !== 'txt' &&
        rawFormat !== 'log' &&
        rawFormat !== 'jsonl' &&
        rawFormat !== 'ndjson'
      ) {
        throw badRequest('unsupported run log download format; expected `text` or `jsonl`');
      }
      const isJsonl = rawFormat === 'jsonl' || rawFormat === 'ndjson';
      if (mode === 'diagnostic') {
        await appendMockAuditEntry(state, {
          actor_id: caller.id,
          actor_role: primaryRoleOf(caller),
          action: 'run.diagnostic_logs.download',
          resource_kind: 'run',
          resource_id: run.id,
          metadata: {
            mode: 'diagnostic',
            format: isJsonl ? 'jsonl' : 'text',
            diagnostic_enabled: diagnosticEnabled,
            diagnostic_expired: diagnosticExpired,
          },
        });
      }
      const shortId = run.id.slice(0, 8);
      const body = isJsonl
        ? buf.entries.map((e) => JSON.stringify(e)).join('\n') +
          (buf.entries.length > 0 ? '\n' : '')
        : buf.entries
            .map(
              (e) =>
                `${e.timestamp} [${e.level.toUpperCase()}] ${e.partition_id} #${e.attempt} [${e.stage}] ${e.message}\n`,
            )
            .join('');
      const modeSuffix = mode === 'diagnostic' ? '-diagnostic' : '';
      return new HttpResponse(body, {
        status: 200,
        headers: {
          'Content-Type': isJsonl
            ? 'application/x-ndjson; charset=utf-8'
            : 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="unbak-run-${shortId}${modeSuffix}.${isJsonl ? 'jsonl' : 'log'}"`,
          'Cache-Control': 'no-store',
          'X-Run-Logs-Truncated': buf.truncated ? 'true' : 'false',
          'X-Run-Logs-Mode': mode,
          'X-Run-Logs-Diagnostic-Expired': diagnosticExpired ? 'true' : 'false',
        },
      });
    } catch (err) {
      if (err instanceof MockHttpError) {
        return HttpResponse.json(
          { error: { code: err.code, message: err.message } },
          { status: err.status },
        );
      }
      throw err;
    }
  }),
  route('get', '/settings/signup', ({ caller }) => {
    requirePermission(caller, 'users:manage');
    return {
      ...state.signupSettings,
      allowed_domains: [...state.signupSettings.allowed_domains],
      overridden_by_sso: Boolean(state.oidcConfig.enabled && state.oidcConfig.require_sso_auth),
    };
  }),
  route('put', '/settings/signup', async ({ request, caller }) => {
    requirePermission(caller, 'users:manage');
    const body = await jsonBody<UpdateWorkspaceSignupSettingsRequest>(request);
    const rawDomains = body.allowed_domains ?? [];
    const deduped: string[] = [];
    for (const raw of rawDomains) {
      const stripped = raw.trim().replace(/^@/, '').trim().toLowerCase();
      if (
        !stripped ||
        stripped.length > 253 ||
        /\s/.test(stripped) ||
        !stripped.includes('.') ||
        !stripped
          .split('.')
          .every(
            (label) =>
              label.length >= 1 &&
              label.length <= 63 &&
              /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
          )
      ) {
        throw validation(`allowed email domain \`${stripped || raw}\` is invalid`);
      }
      if (!deduped.includes(stripped)) {
        deduped.push(stripped);
      }
    }
    if (body.enabled && deduped.length === 0) {
      throw validation(
        'at least one allowed email domain is required when self-service signup is enabled',
      );
    }
    const defaultRole = body.default_role?.trim() ?? '';
    const roleRec = state.roles.find((r) => r.name === defaultRole);
    if (!roleRec) {
      throw validation(`default signup role \`${defaultRole}\` does not exist`);
    }
    const highRiskPerms = new Set(
      PERMISSION_CATALOG.filter((p) => p.high_risk).map((p) => p.permission),
    );
    if (
      roleRec.name === 'admin' ||
      roleRec.name === 'approver' ||
      roleRec.permissions.some((p) => highRiskPerms.has(p))
    ) {
      throw validation(
        `high-risk role \`${defaultRole}\` cannot be assigned as the default self-service signup role`,
      );
    }
    const overriddenBySso = Boolean(state.oidcConfig.enabled && state.oidcConfig.require_sso_auth);
    state.signupSettings = {
      enabled: Boolean(body.enabled),
      allowed_domains: deduped,
      default_role: roleRec.name,
      updated_at: new Date().toISOString(),
      overridden_by_sso: overriddenBySso,
    };
    await appendMockAuditEntry(state, {
      actor_id: caller.id,
      actor_role: primaryRoleOf(caller),
      action: 'settings.signup.update',
      resource_kind: 'signup_settings',
      resource_id: 'workspace',
      metadata: {
        enabled: state.signupSettings.enabled,
        allowed_domains: state.signupSettings.allowed_domains,
        default_role: state.signupSettings.default_role,
      },
    });
    return {
      ...state.signupSettings,
      allowed_domains: [...state.signupSettings.allowed_domains],
      overridden_by_sso: overriddenBySso,
    };
  }),
  route('get', '/notifications/smtp', ({ caller }) => {
    requirePermission(caller, 'notifications:manage');
    return { ...state.smtpSettings };
  }),
  route('put', '/notifications/smtp', async ({ request, caller }) => {
    requirePermission(caller, 'notifications:manage');
    const body = await jsonBody<UpdateWorkspaceSmtpSettingsRequest>(request);
    const host = body.host?.trim() ?? '';
    const fromAddress = body.from_address?.trim() ?? '';
    const username = body.username?.trim() || null;
    if (!host) throw validation('SMTP relay host must not be empty');
    if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
      throw validation('SMTP relay port must be between 1 and 65535');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromAddress)) {
      throw validation('SMTP sender address must be a valid RFC 5322 email address');
    }
    const nextSecretId = body.secret_id ?? null;
    const secretChanged = nextSecretId !== (state.smtpSettings.secret_id ?? null);
    const endpointChangedWithSecret =
      nextSecretId !== null &&
      (host !== state.smtpSettings.host || body.port !== state.smtpSettings.port);
    if ((secretChanged && nextSecretId !== null) || endpointChangedWithSecret) {
      requirePermission(caller, 'keys:manage');
    }
    if (nextSecretId) {
      const secret = state.secrets.find((s) => s.id === nextSecretId);
      if (!secret) throw notFound('secret', nextSecretId);
      if (secret.purpose !== 'smtp_credential') {
        throw validation(
          caller.permissions.includes('keys:read')
            ? `SMTP relay authentication requires an \`smtp_credential\` secret (secret \`${secret.id}\` has purpose \`${secret.purpose}\`)`
            : 'SMTP relay authentication requires an `smtp_credential` secret',
        );
      }
    }
    state.smtpSettings = {
      configured: true,
      host,
      port: body.port,
      tls_mode: body.tls_mode ?? 'starttls',
      from_address: fromAddress,
      username,
      secret_id: nextSecretId,
      updated_at: new Date().toISOString(),
    };
    return { ...state.smtpSettings };
  }),
  route('delete', '/notifications/smtp', ({ caller }) => {
    requirePermission(caller, 'notifications:manage');
    state.smtpSettings = {
      configured: false,
      host: null,
      port: null,
      tls_mode: null,
      from_address: null,
      username: null,
      secret_id: null,
      updated_at: null,
    };
    return { ...state.smtpSettings };
  }),
  route('post', '/notifications/smtp/test', async ({ request, caller }) => {
    requirePermission(caller, 'notifications:manage');
    const body = await jsonBody<TestWorkspaceSmtpSettingsRequest>(request);
    const host = body.host?.trim() ?? '';
    const fromAddress = body.from_address?.trim() ?? '';
    const testRecipient = body.test_recipient?.trim() || null;
    if (!host) throw validation('SMTP relay host must not be empty');
    if (!Number.isInteger(body.port) || body.port < 1 || body.port > 65535) {
      throw validation('SMTP relay port must be between 1 and 65535');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromAddress)) {
      throw validation('SMTP sender address must be a valid RFC 5322 email address');
    }
    if (testRecipient && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(testRecipient)) {
      throw validation('SMTP test recipient address must be a valid RFC 5322 email address');
    }
    const nextSecretId = body.secret_id ?? null;
    const secretChanged = nextSecretId !== (state.smtpSettings.secret_id ?? null);
    const endpointChangedWithSecret =
      nextSecretId !== null &&
      (!state.smtpSettings.configured ||
        host !== state.smtpSettings.host ||
        body.port !== state.smtpSettings.port);
    if ((secretChanged && nextSecretId !== null) || endpointChangedWithSecret) {
      requirePermission(caller, 'keys:manage');
    }
    if (nextSecretId) {
      const secret = state.secrets.find((s) => s.id === nextSecretId);
      if (!secret) throw notFound('secret', nextSecretId);
      if (secret.purpose !== 'smtp_credential') {
        throw validation(
          caller.permissions.includes('keys:read')
            ? `SMTP relay authentication requires an \`smtp_credential\` secret (secret \`${secret.id}\` has purpose \`${secret.purpose}\`)`
            : 'SMTP relay authentication requires an `smtp_credential` secret',
        );
      }
    }
    const tlsMode = body.tls_mode ?? 'starttls';
    const tlsLabel = tlsMode === 'tls' ? 'Implicit TLS' : 'STARTTLS';
    const authenticated = Boolean(body.username?.trim() || nextSecretId);
    const mode = testRecipient ? 'test_email' : 'connection_check';
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[::1\])/i.test(host)) {
      const blocked: TestWorkspaceSmtpSettingsResponse = {
        status: 'blocked',
        mode,
        tls_mode: tlsMode,
        authenticated: false,
        latency_ms: 4,
        smtp_status: null,
        detail: 'SMTP relay blocked by SSRF policy (loopback/private host)',
        response_snippet: null,
        tested_at: new Date().toISOString(),
      };
      return blocked;
    }
    const res: TestWorkspaceSmtpSettingsResponse = {
      status: 'delivered',
      mode,
      tls_mode: tlsMode,
      authenticated,
      latency_ms: 142,
      smtp_status: 250,
      detail:
        mode === 'test_email'
          ? authenticated
            ? `${tlsLabel} handshake, AUTH, and test email delivery succeeded`
            : `${tlsLabel} handshake and test email delivery succeeded`
          : authenticated
            ? `${tlsLabel} handshake and AUTH succeeded`
            : `${tlsLabel} handshake succeeded`,
      response_snippet: mode === 'test_email' ? '250 2.0.0 OK queued' : '250 OK',
      tested_at: new Date().toISOString(),
    };
    return res;
  }),
  route('get', '/notifications/channels', ({ caller }) => {
    requirePermission(caller, 'notifications:manage');
    return [...state.notificationChannels];
  }),
  route(
    'post',
    '/notifications/channels',
    async ({ request, caller }) => {
      requirePermission(caller, 'notifications:manage');
      const body = await jsonBody<CreateNotificationChannelRequest>(request);
      const name = body.name?.trim() ?? '';
      const url = body.url?.trim() ?? '';
      const rawRecipients = body.recipients ?? [];
      if (!name) throw validation('notification channel name must not be empty');
      if (!body.events || body.events.length === 0) {
        throw validation('notification channel must subscribe to at least one event');
      }
      if (state.notificationChannels.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
        throw conflict(`notification channel named \`${name}\` already exists`);
      }
      const recipients: string[] = [];
      if (body.kind === 'email') {
        if (url) {
          throw validation('email notification channels must not specify a webhook URL');
        }
        if (body.secret_id) {
          throw validation(
            'email notification channels use workspace SMTP relay credentials and must not attach a webhook signing secret',
          );
        }
        const seen = new Set<string>();
        for (const raw of rawRecipients) {
          const email = raw.trim();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            throw validation(`recipient "${email}" must be a valid RFC 5322 email address`);
          }
          const lower = email.toLowerCase();
          if (!seen.has(lower)) {
            seen.add(lower);
            recipients.push(email);
          }
        }
        if (recipients.length === 0) {
          throw validation('email notification channel must include at least one recipient');
        }
        if (recipients.length > 20) {
          throw validation('email notification channel supports at most 20 recipients');
        }
      } else {
        if (!url.startsWith('https://')) {
          throw validation('notification webhook URL must use https://');
        }
        if (rawRecipients.length > 0) {
          throw validation('recipients are only supported for email notification channels');
        }
        if (body.secret_id) {
          const secret = state.secrets.find((s) => s.id === body.secret_id);
          if (!secret) {
            throw notFound('secret', body.secret_id);
          }
          if (secret.purpose !== 'webhook_signing') {
            throw validation(
              caller.permissions.includes('keys:read')
                ? `webhook signing requires a \`webhook_signing\` secret (secret \`${secret.id}\` has purpose \`${secret.purpose}\`)`
                : 'webhook signing requires a `webhook_signing` secret',
            );
          }
        }
      }
      const customHeaders = (body.custom_headers ?? []).map((h) => ({
        name: h.name.trim(),
        value: h.value ?? null,
        secret_id: h.secret_id ?? null,
        value_prefix: h.value_prefix ?? null,
      }));
      const payloadProperties = (body.payload_properties ?? []).map((p) => ({
        key: p.key.trim(),
        value_template: p.value_template,
      }));
      if (body.kind !== 'generic_webhook') {
        if (customHeaders.length > 0) {
          throw validation(
            'custom_headers is only supported for `generic_webhook` notification channels',
          );
        }
        if (payloadProperties.length > 0) {
          throw validation(
            'payload_properties is only supported for `generic_webhook` notification channels',
          );
        }
      } else {
        if (customHeaders.length > 16) {
          throw validation('notification channel supports at most 16 custom headers');
        }
        const seenHeaders = new Set<string>();
        for (const h of customHeaders) {
          const lower = h.name.toLowerCase();
          if (
            !h.name ||
            !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(h.name) ||
            lower === 'host' ||
            lower === 'content-length' ||
            lower === 'content-type' ||
            lower.startsWith('x-unbak-')
          ) {
            throw validation(`custom header \`${h.name}\` is invalid or reserved`);
          }
          if (seenHeaders.has(lower)) {
            throw validation(`duplicate custom header \`${h.name}\``);
          }
          seenHeaders.add(lower);
          if (h.secret_id) {
            const secret = state.secrets.find((s) => s.id === h.secret_id);
            if (!secret) throw notFound('secret', h.secret_id);
            if (secret.purpose !== 'webhook_signing') {
              throw validation('custom header secret requires a `webhook_signing` secret');
            }
          }
        }
        if (payloadProperties.length > 32) {
          throw validation('notification channel supports at most 32 payload properties');
        }
        const seenKeys = new Set<string>();
        for (const p of payloadProperties) {
          if (!p.key || seenKeys.has(p.key)) {
            throw validation(`invalid or duplicate payload property key \`${p.key}\``);
          }
          seenKeys.add(p.key);
        }
      }
      const pipelineIds = [...new Set(body.pipeline_ids ?? [])];
      for (const pid of pipelineIds) {
        if (!state.pipelines.some((p) => p.id === pid)) {
          throw notFound('pipeline', pid);
        }
      }
      const environments = [...new Set(body.environments ?? [])];
      const now = new Date().toISOString();
      const channel: NotificationChannel = {
        id: nextMockId(MOCK_ID_KIND.notificationChannel),
        name,
        kind: body.kind,
        url: body.kind === 'email' ? '' : url,
        recipients,
        events: [...new Set(body.events)],
        pipeline_ids: pipelineIds,
        environments,
        enabled: body.enabled ?? true,
        secret_id: body.kind === 'generic_webhook' ? (body.secret_id ?? null) : null,
        custom_headers: body.kind === 'generic_webhook' ? customHeaders : [],
        payload_properties: body.kind === 'generic_webhook' ? payloadProperties : [],
        created_at: now,
        updated_at: now,
      };
      state.notificationChannels.push(channel);
      emitMockEvent(caller, {
        kind: 'notification_channel_created',
        resourceKind: 'notification_channel',
        resourceId: channel.id,
        summary: `${caller.username} created alert channel ${channel.id}`,
        severity: 'success',
      });
      return channel;
    },
    { status: 201 },
  ),
  route('patch', '/notifications/channels/{id}', async ({ request, params, caller }) => {
    requirePermission(caller, 'notifications:manage');
    const channel = state.notificationChannels.find((c) => c.id === params.id);
    if (!channel) throw notFound('notification_channel', params.id ?? '');
    const body = await jsonBody<UpdateNotificationChannelRequest>(request);
    if (body.name !== undefined && body.name !== null) {
      const nextName = body.name.trim();
      if (!nextName) throw validation('notification channel name must not be empty');
      if (
        state.notificationChannels.some(
          (c) => c.id !== channel.id && c.name.toLowerCase() === nextName.toLowerCase(),
        )
      ) {
        throw conflict(`notification channel named \`${nextName}\` already exists`);
      }
      channel.name = nextName;
    }
    const nextKind = body.kind ?? channel.kind;
    channel.kind = nextKind;
    if (nextKind === 'email') {
      if (body.url !== undefined && body.url !== null && body.url.trim() !== '') {
        throw validation('email notification channels must not specify a webhook URL');
      }
      channel.url = '';
      if (body.recipients !== undefined && body.recipients !== null) {
        const seen = new Set<string>();
        const normalized: string[] = [];
        for (const raw of body.recipients) {
          const email = raw.trim();
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            throw validation(`recipient "${email}" must be a valid RFC 5322 email address`);
          }
          const lower = email.toLowerCase();
          if (!seen.has(lower)) {
            seen.add(lower);
            normalized.push(email);
          }
        }
        if (normalized.length === 0) {
          throw validation('email notification channel must include at least one recipient');
        }
        if (normalized.length > 20) {
          throw validation('email notification channel supports at most 20 recipients');
        }
        channel.recipients = normalized;
      }
      channel.secret_id = null;
    } else {
      if (body.url !== undefined && body.url !== null) {
        const nextUrl = body.url.trim();
        if (!nextUrl.startsWith('https://')) {
          throw validation('notification webhook URL must use https://');
        }
        channel.url = nextUrl;
      }
      if (body.recipients !== undefined && body.recipients !== null && body.recipients.length > 0) {
        throw validation('recipients are only supported for email notification channels');
      }
      channel.recipients = [];
    }
    if (body.events !== undefined && body.events !== null) {
      if (body.events.length === 0) {
        throw validation('notification channel must subscribe to at least one event');
      }
      channel.events = [...new Set(body.events)];
    }
    if (body.pipeline_ids !== undefined && body.pipeline_ids !== null) {
      const existingPipelineIds = channel.pipeline_ids ?? [];
      const pipelineIds = [...new Set(body.pipeline_ids)];
      for (const pid of pipelineIds) {
        if (!existingPipelineIds.includes(pid) && !state.pipelines.some((p) => p.id === pid)) {
          throw notFound('pipeline', pid);
        }
      }
      if (pipelineIds.length > 0) {
        channel.auto_paused_reason = null;
      }
      channel.pipeline_ids = pipelineIds;
    }
    if (body.environments !== undefined && body.environments !== null) {
      channel.environments = [...new Set(body.environments)];
    }
    if (body.enabled !== undefined && body.enabled !== null) {
      channel.enabled = body.enabled;
      if (body.enabled) {
        channel.auto_paused_reason = null;
      }
    }
    if (nextKind !== 'email' && body.secret_id !== undefined) {
      if (body.secret_id !== null) {
        const secret = state.secrets.find((s) => s.id === body.secret_id);
        if (!secret) {
          throw notFound('secret', body.secret_id);
        }
        if (secret.purpose !== 'webhook_signing') {
          throw validation(
            caller.permissions.includes('keys:read')
              ? `webhook signing requires a \`webhook_signing\` secret (secret \`${secret.id}\` has purpose \`${secret.purpose}\`)`
              : 'webhook signing requires a `webhook_signing` secret',
          );
        }
      }
      channel.secret_id = body.secret_id;
    }
    if (nextKind !== 'generic_webhook') {
      if (body.custom_headers && body.custom_headers.length > 0) {
        throw validation(
          'custom_headers is only supported for `generic_webhook` notification channels',
        );
      }
      if (body.payload_properties && body.payload_properties.length > 0) {
        throw validation(
          'payload_properties is only supported for `generic_webhook` notification channels',
        );
      }
      channel.custom_headers = [];
      channel.payload_properties = [];
    } else {
      if (body.custom_headers !== undefined && body.custom_headers !== null) {
        if (body.custom_headers.length > 16) {
          throw validation('notification channel supports at most 16 custom headers');
        }
        channel.custom_headers = body.custom_headers.map((h) => ({
          name: h.name.trim(),
          value: h.value ?? null,
          secret_id: h.secret_id ?? null,
          value_prefix: h.value_prefix ?? null,
        }));
      }
      if (body.payload_properties !== undefined && body.payload_properties !== null) {
        if (body.payload_properties.length > 32) {
          throw validation('notification channel supports at most 32 payload properties');
        }
        channel.payload_properties = body.payload_properties.map((p) => ({
          key: p.key.trim(),
          value_template: p.value_template,
        }));
      }
    }
    channel.updated_at = new Date().toISOString();
    emitMockEvent(caller, {
      kind: 'notification_channel_updated',
      resourceKind: 'notification_channel',
      resourceId: channel.id,
      summary: `${caller.username} updated alert channel ${channel.id}`,
      severity: 'info',
    });
    return channel;
  }),
  route('delete', '/notifications/channels/{id}', ({ params, caller }) => {
    requirePermission(caller, 'notifications:manage');
    const idx = state.notificationChannels.findIndex((c) => c.id === params.id);
    if (idx === -1) throw notFound('notification_channel', params.id ?? '');
    const [removed] = state.notificationChannels.splice(idx, 1);
    emitMockEvent(caller, {
      kind: 'notification_channel_deleted',
      resourceKind: 'notification_channel',
      resourceId: removed!.id,
      summary: `${caller.username} deleted alert channel ${removed!.id}`,
      severity: 'warning',
    });
    return { id: removed!.id, deleted: true };
  }),
  route('post', '/notifications/channels/test', async ({ request, caller }) => {
    requirePermission(caller, 'notifications:manage');
    const body = await jsonBody<TestNotificationChannelDraftRequest>(request);
    const url = body.url?.trim() ?? '';
    const rawRecipients = body.recipients ?? [];
    const existing = body.channel_id
      ? state.notificationChannels.find((c) => c.id === body.channel_id)
      : undefined;
    const nextSecretId = body.secret_id ?? null;
    if (body.kind === 'email') {
      if (url) {
        throw validation('email notification channels must not specify a webhook URL');
      }
      if (nextSecretId) {
        throw validation(
          'email notification channels use workspace SMTP relay credentials and must not attach a webhook signing secret',
        );
      }
      const validRecipients = rawRecipients
        .map((r) => r.trim())
        .filter((r) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r));
      if (validRecipients.length === 0) {
        throw validation('email notification channel must include at least one recipient');
      }
    } else {
      if (!url.startsWith('https://')) {
        throw validation('notification webhook URL must use https://');
      }
      if (rawRecipients.length > 0) {
        throw validation('recipients are only supported for email notification channels');
      }
      if (nextSecretId) {
        if (body.kind !== 'generic_webhook') {
          throw validation(
            'secret_id is only supported for `generic_webhook` notification channels',
          );
        }
        const secretChanged = (existing?.secret_id ?? null) !== nextSecretId;
        const urlChanged = !existing || existing.url !== url;
        if (secretChanged || urlChanged) {
          requirePermission(caller, 'keys:manage');
        }
        const secret = state.secrets.find((s) => s.id === nextSecretId);
        if (!secret) throw notFound('secret', nextSecretId);
        if (secret.purpose !== 'webhook_signing') {
          throw validation('webhook signing requires a `webhook_signing` secret');
        }
      }
    }
    const eventKind = body.events?.[0] ?? 'run_failed';
    const isEmail = body.kind === 'email';
    const smtpUnconfigured = isEmail && !state.smtpSettings.configured;
    const isBlockedHost =
      !isEmail && /^https:\/\/(localhost|127\.|10\.|192\.168\.|169\.254\.)/i.test(url);
    const draftSummary = `Draft test notification for channel "${body.name?.trim() || 'Draft alert channel'}" from unbak Governance Console`;
    const draftProps = body.kind === 'generic_webhook' ? (body.payload_properties ?? []) : [];
    const previewObj: Record<string, unknown> =
      draftProps.length > 0
        ? Object.fromEntries(
            draftProps.map((p) => [
              p.key.trim(),
              p.value_template
                .replaceAll('{event_kind}', eventKind)
                .replaceAll('{severity}', 'info')
                .replaceAll('{summary}', draftSummary)
                .replaceAll('{console_path}', '/security')
                .replaceAll('{is_test}', 'true'),
            ]),
          )
        : {
            event_kind: eventKind,
            summary: draftSummary,
            is_test: true,
          };
    const res: TestNotificationChannelDraftResponse = {
      status: isBlockedHost ? 'blocked' : smtpUnconfigured ? 'failed' : 'delivered',
      channel_kind: body.kind,
      event_kind: eventKind,
      http_status: isBlockedHost || smtpUnconfigured ? null : isEmail ? 250 : 200,
      latency_ms: isBlockedHost ? 3 : 118,
      error_detail: isBlockedHost
        ? 'target blocked by SSRF policy (loopback/private host)'
        : smtpUnconfigured
          ? 'workspace SMTP relay is not configured'
          : null,
      request_payload_preview: JSON.stringify(previewObj),
      response_body_snippet:
        isBlockedHost || smtpUnconfigured ? null : isEmail ? '250 2.0.0 OK queued' : '{"ok":true}',
      tested_at: new Date().toISOString(),
    };
    return res;
  }),
  route('post', '/notifications/channels/{id}/test', ({ params, caller }) => {
    requirePermission(caller, 'notifications:manage');
    const channel = state.notificationChannels.find((c) => c.id === params.id);
    if (!channel) throw notFound('notification_channel', params.id ?? '');
    const deliveryId = nextMockId(MOCK_ID_KIND.notificationDelivery);
    const eventId = nextMockId(MOCK_ID_KIND.audit);
    const eventKind = channel.events[0] ?? 'run_failed';
    const isEmail = channel.kind === 'email';
    const smtpUnconfigured = isEmail && !state.smtpSettings.configured;
    const delivery: NotificationDelivery = {
      id: deliveryId,
      workspace_id: DEFAULT_WORKSPACE_ID,
      channel_id: channel.id,
      channel_name: channel.name,
      channel_kind: channel.kind,
      event_id: eventId,
      event_kind: eventKind,
      status: smtpUnconfigured ? 'failed' : 'delivered',
      http_status: smtpUnconfigured ? null : isEmail ? 250 : 200,
      attempts: 1,
      error_detail: smtpUnconfigured ? 'workspace SMTP relay is not configured' : null,
      request_payload_preview: JSON.stringify({
        delivery_id: deliveryId,
        event_id: eventId,
        event_kind: eventKind,
        resource_kind: 'notification_channel',
        resource_id: channel.id,
        summary: `Test notification for channel "${channel.name}" from unbak Governance Console`,
        is_test: true,
      }),
      response_body_snippet: smtpUnconfigured
        ? null
        : isEmail
          ? '250 2.0.0 OK queued'
          : '{"ok":true}',
      replayed_from_delivery_id: null,
      is_test: true,
      attempted_at: new Date().toISOString(),
    };
    state.notificationDeliveries.unshift(delivery);
    emitMockEvent(caller, {
      kind: 'notification_delivery_recorded',
      resourceKind: 'notification_delivery',
      resourceId: delivery.id,
      parentId: channel.id,
      summary: `Notification delivery ${delivery.id} (${delivery.status}) recorded for channel ${channel.id}`,
      severity: smtpUnconfigured ? 'warning' : 'success',
    });
    return delivery;
  }),
  route('get', '/notifications/deliveries', ({ request, caller }) => {
    requirePermission(caller, 'notifications:manage');
    const url = new URL(request.url);
    const channelId = url.searchParams.get('channel_id');
    const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '50', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
    const filtered = channelId
      ? state.notificationDeliveries.filter((d) => d.channel_id === channelId)
      : state.notificationDeliveries;
    return filtered.slice(0, limit);
  }),
  route('post', '/notifications/deliveries/{id}/retry', ({ params, caller }) => {
    requirePermission(caller, 'notifications:manage');
    const original = state.notificationDeliveries.find((d) => d.id === params.id);
    if (!original) throw notFound('notification_delivery', params.id ?? '');
    const channel = state.notificationChannels.find((c) => c.id === original.channel_id);
    if (!channel) throw notFound('notification_channel', original.channel_id);
    const deliveryId = nextMockId(MOCK_ID_KIND.notificationDelivery);
    const isEmail = channel.kind === 'email';
    const smtpUnconfigured = isEmail && !state.smtpSettings.configured;
    const replayed: NotificationDelivery = {
      id: deliveryId,
      workspace_id: DEFAULT_WORKSPACE_ID,
      channel_id: channel.id,
      channel_name: channel.name,
      channel_kind: channel.kind,
      event_id: original.event_id,
      event_kind: original.event_kind,
      status: smtpUnconfigured ? 'failed' : 'delivered',
      http_status: smtpUnconfigured ? null : isEmail ? 250 : 200,
      attempts: 1,
      error_detail: smtpUnconfigured ? 'workspace SMTP relay is not configured' : null,
      request_payload_preview: original.request_payload_preview ?? null,
      response_body_snippet: smtpUnconfigured
        ? null
        : isEmail
          ? '250 2.0.0 OK replayed'
          : '{"status":"accepted","replayed":true}',
      replayed_from_delivery_id: original.id,
      is_test: original.is_test,
      attempted_at: new Date().toISOString(),
    };
    state.notificationDeliveries.unshift(replayed);
    emitMockEvent(caller, {
      kind: 'notification_delivery_recorded',
      resourceKind: 'notification_delivery',
      resourceId: replayed.id,
      parentId: channel.id,
      summary: `Notification delivery ${replayed.id} (${replayed.status}) recorded for channel ${channel.id}`,
      severity: smtpUnconfigured ? 'warning' : 'success',
    });
    return replayed;
  }),
];

const LOW_POPULATION_ZIP3 = new Set([
  '036',
  '059',
  '102',
  '203',
  '205',
  '369',
  '556',
  '692',
  '753',
  '821',
  '823',
  '830',
  '831',
  '878',
  '879',
  '884',
  '893',
]);

function mockPreviewWarnings(
  environment: PolicyEnvironment,
  tableRef: string,
  tableEntityType: string | null,
  _tableEntityKey: string | null,
  colRule: PolicyColumnRule,
  effectiveLabel: ClassificationLabel | null,
  catalogLabel: ClassificationLabel | null,
  unsupportedReason: string | null,
): string[] {
  const warnings: string[] = [];

  if (unsupportedReason && colRule.action !== 'drop') {
    warnings.push(
      `Column \`${tableRef}.${colRule.column}\` has an unsupported source type (${unsupportedReason}); only \`drop\` is supported.`,
    );
  }

  if (environment === 'lower-env') {
    if (
      (effectiveLabel === 'phi.direct' || effectiveLabel === 'free_text_possible_phi') &&
      (colRule.action === 'keep' || colRule.action === 'cast' || colRule.action === 'generalize')
    ) {
      warnings.push(
        `Column \`${tableRef}.${colRule.column}\` (${effectiveLabel}) cannot use action \`${colRule.action}\` in lower-env.`,
      );
    }
    if (
      effectiveLabel === 'secret' &&
      (colRule.action === 'keep' ||
        colRule.action === 'cast' ||
        colRule.action === 'redact' ||
        colRule.action === 'generalize')
    ) {
      warnings.push(
        `Column \`${tableRef}.${colRule.column}\` (secret) cannot use action \`${colRule.action}\` in lower-env.`,
      );
    }
    if (effectiveLabel === null && colRule.action !== 'drop') {
      warnings.push(
        `Column \`${tableRef}.${colRule.column}\` is unclassified; lower-env requires an explicit classification before saving.`,
      );
    }
    if (
      catalogLabel !== null &&
      colRule.classification !== null &&
      colRule.classification !== undefined &&
      colRule.classification !== catalogLabel
    ) {
      warnings.push(
        `lower-env classification \`${colRule.classification}\` conflicts with reviewed catalog classification \`${catalogLabel}\``,
      );
    }
  }

  if (
    (colRule.action === 'tokenize' ||
      colRule.action === 'integer_key' ||
      colRule.action === 'fake' ||
      colRule.action === 'date_shift') &&
    !colRule.key_name?.trim()
  ) {
    warnings.push(
      `Action \`${colRule.action}\` on \`${tableRef}.${colRule.column}\` has no \`key_name\`; previewing with ephemeral fallback key \`ephemeral-preview-key\``,
    );
  }

  if (
    colRule.action === 'date_shift' &&
    !(colRule.entity_type?.trim() || tableEntityType?.trim())
  ) {
    warnings.push(
      `Action \`date_shift\` on \`${tableRef}.${colRule.column}\` requires an entity_type binding for consistent per-entity offsets.`,
    );
  }

  return warnings;
}

function mockSyntheticSamples(
  columnName: string,
  logicalType: string,
  classification: ClassificationLabel | null,
): string[] {
  const col = columnName.toLowerCase();
  const lt = logicalType.toLowerCase();

  if (lt.includes('timestamp') || col.endsWith('_at') || col.includes('timestamp')) {
    return [
      '2026-01-15T08:30:00Z',
      '2026-02-20T14:15:00Z',
      '2026-03-08T19:45:00Z',
      '2026-04-11T09:05:00Z',
      '2026-05-22T16:50:00Z',
    ];
  }
  if (lt.includes('date') || col.includes('birth') || col.includes('dob') || col.includes('date')) {
    return ['1982-04-17', '1991-11-03', '1934-02-28', '1975-09-12', '2003-06-25'];
  }
  if (col.includes('zip') || col.includes('postal')) {
    return ['02138', '10001', '94107', '03608', '60611'];
  }
  if (col.includes('ssn')) {
    return ['***-**-4821', '***-**-1094', '***-**-7732', '***-**-3318', '***-**-9506'];
  }
  if (col.includes('email')) {
    return [
      'a***@example.org',
      'b***@example.org',
      'c***@example.org',
      'd***@example.org',
      'e***@example.org',
    ];
  }
  if (col.includes('phone') || col.includes('tel')) {
    return ['555-***-0101', '555-***-0102', '555-***-0103', '555-***-0104', '555-***-0105'];
  }
  if (lt.includes('bool')) {
    return ['true', 'false', 'true', 'true', 'false'];
  }
  if (lt.includes('int') || lt.includes('uint')) {
    return ['100421', '100422', '100423', '100424', '100425'];
  }
  if (lt.includes('float') || lt.includes('double') || lt.includes('decimal')) {
    return ['124.50', '89.25', '310.00', '47.80', '205.15'];
  }
  if (lt.includes('uuid')) {
    return [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000004',
      '00000000-0000-4000-8000-000000000005',
    ];
  }
  if (classification === 'phi.direct' || col.includes('name')) {
    return ['Pat*** A.', 'Jor*** B.', 'Mor*** C.', 'Tay*** D.', 'Cas*** E.'];
  }
  return ['sample-001', 'sample-002', 'sample-003', 'sample-004', 'sample-005'];
}

function deterministicHex(seed: string, length: number): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const combined =
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0') +
    ((h1 ^ h2) >>> 0).toString(16).padStart(8, '0');
  return combined.slice(0, length);
}

function shiftIsoDate(value: string, offsetDays: number): string {
  const dateMatch = /^(\d{4}-\d{2}-\d{2})(.*)$/.exec(value);
  if (!dateMatch) return value;
  const parsed = new Date(`${dateMatch[1]}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return value;
  parsed.setUTCDate(parsed.getUTCDate() + offsetDays);
  const shiftedDate = parsed.toISOString().slice(0, 10);
  return `${shiftedDate}${dateMatch[2] ?? ''}`;
}

function buildMockTableSampleRows(
  tableRef: string,
  useUnmasked: boolean,
): Record<string, string | null>[] | null {
  const firstNames = [
    'Elena',
    'Marcus',
    'Priya',
    'Daniel',
    'Sofia',
    'Noah',
    'Hannah',
    'Liam',
    'Maya',
    'Lucas',
    'Chloe',
    'Ethan',
    'Amara',
    'Owen',
    'Zoe',
    'Caleb',
    'Nadia',
    'Julian',
    'Clara',
    'Isaac',
    'Leila',
    'Gavin',
    'Tessa',
    'Mateo',
    'Audrey',
  ];
  const lastNames = [
    'Vance',
    'Chen',
    'Nair',
    'Brooks',
    'Morales',
    'Kim',
    'Alvarez',
    'Patel',
    'Okafor',
    'Reed',
    'Nguyen',
    'Bennett',
    'Rossi',
    'Hayes',
    'Foster',
    'Sato',
    'Kowalski',
    'Silva',
    'Diaz',
    'Grant',
    'Haddad',
    'Perry',
    'Walsh',
    'Cruz',
    'Lin',
  ];
  const zips = [
    '94107',
    '90210',
    '94107',
    '10001',
    '98101',
    '94107',
    '60611',
    '94107',
    '02115',
    '30309',
  ];
  const dobs = [
    '1984-06-15',
    '1971-11-03',
    '1992-02-28',
    '1965-08-19',
    '1990-04-12',
    '1934-09-22',
    '1988-12-05',
    '1977-03-14',
    '1995-07-30',
    '1982-01-18',
  ];
  const notes = [
    'Annual wellness visit; vitals stable.',
    'Follow-up lab panel requested.',
    'Prescription refill approved.',
    null,
    'Routine screening completed.',
  ];

  if (tableRef === 'dbo.Patients') {
    return Array.from({ length: 25 }, (_, i) => {
      const id = 1001 + i;
      const first = firstNames[i % firstNames.length]!;
      const last = lastNames[i % lastNames.length]!;
      const zip = zips[i % zips.length]!;
      const dob = dobs[i % dobs.length]!;
      const mrnSuffix = String(4821 + i * 137).slice(-4);
      const ssnLast = String(1042 + i * 89).slice(-4);
      const note = notes[i % notes.length] ?? null;
      return {
        patient_id: String(id),
        mrn: useUnmasked ? `MRN-${8820 + i}-${mrnSuffix}` : `MRN-****-${mrnSuffix}`,
        ssn: i % 6 === 5 ? null : useUnmasked ? `123-45-${ssnLast}` : `***-**-${ssnLast}`,
        first_name: useUnmasked ? first : `${first[0]}***`,
        last_name: useUnmasked ? last : `${last[0]}***`,
        date_of_birth: dob,
        zip_code: zip,
        intake_notes: note,
        org_node: '/1/2/',
      };
    });
  }

  if (tableRef === 'dbo.Encounters') {
    const diagnoses = ['E11.9', 'I10', 'J06.9', 'Z00.00', 'M54.5'];
    const facilities = ['FAC-SF', 'FAC-LA', 'FAC-NYC', 'FAC-SEA', 'FAC-CHI'];
    return Array.from({ length: 25 }, (_, i) => ({
      encounter_id: String(5001 + i),
      patient_id: String(1001 + (i % 15)),
      admit_date: `2025-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}T09:15:00`,
      diagnosis_code: diagnoses[i % diagnoses.length]!,
      facility_code: facilities[i % facilities.length]!,
    }));
  }

  if (tableRef === 'dbo.FeatureKeys') {
    return Array.from({ length: 10 }, (_, i) => ({
      key_id: String(100 + i),
      secret_value: useUnmasked ? `sk_live_00${i}9f8a7b6c5d` : `sk_****_${i}c5d`,
    }));
  }

  if (tableRef === 'public.claims') {
    return Array.from({ length: 25 }, (_, i) => ({
      claim_id: String(90001 + i),
      member_id: useUnmasked ? `MEM-${44000 + i}` : `MEM-***${String(40 + i).slice(-2)}`,
      service_date: `2025-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`,
      billed_amount: String((125.5 + i * 42.25).toFixed(2)),
    }));
  }

  return null;
}

type MockPredicateCompileResult =
  { evaluate: (row: Record<string, string | null>) => boolean } | { error: string };

function compileMockRowPredicate(input: string): MockPredicateCompileResult {
  const trimmed = input.trim();
  if (!trimmed) {
    return { error: 'predicate cannot be empty' };
  }
  if ((trimmed.match(/'/g)?.length ?? 0) % 2 !== 0) {
    return { error: 'unterminated string literal' };
  }

  // Split top-level OR / AND clauses (ignoring inside single quotes).
  const splitByKeyword = (expr: string, keyword: 'OR' | 'AND'): string[] => {
    const parts: string[] = [];
    let current = '';
    let inQuote = false;
    let depth = 0;
    const upper = expr.toUpperCase();
    for (let i = 0; i < expr.length; i += 1) {
      const ch = expr[i]!;
      if (ch === "'") {
        inQuote = !inQuote;
        current += ch;
        continue;
      }
      if (!inQuote) {
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        if (
          depth === 0 &&
          upper.slice(i, i + keyword.length) === keyword &&
          (i === 0 || /\s/.test(expr[i - 1]!)) &&
          (i + keyword.length === expr.length || /\s/.test(expr[i + keyword.length]!))
        ) {
          parts.push(current.trim());
          current = '';
          i += keyword.length - 1;
          continue;
        }
      }
      current += ch;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
  };

  const compileExpr = (expr: string): MockPredicateCompileResult => {
    let s = expr.trim();
    if (!s) return { error: 'empty expression' };
    while (s.startsWith('(') && s.endsWith(')')) {
      let depth = 0;
      let balanced = true;
      let inQuote = false;
      for (let i = 0; i < s.length; i += 1) {
        if (s[i] === "'") inQuote = !inQuote;
        if (!inQuote) {
          if (s[i] === '(') depth += 1;
          else if (s[i] === ')') depth -= 1;
          if (depth === 0 && i < s.length - 1) {
            balanced = false;
            break;
          }
        }
      }
      if (!balanced) break;
      s = s.slice(1, -1).trim();
    }

    const orParts = splitByKeyword(s, 'OR');
    if (orParts.length > 1) {
      const compiled = orParts.map(compileExpr);
      const err = compiled.find((c): c is { error: string } => 'error' in c);
      if (err) return err;
      const fns = compiled.map(
        (c) => (c as { evaluate: (r: Record<string, string | null>) => boolean }).evaluate,
      );
      return { evaluate: (row) => fns.some((fn) => fn(row)) };
    }

    const andParts = splitByKeyword(s, 'AND');
    if (andParts.length > 1) {
      const compiled = andParts.map(compileExpr);
      const err = compiled.find((c): c is { error: string } => 'error' in c);
      if (err) return err;
      const fns = compiled.map(
        (c) => (c as { evaluate: (r: Record<string, string | null>) => boolean }).evaluate,
      );
      return { evaluate: (row) => fns.every((fn) => fn(row)) };
    }

    if (/^NOT\s+/i.test(s)) {
      const inner = compileExpr(s.replace(/^NOT\s+/i, ''));
      if ('error' in inner) return inner;
      return { evaluate: (row) => !inner.evaluate(row) };
    }

    const isNullMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)\s+IS\s+(NOT\s+)?NULL$/i.exec(s);
    if (isNullMatch) {
      const col = isNullMatch[1]!;
      const negated = Boolean(isNullMatch[2]);
      return {
        evaluate: (row) => {
          const val = row[col] ?? null;
          return negated ? val !== null : val === null;
        },
      };
    }

    const inMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)\s+(NOT\s+)?IN\s*\((.+)\)$/i.exec(s);
    if (inMatch) {
      const col = inMatch[1]!;
      const negated = Boolean(inMatch[2]);
      const items = inMatch[3]!.split(',').map((item) => item.trim().replace(/^'(.*)'$/, '$1'));
      return {
        evaluate: (row) => {
          const val = row[col];
          if (val === null || val === undefined) return false;
          const found = items.includes(val);
          return negated ? !found : found;
        },
      };
    }

    const cmpMatch =
      /^([a-zA-Z_][a-zA-Z0-9_]*)\s*(=|!=|<>|>=|<=|>|<|LIKE)\s*('([^']*)'|-?\d+(?:\.\d+)?|true|false)$/i.exec(
        s,
      );
    if (!cmpMatch) {
      return { error: `unexpected token near \`${s}\`` };
    }
    const col = cmpMatch[1]!;
    const op = cmpMatch[2]!.toUpperCase();
    const rawLit = cmpMatch[3]!;
    const strLit = cmpMatch[4] !== undefined ? cmpMatch[4] : rawLit;

    return {
      evaluate: (row) => {
        const val = row[col];
        if (val === null || val === undefined) return false;
        if (op === 'LIKE') {
          const escaped = strLit
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replaceAll('%', '.*')
            .replaceAll('_', '.');
          return new RegExp(`^${escaped}$`, 'i').test(val);
        }
        const numVal = Number(val);
        const numLit = Number(strLit);
        const bothNumeric =
          cmpMatch[4] === undefined && !Number.isNaN(numVal) && !Number.isNaN(numLit);
        const lhs = bothNumeric ? numVal : val;
        const rhs = bothNumeric ? numLit : strLit;
        switch (op) {
          case '=':
            return lhs === rhs;
          case '!=':
          case '<>':
            return lhs !== rhs;
          case '>':
            return lhs > rhs;
          case '>=':
            return lhs >= rhs;
          case '<':
            return lhs < rhs;
          case '<=':
            return lhs <= rhs;
          default:
            return false;
        }
      },
    };
  };

  return compileExpr(trimmed);
}

function mockTransformSamples(
  policyId: string,
  tableRef: string,
  column: string,
  action: ColumnAction,
  logicalType: string,
  entityType: string,
  keyName: string,
  inputs: readonly string[],
  params: TransformParams | null = null,
): PreviewSamplePair[] {
  const lt = logicalType.toLowerCase();
  const col = column.toLowerCase();
  const fakeNames = ['Avery Chen', 'Jordan Patel', 'Morgan Ellis', 'Casey Brooks', 'Riley Shaw'];
  const fakeFirst = ['Avery', 'Jordan', 'Morgan', 'Casey', 'Riley'];
  const fakeLast = ['Chen', 'Patel', 'Ellis', 'Brooks', 'Shaw'];
  const fakeCities = ['Springfield', 'Riverdale', 'Oakridge', 'Fairview', 'Cedarville'];
  const fakeCompanies = [
    'Northwind Health',
    'Solstice Labs',
    'Meridian Care',
    'Harbor Systems',
    'Summit Analytics',
  ];

  return inputs.map((input, idx) => {
    switch (action) {
      case 'keep':
        return { input, output: input };
      case 'drop':
      case 'null':
        return { input, output: null };
      case 'redact': {
        const maskChar = params?.mask_char ?? '*';
        const chars = Array.from(input);
        const keep =
          params?.keep_last !== undefined && params.keep_last !== null
            ? Math.min(params.keep_last, chars.length)
            : chars.length <= 4
              ? 0
              : 4;
        const maskEnd = Math.max(0, chars.length - keep);
        const masked = chars
          .map((ch, i) => (i < maskEnd && /[a-zA-Z0-9]/.test(ch) ? maskChar : ch))
          .join('');
        return { input, output: masked };
      }
      case 'tokenize': {
        const digest = deterministicHex(
          `${policyId}|${keyName}|${tableRef}|${column}|${input}`,
          12,
        );
        if (params?.format_preserving) {
          let cursor = 0;
          const preserved = Array.from(input)
            .map((ch) => {
              const byte = Number.parseInt(
                digest.slice((cursor % 6) * 2, (cursor % 6) * 2 + 2),
                16,
              );
              cursor += 1;
              if (ch >= '0' && ch <= '9') return String(byte % 10);
              if (ch >= 'A' && ch <= 'Z') return String.fromCharCode(65 + (byte % 26));
              if (ch >= 'a' && ch <= 'z') return String.fromCharCode(97 + (byte % 26));
              return ch;
            })
            .join('');
          return { input, output: preserved };
        }
        return { input, output: `tok_${digest}` };
      }
      case 'integer_key': {
        const digest = deterministicHex(
          `${policyId}|${keyName}|${tableRef}|${column}|integer_key|${input}`,
          12,
        );
        const effMin = params?.min_int ?? 1;
        const effMax = params?.max_int ?? 2_147_483_647;
        const span = Math.max(1, effMax - effMin + 1);
        const hashVal = Number.parseInt(digest.slice(0, 12), 16);
        const mapped = effMin + (hashVal % span);
        return { input, output: String(mapped) };
      }
      case 'date_shift': {
        const maxDays = params?.max_days ?? 180;
        const generalizeOver89 = params?.generalize_over_89 ?? false;
        const yearMatch = /^(\d{4})-\d{2}-\d{2}/.exec(input);
        if (generalizeOver89 && yearMatch) {
          const year = Number.parseInt(yearMatch[1] ?? '2000', 10);
          if (year <= 1937) {
            return { input, output: `${year}-01-01` };
          }
        }
        const hex = deterministicHex(`${policyId}|${keyName}|${entityType}|${input}`, 8);
        const span = maxDays * 2 + 1;
        const raw = Number.parseInt(hex, 16) % span;
        const offsetDays = raw - maxDays || Math.min(17, maxDays);
        return { input, output: shiftIsoDate(input, offsetDays) };
      }
      case 'fake': {
        const linkGroup = params?.link_group?.trim() || null;
        if (linkGroup) {
          const hex = deterministicHex(
            `${policyId}|${keyName}|${entityType}|link_group:${linkGroup}|preview-entity-${idx}`,
            12,
          );
          const firstIdx = Number.parseInt(hex.slice(0, 4), 16) % fakeFirst.length;
          const lastIdx = Number.parseInt(hex.slice(4, 8), 16) % fakeLast.length;
          const num = Number.parseInt(hex.slice(0, 8), 16);
          const first = fakeFirst[firstIdx] ?? 'Avery';
          const last = fakeLast[lastIdx] ?? 'Chen';
          const inferredKind =
            params?.kind ??
            (col.includes('email')
              ? 'email'
              : col.includes('first') && col.includes('name')
                ? 'first_name'
                : col.includes('last') && col.includes('name')
                  ? 'last_name'
                  : col.includes('name')
                    ? 'full_name'
                    : undefined);
          if (inferredKind === 'first_name') {
            return { input, output: first };
          }
          if (inferredKind === 'last_name') {
            return { input, output: last };
          }
          if (inferredKind === 'full_name') {
            return { input, output: `${first} ${last}` };
          }
          const emailDomain = params?.email_domain?.trim().toLowerCase() || 'synthetic.invalid';
          if (inferredKind === 'email') {
            return {
              input,
              output: `${first.toLowerCase()}.${last.toLowerCase()}.${hex.slice(8, 12)}@${emailDomain}`,
            };
          }
          if (inferredKind === 'unique_email') {
            const uuidHex = deterministicHex(
              `unique-email|${policyId}|${keyName}|${entityType}|${linkGroup}|${idx}`,
              32,
            );
            const uuid = `${uuidHex.slice(0, 8)}-${uuidHex.slice(8, 12)}-4${uuidHex.slice(13, 16)}-8${uuidHex.slice(17, 20)}-${uuidHex.slice(20, 32)}`;
            return {
              input,
              output: `${uuid}@${emailDomain}`,
            };
          }
          if (inferredKind === 'phone') {
            return { input, output: `555-01${String(num % 100).padStart(2, '0')}` };
          }
          if (inferredKind === 'address') {
            return { input, output: `${100 + (num % 899)} Oak St` };
          }
          if (inferredKind === 'city') {
            return { input, output: fakeCities[num % fakeCities.length] ?? 'Springfield' };
          }
          if (inferredKind === 'company') {
            return {
              input,
              output: fakeCompanies[num % fakeCompanies.length] ?? 'Northwind Health',
            };
          }
          if (inferredKind === 'mrn') {
            return { input, output: `MRN-${String(100000 + (num % 899999))}` };
          }
          if (lt.includes('int') || lt.includes('uint')) {
            return { input, output: String(100000 + (num % 899999)) };
          }
          return { input, output: `SYN-${hex.slice(0, 8).toUpperCase()}` };
        }
        const hex = deterministicHex(`${policyId}|${keyName}|${entityType}|${column}|${input}`, 8);
        const num = Number.parseInt(hex, 16);
        const kind = params?.kind;
        if (kind === 'first_name') {
          return { input, output: fakeFirst[(num + idx) % fakeFirst.length] ?? 'Avery' };
        }
        if (kind === 'last_name') {
          return { input, output: fakeLast[(num + idx) % fakeLast.length] ?? 'Chen' };
        }
        if (kind === 'full_name') {
          return { input, output: fakeNames[(num + idx) % fakeNames.length] ?? 'Avery Chen' };
        }
        const emailDomain = params?.email_domain?.trim().toLowerCase() || 'synthetic.invalid';
        if (kind === 'email') {
          return { input, output: `user.${hex.slice(0, 6)}@${emailDomain}` };
        }
        if (kind === 'unique_email') {
          const uuidHex = deterministicHex(
            `unique-email|${policyId}|${keyName}|${entityType}|${column}|${input}`,
            32,
          );
          const uuid = `${uuidHex.slice(0, 8)}-${uuidHex.slice(8, 12)}-4${uuidHex.slice(13, 16)}-8${uuidHex.slice(17, 20)}-${uuidHex.slice(20, 32)}`;
          return { input, output: `${uuid}@${emailDomain}` };
        }
        if (kind === 'phone') {
          return { input, output: `555-01${String(num % 100).padStart(2, '0')}` };
        }
        if (kind === 'address') {
          return { input, output: `${100 + (num % 899)} Oak St` };
        }
        if (kind === 'city') {
          return { input, output: fakeCities[(num + idx) % fakeCities.length] ?? 'Springfield' };
        }
        if (kind === 'company') {
          return {
            input,
            output: fakeCompanies[(num + idx) % fakeCompanies.length] ?? 'Northwind Health',
          };
        }
        if (kind === 'mrn') {
          return { input, output: `MRN-${String(100000 + (num % 899999))}` };
        }
        if (lt.includes('int') || lt.includes('uint')) {
          return { input, output: String(100000 + (num % 899999)) };
        }
        if (col.includes('email')) {
          return { input, output: `user.${hex.slice(0, 6)}@synthetic.invalid` };
        }
        if (col.includes('name')) {
          return { input, output: fakeNames[(num + idx) % fakeNames.length] ?? 'Avery Chen' };
        }
        return { input, output: `SYN-${hex.slice(0, 8).toUpperCase()}` };
      }
      case 'generalize': {
        const mode = params?.mode;
        if (mode === 'zip3_safe_harbor') {
          const digits = input.replace(/\D/g, '').slice(0, 3);
          return {
            input,
            output: digits.length < 3 || LOW_POPULATION_ZIP3.has(digits) ? '000' : digits,
          };
        }
        if (mode === 'year_only') {
          const yearMatch = /^(\d{4})/.exec(input);
          return { input, output: yearMatch ? (yearMatch[1] ?? input) : input };
        }
        if (mode === 'month_only') {
          const match = /^(\d{4}-\d{2})/.exec(input);
          return { input, output: match ? `${match[1]}-01` : input };
        }
        if (mode === 'day_only') {
          const match = /^(\d{4}-\d{2}-\d{2})/.exec(input);
          return { input, output: match ? (match[1] ?? input) : input };
        }
        if (mode === 'hour_only') {
          const match = /^(\d{4}-\d{2}-\d{2})([T ])(\d{2})/.exec(input);
          return { input, output: match ? `${match[1]}${match[2]}${match[3]}:00:00` : input };
        }
        if (mode === 'minute_only') {
          const match = /^(\d{4}-\d{2}-\d{2})([T ])(\d{2}:\d{2})/.exec(input);
          return { input, output: match ? `${match[1]}${match[2]}${match[3]}:00` : input };
        }
        if (mode === 'second_only') {
          const match = /^(\d{4}-\d{2}-\d{2})([T ])(\d{2}:\d{2}:\d{2})/.exec(input);
          return { input, output: match ? `${match[1]}${match[2]}${match[3]}` : input };
        }
        if (mode && typeof mode === 'object' && 'bucket' in mode) {
          const width = Math.max(2, mode.bucket);
          const num = Number.parseFloat(input);
          if (!Number.isNaN(num)) {
            const bucket = Math.floor(num / width) * width;
            return { input, output: `${bucket}..${bucket + width - 1}` };
          }
          return { input, output: input };
        }
        if (/^\d{5}(-\d{4})?$/.test(input) || col.includes('zip') || col.includes('postal')) {
          const digits = input.replace(/\D/g, '').slice(0, 3);
          return {
            input,
            output: digits.length < 3 || LOW_POPULATION_ZIP3.has(digits) ? '000' : digits,
          };
        }
        const yearMatch = /^(\d{4})-\d{2}-\d{2}/.exec(input);
        if (yearMatch) {
          const year = Number.parseInt(yearMatch[1] ?? '2000', 10);
          return { input, output: year <= 1936 ? '<=1936' : String(year) };
        }
        if (/^-?\d+$/.test(input)) {
          const n = Number.parseInt(input, 10);
          const bucket = Math.floor(n / 10) * 10;
          return { input, output: `${bucket}..${bucket + 9}` };
        }
        return { input, output: input.length > 3 ? `${input.slice(0, 3)}***` : '***' };
      }
      case 'cast':
        return { input, output: String(input) };
      case 'json_mask': {
        const fallback = params?.on_parse_error ?? 'null';
        let parsed: unknown;
        try {
          parsed = JSON.parse(input);
        } catch {
          if (fallback === 'keep') return { input, output: input };
          if (fallback === 'redact') {
            return { input, output: input.replace(/[a-zA-Z0-9]/g, '*') };
          }
          return { input, output: null };
        }
        const applyJsonPath = (
          node: unknown,
          segments: string[],
          subAction: ColumnAction,
          subKeyName: string,
          subParams: TransformParams | null,
        ): unknown => {
          if (segments.length === 0) {
            if (node === null || node === undefined) return node;
            const rawStr = typeof node === 'string' ? node : JSON.stringify(node);
            const [res] = mockTransformSamples(
              policyId,
              tableRef,
              column,
              subAction,
              'utf8',
              entityType,
              subKeyName,
              [rawStr],
              subParams,
            );
            return res?.output ?? null;
          }
          const [head, ...rest] = segments;
          if (Array.isArray(node) && (head === '*' || /^\d+$/.test(head ?? ''))) {
            const items: unknown[] = node;
            return items.map((item, i) =>
              head === '*' || String(i) === head
                ? applyJsonPath(item, rest, subAction, subKeyName, subParams)
                : item,
            );
          }
          if (node && typeof node === 'object' && !Array.isArray(node)) {
            const obj = { ...(node as Record<string, unknown>) };
            if (head === '*') {
              for (const k of Object.keys(obj)) {
                obj[k] = applyJsonPath(obj[k], rest, subAction, subKeyName, subParams);
              }
            } else if (head && head in obj) {
              if (rest.length === 0 && subAction === 'drop') {
                delete obj[head];
              } else {
                obj[head] = applyJsonPath(obj[head], rest, subAction, subKeyName, subParams);
              }
            }
            return obj;
          }
          return node;
        };
        let doc = parsed;
        for (const sub of params?.path_rules ?? []) {
          const cleanedPath = sub.path.trim().replace(/^\$\.?/, '');
          const segments = cleanedPath
            .replace(/\[(\*|\d+)\]/g, '.$1')
            .split('.')
            .filter((s) => s.length > 0);
          doc = applyJsonPath(
            doc,
            segments,
            sub.action,
            sub.key_name?.trim() || keyName,
            sub.transform_params ?? null,
          );
        }
        return { input, output: JSON.stringify(doc) };
      }
      case 'xml_mask': {
        const fallback = params?.on_parse_error ?? 'null';
        if (!input.trim().startsWith('<')) {
          if (fallback === 'keep') return { input, output: input };
          if (fallback === 'redact') {
            return { input, output: input.replace(/[a-zA-Z0-9]/g, '*') };
          }
          return { input, output: null };
        }
        let xmlOut = input;
        for (const sub of params?.path_rules ?? []) {
          const leafTag = sub.path
            .trim()
            .split('/')
            .filter((s) => s.length > 0)
            .at(-1)
            ?.replace(/\[.*\]$/, '');
          if (!leafTag || leafTag.startsWith('@')) continue;
          const escapedTag = leafTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const tagRegex = new RegExp(
            `(<${escapedTag}(?:\\s[^>]*)?>)([^<]*)(</${escapedTag}>)`,
            'g',
          );
          xmlOut = xmlOut.replace(tagRegex, (_m, open: string, text: string, close: string) => {
            if (sub.action === 'drop') return '';
            const [res] = mockTransformSamples(
              policyId,
              tableRef,
              column,
              sub.action,
              'utf8',
              entityType,
              sub.key_name?.trim() || keyName,
              [text],
              sub.transform_params ?? null,
            );
            return `${open}${res?.output ?? ''}${close}`;
          });
        }
        return { input, output: xmlOut };
      }
      case 'html_mask': {
        const escapeMockHtml = (value: string): string =>
          value
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
        const fallback = params?.on_parse_error ?? 'null';
        if (!input.includes('<')) {
          if (fallback === 'keep') return { input, output: input };
          if (fallback === 'redact') {
            return { input, output: input.replace(/[a-zA-Z0-9]/g, '*') };
          }
          return { input, output: null };
        }
        let htmlOut = input;
        for (const sub of params?.path_rules ?? []) {
          const segments = sub.path
            .trim()
            .split('/')
            .filter((s) => s.length > 0);
          const lastSeg = segments.at(-1);
          if (!lastSeg) continue;
          if (lastSeg.startsWith('@')) {
            const attrName = lastSeg.slice(1).replace(/\[.*\]$/, '');
            if (!attrName) continue;
            const escapedAttr = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const attrRegex = new RegExp(
              `(\\b${escapedAttr}\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
              'gi',
            );
            htmlOut = htmlOut.replace(
              attrRegex,
              (
                _m,
                prefix: string,
                dqVal: string | undefined,
                sqVal: string | undefined,
                uqVal: string | undefined,
              ) => {
                const rawVal = dqVal ?? sqVal ?? uqVal ?? '';
                if (sub.action === 'drop') return '';
                const [res] = mockTransformSamples(
                  policyId,
                  tableRef,
                  column,
                  sub.action,
                  'utf8',
                  entityType,
                  sub.key_name?.trim() || keyName,
                  [rawVal],
                  sub.transform_params ?? null,
                );
                const quote = dqVal !== undefined ? '"' : sqVal !== undefined ? "'" : '"';
                return `${prefix}${quote}${escapeMockHtml(res?.output ?? '')}${quote}`;
              },
            );
            continue;
          }
          const leafTag = lastSeg.replace(/\[.*\]$/, '');
          if (!leafTag) continue;
          const escapedTag = leafTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const tagRegex = new RegExp(
            `(<${escapedTag}(?:\\s[^>]*)?>)([^<]*)(</${escapedTag}>)`,
            'gi',
          );
          htmlOut = htmlOut.replace(tagRegex, (_m, open: string, text: string, close: string) => {
            if (sub.action === 'drop') return '';
            const [res] = mockTransformSamples(
              policyId,
              tableRef,
              column,
              sub.action,
              'utf8',
              entityType,
              sub.key_name?.trim() || keyName,
              [text],
              sub.transform_params ?? null,
            );
            return `${open}${escapeMockHtml(res?.output ?? '')}${close}`;
          });
        }
        return { input, output: htmlOut };
      }
      case 'csv_mask': {
        const delimiter = params?.delimiter ?? ',';
        const quoteChar =
          params?.quote_char === undefined || params?.quote_char === null ? '"' : params.quote_char;
        const preserveQuotes = params?.preserve_quotes ?? true;
        const fallback = params?.on_parse_error ?? 'null';

        const parsedFields: { value: string; quoted: boolean }[] = [];
        let parseFailed = false;
        let i = 0;
        const len = input.length;
        if (len === 0) {
          parsedFields.push({ value: '', quoted: false });
        } else {
          while (i <= len) {
            if (quoteChar && i < len && input[i] === quoteChar) {
              i += 1;
              let val = '';
              let closed = false;
              while (i < len) {
                if (input[i] === quoteChar) {
                  if (i + 1 < len && input[i + 1] === quoteChar) {
                    val += quoteChar;
                    i += 2;
                  } else {
                    i += 1;
                    closed = true;
                    break;
                  }
                } else {
                  val += input[i]!;
                  i += 1;
                }
              }
              if (!closed || (i < len && input[i] !== delimiter)) {
                parseFailed = true;
                break;
              }
              parsedFields.push({ value: val, quoted: true });
              if (i < len && input[i] === delimiter) {
                i += 1;
                if (i === len) {
                  parsedFields.push({ value: '', quoted: false });
                  break;
                }
              } else {
                break;
              }
            } else {
              let val = '';
              while (i < len && input[i] !== delimiter) {
                if (quoteChar && input[i] === quoteChar) {
                  parseFailed = true;
                  break;
                }
                val += input[i]!;
                i += 1;
              }
              if (parseFailed) break;
              parsedFields.push({ value: val, quoted: false });
              if (i < len && input[i] === delimiter) {
                i += 1;
                if (i === len) {
                  parsedFields.push({ value: '', quoted: false });
                  break;
                }
              } else {
                break;
              }
            }
          }
        }

        if (parseFailed) {
          if (fallback === 'keep') return { input, output: input };
          if (fallback === 'redact') {
            return { input, output: input.replace(/[a-zA-Z0-9]/g, '*') };
          }
          return { input, output: null };
        }

        const ruleByIndex = new Map((params?.index_rules ?? []).map((r) => [r.index, r]));
        const defaultRule = params?.default_rule ?? null;
        const outFields: string[] = [];
        for (let fieldIdx = 0; fieldIdx < parsedFields.length; fieldIdx += 1) {
          const field = parsedFields[fieldIdx]!;
          const rule = ruleByIndex.get(fieldIdx) ?? defaultRule;
          let nextVal = field.value;
          if (rule) {
            if (rule.action === 'drop') {
              nextVal = '';
            } else if (rule.action !== 'keep') {
              const [res] = mockTransformSamples(
                policyId,
                tableRef,
                column,
                rule.action,
                'utf8',
                entityType,
                rule.key_name?.trim() || keyName,
                [field.value],
                rule.transform_params ?? null,
              );
              nextVal = res?.output ?? '';
            }
          }
          const needsQuoting =
            Boolean(quoteChar) &&
            ((preserveQuotes && field.quoted) ||
              nextVal.includes(delimiter) ||
              nextVal.includes(quoteChar) ||
              nextVal.includes('\n') ||
              nextVal.includes('\r'));
          if (needsQuoting && quoteChar) {
            const escaped = nextVal.split(quoteChar).join(`${quoteChar}${quoteChar}`);
            outFields.push(`${quoteChar}${escaped}${quoteChar}`);
          } else {
            outFields.push(nextVal);
          }
        }
        return { input, output: outFields.join(delimiter) };
      }
      case 'character_scramble': {
        const preserveCase = params?.preserve_case !== false;
        const consistent = Boolean(params?.consistent);
        const seed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${column}|${input}`
          : `${policyId}|${tableRef}|${column}|${input}|row-${idx}`;
        let cursor = 0;
        const scrambled = Array.from(input)
          .map((ch) => {
            const hex = deterministicHex(`${seed}|${cursor}`, 8);
            const val = Number.parseInt(hex, 16);
            cursor += 1;
            if (ch >= '0' && ch <= '9') {
              return String(val % 10);
            }
            if (ch >= 'A' && ch <= 'Z') {
              if (preserveCase) {
                return String.fromCharCode(65 + (val % 26));
              }
              const idx52 = val % 52;
              return idx52 < 26
                ? String.fromCharCode(65 + idx52)
                : String.fromCharCode(97 + (idx52 - 26));
            }
            if (ch >= 'a' && ch <= 'z') {
              if (preserveCase) {
                return String.fromCharCode(97 + (val % 26));
              }
              const idx52 = val % 52;
              return idx52 < 26
                ? String.fromCharCode(65 + idx52)
                : String.fromCharCode(97 + (idx52 - 26));
            }
            return ch;
          })
          .join('');
        return { input, output: scrambled };
      }
      case 'character_substitution': {
        const preserveCase = params?.preserve_case !== false;
        const seedBase = `${policyId}|${keyName}`;
        const permute = (alphabet: string, tag: string): string[] => {
          const arr = Array.from(alphabet);
          for (let i = arr.length - 1; i > 0; i -= 1) {
            const hex = deterministicHex(`${seedBase}|${tag}|${i}`, 8);
            const j = Number.parseInt(hex, 16) % (i + 1);
            const tmp = arr[i]!;
            arr[i] = arr[j]!;
            arr[j] = tmp;
          }
          return arr;
        };
        const digitPerm = permute('0123456789', 'digit');
        const upperPerm = preserveCase ? permute('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'upper') : null;
        const lowerPerm = preserveCase ? permute('abcdefghijklmnopqrstuvwxyz', 'lower') : null;
        const mixedPerm = !preserveCase
          ? permute('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', 'mixed')
          : null;
        const substituted = Array.from(input)
          .map((ch) => {
            if (ch >= '0' && ch <= '9') {
              return digitPerm[ch.charCodeAt(0) - 48]!;
            }
            if (ch >= 'A' && ch <= 'Z') {
              const offset = ch.charCodeAt(0) - 65;
              return upperPerm ? upperPerm[offset]! : mixedPerm![offset]!;
            }
            if (ch >= 'a' && ch <= 'z') {
              const offset = ch.charCodeAt(0) - 97;
              return lowerPerm ? lowerPerm[offset]! : mixedPerm![26 + offset]!;
            }
            return ch;
          })
          .join('');
        return { input, output: substituted };
      }
      case 'noise': {
        const parsed = Number(input);
        if (!Number.isFinite(parsed)) {
          return { input, output: input };
        }
        const mode = params?.noise_mode ?? 'additive';
        const scale = params?.scale ?? 1;
        const consistent = Boolean(params?.consistent);
        const seed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${column}|${input}`
          : `${policyId}|${tableRef}|${column}|${input}|row-${idx}`;
        const hex = deterministicHex(seed, 8);
        const u = Number.parseInt(hex, 16) / 0xffffffff;
        const unit = u * 2 - 1; // [-1, 1]
        let perturbed =
          mode === 'multiplicative' ? parsed * (1 + unit * scale) : parsed + unit * scale;
        if (params?.min !== undefined && params?.min !== null) {
          perturbed = Math.max(params.min, perturbed);
        }
        if (params?.max !== undefined && params?.max !== null) {
          perturbed = Math.min(params.max, perturbed);
        }
        const decimals = input.includes('.') ? (input.split('.')[1]?.length ?? 2) : 0;
        const formatted =
          decimals > 0 ? perturbed.toFixed(decimals) : String(Math.round(perturbed));
        return { input, output: formatted };
      }
      case 'constant': {
        return { input, output: params?.value ?? '' };
      }
      case 'template':
      case 'algebraic':
      case 'cross_table_sum': {
        return { input, output: null };
      }
      case 'categorical': {
        if (inputs.length === 0) return { input, output: null };
        const consistent = Boolean(params?.consistent);
        const seed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${column}|${input}`
          : `${policyId}|${tableRef}|${column}|${input}|row-${idx}`;
        const pickIdx = Number.parseInt(deterministicHex(seed, 8), 16) % inputs.length;
        return { input, output: inputs[pickIdx] ?? inputs[0] ?? input };
      }
      case 'continuous': {
        const numericInputs = inputs.map((v) => Number(v)).filter((v) => Number.isFinite(v));
        const hasBounds =
          typeof params?.min === 'number' &&
          typeof params?.max === 'number' &&
          Number.isFinite(params.min) &&
          Number.isFinite(params.max) &&
          params.min < params.max;
        const clipped = hasBounds
          ? numericInputs.map((v) => Math.max(params.min!, Math.min(params.max!, v)))
          : numericInputs;
        let mean =
          clipped.length > 0 ? clipped.reduce((acc, v) => acc + v, 0) / clipped.length : 50;
        let std =
          clipped.length > 1
            ? Math.sqrt(
                clipped.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / (clipped.length - 1),
              )
            : 10;
        if (params?.differential_privacy && clipped.length > 0) {
          const eps = params.epsilon ?? 1.0;
          const range = hasBounds
            ? params.max! - params.min!
            : Math.max(1, Math.max(...clipped) - Math.min(...clipped));
          const uRaw =
            (Number.parseInt(
              deterministicHex(`dp-sample|${policyId}|${tableRef}|${column}|${eps}`, 8),
              16,
            ) +
              0.5) /
            0x100000000;
          const u = Math.max(-0.499999, Math.min(0.499999, uRaw - 0.5));
          const laplace =
            -(range / (clipped.length * eps * 0.35)) * Math.sign(u) * Math.log(1 - 2 * Math.abs(u));
          mean = hasBounds
            ? Math.max(params.min!, Math.min(params.max!, mean + laplace))
            : mean + laplace;
          std = Math.max(1e-3, std + Math.abs(laplace) * 0.25);
        }
        const consistent = Boolean(params?.consistent);
        const groupLabel = params?.link_group?.trim() || column;
        const seed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${groupLabel}|${input}`
          : `${policyId}|${tableRef}|${groupLabel}|${input}|row-${idx}`;
        const u1 = Math.max(
          1e-6,
          (Number.parseInt(deterministicHex(seed, 8), 16) + 1) / 0x100000001,
        );
        const u2 = (Number.parseInt(deterministicHex(`${seed}:b`, 8), 16) + 1) / 0x100000001;
        const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        let sample = mean + z * std;
        if (params?.min !== undefined && params.min !== null) sample = Math.max(params.min, sample);
        if (params?.max !== undefined && params.max !== null) sample = Math.min(params.max, sample);
        return {
          input,
          output: Number.isInteger(Number(input)) ? String(Math.round(sample)) : sample.toFixed(2),
        };
      }
      case 'event_timestamps': {
        const stageOrder = params?.sequence_order ?? 1;
        const seqGroup = params?.sequence_group?.trim() || column;
        const consistent = Boolean(params?.consistent);
        const baseSeed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${seqGroup}|${idx}`
          : `${policyId}|${tableRef}|${seqGroup}|row-${idx}`;
        const baseOffsetMins = Number.parseInt(deterministicHex(baseSeed, 6), 16) % (30 * 24 * 60);
        // Add monotonically increasing stage durations so stage 1 <= stage 2 <= stage 3
        let cumulativeMins = baseOffsetMins;
        for (let s = 2; s <= stageOrder; s += 1) {
          const stageSeed = `${baseSeed}|stage-${s}`;
          const deltaMins = 15 + (Number.parseInt(deterministicHex(stageSeed, 4), 16) % 180);
          cumulativeMins += deltaMins;
        }
        const baseEpochMs = Date.UTC(2025, 2, 1, 8, 0, 0);
        const dt = new Date(baseEpochMs + cumulativeMins * 60_000);
        const iso = dt.toISOString().replace('T', ' ').slice(0, 19);
        return { input, output: iso };
      }
      case 'geo': {
        const gridKm = params?.grid_size_km ?? 4.9;
        const role = params?.role ?? 'latitude';
        const parsed = Number.parseFloat(input);
        const base = Number.isFinite(parsed) ? parsed : role === 'latitude' ? 37.7749 : -122.4194;
        const seed = `${policyId}|${keyName}|${tableRef}|${params?.geo_group ?? column}|${role}|${idx}`;
        const u = Number.parseInt(deterministicHex(seed, 6), 16) / 0xffffff;
        const delta = (gridKm / 111.32) * (u - 0.5);
        return { input, output: (base + delta).toFixed(6) };
      }
      case 'array_map': {
        const elemRule = params?.element_rule;
        if (!elemRule) return { input, output: null };
        const preserveNulls = params?.preserve_null_elements !== false;
        const innerType = lt.startsWith('list<') && lt.endsWith('>') ? lt.slice(5, -1) : 'utf8';
        try {
          const parsed: unknown = JSON.parse(input);
          if (!Array.isArray(parsed)) return { input, output: null };
          const out = parsed.map((el) => {
            if (el === null) {
              if (preserveNulls || elemRule.action !== 'constant') return null;
              const res = mockTransformSamples(
                policyId,
                tableRef,
                column,
                elemRule.action,
                innerType,
                entityType,
                elemRule.key_name ?? keyName,
                [''],
                elemRule.transform_params ?? null,
              );
              return res[0]?.output ?? null;
            }
            const strVal = typeof el === 'string' ? el : JSON.stringify(el);
            const res = mockTransformSamples(
              policyId,
              tableRef,
              column,
              elemRule.action,
              innerType,
              entityType,
              elemRule.key_name ?? keyName,
              [strVal],
              elemRule.transform_params ?? null,
            );
            return res[0]?.output ?? null;
          });
          return { input, output: JSON.stringify(out) };
        } catch {
          return { input, output: null };
        }
      }
      case 'custom_categorical': {
        const entries = params?.values ?? [];
        if (entries.length === 0) return { input, output: null };
        const consistent = Boolean(params?.consistent);
        const seed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${column}|${input}`
          : `${policyId}|${tableRef}|${column}|${input}|row-${idx}`;
        const totalWeight = entries.reduce((acc, e) => acc + (e.weight ?? 1), 0);
        let draw = Number.parseInt(deterministicHex(seed, 8), 16) % Math.max(1, totalWeight);
        let picked = entries[0]?.value ?? '';
        for (const entry of entries) {
          const w = entry.weight ?? 1;
          if (draw < w) {
            picked = entry.value;
            break;
          }
          draw -= w;
        }
        return { input, output: picked };
      }
      case 'sequential_integer': {
        const start = params?.start ?? 0;
        const step = params?.step ?? 1;
        return { input, output: String(start + idx * step) };
      }
      case 'random_number': {
        const min = params?.min ?? 0;
        const max = params?.max ?? 100;
        if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) {
          return { input, output: null };
        }
        const consistent = Boolean(params?.consistent);
        const seed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${column}|${input}`
          : `${policyId}|${tableRef}|${column}|${input}|row-${idx}`;
        const u = Number.parseInt(deterministicHex(seed, 8), 16) / 0x100000000;
        const rawVal = min + u * (max - min);
        const decimals = input.includes('.') ? (input.split('.')[1]?.length ?? 2) : 0;
        const formatted = decimals > 0 ? rawVal.toFixed(decimals) : String(Math.floor(rawVal));
        return { input, output: formatted };
      }
      case 'random_boolean': {
        const pct = params?.percent_true ?? 50;
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
          return { input, output: null };
        }
        if (pct <= 0) {
          return { input, output: 'false' };
        }
        if (pct >= 100) {
          return { input, output: 'true' };
        }
        const consistent = Boolean(params?.consistent);
        const seed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${column}|${input}`
          : `${policyId}|${tableRef}|${column}|${input}|row-${idx}`;
        const u = Number.parseInt(deterministicHex(seed, 8), 16) / 0x100000000;
        return { input, output: u < pct / 100 ? 'true' : 'false' };
      }
      case 'random_timestamp': {
        const startLit = parseTemporalLiteral(params?.start_timestamp ?? '');
        const endLit = parseTemporalLiteral(params?.end_timestamp ?? '');
        if (
          !startLit ||
          !endLit ||
          startLit.kind !== endLit.kind ||
          startLit.value >= endLit.value
        ) {
          return { input, output: null };
        }
        const consistent = Boolean(params?.consistent);
        const seed = consistent
          ? `${policyId}|${keyName}|${tableRef}|${column}|${input}`
          : `${policyId}|${tableRef}|${column}|${input}|row-${idx}`;
        const hashBig = BigInt(`0x${deterministicHex(seed, 16)}`);
        const span = endLit.value - startLit.value;
        const sampled = startLit.value + (hashBig % span);
        if (startLit.kind === 'date') {
          const dt = new Date(Number(sampled) * 86_400_000);
          return { input, output: dt.toISOString().slice(0, 10) };
        }
        if (startLit.kind === 'time') {
          const totalSecs = Number(sampled / 1_000_000_000n);
          const hh = String(Math.floor(totalSecs / 3600)).padStart(2, '0');
          const mm = String(Math.floor((totalSecs % 3600) / 60)).padStart(2, '0');
          const ss = String(totalSecs % 60).padStart(2, '0');
          return { input, output: `${hh}:${mm}:${ss}` };
        }
        const ms = Number(sampled / 1_000_000n);
        const dt = new Date(ms);
        return { input, output: dt.toISOString().replace('.000Z', 'Z') };
      }
      case 'find_and_replace': {
        const find = params?.find ?? '';
        const replace = params?.replace ?? '';
        if (!find) {
          return { input, output: input };
        }
        if (params?.use_regex) {
          const re = compileRustRegexForJs(find, 'g');
          if (!re) {
            return { input, output: null };
          }
          // Use replacer function so `$` sequences in `replace` stay literal (matching regex::NoExpand).
          return { input, output: input.replace(re, () => replace) };
        }
        return { input, output: input.split(find).join(replace) };
      }
      case 'regex_mask': {
        const rules = params?.regex_rules ?? [];
        const replaceAll = params?.replace_all !== false;
        const fallback = params?.on_no_match ?? 'null';
        let matched = false;
        let output: string | null = input;

        for (const rule of rules) {
          const inspection = inspectRegexPattern(rule.pattern);
          if (!inspection.valid) continue;
          const re = compileRustRegexForJs(rule.pattern, replaceAll ? 'gd' : 'd');
          if (!re) continue;
          const matches: RegExpExecArray[] = [];
          if (replaceAll) {
            let m: RegExpExecArray | null;
            while ((m = re.exec(input)) !== null) {
              matches.push(m);
              if (m[0].length === 0) {
                re.lastIndex += 1;
              }
            }
          } else {
            const m = re.exec(input);
            if (m) matches.push(m);
          }
          if (matches.length === 0) continue;

          matched = true;
          let result = '';
          let lastCopied = 0;
          for (const m of matches) {
            const indices = (m as RegExpExecArray & { indices?: ([number, number] | undefined)[] })
              .indices;
            if (!indices) {
              result += input.slice(lastCopied, m.index + m[0].length);
              lastCopied = m.index + m[0].length;
              continue;
            }
            const matchStart = m.index;
            const matchEnd = matchStart + m[0].length;
            if (matchStart > lastCopied) {
              result += input.slice(lastCopied, matchStart);
            }
            let innerCursor = matchStart;
            for (let gIdx = 0; gIdx < rule.groups.length; gIdx += 1) {
              const captureIdx = inspection.topLevelCaptureIndices[gIdx];
              const span = captureIdx !== undefined ? indices[captureIdx] : undefined;
              if (!span) continue;
              const [gStart, gEnd] = span;
              if (gStart < innerCursor) continue;
              result += input.slice(innerCursor, gStart);
              const captured = input.slice(gStart, gEnd);
              const grp = rule.groups[gIdx]!;
              if (grp.action === 'drop' || grp.action === 'null') {
                // empty replacement for dropped/nullified capture group
              } else {
                const [res] = mockTransformSamples(
                  policyId,
                  tableRef,
                  column,
                  grp.action,
                  'utf8',
                  entityType,
                  grp.key_name?.trim() || keyName,
                  [captured],
                  grp.transform_params ?? null,
                );
                result += res?.output ?? '';
              }
              innerCursor = gEnd;
            }
            if (innerCursor < matchEnd) {
              result += input.slice(innerCursor, matchEnd);
            }
            lastCopied = matchEnd;
          }
          if (lastCopied < input.length) {
            result += input.slice(lastCopied);
          }
          output = result;
          break;
        }

        if (!matched) {
          if (fallback === 'keep') return { input, output: input };
          if (fallback === 'redact') {
            return { input, output: input.replace(/[a-zA-Z0-9]/g, '*') };
          }
          return { input, output: null };
        }
        return { input, output };
      }
    }
  });
}
