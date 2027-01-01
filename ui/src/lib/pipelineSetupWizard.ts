import type {
  CatalogTable,
  ClassificationLabel,
  ClassificationSuggestion,
  ColumnAction,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyEnvironment,
  PolicyTableRule,
} from '../api/types';
import { getLowerEnvRecommendedSafeAction, isLowerEnvActionForbidden } from './lowerEnvGuardrails';
import type { PipelineWizardStepParam } from './router';

export type WizardStepNumber = 1 | 2 | 3 | 4 | 5;

export interface WizardStepDefinition {
  readonly number: WizardStepNumber;
  readonly param: PipelineWizardStepParam;
  readonly label: string;
}

export const WIZARD_STEPS: readonly WizardStepDefinition[] = [
  { number: 1, param: '1', label: 'Source' },
  { number: 2, param: '2', label: 'Target Sink' },
  { number: 3, param: '3', label: 'Tables & Policy' },
  { number: 4, param: '4', label: 'Approval Handoff' },
  { number: 5, param: '5', label: 'Schedule' },
];

export interface PipelineWizardPersistedState {
  activeStep: WizardStepNumber;
  connectionId: string | null;
  snapshotId: string | null;
  sinkId: string | null;
  policyId: string | null;
  policyVersion: number | null;
  pipelineName: string;
}

export interface PipelineWizardRouteParams {
  step?: PipelineWizardStepParam | null;
  connectionId?: string | null;
  snapshotId?: string | null;
  sinkId?: string | null;
  policyId?: string | null;
  version?: string | null;
}

const WIZARD_STORAGE_PREFIX = 'unbak.pipelineSetupWizard.v2:';
const LEGACY_WIZARD_STORAGE_PREFIX = 'unbak.pipelineSetupWizard.v1:';
const DEFAULT_WIZARD_WORKSPACE_SCOPE = 'default';

function normalizeWorkspaceScope(workspaceId: string | null | undefined): string {
  const trimmed = workspaceId?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_WIZARD_WORKSPACE_SCOPE;
}

function storageKey(userId: string, workspaceId: string | null | undefined): string {
  return `${WIZARD_STORAGE_PREFIX}${userId}:${normalizeWorkspaceScope(workspaceId)}`;
}

export function parseWizardStep(raw: string | number | null | undefined): WizardStepNumber {
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (num === 1 || num === 2 || num === 3 || num === 4 || num === 5) {
    return num;
  }
  return 1;
}

export function parsePositiveVersion(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export function stepNumberToParam(step: WizardStepNumber): PipelineWizardStepParam {
  return String(step) as PipelineWizardStepParam;
}

export function defaultWizardState(): PipelineWizardPersistedState {
  return {
    activeStep: 1,
    connectionId: null,
    snapshotId: null,
    sinkId: null,
    policyId: null,
    policyVersion: null,
    pipelineName: '',
  };
}

function normalizeOptionalId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function loadWizardState(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
): PipelineWizardPersistedState | null {
  if (!userId || typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId, workspaceId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    return {
      activeStep: parseWizardStep(
        typeof record.activeStep === 'number' || typeof record.activeStep === 'string'
          ? record.activeStep
          : 1,
      ),
      connectionId: normalizeOptionalId(record.connectionId),
      snapshotId: normalizeOptionalId(record.snapshotId),
      sinkId: normalizeOptionalId(record.sinkId),
      policyId: normalizeOptionalId(record.policyId),
      policyVersion: parsePositiveVersion(
        typeof record.policyVersion === 'number' || typeof record.policyVersion === 'string'
          ? record.policyVersion
          : null,
      ),
      pipelineName: typeof record.pipelineName === 'string' ? record.pipelineName : '',
    };
  } catch {
    return null;
  }
}

export function saveWizardState(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  state: PipelineWizardPersistedState,
): void {
  if (!userId || typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(storageKey(userId, workspaceId), JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted-environment errors.
  }
}

export function clearWizardState(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
): void {
  if (!userId || typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(storageKey(userId, workspaceId));
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Remove all persisted wizard drafts from `sessionStorage`, optionally scoped to a single `userId`.
 * Also removes any legacy unscoped `v1` entry for that user so no stale draft remains after sign-out.
 */
export function clearAllWizardStates(userId?: string | null): void {
  if (typeof window === 'undefined') return;
  if (userId === null || userId === '') return;
  try {
    const v2Prefix = userId ? `${WIZARD_STORAGE_PREFIX}${userId}:` : WIZARD_STORAGE_PREFIX;
    const legacyExactKey = userId ? `${LEGACY_WIZARD_STORAGE_PREFIX}${userId}` : null;
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i);
      if (!key) continue;
      if (
        key.startsWith(v2Prefix) ||
        (legacyExactKey !== null
          ? key === legacyExactKey
          : key.startsWith(LEGACY_WIZARD_STORAGE_PREFIX))
      ) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Apply a partial update to persisted wizard state while enforcing endpoint-scoped invalidation:
 * - Changing `connectionId` clears `snapshotId`, `policyId`, `policyVersion`, and `pipelineName`
 *   (unless explicitly provided in `patch`).
 * - Changing `sinkId` clears `policyId`, `policyVersion`, and `pipelineName` while keeping
 *   `connectionId` and `snapshotId` (unless explicitly provided in `patch`).
 * - Changing `policyId` without an explicit `policyVersion` clears `policyVersion`.
 * - Re-selecting the same `connectionId` or `sinkId` leaves downstream fields intact.
 */
export function applyWizardStateTransition(
  prev: PipelineWizardPersistedState,
  patch: Partial<PipelineWizardPersistedState>,
): PipelineWizardPersistedState {
  const nextConnectionId =
    patch.connectionId !== undefined ? patch.connectionId : prev.connectionId;
  const nextSinkId = patch.sinkId !== undefined ? patch.sinkId : prev.sinkId;
  const connectionChanged = nextConnectionId !== prev.connectionId;
  const sinkChanged = nextSinkId !== prev.sinkId;
  const endpointChanged = connectionChanged || sinkChanged;

  const nextSnapshotId =
    patch.snapshotId !== undefined ? patch.snapshotId : connectionChanged ? null : prev.snapshotId;

  const nextPolicyId =
    patch.policyId !== undefined ? patch.policyId : endpointChanged ? null : prev.policyId;

  const policyChanged = nextPolicyId !== prev.policyId;

  const nextPolicyVersion =
    patch.policyVersion !== undefined
      ? patch.policyVersion
      : endpointChanged || policyChanged
        ? null
        : prev.policyVersion;

  const nextPipelineName =
    patch.pipelineName !== undefined
      ? patch.pipelineName
      : endpointChanged
        ? ''
        : prev.pipelineName;

  return {
    activeStep: patch.activeStep !== undefined ? patch.activeStep : prev.activeStep,
    connectionId: nextConnectionId,
    snapshotId: nextSnapshotId,
    sinkId: nextSinkId,
    policyId: nextPolicyId,
    policyVersion: nextPolicyVersion,
    pipelineName: nextPipelineName,
  };
}

/**
 * Merge route query parameters over any sessionStorage draft so URL deep-links and reloads
 * preserve exact progress without losing in-progress edits.
 */
export function resolveInitialWizardState(
  userId: string | null | undefined,
  workspaceId: string | null | undefined,
  routeParams: PipelineWizardRouteParams,
): PipelineWizardPersistedState {
  const stored = loadWizardState(userId, workspaceId) ?? defaultWizardState();
  const hasExplicitRoute =
    Boolean(routeParams.step) ||
    Boolean(routeParams.connectionId) ||
    Boolean(routeParams.sinkId) ||
    Boolean(routeParams.snapshotId) ||
    Boolean(routeParams.policyId) ||
    Boolean(routeParams.version);

  if (!hasExplicitRoute) {
    return stored;
  }

  const urlConnectionId = normalizeOptionalId(routeParams.connectionId);
  const urlSnapshotId = normalizeOptionalId(routeParams.snapshotId);
  const urlSinkId = normalizeOptionalId(routeParams.sinkId);
  const urlPolicyId = normalizeOptionalId(routeParams.policyId);
  const urlVersion = parsePositiveVersion(routeParams.version);

  const patch: Partial<PipelineWizardPersistedState> = {};
  if (routeParams.step) patch.activeStep = parseWizardStep(routeParams.step);
  if (urlConnectionId !== null) patch.connectionId = urlConnectionId;
  if (urlSnapshotId !== null) patch.snapshotId = urlSnapshotId;
  if (urlSinkId !== null) patch.sinkId = urlSinkId;
  if (urlPolicyId !== null) patch.policyId = urlPolicyId;
  if (urlVersion !== null) patch.policyVersion = urlVersion;

  return applyWizardStateTransition(stored, patch);
}

export function tableKey(schemaName: string, tableName: string): string {
  return `${schemaName}.${tableName}`;
}

/**
 * Returns true when a discovered catalog table has at least one supported column
 * (a column without `unsupported_reason`) that can be allow-listed in a policy draft.
 */
export function isTableEligibleForPolicyDraft(table: CatalogTable): boolean {
  return table.columns.some((col) => !col.unsupported_reason);
}

/**
 * Filter discovered catalog tables to only those eligible for a deny-by-default policy draft
 * (at least one column without `unsupported_reason`).
 */
export function getEligibleCatalogTables(tables: readonly CatalogTable[]): CatalogTable[] {
  return tables.filter(isTableEligibleForPolicyDraft);
}

/**
 * Verify that a built policy definition satisfies server-side deny-by-default requirements:
 * at least one table, and at least one allow-listed column on every table.
 */
export function isValidPolicyDraftDefinition(definition: PolicyDefinition): boolean {
  return (
    definition.tables.length > 0 && definition.tables.every((table) => table.columns.length > 0)
  );
}

const CLASSIFICATION_LABEL_SEVERITY: Record<ClassificationLabel, number> = {
  secret: 5,
  free_text_possible_phi: 4,
  'phi.direct': 3,
  pii: 2,
  'phi.quasi': 2,
  confidential: 2,
  public: 1,
};

function resolveDefaultColumnAction(
  environment: PolicyEnvironment,
  label: ClassificationLabel | null,
): ColumnAction {
  if (!label || label === 'public') {
    return 'keep';
  }
  if (environment === 'lower-env' && isLowerEnvActionForbidden(environment, label, 'keep')) {
    return getLowerEnvRecommendedSafeAction(label);
  }
  if (label === 'secret' || label === 'free_text_possible_phi') return 'drop';
  if (label === 'phi.direct') return 'tokenize';
  if (label === 'pii' || label === 'phi.quasi' || label === 'confidential') return 'redact';
  return 'keep';
}

/**
 * Build a deny-by-default {@link PolicyDefinition} containing only the explicitly selected
 * catalog tables, automatically applying lower-env safe de-identification actions for detected
 * PHI/secret columns. Tables with zero supported columns are omitted so the definition never
 * emits `columns: []`.
 */
export function buildDenyByDefaultPolicyDefinition(input: {
  tables: readonly CatalogTable[];
  selectedTableKeys: ReadonlySet<string>;
  classifications: readonly ClassificationSuggestion[];
  environment: PolicyEnvironment;
}): PolicyDefinition {
  const { tables, selectedTableKeys, classifications, environment } = input;

  const labelByColumnKey = new Map<string, ClassificationLabel>();
  for (const suggestion of classifications) {
    if (suggestion.status === 'rejected') continue;
    const key = `${suggestion.table_ref}.${suggestion.column_name}`;
    const existing = labelByColumnKey.get(key);
    const label = suggestion.suggested_label;
    // Prefer strictly higher-severity labels (secret / free_text_possible_phi > phi.direct > pii / phi.quasi / confidential > public).
    if (
      !existing ||
      CLASSIFICATION_LABEL_SEVERITY[label] > CLASSIFICATION_LABEL_SEVERITY[existing]
    ) {
      labelByColumnKey.set(key, label);
    }
  }

  const policyTables: PolicyTableRule[] = [];
  for (const table of tables) {
    const tKey = tableKey(table.schema_name, table.table_name);
    if (!selectedTableKeys.has(tKey)) continue;

    const columns: PolicyColumnRule[] = table.columns
      .filter((col) => !col.unsupported_reason)
      .map((col) => {
        const label = labelByColumnKey.get(`${tKey}.${col.name}`) ?? null;
        const action = resolveDefaultColumnAction(environment, label);
        return {
          column: col.name,
          action,
        };
      });

    if (columns.length === 0) continue;

    policyTables.push({
      schema_name: table.schema_name,
      table_name: table.table_name,
      mode: 'de_identify',
      columns,
    });
  }

  return {
    tables: policyTables,
  };
}

export function suggestPipelineName(
  sourceName: string | null | undefined,
  sinkName: string | null | undefined,
): string {
  const clean = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const src = sourceName ? clean(sourceName) : '';
  const dst = sinkName ? clean(sinkName) : '';
  if (src && dst) return `${src}-to-${dst}`;
  if (src) return `${src}-pipeline`;
  return 'guided-pipeline';
}
