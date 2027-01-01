import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
  type RefObject,
  type SubmitEvent,
} from 'react';
import {
  Archive,
  ArchiveArrowUp,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  Copy,
  Download,
  GitCompare,
  Info,
  Layers,
  LinkHorizontal,
  LoaderCircle,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCcwClock,
  Save,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Trash,
  TriangleExclamationPoint,
  Unlink,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { errorMessage, formatPredicateValidationError } from '../api/client';
import type { RegisterDirtyGuard, RequestNavigation } from '../lib/dirtyGuard';
import {
  restoreFocusOrFallback,
  useDismissFocusRestore,
  useListRemovalFocus,
} from '../lib/useDismissFocusRestore';
import { useSubmissionLock } from '../lib/useSubmissionLock';
import { useTokenizationKeyPicker } from '../lib/useTokenizationKeyPicker';
import {
  latestSnapshot,
  useArchivePolicy,
  useCatalog,
  useClonePolicy,
  useConnections,
  useCreatePolicy,
  useCreatePolicyVersion,
  useDetachPolicy,
  useKeys,
  usePolicies,
  usePolicyInheritance,
  usePolicyPrivacySummary,
  usePolicyVersion,
  usePolicyVersionSummaries,
  useRestorePolicy,
  useSchemaChanges,
  useSinks,
  useSnapshots,
  useSubmitPolicyVersion,
  useSyncPolicyWithParent,
  useTransformPresets,
  useUpdatePolicy,
} from '../api/hooks';
import type {
  CatalogTable,
  ClassificationLabel,
  ColumnAction,
  ColumnFkInheritanceDto,
  JsonColumnSchema,
  Policy,
  PolicyColumnOrigin,
  PolicyColumnRule,
  PolicyDefinition,
  PolicyEnvironment,
  PolicyInheritanceConflict,
  PolicyRowRule,
  PolicySubsettingConfig,
  PolicyTableRule,
  PolicyVersion,
  PolicyVersionSummary,
  PolicyVirtualForeignKey,
  RowColumnOverride,
  RowColumnOverrideSpec,
  SchemaChange,
  SecretRef,
  TableMode,
  TargetMode,
  TransformPresetRecord,
} from '../api/types';
import type { ScreenId } from '../components/AppShell';
import { ActionGuardrailField, LowerEnvGuardrailNotice } from '../components/ActionGuardrailField';
import { AsyncSection } from '../components/AsyncSection';
import { DetailPopover } from '../components/DetailPopover';
import { DialogErrorBoundary } from '../components/DialogErrorBoundary';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { LazyInlineSection } from '../components/LazyInlineSection';
import type { GeoColumnPairUpdate } from '../components/GeoRuleDrawer';
import { TransformPresetOptions } from '../components/TransformPresetOptions';
import { EmptyState } from '../components/EmptyState';
import {
  ActionButton,
  Checkbox,
  FieldError,
  FormErrorSummary,
  FormField,
  OutlinedButton,
  Select,
  Switch,
  TextInput,
  focusFieldById,
  Heading,
} from '../components/FormControls';
import { InlineDisclosure } from '../components/InlineDisclosure';
import { useDisclosureFocus } from '../components/useDisclosureFocus';
import {
  defaultIncrementalConfig,
  evaluateIncrementalWatermarkValidation,
  resolveIncrementalSourceConnection,
  type IncrementalSourceConnection,
} from '../lib/incrementalTableMode';
import { TableFilterPanel } from '../components/TableFilterPanel';
import { RowPredicateField, RowPredicateStatusBanner } from '../components/RowPredicateField';
import {
  useRowPredicateValidation,
  validateRowPredicateWithServer,
} from '../lib/useRowPredicateValidation';
import { LazyModalLoadingFallback } from '../components/LazyModalLoadingFallback';
import {
  LiveStatusRegion,
  LoadingStatus,
  type LiveStatusAction,
} from '../components/LiveStatusRegion';
import { NoApproverCallout } from '../components/NoApproverCallout';
import { PermissionGateNotice } from '../components/PermissionGateNotice';
import { PermissionNotice } from '../components/PermissionNotice';
import { FkPropagationSummaryBanner } from '../components/FkPropagationSummaryBanner';
import { QueryBackedSelect, type PickerQueryStatus } from '../components/PickerQueryState';
import { PrivacyHubSummaryStrip } from '../components/PrivacyHubSummaryStrip';
import { QueryErrorBanner } from '../components/QueryErrorBanner';
import type { AppliedRecommendedRule } from '../components/RecommendedRulesDrawer';
import { ScrollableRegion } from '../components/ScrollableRegion';
import { StageHandoffBar } from '../components/StageHandoffBar';
import { PolicyStateBadge } from '../components/StatusBadge';
import { SubsettingPanel } from '../components/SubsettingPanel';
import { Tabs, type TabItem } from '../components/Tabs';
import { VirtualizedList, type VirtualizedListHandle } from '../components/VirtualizedList';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useCurrentUser, useSession } from '../context/SessionContext';
import {
  formatPrivacyReportCsv,
  formatPrivacyReportJson,
  triggerBlobDownload,
} from '../lib/export';
import {
  buildCatalogKeyRoleMap,
  buildFkInheritanceMap,
  findOrphanedVirtualForeignKeys,
  fkColumnKey,
  getEffectiveVirtualForeignKeys,
  resolvePolicyFkInheritance,
  summarizeFkInheritance,
  type ColumnKeyRole,
} from '../lib/fkInheritance';
import { resolveStageSelectHandler, useGovernanceStageReadiness } from '../lib/governanceStages';
import { pipelineHandoff } from '../lib/pipelineHandoff';
import {
  canAddRowOverrideForColumn,
  formatSkippedLockedColumnsPhrase,
  getInheritanceEditReadiness,
  getRowOverrideLockReason,
  getTableExcludeLockReason,
  getTableModeLockReason,
  isColumnLockedByParent,
  isInheritanceEditBlocked,
  isRowRuleLockedByParent,
  isTableLockedByParent,
  partitionBulkTargetsByParentLock,
} from '../lib/policyInheritanceGuards';
import { formatNumber, formatTimestamp } from '../lib/format';
import {
  buildSimilarityLookupMap,
  columnSimilarityKey,
  type ActiveSimilarityFilter,
  type RowSimilarityInfo,
} from '../lib/columnSimilarity';
import { useHoverFocusTooltip } from '../lib/useHoverFocusTooltip';
import {
  asLabel,
  buildColumnRows,
  filterColumnRows,
  type ActionFilterValue,
  type AllowStateFilter,
  type ClassificationFilterValue,
  type ColumnRowView,
} from '../lib/policyColumnRows';
import {
  formatLowerEnvBlockedHint,
  getLowerEnvForbiddenActions,
  getPresetLowerEnvBlockReason,
  getUnionLowerEnvForbiddenActions,
} from '../lib/lowerEnvGuardrails';
import { diffPolicyDefinitions } from '../lib/policyDiff';
import { decodeSubsettingTablesKey, encodeSubsettingTablesKey } from '../lib/subsetGraph';
import {
  clearPolicyDraft,
  loadPolicyDraft,
  savePolicyDraft,
  transferPolicyDraft,
  type PolicyDraftState,
} from '../lib/policyDraftStorage';
import {
  formatPolicyExportJson,
  MAX_POLICY_IMPORT_BYTES,
  parsePolicyImportJson,
  POLICY_CLASSIFICATION_LABELS,
  POLICY_COLUMN_ACTIONS,
  POLICY_ROW_OVERRIDE_ACTIONS,
  policyExportFilename,
} from '../lib/policyJson';
import {
  formatActorName,
  formatChangeKindLabel,
  formatClassificationLabel,
  formatPolicyEnvironment,
  formatPolicyVersionState,
  formatTargetMode,
} from '../lib/presentation';
import { lazyWithRetry, type ResettableLazyHandle } from '../lib/lazyWithRetry';
import {
  formatPrivacySummaryVersionLabel,
  hashPolicyPrivacySummaryRequest,
  projectPolicyDefinitionForPrivacySummary,
  type ResolvedPrivacySummary,
} from '../lib/privacySummary';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import type { AppRoute, PolicyPanel } from '../lib/router';
import { buildDefaultScreenAction } from '../lib/screenAccess';
import {
  actionRequiresKeyName,
  actionSupportsKeyName,
  applyPresetTransformParams,
  applyRuleActionChange,
  collectCompositeLeafValidationIssues,
  compactRowOverride,
  normalizeRowOverride,
  seedTransformParamsForAction,
  summarizeColumnParams,
} from '../lib/transformParams';
import {
  defaultColumnAction,
  PolicyColumnFilterBar,
  PolicyColumnGrid,
  type PolicyColumnGridRow,
} from './PolicyColumnGrid';

const ColumnPreviewDrawer = lazyWithRetry(
  () =>
    import('../components/ColumnPreviewDrawer').then((m) => ({
      default: m.ColumnPreviewDrawer,
    })),
  { id: 'column-preview-drawer' },
);
const TemplateEditorDrawer = lazyWithRetry(
  () =>
    import('../components/TemplateEditorDrawer').then((m) => ({
      default: m.TemplateEditorDrawer,
    })),
  { id: 'template-editor-drawer' },
);
const NumericRuleDrawer = lazyWithRetry(
  () =>
    import('../components/NumericRuleDrawer').then((m) => ({
      default: m.NumericRuleDrawer,
    })),
  { id: 'numeric-rule-drawer' },
);
const GeoRuleDrawer = lazyWithRetry(
  () =>
    import('../components/GeoRuleDrawer').then((m) => ({
      default: m.GeoRuleDrawer,
    })),
  { id: 'geo-rule-drawer' },
);
const TransformPresetDrawer = lazyWithRetry(
  () =>
    import('../components/TransformPresetDrawer').then((m) => ({
      default: m.TransformPresetDrawer,
    })),
  { id: 'transform-preset-drawer' },
);
const PolicyDiffTable = lazyWithRetry(
  () =>
    import('../components/PolicyDiffTable').then((m) => ({
      default: m.PolicyDiffTable,
    })),
  { id: 'policy-diff-table' },
);
const PolicyVersionHistoryDrawer = lazyWithRetry(
  () =>
    import('../components/PolicyVersionHistoryDrawer').then((m) => ({
      default: m.PolicyVersionHistoryDrawer,
    })),
  { id: 'policy-version-history-drawer' },
);
const PolicyVirtualForeignKeysModal = lazyWithRetry(
  () =>
    import('../components/PolicyVirtualForeignKeysModal').then((m) => ({
      default: m.PolicyVirtualForeignKeysModal,
    })),
  { id: 'policy-virtual-foreign-keys-modal' },
);
const PreSubmitDiffDialog = lazyWithRetry(
  () =>
    import('../components/PreSubmitDiffDialog').then((m) => ({
      default: m.PreSubmitDiffDialog,
    })),
  { id: 'pre-submit-diff-dialog' },
);
const RecommendedRulesDrawer = lazyWithRetry(
  () =>
    import('../components/RecommendedRulesDrawer').then((m) => ({
      default: m.RecommendedRulesDrawer,
    })),
  { id: 'recommended-rules-drawer' },
);
const TablePreviewPanel = lazyWithRetry(
  () =>
    import('../components/TablePreviewPanel').then((m) => ({
      default: m.TablePreviewPanel,
    })),
  { id: 'table-preview-panel' },
);
const IncrementalTableModeConfig = lazyWithRetry(
  () =>
    import('../components/IncrementalTableModeConfig').then((m) => ({
      default: m.IncrementalTableModeConfig,
    })),
  { id: 'incremental-table-mode-config' },
);

const COLUMN_ACTIONS = POLICY_COLUMN_ACTIONS;
const ROW_OVERRIDE_ACTIONS = POLICY_ROW_OVERRIDE_ACTIONS;
const LABELS = POLICY_CLASSIFICATION_LABELS;
const UNDO_WINDOW_MS = 10_000;
const WHOLE_POLICY_UNDO_WINDOW_MS = 15_000;
export const POLICY_DRAFT_SAVE_DEBOUNCE_MS = 300;

type PendingUndoKind =
  'discard' | 'row-rule' | 'restore' | 'import' | 'reload' | 'bulk-columns' | 'bulk-tables';

type TableModeFilter =
  | 'all'
  | 'de_identify'
  | 'full_refresh_append'
  | 'incremental'
  | 'truncate'
  | 'preserve_destination'
  | 'excluded'
  | 'no_rules';

const TABLE_MODE_FILTER_OPTIONS: readonly { value: TableModeFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'de_identify', label: 'De-identify' },
  { value: 'full_refresh_append', label: 'Full refresh append' },
  { value: 'incremental', label: 'Incremental' },
  { value: 'truncate', label: 'Truncate' },
  { value: 'preserve_destination', label: 'Preserved' },
  { value: 'excluded', label: 'Excluded' },
  { value: 'no_rules', label: 'No rules' },
];

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function formatTableModeLabel(mode: TableMode): string {
  switch (mode) {
    case 'de_identify':
      return 'De-identify';
    case 'full_refresh_append':
      return 'Full refresh append';
    case 'incremental':
      return 'Incremental';
    case 'truncate':
      return 'Truncate';
    case 'preserve_destination':
      return 'Preserve destination';
  }
}

interface TableModeTransitionResult {
  rule: PolicyTableRule;
  clearedWhereFilter: boolean;
  clearedIncremental: boolean;
}

function applyTableModeTransition(
  rule: PolicyTableRule,
  nextMode: TableMode,
  catalog?: CatalogTable,
): TableModeTransitionResult {
  if (nextMode === 'incremental') {
    return {
      rule: {
        ...rule,
        mode: nextMode,
        incremental: rule.incremental ?? defaultIncrementalConfig(catalog, rule.columns),
      },
      clearedWhereFilter: false,
      clearedIncremental: false,
    };
  }

  const nextRule: PolicyTableRule = { ...rule, mode: nextMode };
  const clearedIncremental = nextRule.incremental !== undefined && nextRule.incremental !== null;
  delete nextRule.incremental;

  let clearedWhereFilter = false;
  if (nextMode === 'truncate' || nextMode === 'preserve_destination') {
    clearedWhereFilter =
      typeof nextRule.where_filter === 'string' && nextRule.where_filter.trim().length > 0;
    delete nextRule.where_filter;
  }

  return {
    rule: nextRule,
    clearedWhereFilter,
    clearedIncremental,
  };
}

function parseTableKey(key: string): { schemaName: string; tableName: string } {
  const dotIdx = key.indexOf('.');
  if (dotIdx < 0) {
    return { schemaName: '', tableName: key };
  }
  return {
    schemaName: key.slice(0, dotIdx),
    tableName: key.slice(dotIdx + 1),
  };
}

function encodeNoRulesTablesKey(tables: readonly PolicyTableRule[]): string {
  return tables
    .filter((t) => t.columns.length === 0)
    .map((t) => tableKey(t))
    .join('\0');
}

interface PendingUndoState {
  kind: PendingUndoKind;
  message: string;
  snapshot: PolicyDraftState | null;
}

type BulkClassificationValue = '__unchanged__' | '' | ClassificationLabel;
type BulkActionValue = '__unchanged__' | ColumnAction;

const UNCHANGED = '__unchanged__' as const;

function tableKey(t: { schema_name: string; table_name: string }): string {
  return `${t.schema_name}.${t.table_name}`;
}

function buildCatalogClassificationsMap(
  catalogTable: CatalogTable | undefined,
): Map<string, ClassificationLabel> {
  const classifications = new Map<string, ClassificationLabel>();
  for (const column of catalogTable?.columns ?? []) {
    if (column.classification_label) {
      classifications.set(column.name, column.classification_label as ClassificationLabel);
    }
  }
  return classifications;
}

interface LazyPolicyDialogProps {
  loader: ResettableLazyHandle;
  title: string;
  description: string;
  chunkDescription: string;
  loadingTitle?: string;
  loadingLabel: string;
  returnFocusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
}

function LazyPolicyDialog({
  loader,
  title,
  description,
  chunkDescription,
  loadingTitle,
  loadingLabel,
  returnFocusRef,
  onClose,
  children,
}: LazyPolicyDialogProps) {
  return (
    <DialogErrorBoundary
      title={title}
      description={description}
      chunkDescription={chunkDescription}
      returnFocusRef={returnFocusRef}
      onReset={() => {
        loader.reset();
      }}
      onDismiss={() => {
        loader.resetIfFailed();
        onClose();
      }}
    >
      <Suspense
        fallback={
          <LazyModalLoadingFallback
            title={loadingTitle}
            loadingLabel={loadingLabel}
            returnFocusRef={returnFocusRef}
            onClose={onClose}
          />
        }
      >
        {children}
      </Suspense>
    </DialogErrorBoundary>
  );
}

export interface PolicyEditorScreenProps {
  selectedPolicyId?: string | null;
  selectedTable?: string | null;
  initialPanel?: PolicyPanel | null;
  onSelectPolicy?: (policyId: string) => void;
  onSelectTable?: (policyId: string, tableKey: string | null) => void;
  onConsumePanel?: () => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onRequestNavigation?: RequestNavigation;
  onOpenKeys?: (secretId?: string) => void;
  onSelectScreen?: (screen: ScreenId) => void;
  onNavigate?: (route: AppRoute) => boolean;
}

function mergeColumnRulePatch(
  current: PolicyColumnRule,
  patch: Partial<PolicyColumnRule>,
): PolicyColumnRule {
  const merged: PolicyColumnRule = { ...current, ...patch };
  if ('comment' in patch) {
    const trimmed = typeof patch.comment === 'string' ? patch.comment.trim() : '';
    if (trimmed.length > 0) {
      merged.comment = trimmed;
    } else {
      delete merged.comment;
    }
  }
  return merged;
}

function enrichPrivacySummaryComments(
  summary: Parameters<typeof formatPrivacyReportCsv>[0],
  definition: PolicyDefinition | null | undefined,
): Parameters<typeof formatPrivacyReportCsv>[0] {
  if (!definition) return summary;
  const commentByKey = new Map<string, string>();
  for (const table of definition.tables) {
    const tKey = tableKey(table);
    for (const col of table.columns) {
      const trimmed = col.comment?.trim();
      if (trimmed) {
        commentByKey.set(`${tKey}.${col.column}`, trimmed);
      }
    }
  }
  return {
    ...summary,
    columns: summary.columns.map((col) => {
      const key = `${col.table_ref}.${col.column_name}`;
      const policyComment = commentByKey.get(key) ?? col.policy_comment?.trim() ?? null;
      return {
        ...col,
        policy_comment: policyComment,
      };
    }),
  };
}

function policySidebarButtonToneClass({
  selected,
  archived,
}: {
  selected: boolean;
  archived: boolean;
}): string {
  if (selected) {
    return 'bg-indigo-50 text-indigo-950 ring-1 ring-primary';
  }
  if (archived) {
    return 'bg-slate-50/60 text-slate-600 ring-1 ring-inset ring-outline hover:bg-slate-100/70';
  }
  return 'hover:bg-slate-50 text-slate-800';
}

export function PolicyEditorScreen({
  selectedPolicyId: routePolicyId = null,
  selectedTable = null,
  initialPanel = null,
  onSelectPolicy,
  onSelectTable,
  onConsumePanel,
  onRegisterDirtyGuard,
  onRequestNavigation,
  onOpenKeys,
  onSelectScreen,
  onNavigate,
}: PolicyEditorScreenProps = {}) {
  const { user, hasPermission } = useSession();
  const canReadCatalog = hasPermission('catalog:read');
  const canAuthor = hasPermission('policies:author');
  const governanceReadiness = useGovernanceStageReadiness({ enabled: canReadCatalog });
  const handleSelectStage = resolveStageSelectHandler(onSelectScreen, onNavigate);
  const handleOpenUsers =
    onNavigate || onSelectScreen
      ? () => {
          if (onNavigate) {
            onNavigate({ screen: 'users', params: {} });
          } else {
            onSelectScreen?.('users');
          }
        }
      : undefined;

  const [showArchived, setShowArchived] = useState(false);
  const policiesQuery = usePolicies(canReadCatalog, { includeArchived: showArchived });
  const policies = useMemo(() => policiesQuery.data ?? [], [policiesQuery.data]);
  const [localPolicyId, setLocalPolicyId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [screenMessage, setScreenMessage] = useState<{
    tone: 'ok' | 'error';
    text: string;
    action?: LiveStatusAction;
  } | null>(null);
  const policiesHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const effectivePolicyId = onSelectPolicy ? routePolicyId : localPolicyId;
  const policy = policies.find((p) => p.id === effectivePolicyId) ?? policies[0];
  const activeVersionQuery = usePolicyVersion(
    canReadCatalog ? (policy?.id ?? null) : null,
    canReadCatalog && policy ? policy.latest_version : null,
  );
  const activeVersion = activeVersionQuery.data?.version;

  const [collapsedParentIds, setCollapsedParentIds] = useState<ReadonlySet<string>>(new Set());
  const policyTree = useMemo(() => {
    const byId = new Set(policies.map((p) => p.id));
    const childrenByParent = new Map<string, Policy[]>();
    const roots: Policy[] = [];
    for (const p of policies) {
      if (p.parent_policy_id && byId.has(p.parent_policy_id)) {
        const list = childrenByParent.get(p.parent_policy_id) ?? [];
        list.push(p);
        childrenByParent.set(p.parent_policy_id, list);
      } else {
        roots.push(p);
      }
    }
    return { roots, childrenByParent };
  }, [policies]);

  const toggleParentExpanded = useCallback((parentId: string) => {
    setCollapsedParentIds((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  }, []);

  const handleSelectPolicy = (nextPolicyId: string, options?: { clearScreenMessage?: boolean }) => {
    if (nextPolicyId === policy?.id) return;
    const apply = () => {
      if (options?.clearScreenMessage) {
        setScreenMessage(null);
      }
      if (onSelectPolicy) {
        onSelectPolicy(nextPolicyId);
      } else {
        setLocalPolicyId(nextPolicyId);
      }
    };
    if (onRequestNavigation) {
      onRequestNavigation(apply);
    } else {
      apply();
    }
  };

  const approvedPipelineHandoff = pipelineHandoff(
    hasPermission('pipelines:manage'),
    policy?.id ?? null,
  );
  const stageAction = onNavigate
    ? activeVersion?.state === 'approved' && policy
      ? {
          label: approvedPipelineHandoff.label,
          onClick: () => onNavigate(approvedPipelineHandoff.route),
        }
      : {
          label: 'Open in Approvals',
          onClick: () =>
            onNavigate({
              screen: 'approvals',
              params: policy
                ? {
                    policyId: policy.id,
                    ...(activeVersion?.id ? { versionId: activeVersion.id } : {}),
                  }
                : {},
            }),
        }
    : undefined;

  if (!canReadCatalog) {
    const navigateToScreen = onSelectScreen
      ? onSelectScreen
      : onNavigate
        ? (screen: ScreenId) => {
            onNavigate({ screen, params: {} });
          }
        : undefined;
    return (
      <PermissionGateNotice
        title="Catalog read permission required"
        actionDescription="Viewing and authoring de-identification policies, entity bindings, and row rules"
        requiredPermissions={['catalog:read']}
        username={user?.username ?? ''}
        effectivePermissions={user?.permissions ?? []}
        primaryAction={buildDefaultScreenAction(
          'policies',
          user?.permissions ?? [],
          navigateToScreen,
        )}
      />
    );
  }

  return (
    <div className="space-y-4">
      <StageHandoffBar
        activeStage="policies"
        completedStages={governanceReadiness.completedStages}
        onSelectStage={handleSelectStage}
        action={stageAction}
      />
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <aside
          aria-label="Policies"
          className="lg:col-span-3 rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden self-start"
        >
          <InlineDisclosure open={showCreate} onOpenChange={setShowCreate}>
            {({ open, triggerProps, panelProps, toggle }) => (
              <>
                <div className="border-b border-slate-200 px-4 py-3 flex items-center justify-between gap-2">
                  <Heading
                    level="card"
                    ref={policiesHeadingRef}
                    tabIndex={-1}
                    className="focus-ring-visible"
                  >
                    Policies
                  </Heading>
                  <ActionButton
                    {...triggerProps}
                    disabled={!canAuthor}
                    disabledReason="Creating policies requires the Data Steward or Admin role."
                    onClick={toggle}
                    icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                    size="sm"
                    className="whitespace-nowrap shrink-0"
                  >
                    New Policy
                  </ActionButton>
                </div>
                {open && (
                  <div {...panelProps}>
                    <CreatePolicyForm
                      onCreated={(created) => {
                        setShowCreate(false);
                        handleSelectPolicy(created.id, { clearScreenMessage: true });
                      }}
                      onSelectScreen={onSelectScreen}
                    />
                  </div>
                )}
              </>
            )}
          </InlineDisclosure>
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2">
            <span id="show-archived-policies-label" className="text-xs font-medium text-slate-600">
              Show archived
            </span>
            <Switch
              size="sm"
              checked={showArchived}
              aria-labelledby="show-archived-policies-label"
              onClick={() => {
                setScreenMessage(null);
                setShowArchived((prev) => !prev);
              }}
            />
          </div>
          {!canAuthor && (
            <div className="border-b border-slate-200 p-3">
              <PermissionNotice compact title="Read-only policy view">
                Creating, editing, and submitting policies requires the Data Steward or Admin role.
              </PermissionNotice>
            </div>
          )}
          <AsyncSection
            isLoading={policiesQuery.isLoading}
            error={policiesQuery.error}
            isEmpty={policies.length === 0}
            onRetry={() => void policiesQuery.refetch()}
            isRetrying={policiesQuery.isFetching}
            loadingLabel="Loading policies…"
            loadingVariant="compact"
            loadingCount={5}
            loadingClassName="p-3"
            errorTitle="Unable to load policies."
            errorClassName="p-3"
            empty={
              <div className="p-3">
                <EmptyState
                  compact
                  icon={<ShieldCheck className="h-4 w-4" />}
                  title="No policies"
                  description={
                    canAuthor
                      ? 'Use New Policy above to create one.'
                      : 'No de-identification policies have been created yet.'
                  }
                  note={
                    !canAuthor
                      ? formatRbacRequirement('policies:author', 'create or edit policies')
                      : undefined
                  }
                />
              </div>
            }
          >
            <ul className="p-2 space-y-1" data-testid="policy-hierarchy-list">
              {policyTree.roots.map((p) => {
                const archived = Boolean(p.archived_at);
                const selected = policy?.id === p.id;
                const children = policyTree.childrenByParent.get(p.id) ?? [];
                const isExpanded = !collapsedParentIds.has(p.id);
                const childListId = `policy-children-${p.id}`;
                return (
                  <li key={p.id}>
                    <div className="flex items-start gap-1">
                      {children.length > 0 && (
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          aria-controls={isExpanded ? childListId : undefined}
                          aria-label={`${isExpanded ? 'Collapse' : 'Expand'} child policies of ${p.name}`}
                          onClick={() => toggleParentExpanded(p.id)}
                          className="mt-2 shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                        >
                          {isExpanded ? (
                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-pressed={selected}
                        onClick={() => handleSelectPolicy(p.id, { clearScreenMessage: true })}
                        className={`min-w-0 flex-1 rounded-lg px-2.5 py-2 text-left text-sm transition-colors ${policySidebarButtonToneClass(
                          { selected, archived },
                        )}`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="truncate font-medium">{p.name}</span>
                          {archived && (
                            <span className="shrink-0 rounded-full bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                              Archived
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {formatPolicyEnvironment(p.environment)} ·{' '}
                          {formatTargetMode(p.target_mode)} · v{p.latest_version}
                        </div>
                      </button>
                    </div>
                    {children.length > 0 && isExpanded && (
                      <ul
                        id={childListId}
                        className="mt-1 ml-3.5 space-y-1 border-l border-slate-200 pl-2.5"
                        aria-label={`Child policies of ${p.name}`}
                      >
                        {children.map((child) => {
                          const childArchived = Boolean(child.archived_at);
                          const childSelected = policy?.id === child.id;
                          const hasParentUpdate = Boolean(child.parent_update_available);
                          return (
                            <li key={child.id}>
                              <button
                                type="button"
                                aria-pressed={childSelected}
                                onClick={() =>
                                  handleSelectPolicy(child.id, { clearScreenMessage: true })
                                }
                                className={`w-full rounded-lg px-2.5 py-2 text-left text-sm transition-colors ${policySidebarButtonToneClass(
                                  { selected: childSelected, archived: childArchived },
                                )}`}
                              >
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="truncate font-medium">{child.name}</span>
                                  {childArchived ? (
                                    <span className="shrink-0 rounded-full bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                                      Archived
                                    </span>
                                  ) : hasParentUpdate ? (
                                    <span className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
                                      Parent v{child.parent_latest_approved_version} available
                                    </span>
                                  ) : (
                                    <span className="shrink-0 rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-800">
                                      Synced
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {formatPolicyEnvironment(child.environment)} ·{' '}
                                  {formatTargetMode(child.target_mode)} · v{child.latest_version}
                                </div>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          </AsyncSection>
        </aside>

        <div className="lg:col-span-9 min-w-0">
          <LiveStatusRegion
            message={screenMessage?.text ?? null}
            tone={screenMessage?.tone === 'error' ? 'error' : 'success'}
            action={screenMessage?.action}
            testId="policy-status-region"
            alertTestId="policy-status-alert"
            className="mb-4"
            returnFocusRef={policiesHeadingRef}
            onDismiss={() => setScreenMessage(null)}
          />
          {policy ? (
            <PolicyVersionEditor
              key={policy.id}
              policy={policy}
              routeTable={selectedTable}
              onSelectPolicy={handleSelectPolicy}
              onSelectTable={onSelectTable}
              initialPanel={initialPanel}
              onConsumePanel={onConsumePanel}
              onRegisterDirtyGuard={onRegisterDirtyGuard}
              onOpenKeys={onOpenKeys}
              onOpenUsers={handleOpenUsers}
              hasApprover={governanceReadiness.hasApprover}
              onNavigate={onNavigate}
              onScreenMessage={setScreenMessage}
              policiesHeadingRef={policiesHeadingRef}
            />
          ) : (
            !policiesQuery.isLoading &&
            !policiesQuery.error && (
              <EmptyState
                icon={<ShieldCheck className="h-5 w-5" />}
                title="No policies yet"
                description={
                  canAuthor
                    ? 'Create your first deny-by-default policy to configure table allow-lists and column de-identification rules.'
                    : 'Deny-by-default policies define table allow-lists and column de-identification rules.'
                }
                note={
                  !canAuthor
                    ? formatRbacRequirement('policies:author', 'create or edit policies')
                    : undefined
                }
                action={
                  canAuthor ? (
                    <ActionButton
                      onClick={() => setShowCreate(true)}
                      icon={<Plus className="h-3.5 w-3.5" aria-hidden="true" />}
                    >
                      New Policy
                    </ActionButton>
                  ) : undefined
                }
              />
            )
          )}
        </div>
      </div>
    </div>
  );
}

function CreatePolicyForm({
  onCreated,
  onSelectScreen,
}: {
  onCreated: (policy: Policy) => void;
  onSelectScreen?: (screen: ScreenId) => void;
}) {
  const { hasPermission } = useSession();
  const canManageConnections = hasPermission('connections:manage');
  const connectionsQuery = useConnections();
  const sinksQuery = useSinks();
  const connections = connectionsQuery.data ?? [];
  const sinks = sinksQuery.data ?? [];
  const createPolicy = useCreatePolicy();
  const createLock = useSubmissionLock();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [environment, setEnvironment] = useState<PolicyEnvironment>('lower-env');
  const [targetMode, setTargetMode] = useState<TargetMode>('raw');
  const [connectionId, setConnectionId] = useState('');
  const [sinkId, setSinkId] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const depsLoading = connectionsQuery.isLoading || sinksQuery.isLoading;
  const depsError = connectionsQuery.error ?? sinksQuery.error;
  const depsFetching = connectionsQuery.isFetching || sinksQuery.isFetching;
  const depsErrorTitle =
    connectionsQuery.error && sinksQuery.error
      ? 'Unable to load connections and sinks.'
      : connectionsQuery.error
        ? 'Unable to load source connections.'
        : 'Unable to load sinks.';

  const handleRetryDeps = () => {
    if (connectionsQuery.error) void connectionsQuery.refetch();
    if (sinksQuery.error) void sinksQuery.refetch();
  };

  const missingConnections =
    !connectionsQuery.isLoading && !connectionsQuery.error && connections.length === 0;
  const missingSinks = !sinksQuery.isLoading && !sinksQuery.error && sinks.length === 0;
  const missingPrerequisites = missingConnections || missingSinks;
  const prerequisiteLabel =
    missingConnections && missingSinks
      ? 'a source connection and a target sink'
      : missingConnections
        ? 'a source connection'
        : 'a target sink';

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (createLock.isLocked() || createPolicy.isPending) return;
    if (!name.trim()) {
      setNameError('Policy name is required.');
      setError(null);
      focusFieldById('create-policy-name');
      return;
    }
    setNameError(null);
    if (depsLoading) {
      setError('Loading source connections and sinks. Please wait.');
      return;
    }
    if (depsError) {
      setError('Retry loading source connections and sinks before creating a policy.');
      return;
    }
    const conn = connectionId || connections[0]?.id;
    const sink = sinkId || sinks[0]?.id;
    if (!conn || !sink) {
      setError('Register a source connection and a sink first.');
      return;
    }
    const release = createLock.acquire();
    if (!release) return;
    setError(null);
    try {
      createPolicy.mutate(
        {
          name: name.trim(),
          description: description.trim(),
          environment,
          target_mode: targetMode,
          connection_id: conn,
          sink_id: sink,
        },
        {
          onSuccess: onCreated,
          onError: (err) => setError(errorMessage(err)),
          onSettled: release,
        },
      );
    } catch (err) {
      release();
      throw err;
    }
  };

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label="Create policy"
      className="border-b border-slate-200 bg-slate-50 p-3 space-y-2 text-xs"
    >
      {missingPrerequisites && (
        <div
          role="note"
          className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-600 space-y-1.5"
        >
          <p>Register {prerequisiteLabel} before creating a policy.</p>
          {canManageConnections && onSelectScreen ? (
            <button
              type="button"
              onClick={() => onSelectScreen('connections')}
              className="font-semibold text-indigo-800 underline underline-offset-2 hover:text-indigo-900"
            >
              Go to Connections &amp; Snapshots
            </button>
          ) : (
            <p className="text-[11px] text-slate-500">
              {formatRbacRequirement('connections:manage', 'register sources and sinks')}
            </p>
          )}
        </div>
      )}
      <FormField
        id="create-policy-name"
        label="Name"
        error={nameError}
        labelClassName="font-medium text-slate-700"
      >
        {(fieldProps) => (
          <TextInput
            {...fieldProps}
            required
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNameError(null);
            }}
            className="w-full rounded-md px-2 py-1"
          />
        )}
      </FormField>
      <label className="block">
        <span className="font-medium text-slate-700">Description</span>
        <TextInput
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          className="mt-1 w-full rounded-md px-2 py-1"
        />
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Environment</span>
        <Select
          value={environment}
          onChange={(e) => setEnvironment(e.target.value as PolicyEnvironment)}
          className="mt-1 w-full rounded-md px-2 py-1 text-xs"
        >
          <option value="lower-env">{formatPolicyEnvironment('lower-env')}</option>
          <option value="prod-analytics">{formatPolicyEnvironment('prod-analytics')}</option>
        </Select>
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Target mode</span>
        <Select
          value={targetMode}
          onChange={(e) => setTargetMode(e.target.value as TargetMode)}
          className="mt-1 w-full rounded-md px-2 py-1 text-xs"
        >
          <option value="raw">{formatTargetMode('raw')}</option>
          <option value="lake">{formatTargetMode('lake')}</option>
        </Select>
      </label>
      <LoadingStatus active={Boolean(depsLoading)} as="p" className="text-xs text-slate-600">
        Loading source connections and sinks…
      </LoadingStatus>
      {depsError && (
        <QueryErrorBanner
          error={depsError}
          title={depsErrorTitle}
          fallback="Could not load source connections or sinks."
          onRetry={handleRetryDeps}
          isRetrying={depsFetching}
        />
      )}
      <label className="block">
        <span className="font-medium text-slate-700">Source connection</span>
        <Select
          value={connectionId}
          disabled={depsLoading || Boolean(connectionsQuery.error) || connections.length === 0}
          onChange={(e) => setConnectionId(e.target.value)}
          className="mt-1 w-full rounded-md px-2 py-1 text-xs"
        >
          {connectionsQuery.isLoading ? (
            <option value="">Loading source connections…</option>
          ) : connections.length === 0 ? (
            <option value="">No source connections available</option>
          ) : (
            connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))
          )}
        </Select>
      </label>
      <label className="block">
        <span className="font-medium text-slate-700">Sink</span>
        <Select
          value={sinkId}
          disabled={depsLoading || Boolean(sinksQuery.error) || sinks.length === 0}
          onChange={(e) => setSinkId(e.target.value)}
          className="mt-1 w-full rounded-md px-2 py-1 text-xs"
        >
          {sinksQuery.isLoading ? (
            <option value="">Loading target sinks…</option>
          ) : sinks.length === 0 ? (
            <option value="">No target sinks available</option>
          ) : (
            sinks.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))
          )}
        </Select>
      </label>
      <FormErrorSummary error={error} />
      <ActionButton
        type="submit"
        disabled={
          connectionsQuery.isLoading ||
          sinksQuery.isLoading ||
          connections.length === 0 ||
          sinks.length === 0
        }
        pending={createLock.isPending || createPolicy.isPending}
        pendingLabel="Creating…"
        size="sm"
      >
        Create Policy
      </ActionButton>
    </form>
  );
}

const TABLE_SIDEBAR_ROW_ESTIMATE_PX = 36;
const TABLE_SIDEBAR_ROW_GAP_PX = 4;
const TABLE_SIDEBAR_INITIAL_RECT = { width: 320, height: 480 } as const;

type SidebarVirtualItem =
  | {
      kind: 'schema';
      schemaName: string;
      tableKeys: readonly string[];
      collapsed: boolean;
    }
  | {
      kind: 'table';
      schemaName: string;
      tableName: string;
      tableKey: string;
    };

const getTableSidebarItemKey = (item: SidebarVirtualItem): string =>
  item.kind === 'schema' ? `schema:${item.schemaName}` : `table:${item.tableKey}`;

const measureTableSidebarRow = (element: HTMLLIElement): number => {
  const height = element.getBoundingClientRect().height;
  return height > 0 ? height : TABLE_SIDEBAR_ROW_ESTIMATE_PX;
};

interface TableDriftSummary {
  count: number;
  hasBreaking: boolean;
}

interface TablePrivacySummary {
  atRisk: number;
  atRiskColumns: ReadonlySet<string>;
}

interface BulkTableActionBarProps {
  editable: boolean;
  selectedCount: number;
  selectedIncludedCount: number;
  selectedExcludedCount: number;
  bulkMode: TableMode;
  onChangeBulkMode: (value: TableMode) => void;
  autoIncludeExcluded: boolean;
  onChangeAutoIncludeExcluded: (checked: boolean) => void;
  onBulkInclude: () => void;
  onBulkExclude: () => void;
  onBulkApplyMode: () => void;
}

function BulkTableActionBar({
  editable,
  selectedCount,
  selectedIncludedCount,
  selectedExcludedCount,
  bulkMode,
  onChangeBulkMode,
  autoIncludeExcluded,
  onChangeAutoIncludeExcluded,
  onBulkInclude,
  onBulkExclude,
  onBulkApplyMode,
}: BulkTableActionBarProps) {
  const canApplyMode =
    editable && selectedCount > 0 && (selectedIncludedCount > 0 || autoIncludeExcluded);

  return (
    <div className="space-y-1.5">
      <div
        role="region"
        aria-label="Bulk table actions"
        className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 flex flex-wrap items-center gap-2"
      >
        <span className="text-xs font-semibold text-indigo-900 tabular-nums">
          {formatNumber(selectedCount)} selected
        </span>
        <OutlinedButton
          disabled={!editable || selectedCount === 0}
          onClick={onBulkInclude}
          size="sm"
        >
          Include
        </OutlinedButton>
        <OutlinedButton
          disabled={!editable || selectedCount === 0}
          onClick={onBulkExclude}
          size="sm"
        >
          Exclude
        </OutlinedButton>
        <div className="hidden sm:block h-4 w-px bg-indigo-200" aria-hidden="true" />
        <Select
          aria-label="Bulk table mode"
          disabled={!editable || selectedCount === 0}
          value={bulkMode}
          onChange={(e) => onChangeBulkMode(e.target.value as TableMode)}
          className="min-w-0 max-w-full rounded-md px-2 py-1 text-xs"
        >
          <option value="de_identify">De-identify (full)</option>
          <option value="full_refresh_append">Full refresh append (snapshot history)</option>
          <option value="truncate">Truncate (schema only, 0 rows)</option>
          <option value="preserve_destination">Preserve destination (skip read &amp; write)</option>
        </Select>
        <label className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-950 cursor-pointer whitespace-nowrap ml-auto">
          <Checkbox
            disabled={!editable}
            checked={autoIncludeExcluded}
            onChange={(e) => onChangeAutoIncludeExcluded(e.target.checked)}
          />
          Auto-include excluded tables
        </label>
        <ActionButton tone="primary" size="sm" disabled={!canApplyMode} onClick={onBulkApplyMode}>
          Apply
        </ActionButton>
      </div>
      <LiveStatusRegion
        message={
          selectedExcludedCount > 0 && !autoIncludeExcluded
            ? `${formatNumber(selectedExcludedCount)} selected ${selectedExcludedCount === 1 ? 'table is' : 'tables are'} excluded and will be skipped unless \u201cAuto-include excluded tables\u201d is enabled.`
            : null
        }
        tone="warning"
        variant="inline"
        testId={
          selectedExcludedCount > 0 && !autoIncludeExcluded
            ? 'bulk-table-excluded-guardrail-note'
            : undefined
        }
      />
    </div>
  );
}

interface PolicyTableSchemaHeaderRowProps {
  listId: string;
  schemaName: string;
  tableCount: number;
  collapsed: boolean;
  allSelected: boolean;
  someSelected: boolean;
  editable: boolean;
  onToggleCollapse: (schemaName: string) => void;
  onToggleSelectSchema: (schemaName: string, select: boolean) => void;
}

const PolicyTableSchemaHeaderRow = memo(function PolicyTableSchemaHeaderRow({
  listId,
  schemaName,
  tableCount,
  collapsed,
  allSelected,
  someSelected,
  editable,
  onToggleCollapse,
  onToggleSelectSchema,
}: PolicyTableSchemaHeaderRowProps) {
  const displaySchema = schemaName || '(default)';
  const setCheckboxRef = useCallback(
    (node: HTMLInputElement | null) => {
      if (node) {
        node.indeterminate = someSelected && !allSelected;
      }
    },
    [someSelected, allSelected],
  );

  return (
    <>
      <button
        type="button"
        aria-expanded={!collapsed}
        aria-controls={!collapsed ? listId : undefined}
        aria-label={`${collapsed ? 'Expand' : 'Collapse'} schema ${displaySchema}`}
        onClick={() => onToggleCollapse(schemaName)}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-700"
      >
        {collapsed ? (
          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
      <Checkbox
        ref={setCheckboxRef}
        aria-label={`Select all tables in schema ${displaySchema}`}
        checked={allSelected}
        disabled={!editable}
        onChange={(e) => onToggleSelectSchema(schemaName, e.target.checked)}
      />
      <button
        type="button"
        aria-expanded={!collapsed}
        aria-controls={!collapsed ? listId : undefined}
        onClick={() => onToggleCollapse(schemaName)}
        className="min-w-0 flex-1 truncate text-left text-xs font-bold text-slate-800"
      >
        {displaySchema}
      </button>
      <span className="shrink-0 text-[11px] font-medium text-slate-500 tabular-nums">
        {formatNumber(tableCount)} {tableCount === 1 ? 'table' : 'tables'}
      </span>
    </>
  );
});

interface PolicyTableSidebarRowProps {
  tableKey: string;
  tableName: string;
  included: boolean;
  tableMode: TableMode | undefined;
  selected: boolean;
  atRiskCount: number;
  driftCount: number;
  hasBreakingDrift: boolean;
  isActiveTable: boolean;
  editable: boolean;
  excludeLockReason?: string | null;
  onToggleSelectTable: (key: string, selected: boolean, shiftKey: boolean) => void;
  onToggleTable: (key: string, include: boolean) => void;
  onSelectTable: (key: string) => void;
}

const PolicyTableSidebarRow = memo(function PolicyTableSidebarRow({
  tableKey: key,
  tableName,
  included,
  tableMode,
  selected,
  atRiskCount,
  driftCount,
  hasBreakingDrift,
  isActiveTable,
  editable,
  excludeLockReason,
  onToggleSelectTable,
  onToggleTable,
  onSelectTable,
}: PolicyTableSidebarRowProps) {
  const pendingShiftKeyRef = useRef(false);
  const driftSuffix =
    driftCount > 0
      ? `unresolved schema ${driftCount === 1 ? 'change' : 'changes'}${
          hasBreakingDrift ? ' (breaking)' : ''
        }`
      : '';

  return (
    <>
      <div className="flex min-w-36 max-w-full flex-1 items-center gap-2">
        <Checkbox
          aria-label={`Select table ${key}`}
          checked={selected}
          disabled={!editable}
          onClick={(e) => {
            pendingShiftKeyRef.current = e.shiftKey;
          }}
          onChange={(e) => {
            const shiftKey = pendingShiftKeyRef.current;
            pendingShiftKeyRef.current = false;
            onToggleSelectTable(key, e.target.checked, shiftKey);
          }}
        />
        <button
          type="button"
          aria-label={key}
          aria-pressed={isActiveTable}
          onClick={() => onSelectTable(key)}
          className={`min-w-0 flex-1 wrap-break-word text-left font-mono text-xs ${
            isActiveTable
              ? 'font-bold text-indigo-800'
              : included
                ? 'text-slate-800'
                : 'text-slate-600'
          }`}
        >
          {tableName}
        </button>
      </div>
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
        {included ? (
          tableMode === 'truncate' ? (
            <span className="shrink-0 rounded-full border border-amber-200 bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
              Truncate
            </span>
          ) : tableMode === 'preserve_destination' ? (
            <span className="shrink-0 rounded-full border border-sky-200 bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-900">
              Preserved
            </span>
          ) : tableMode === 'incremental' ? (
            <span className="shrink-0 rounded-full border border-emerald-200 bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-900">
              Incremental
            </span>
          ) : tableMode === 'full_refresh_append' ? (
            <span className="shrink-0 rounded-full border border-violet-200 bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-900">
              Append
            </span>
          ) : (
            <span className="shrink-0 rounded-full border border-indigo-200 bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-900">
              De-ID
            </span>
          )
        ) : (
          <span className="shrink-0 rounded-full border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
            Excluded
          </span>
        )}
        {included &&
          (tableMode === 'truncate' || tableMode === 'preserve_destination') &&
          atRiskCount === 0 && (
            <DetailPopover
              heading="Zero-row protection"
              content="No source rows are emitted"
              ariaLabel={`Zero-row protection details for ${key}`}
              triggerTestId={`table-zero-row-protected-badge-${key}`}
              triggerClassName="inline-flex items-center gap-1 shrink-0 whitespace-nowrap rounded-full border border-emerald-600 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800 hover:bg-emerald-100 cursor-pointer"
            >
              <CircleCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>Protected · 0 rows</span>
            </DetailPopover>
          )}
        {atRiskCount > 0 && (
          <DetailPopover
            heading="At-risk sensitive columns"
            content={`${atRiskCount} at-risk sensitive ${atRiskCount === 1 ? 'column' : 'columns'}`}
            ariaLabel={`At-risk column details for ${key}`}
            triggerTestId={`table-at-risk-badge-${key}`}
            triggerClassName="shrink-0 rounded-full border border-rose-600 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-800 hover:bg-rose-100 tabular-nums cursor-pointer"
          >
            {atRiskCount} at risk
          </DetailPopover>
        )}
        {driftCount > 0 && (
          <DetailPopover
            heading={hasBreakingDrift ? 'Breaking schema drift' : 'Schema drift'}
            content={`${driftCount} ${driftSuffix}`}
            ariaLabel={`Schema drift details for ${key}`}
            triggerTestId={`table-drift-badge-${key}`}
            triggerClassName={`inline-flex items-center gap-1 shrink-0 whitespace-nowrap tabular-nums rounded-full border px-1.5 py-0.5 text-[10px] font-bold cursor-pointer ${
              hasBreakingDrift
                ? 'border-rose-600 bg-rose-100 text-rose-800 hover:bg-rose-200/70'
                : 'border-amber-600 bg-amber-100 text-amber-900 hover:bg-amber-200/70'
            }`}
          >
            {hasBreakingDrift ? (
              <TriangleExclamationPoint className="h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <GitCompare className="h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span>{driftCount}</span>{' '}
            <span aria-hidden="true">{hasBreakingDrift ? 'breaking' : 'drift'}</span>{' '}
            <span className="sr-only">{driftSuffix}</span>
          </DetailPopover>
        )}
        <Switch
          size="sm"
          checked={included}
          disabled={!editable || (included && Boolean(excludeLockReason))}
          disabledReason={included && excludeLockReason ? excludeLockReason : undefined}
          aria-label={`Include table ${key}`}
          onClick={() => {
            if (included && excludeLockReason) return;
            onToggleTable(key, !included);
          }}
        />
      </div>
    </>
  );
});

/** @testOnly */
export interface PolicyTableSidebarListProps {
  filteredTableKeys: readonly string[];
  tableSearch: string;
  atRiskOnly: boolean;
  tableModeFilter?: TableModeFilter;
  includedTableModeByKey: ReadonlyMap<string, TableMode>;
  unresolvedDriftSummaryByTable: ReadonlyMap<string, TableDriftSummary>;
  tablePrivacyByRef: ReadonlyMap<string, TablePrivacySummary>;
  activeTableKey: string | null;
  editable: boolean;
  policyInheritanceByColumn?: ReadonlyMap<string, PolicyColumnOrigin>;
  selectedTableKeys?: ReadonlySet<string>;
  onSelectedTableKeysChange?: (updater: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void;
  onToggleTable: (key: string, include: boolean) => void;
  onSelectTable: (key: string) => void;
}

/** @testOnly */
export const PolicyTableSidebarList = memo(function PolicyTableSidebarList({
  filteredTableKeys,
  tableSearch,
  atRiskOnly,
  tableModeFilter = 'all',
  includedTableModeByKey,
  unresolvedDriftSummaryByTable,
  tablePrivacyByRef,
  activeTableKey,
  editable,
  policyInheritanceByColumn,
  selectedTableKeys = EMPTY_STRING_SET,
  onSelectedTableKeysChange,
  onToggleTable,
  onSelectTable,
}: PolicyTableSidebarListProps) {
  const listId = useId();
  const listRef = useRef<VirtualizedListHandle | null>(null);
  const prevFilterRef = useRef({ tableSearch, atRiskOnly, tableModeFilter });
  const lastInternalSelectedKeyRef = useRef<string | null>(null);
  const lastScrolledExternalKeyRef = useRef<string | null>(null);
  const lastRangeAnchorKeyRef = useRef<string | null>(null);
  const [collapsedSchemas, setCollapsedSchemas] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );

  const schemaGroups = useMemo(() => {
    const bySchema = new Map<string, { tableKey: string; tableName: string }[]>();
    for (const key of filteredTableKeys) {
      const { schemaName, tableName } = parseTableKey(key);
      const list = bySchema.get(schemaName);
      if (list) {
        list.push({ tableKey: key, tableName });
      } else {
        bySchema.set(schemaName, [{ tableKey: key, tableName }]);
      }
    }
    return [...bySchema.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([schemaName, rows]) => ({
        schemaName,
        rows,
        tableKeys: rows.map((r) => r.tableKey),
      }));
  }, [filteredTableKeys]);

  const schemaTableKeysMap = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    for (const group of schemaGroups) {
      map.set(group.schemaName, group.tableKeys);
    }
    return map;
  }, [schemaGroups]);

  const virtualItems = useMemo<SidebarVirtualItem[]>(() => {
    const items: SidebarVirtualItem[] = [];
    for (const group of schemaGroups) {
      const collapsed = collapsedSchemas.has(group.schemaName);
      items.push({
        kind: 'schema',
        schemaName: group.schemaName,
        tableKeys: group.tableKeys,
        collapsed,
      });
      if (!collapsed) {
        for (const row of group.rows) {
          items.push({
            kind: 'table',
            schemaName: group.schemaName,
            tableName: row.tableName,
            tableKey: row.tableKey,
          });
        }
      }
    }
    return items;
  }, [schemaGroups, collapsedSchemas]);

  const visibleTableRowKeys = useMemo(
    () =>
      virtualItems
        .filter(
          (item): item is Extract<SidebarVirtualItem, { kind: 'table' }> => item.kind === 'table',
        )
        .map((item) => item.tableKey),
    [virtualItems],
  );

  const handleToggleCollapse = useCallback((schemaName: string) => {
    setCollapsedSchemas((prev) => {
      const next = new Set(prev);
      if (next.has(schemaName)) {
        next.delete(schemaName);
      } else {
        next.add(schemaName);
      }
      return next;
    });
  }, []);

  const handleToggleSelectSchema = useCallback(
    (schemaName: string, select: boolean) => {
      if (!onSelectedTableKeysChange) return;
      const keysInSchema = schemaTableKeysMap.get(schemaName) ?? [];
      lastRangeAnchorKeyRef.current = null;
      onSelectedTableKeysChange((prev) => {
        const next = new Set(prev);
        for (const k of keysInSchema) {
          if (select) {
            next.add(k);
          } else {
            next.delete(k);
          }
        }
        return next;
      });
    },
    [onSelectedTableKeysChange, schemaTableKeysMap],
  );

  const handleToggleSelectTable = useCallback(
    (key: string, select: boolean, shiftKey: boolean) => {
      if (!onSelectedTableKeysChange) return;
      const anchorKey = lastRangeAnchorKeyRef.current;
      if (shiftKey && anchorKey) {
        const anchorIdx = visibleTableRowKeys.indexOf(anchorKey);
        const targetIdx = visibleTableRowKeys.indexOf(key);
        if (anchorIdx >= 0 && targetIdx >= 0) {
          const start = Math.min(anchorIdx, targetIdx);
          const end = Math.max(anchorIdx, targetIdx);
          const rangeKeys = visibleTableRowKeys.slice(start, end + 1);
          lastRangeAnchorKeyRef.current = key;
          onSelectedTableKeysChange((prev) => {
            const next = new Set(prev);
            for (const k of rangeKeys) {
              if (select) {
                next.add(k);
              } else {
                next.delete(k);
              }
            }
            return next;
          });
          return;
        }
      }
      lastRangeAnchorKeyRef.current = key;
      onSelectedTableKeysChange((prev) => {
        const next = new Set(prev);
        if (select) {
          next.add(key);
        } else {
          next.delete(key);
        }
        return next;
      });
    },
    [onSelectedTableKeysChange, visibleTableRowKeys],
  );

  const handleRowSelect = useCallback(
    (key: string) => {
      lastInternalSelectedKeyRef.current = key;
      onSelectTable(key);
    },
    [onSelectTable],
  );

  const handleRowToggle = useCallback(
    (key: string, include: boolean) => {
      lastInternalSelectedKeyRef.current = key;
      onToggleTable(key, include);
    },
    [onToggleTable],
  );

  useEffect(() => {
    const prev = prevFilterRef.current;
    if (
      prev.tableSearch !== tableSearch ||
      prev.atRiskOnly !== atRiskOnly ||
      prev.tableModeFilter !== tableModeFilter
    ) {
      prevFilterRef.current = { tableSearch, atRiskOnly, tableModeFilter };
      listRef.current?.scrollToOffset(0);
    }
  }, [tableSearch, atRiskOnly, tableModeFilter]);

  useEffect(() => {
    if (!activeTableKey) {
      lastInternalSelectedKeyRef.current = null;
      lastScrolledExternalKeyRef.current = null;
      return;
    }
    if (lastInternalSelectedKeyRef.current === activeTableKey) {
      lastInternalSelectedKeyRef.current = null;
      lastScrolledExternalKeyRef.current = activeTableKey;
      return;
    }
    if (lastScrolledExternalKeyRef.current === activeTableKey) {
      return;
    }
    const idx = virtualItems.findIndex(
      (item) => item.kind === 'table' && item.tableKey === activeTableKey,
    );
    if (idx >= 0) {
      lastScrolledExternalKeyRef.current = activeTableKey;
      listRef.current?.scrollToIndex(idx, { align: 'auto' });
    }
  }, [activeTableKey, virtualItems]);

  const resolveItemClassName = useCallback(
    (item: SidebarVirtualItem) => {
      if (item.kind === 'schema') {
        return 'flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-slate-50';
      }
      return `flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md pl-6 pr-2 py-1 ${
        activeTableKey === item.tableKey ? 'bg-indigo-50/50' : 'hover:bg-slate-50'
      }`;
    },
    [activeTableKey],
  );

  if (filteredTableKeys.length === 0) {
    const trimmedSearch = tableSearch.trim();
    return (
      <div className="px-4 py-4 text-xs text-slate-500">
        {trimmedSearch
          ? `No tables match “${trimmedSearch}”.`
          : 'No tables match the current filter.'}
      </div>
    );
  }

  return (
    <VirtualizedList
      ref={listRef}
      listId={listId}
      items={virtualItems}
      estimateSize={TABLE_SIDEBAR_ROW_ESTIMATE_PX}
      gap={TABLE_SIDEBAR_ROW_GAP_PX}
      overscan={8}
      initialRect={TABLE_SIDEBAR_INITIAL_RECT}
      measureElement={measureTableSidebarRow}
      getItemKey={getTableSidebarItemKey}
      axis="y"
      ariaLabel="Filtered tables"
      className="max-h-[480px] p-2"
      itemClassName={resolveItemClassName}
      renderItem={(item) => {
        if (item.kind === 'schema') {
          let selectedInSchema = 0;
          for (const k of item.tableKeys) {
            if (selectedTableKeys.has(k)) selectedInSchema += 1;
          }
          const allSelected =
            item.tableKeys.length > 0 && selectedInSchema === item.tableKeys.length;
          const someSelected = selectedInSchema > 0;
          return (
            <PolicyTableSchemaHeaderRow
              listId={listId}
              schemaName={item.schemaName}
              tableCount={item.tableKeys.length}
              collapsed={item.collapsed}
              allSelected={allSelected}
              someSelected={someSelected}
              editable={editable}
              onToggleCollapse={handleToggleCollapse}
              onToggleSelectSchema={handleToggleSelectSchema}
            />
          );
        }
        const key = item.tableKey;
        const tableMode = includedTableModeByKey.get(key);
        const included = tableMode !== undefined;
        const driftSummary = unresolvedDriftSummaryByTable.get(key);
        const atRiskCount = tablePrivacyByRef.get(key)?.atRisk ?? 0;
        const isActiveTable = activeTableKey === key;
        const excludeLockReason = included
          ? getTableExcludeLockReason(policyInheritanceByColumn, key)
          : null;
        return (
          <PolicyTableSidebarRow
            tableKey={key}
            tableName={item.tableName}
            included={included}
            tableMode={tableMode}
            selected={selectedTableKeys.has(key)}
            atRiskCount={atRiskCount}
            driftCount={driftSummary?.count ?? 0}
            hasBreakingDrift={driftSummary?.hasBreaking ?? false}
            isActiveTable={isActiveTable}
            editable={editable}
            excludeLockReason={excludeLockReason}
            onToggleSelectTable={handleToggleSelectTable}
            onToggleTable={handleRowToggle}
            onSelectTable={handleRowSelect}
          />
        );
      }}
    />
  );
});

interface PolicyVersionEditorProps {
  policy: Policy;
  routeTable: string | null;
  initialPanel?: PolicyPanel | null;
  onSelectPolicy?: (policyId: string) => void;
  onSelectTable?: (policyId: string, tableKey: string | null) => void;
  onConsumePanel?: () => void;
  onRegisterDirtyGuard?: RegisterDirtyGuard;
  onOpenKeys?: (secretId?: string) => void;
  onOpenUsers?: () => void;
  hasApprover?: boolean;
  onNavigate?: (route: AppRoute) => boolean;
  onScreenMessage?: (
    message: { tone: 'ok' | 'error'; text: string; action?: LiveStatusAction } | null,
  ) => void;
  policiesHeadingRef?: RefObject<HTMLHeadingElement | null>;
}

function PolicyVersionEditor({
  policy,
  routeTable,
  initialPanel = null,
  onSelectPolicy,
  onSelectTable,
  onConsumePanel,
  onRegisterDirtyGuard,
  onOpenKeys,
  onOpenUsers,
  hasApprover,
  onNavigate,
  onScreenMessage,
  policiesHeadingRef,
}: PolicyVersionEditorProps) {
  const user = useCurrentUser();
  const announce = useLiveAnnounce();
  const { activeWorkspaceId, hasPermission } = useSession();
  const workspaceId = activeWorkspaceId ?? user.active_workspace_id ?? null;
  const canAuthor = hasPermission('policies:author');
  const canManageUsers = hasPermission('users:manage');
  const isArchived = Boolean(policy.archived_at);
  const canPreview =
    hasPermission('samples:view_masked') &&
    (hasPermission('policies:author') || hasPermission('policies:approve'));

  const [selectedVersionNumber, setSelectedVersionNumber] = useState<number | null>(null);
  const versionsQuery = usePolicyVersionSummaries(policy.id);
  const versions = useMemo(
    () => [...(versionsQuery.data ?? [])].sort((a, b) => b.version - a.version),
    [versionsQuery.data],
  );
  const isViewingHistory =
    selectedVersionNumber !== null && selectedVersionNumber !== policy.latest_version;
  const viewedVersionNumber = isViewingHistory ? selectedVersionNumber : policy.latest_version;

  const latestVersionQuery = usePolicyVersion(policy.id, policy.latest_version);
  const versionQuery = usePolicyVersion(policy.id, viewedVersionNumber);
  const latest = latestVersionQuery.data?.version;
  const viewedVersion = versionQuery.data?.version;
  const viewedApprovals = versionQuery.data?.approvals ?? [];
  const createVersion = useCreatePolicyVersion(policy.id);
  const submitVersion = useSubmitPolicyVersion(policy.id);
  const updatePolicy = useUpdatePolicy(policy.id);
  const clonePolicy = useClonePolicy();
  const archivePolicy = useArchivePolicy();
  const restorePolicy = useRestorePolicy();
  const isLinkedChild = Boolean(policy.parent_policy_id);
  const policyInheritanceQuery = usePolicyInheritance(policy.id, isLinkedChild);
  const syncWithParent = useSyncPolicyWithParent();
  const detachPolicy = useDetachPolicy();
  const [syncConflicts, setSyncConflicts] = useState<PolicyInheritanceConflict[]>([]);
  const syncWithParentButtonRef = useRef<HTMLButtonElement | null>(null);
  const [cloneLinkAsChild, setCloneLinkAsChild] = useState(false);
  const sinks = useSinks().data ?? [];

  const conflictDiffId = useId();
  const [activePanel, setActivePanel] = useState<'none' | 'edit' | 'clone' | 'archive' | 'detach'>(
    'none',
  );
  const [editName, setEditName] = useState(policy.name);
  const [editDescription, setEditDescription] = useState(policy.description);
  const [editEnvironment, setEditEnvironment] = useState<PolicyEnvironment>(policy.environment);
  const [editTargetMode, setEditTargetMode] = useState<TargetMode>(policy.target_mode);
  const [editSinkId, setEditSinkId] = useState(policy.sink_id);
  const [editNameError, setEditNameError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  const [cloneName, setCloneName] = useState(`${policy.name} (Copy)`);
  const [cloneDescription, setCloneDescription] = useState(policy.description);
  const [cloneEnvironment, setCloneEnvironment] = useState<PolicyEnvironment>(policy.environment);
  const [cloneSinkId, setCloneSinkId] = useState(policy.sink_id);
  const [cloneCopyRules, setCloneCopyRules] = useState(policy.latest_version > 0);
  const [cloneSavedSourceVersion, setCloneSavedSourceVersion] = useState<number | null>(null);
  const [cloneDraftMode, setCloneDraftMode] = useState<'carry' | 'save_first' | 'clone_saved'>(
    'carry',
  );
  const saveVersionLock = useSubmissionLock();
  const { run: runSaveVersion } = saveVersionLock;
  const submitApprovalLock = useSubmissionLock();
  const saveDetailsLock = useSubmissionLock();
  const { isLocked: isSaveDetailsLocked } = saveDetailsLock;
  const cloneLock = useSubmissionLock();
  const { isLocked: isCloneLocked } = cloneLock;
  const archiveLock = useSubmissionLock();
  const { isLocked: isArchiveLocked } = archiveLock;
  const restoreLock = useSubmissionLock();
  const [cloneNameError, setCloneNameError] = useState<string | null>(null);
  const [cloneError, setCloneError] = useState<string | null>(null);

  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [detachError, setDetachError] = useState<string | null>(null);
  const [archiveModePending, setArchiveModePending] = useState<'clean' | 'discard' | 'save' | null>(
    null,
  );
  const policyHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const restoreButtonRef = useRef<HTMLButtonElement | null>(null);

  const handleEditOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        if (isSaveDetailsLocked() || updatePolicy.isPending) return;
        setActivePanel('none');
        return;
      }
      setEditName(policy.name);
      setEditDescription(policy.description);
      setEditEnvironment(policy.environment);
      setEditTargetMode(policy.target_mode);
      setEditSinkId(policy.sink_id);
      setEditNameError(null);
      setEditError(null);
      setCloneSavedSourceVersion(null);
      setActivePanel('edit');
    },
    [
      isSaveDetailsLocked,
      updatePolicy.isPending,
      policy.name,
      policy.description,
      policy.environment,
      policy.target_mode,
      policy.sink_id,
    ],
  );

  const handleCloneOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        if (isCloneLocked() || clonePolicy.isPending) return;
        setCloneSavedSourceVersion(null);
        setActivePanel('none');
        return;
      }
      setCloneName(`${policy.name} (Copy)`);
      setCloneDescription(policy.description);
      setCloneEnvironment(policy.environment);
      setCloneSinkId(policy.sink_id);
      setCloneCopyRules(policy.latest_version > 0);
      setCloneSavedSourceVersion(null);
      setCloneDraftMode('carry');
      setCloneNameError(null);
      setCloneError(null);
      setActivePanel('clone');
    },
    [
      isCloneLocked,
      clonePolicy.isPending,
      policy.name,
      policy.description,
      policy.environment,
      policy.sink_id,
      policy.latest_version,
    ],
  );

  const handleArchiveOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        if (isArchiveLocked() || archivePolicy.isPending || archiveModePending !== null) return;
        setActivePanel('none');
        return;
      }
      setArchiveError(null);
      setCloneSavedSourceVersion(null);
      setActivePanel('archive');
    },
    [isArchiveLocked, archivePolicy.isPending, archiveModePending],
  );

  const handleDetachOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        if (detachPolicy.isPending) return;
        setActivePanel('none');
        return;
      }
      setDetachError(null);
      setCloneSavedSourceVersion(null);
      setActivePanel('detach');
    },
    [detachPolicy.isPending],
  );

  const focusPoliciesHeadingFallback = useCallback(() => {
    const heading = policiesHeadingRef?.current;
    if (!heading || !heading.isConnected) return false;
    heading.focus();
    return document.activeElement === heading;
  }, [policiesHeadingRef]);

  // Declare before archiveDisclosure so Show archived=on moves focus to Restore before the
  // closing disclosure effect checks whether focus was lost.
  const armArchiveFocusRestore = useDismissFocusRestore({
    isVisible: !isArchived,
    returnFocusRef: restoreButtonRef,
    fallbackRef: policyHeadingRef,
    onFallbackFocus: focusPoliciesHeadingFallback,
    restoreOnUnmount: true,
  });

  const armCloneFocusRestore = useDismissFocusRestore({
    isVisible: true,
    returnFocusRef: policyHeadingRef,
    fallbackRef: policiesHeadingRef,
    restoreOnUnmount: true,
  });

  const editDisclosure = useDisclosureFocus({
    open: activePanel === 'edit' && canAuthor && !isArchived,
    onOpenChange: handleEditOpenChange,
    fallbackFocusRef: policyHeadingRef,
  });

  const cloneDisclosure = useDisclosureFocus({
    open: activePanel === 'clone' && canAuthor,
    onOpenChange: handleCloneOpenChange,
    fallbackFocusRef: policyHeadingRef,
  });

  const archiveDisclosure = useDisclosureFocus({
    open: activePanel === 'archive' && canAuthor && !isArchived,
    onOpenChange: handleArchiveOpenChange,
    fallbackFocusRef: policyHeadingRef,
  });

  const detachDisclosure = useDisclosureFocus({
    open: activePanel === 'detach' && canAuthor && !isArchived && isLinkedChild,
    onOpenChange: handleDetachOpenChange,
    fallbackFocusRef: policyHeadingRef,
  });

  const armRestoreFocusRestore = useDismissFocusRestore({
    isVisible: isArchived,
    returnFocusRef: editDisclosure.triggerRef,
    fallbackRef: policyHeadingRef,
  });

  // Columns come from the newest snapshot of the policy's source connection.
  const connectionsQuery = useConnections();
  const sourceConnection = useMemo(
    () =>
      resolveIncrementalSourceConnection(
        connectionsQuery.data?.find((c) => c.id === policy.connection_id),
      ),
    [connectionsQuery.data, policy.connection_id],
  );
  const handleOpenSourceConnection =
    onNavigate && sourceConnection
      ? () =>
          void onNavigate({ screen: 'connections', params: { connectionId: sourceConnection.id } })
      : undefined;
  const snapshotsQuery = useSnapshots(policy.connection_id);
  const snapshot = latestSnapshot(snapshotsQuery.data);
  const catalogQuery = useCatalog(snapshot?.id ?? null);
  const catalogTables = useMemo(() => catalogQuery.data?.tables ?? [], [catalogQuery.data]);
  const unresolvedDriftQuery = useSchemaChanges({
    connection_id: policy.connection_id,
    status: 'unresolved',
  });
  const unresolvedDriftByTable = useMemo(() => {
    const map = new Map<string, SchemaChange[]>();
    for (const change of unresolvedDriftQuery.data ?? []) {
      const key = `${change.schema_name}.${change.table_name}`;
      const list = map.get(key) ?? [];
      list.push(change);
      map.set(key, list);
    }
    return map;
  }, [unresolvedDriftQuery.data]);
  const unresolvedDriftSummaryByTable = useMemo(() => {
    const map = new Map<string, TableDriftSummary>();
    for (const [key, changes] of unresolvedDriftByTable) {
      map.set(key, {
        count: changes.length,
        hasBreaking: changes.some((d) => d.severity === 'breaking'),
      });
    }
    return map;
  }, [unresolvedDriftByTable]);

  const [editState, setEditState] = useState<PolicyDraftState | null>(() =>
    policy.archived_at ? null : loadPolicyDraft(user.id, workspaceId, policy.id),
  );
  const [prevArchived, setPrevArchived] = useState(isArchived);
  if (prevArchived !== isArchived) {
    setPrevArchived(isArchived);
    if (isArchived) {
      setEditState(null);
    }
  }
  const lastPersistedDraftRef = useRef<PolicyDraftState | null>(editState);
  const pendingDraftSaveRef = useRef<{
    userId: string;
    workspaceId: string | null;
    state: PolicyDraftState;
  } | null>(null);
  const draftSaveTimerRef = useRef<number | null>(null);

  const cancelPendingDraftSave = useCallback(() => {
    if (draftSaveTimerRef.current !== null) {
      window.clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
    pendingDraftSaveRef.current = null;
  }, []);

  const flushPendingDraftSave = useCallback(() => {
    if (draftSaveTimerRef.current !== null) {
      window.clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
    const pending = pendingDraftSaveRef.current;
    if (pending) {
      pendingDraftSaveRef.current = null;
      lastPersistedDraftRef.current = pending.state;
      savePolicyDraft(pending.userId, pending.workspaceId, pending.state);
    }
  }, []);
  const [pendingUndo, setPendingUndo] = useState<PendingUndoState | null>(null);
  const armUndoFocusRestore = useDismissFocusRestore({
    isVisible: pendingUndo !== null,
  });
  const setMessage = useCallback(
    (next: { tone: 'ok' | 'error'; text: string; action?: LiveStatusAction } | null) => {
      onScreenMessage?.(next);
    },
    [onScreenMessage],
  );
  const [localSelectedTable, setLocalSelectedTable] = useState<string | null>(null);
  const [tableSearch, setTableSearch] = useState('');
  const [tableModeFilter, setTableModeFilter] = useState<TableModeFilter>('all');
  const [selectedTableKeys, setSelectedTableKeys] = useState<ReadonlySet<string>>(
    () => EMPTY_STRING_SET,
  );
  const [bulkTableMode, setBulkTableMode] = useState<TableMode>('truncate');
  const [autoIncludeExcludedTables, setAutoIncludeExcludedTables] = useState(false);
  const [editorViewMode, setEditorViewMode] = useState<'table' | 'all-columns'>('table');
  const [activeSimilarityFilter, setActiveSimilarityFilter] =
    useState<ActiveSimilarityFilter | null>(null);
  const [similarityPivotVersion, setSimilarityPivotVersion] = useState(0);
  const [showConflictDiff, setShowConflictDiff] = useState(false);
  const [showBaselineDiff, setShowBaselineDiff] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [preSubmitOpen, setPreSubmitOpen] = useState(false);
  const [preSubmitError, setPreSubmitError] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<{
    tableKey: string;
    column: string;
  } | null>(null);
  const [paramTarget, setParamTarget] = useState<{
    tableKey: string;
    column: string;
    forceGeo?: boolean;
  } | null>(null);
  const [overrideTarget, setOverrideTarget] = useState<{
    tableKey: string;
    rowRuleIndex: number;
    column: string;
  } | null>(null);

  const presetsQuery = useTransformPresets(true);
  const {
    isLoading: presetsLoading,
    error: presetsError,
    isFetching: presetsFetching,
    refetch: refetchPresets,
  } = presetsQuery;
  const presetsQueryStatus = useMemo<PickerQueryStatus>(
    () => ({
      isLoading: presetsLoading,
      error: presetsError,
      isFetching: presetsFetching,
      onRetry: () => void refetchPresets(),
    }),
    [presetsLoading, presetsError, presetsFetching, refetchPresets],
  );
  const transformPresets = useMemo(() => presetsQuery.data ?? [], [presetsQuery.data]);

  const dirty = !isArchived && editState !== null && editState.policyId === policy.id;
  const [prevDirty, setPrevDirty] = useState(dirty);
  if (prevDirty !== dirty) {
    setPrevDirty(dirty);
    if (dirty) {
      setCloneSavedSourceVersion(null);
    }
  }
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const undoButtonRef = useRef<HTMLButtonElement | null>(null);
  const recommendationsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const historyTriggerRef = useRef<HTMLButtonElement | null>(null);
  const virtualFksTriggerRef = useRef<HTMLButtonElement | null>(null);
  const armDiscardFocusRestore = useDismissFocusRestore({
    isVisible: dirty,
    returnFocusRef: undoButtonRef,
    fallbackRef: submitButtonRef,
  });
  const armSaveFocusRestore = useDismissFocusRestore({
    isVisible: dirty || latest?.state !== 'draft',
    returnFocusRef: submitButtonRef,
  });
  const draft: PolicyDefinition = useMemo(
    () => (dirty ? editState.draft : (latest?.definition ?? { tables: [] })),
    [dirty, editState, latest],
  );
  const displayedDefinition: PolicyDefinition = useMemo(
    () => (isViewingHistory ? (viewedVersion?.definition ?? { tables: [] }) : draft),
    [isViewingHistory, viewedVersion, draft],
  );
  const hasConflict =
    dirty &&
    latest !== undefined &&
    ((editState.baseVersionId !== null && latest.id !== editState.baseVersionId) ||
      latest.version > editState.baseVersionNumber);

  const conflictDiff = useMemo(
    () => (hasConflict && latest ? diffPolicyDefinitions(latest.definition, draft) : []),
    [hasConflict, latest, draft],
  );

  const latestApprovedVersion = useMemo(() => {
    let best: PolicyVersionSummary | null = null;
    for (const v of versions) {
      if (v.state === 'approved' && (!best || v.version > best.version)) {
        best = v;
      }
    }
    return best;
  }, [versions]);

  const baselineVersionQuery = usePolicyVersion(
    policy.id,
    showBaselineDiff && latestApprovedVersion ? latestApprovedVersion.version : null,
  );
  const baselineDefinition = baselineVersionQuery.data?.version.definition;

  const baselineDiff = useMemo(
    () =>
      showBaselineDiff && (!latestApprovedVersion || baselineDefinition !== undefined)
        ? diffPolicyDefinitions(baselineDefinition, displayedDefinition)
        : [],
    [showBaselineDiff, latestApprovedVersion, baselineDefinition, displayedDefinition],
  );

  const baselineDiffPanelId = `policy-baseline-diff-${policy.id}`;

  // Purge any stale or in-flight local draft in sessionStorage whenever a policy is archived
  // (including reopening an archived policy via "Show archived" or concurrent archival).
  useEffect(() => {
    if (!isArchived) return;
    cancelPendingDraftSave();
    lastPersistedDraftRef.current = null;
    clearPolicyDraft(user.id, workspaceId, policy.id);
  }, [isArchived, user.id, workspaceId, policy.id, cancelPendingDraftSave]);

  // Persist active unsaved draft in sessionStorage scoped to (user.id, workspaceId, policy.id),
  // debounced so rapid edits batch instead of serializing synchronously on every keystroke.
  useEffect(() => {
    if (!dirty || !editState || isArchived) {
      cancelPendingDraftSave();
      return;
    }
    if (lastPersistedDraftRef.current === editState) {
      cancelPendingDraftSave();
      return;
    }
    if (draftSaveTimerRef.current !== null) {
      window.clearTimeout(draftSaveTimerRef.current);
    }
    pendingDraftSaveRef.current = { userId: user.id, workspaceId, state: editState };
    draftSaveTimerRef.current = window.setTimeout(() => {
      draftSaveTimerRef.current = null;
      const pending = pendingDraftSaveRef.current;
      if (pending) {
        pendingDraftSaveRef.current = null;
        lastPersistedDraftRef.current = pending.state;
        savePolicyDraft(pending.userId, pending.workspaceId, pending.state);
      }
    }, POLICY_DRAFT_SAVE_DEBOUNCE_MS);
  }, [dirty, editState, isArchived, user.id, workspaceId, cancelPendingDraftSave]);

  // Flush any pending debounced draft write synchronously before tab unload, pagehide, or unmount.
  useEffect(() => {
    const handleFlush = () => {
      flushPendingDraftSave();
    };
    window.addEventListener('beforeunload', handleFlush);
    window.addEventListener('pagehide', handleFlush);
    return () => {
      window.removeEventListener('beforeunload', handleFlush);
      window.removeEventListener('pagehide', handleFlush);
      flushPendingDraftSave();
    };
  }, [flushPendingDraftSave]);

  // Automatically expire pending undo snapshot (15s for whole-policy replacements, 10s otherwise).
  useEffect(() => {
    if (!pendingUndo) return;
    const windowMs =
      pendingUndo.kind === 'restore' ||
      pendingUndo.kind === 'import' ||
      pendingUndo.kind === 'reload'
        ? WHOLE_POLICY_UNDO_WINDOW_MS
        : UNDO_WINDOW_MS;
    const timer = window.setTimeout(() => {
      armUndoFocusRestore();
      setPendingUndo(null);
    }, windowMs);
    return () => window.clearTimeout(timer);
  }, [pendingUndo, armUndoFocusRestore]);

  const inheritanceReadiness = getInheritanceEditReadiness({
    isLinkedChild,
    isLoading: policyInheritanceQuery.isLoading,
    isError: policyInheritanceQuery.isError,
    hasData: Boolean(policyInheritanceQuery.data),
  });
  const inheritanceEditBlocked = isInheritanceEditBlocked(inheritanceReadiness);
  const editable = canAuthor && !isViewingHistory && !isArchived && !inheritanceEditBlocked;

  const [atRiskOnly, setAtRiskOnly] = useState(false);
  const [recommendationsOpen, setRecommendationsOpen] = useState(false);
  const [recommendationsOpenKey, setRecommendationsOpenKey] = useState(0);
  const [panelDismissed, setPanelDismissed] = useState(false);

  const viewedDefinition = viewedVersion?.definition;
  const latestDefinition = latest?.definition;
  const snapshotId = snapshot?.id ?? null;

  const snapshotsReady = !policy.connection_id || !snapshotsQuery.isLoading;
  const activeVersionQuery = isViewingHistory ? versionQuery : latestVersionQuery;
  const versionReady =
    (!isViewingHistory && dirty) || viewedVersionNumber <= 0 || !activeVersionQuery.isLoading;
  const privacySummaryReady = snapshotsReady && versionReady;

  const livePrivacySummaryRequest = useMemo(() => {
    if (isViewingHistory) {
      const projected = viewedDefinition
        ? projectPolicyDefinitionForPrivacySummary(viewedDefinition)
        : undefined;
      return {
        version: viewedVersionNumber,
        ...(projected ? { definition: projected } : {}),
        snapshot_id: snapshotId,
      };
    }
    const resolvedDef = dirty ? draft : latestDefinition;
    const projected = resolvedDef
      ? projectPolicyDefinitionForPrivacySummary(resolvedDef)
      : undefined;
    return {
      ...(projected ? { definition: projected } : {}),
      snapshot_id: snapshotId,
    };
  }, [
    isViewingHistory,
    viewedVersionNumber,
    viewedDefinition,
    dirty,
    draft,
    latestDefinition,
    snapshotId,
  ]);
  const livePrivacySummaryHash = useMemo(
    () => hashPolicyPrivacySummaryRequest(livePrivacySummaryRequest),
    [livePrivacySummaryRequest],
  );
  const privacySummaryImmediateScope = `${policy.id}|${isViewingHistory ? 'history' : 'live'}|${viewedVersionNumber ?? ''}|${snapshot?.id ?? ''}`;
  const [lastSimilarityFilterScope, setLastSimilarityFilterScope] = useState(
    privacySummaryImmediateScope,
  );
  if (lastSimilarityFilterScope !== privacySummaryImmediateScope) {
    setLastSimilarityFilterScope(privacySummaryImmediateScope);
    if (activeSimilarityFilter !== null) {
      setActiveSimilarityFilter(null);
    }
  }

  const [debouncedPrivacySummary, setDebouncedPrivacySummary] = useState(() => ({
    scope: privacySummaryImmediateScope,
    request: livePrivacySummaryRequest,
    hash: livePrivacySummaryHash,
    ready: privacySummaryReady,
  }));
  const privacySummaryTimerRef = useRef<number | null>(null);
  const dispatchedPrivacyHashRef = useRef<string>(livePrivacySummaryHash);
  const dispatchedPrivacyScopeRef = useRef<string>(privacySummaryImmediateScope);
  const wasPrivacySummaryReadyRef = useRef<boolean>(privacySummaryReady);
  const pendingPrivacyHashRef = useRef<string | null>(null);

  useEffect(() => {
    const cancelTimer = () => {
      if (privacySummaryTimerRef.current !== null) {
        window.clearTimeout(privacySummaryTimerRef.current);
        privacySummaryTimerRef.current = null;
      }
      pendingPrivacyHashRef.current = null;
    };

    if (!privacySummaryReady) {
      cancelTimer();
      wasPrivacySummaryReadyRef.current = false;
      return;
    }

    const becameReady = !wasPrivacySummaryReadyRef.current;
    const scopeChanged = dispatchedPrivacyScopeRef.current !== privacySummaryImmediateScope;
    const shouldDispatchImmediately = becameReady || scopeChanged || isViewingHistory || !dirty;

    if (shouldDispatchImmediately) {
      cancelTimer();
      if (
        becameReady ||
        scopeChanged ||
        dispatchedPrivacyHashRef.current !== livePrivacySummaryHash
      ) {
        wasPrivacySummaryReadyRef.current = true;
        dispatchedPrivacyScopeRef.current = privacySummaryImmediateScope;
        dispatchedPrivacyHashRef.current = livePrivacySummaryHash;
        setDebouncedPrivacySummary({
          scope: privacySummaryImmediateScope,
          request: livePrivacySummaryRequest,
          hash: livePrivacySummaryHash,
          ready: true,
        });
      }
      return;
    }

    // Active draft edit within the same policy/version/snapshot scope:
    // ignore non-privacy edits whose projected hash matches the already-dispatched request,
    // and avoid resetting a pending timer when the hash is unchanged.
    if (dispatchedPrivacyHashRef.current === livePrivacySummaryHash) {
      cancelTimer();
      return;
    }
    if (pendingPrivacyHashRef.current === livePrivacySummaryHash) {
      return;
    }

    cancelTimer();
    pendingPrivacyHashRef.current = livePrivacySummaryHash;
    privacySummaryTimerRef.current = window.setTimeout(() => {
      privacySummaryTimerRef.current = null;
      pendingPrivacyHashRef.current = null;
      wasPrivacySummaryReadyRef.current = true;
      dispatchedPrivacyScopeRef.current = privacySummaryImmediateScope;
      dispatchedPrivacyHashRef.current = livePrivacySummaryHash;
      setDebouncedPrivacySummary({
        scope: privacySummaryImmediateScope,
        request: livePrivacySummaryRequest,
        hash: livePrivacySummaryHash,
        ready: true,
      });
    }, POLICY_DRAFT_SAVE_DEBOUNCE_MS);
  }, [
    dirty,
    isViewingHistory,
    livePrivacySummaryHash,
    livePrivacySummaryRequest,
    privacySummaryImmediateScope,
    privacySummaryReady,
  ]);

  useEffect(() => {
    return () => {
      if (privacySummaryTimerRef.current !== null) {
        window.clearTimeout(privacySummaryTimerRef.current);
        privacySummaryTimerRef.current = null;
      }
    };
  }, []);

  const isDebouncedPrivacySummaryInSync =
    debouncedPrivacySummary.ready && debouncedPrivacySummary.scope === privacySummaryImmediateScope;
  const effectivePrivacySummaryRequest =
    !isDebouncedPrivacySummaryInSync || isViewingHistory || !dirty
      ? livePrivacySummaryRequest
      : debouncedPrivacySummary.request;
  const effectivePrivacySummaryHash =
    !isDebouncedPrivacySummaryInSync || isViewingHistory || !dirty
      ? livePrivacySummaryHash
      : debouncedPrivacySummary.hash;
  const isPrivacySummaryDebouncePending =
    privacySummaryReady && effectivePrivacySummaryHash !== livePrivacySummaryHash;

  const privacySummaryQuery = usePolicyPrivacySummary(policy.id, effectivePrivacySummaryRequest, {
    enabled: privacySummaryReady,
  });
  const privacySummary = privacySummaryQuery.data;
  const isSyncingCoverage =
    !privacySummaryReady ||
    isPrivacySummaryDebouncePending ||
    privacySummaryQuery.isLoading ||
    privacySummaryQuery.isFetching ||
    privacySummaryQuery.isPlaceholderData;
  const isDraftPrivacySummary = !isViewingHistory && dirty;
  const privacySummaryVersionLabel = formatPrivacySummaryVersionLabel(
    viewedVersionNumber,
    isDraftPrivacySummary,
  );
  const resolvedPrivacySummary = useMemo<ResolvedPrivacySummary | null>(() => {
    if (isSyncingCoverage || !privacySummary) {
      return null;
    }
    return {
      summary: privacySummary,
      versionLabel: privacySummaryVersionLabel,
      isDraft: isDraftPrivacySummary,
      snapshotId: privacySummary.snapshot_id ?? snapshotId,
      requestHash: effectivePrivacySummaryHash,
    };
  }, [
    isSyncingCoverage,
    privacySummary,
    privacySummaryVersionLabel,
    isDraftPrivacySummary,
    snapshotId,
    effectivePrivacySummaryHash,
  ]);

  const tablePrivacyByRef = useMemo(() => {
    const map = new Map<string, { atRisk: number; atRiskColumns: ReadonlySet<string> }>();
    for (const tbl of privacySummary?.tables ?? []) {
      map.set(tbl.table_ref, {
        atRisk: tbl.at_risk_columns,
        atRiskColumns: new Set(tbl.at_risk_column_names),
      });
    }
    return map;
  }, [privacySummary]);

  const similarityByColumnKey = useMemo(
    () => buildSimilarityLookupMap(privacySummary?.similar_column_groups),
    [privacySummary?.similar_column_groups],
  );

  const [showInheritedFks, setShowInheritedFks] = useState(true);
  const [virtualFksModalOpen, setVirtualFksModalOpen] = useState(false);

  const fkInheritanceByColumn = useMemo(() => {
    if (privacySummary && !isSyncingCoverage) {
      const fromServer = buildFkInheritanceMap(privacySummary);
      if (fromServer.size > 0) return fromServer;
    }
    return resolvePolicyFkInheritance(displayedDefinition, catalogTables);
  }, [privacySummary, isSyncingCoverage, displayedDefinition, catalogTables]);

  const keyRoleByColumn = useMemo(
    () => buildCatalogKeyRoleMap(catalogTables, displayedDefinition),
    [catalogTables, displayedDefinition],
  );

  const effectiveVirtualFks = useMemo(
    () => getEffectiveVirtualForeignKeys(displayedDefinition),
    [displayedDefinition],
  );

  const policyFkStats = useMemo(
    () => summarizeFkInheritance(fkInheritanceByColumn, effectiveVirtualFks.length),
    [fkInheritanceByColumn, effectiveVirtualFks.length],
  );

  const handleFilterSimilarColumns = useCallback((info: RowSimilarityInfo) => {
    setActiveSimilarityFilter({
      groupId: info.groupId,
      anchorTableKey: info.anchorTableKey,
      anchorColumnName: info.anchorColumnName,
      matchCount: info.similarColumns.length,
      matchReason: info.matchReason,
      memberRowKeys: info.memberRowKeys,
    });
    setSimilarityPivotVersion((v) => v + 1);
    setAtRiskOnly(false);
    setEditorViewMode('all-columns');
  }, []);

  const handleClearSimilarityFilter = useCallback(() => {
    setActiveSimilarityFilter(null);
  }, []);

  const effectiveRecommendationsOpen =
    recommendationsOpen ||
    (initialPanel === 'recommendations' &&
      !panelDismissed &&
      !isSyncingCoverage &&
      Boolean(resolvedPrivacySummary && resolvedPrivacySummary.summary.total_recommendations > 0));

  const armRecommendationsFocusRestore = useDismissFocusRestore({
    isVisible: Boolean(resolvedPrivacySummary && effectiveRecommendationsOpen),
    returnFocusRef: recommendationsTriggerRef,
  });

  const openRecommendationsDrawer = () => {
    if (isSyncingCoverage || !resolvedPrivacySummary) return;
    setRecommendationsOpenKey((k) => k + 1);
    setRecommendationsOpen(true);
  };

  const closeRecommendationsDrawer = () => {
    armRecommendationsFocusRestore();
    setRecommendationsOpen(false);
    setPanelDismissed(true);
    onConsumePanel?.();
  };

  const tableRuleByKey = useMemo(() => {
    const map = new Map<string, PolicyTableRule>();
    for (const t of displayedDefinition.tables) {
      const k = tableKey(t);
      if (!map.has(k)) {
        map.set(k, t);
      }
    }
    return map;
  }, [displayedDefinition.tables]);

  const catalogTableByKey = useMemo(() => {
    const map = new Map<string, CatalogTable>();
    for (const t of catalogTables) {
      const k = tableKey(t);
      if (!map.has(k)) {
        map.set(k, t);
      }
    }
    return map;
  }, [catalogTables]);

  const jsonSchemaByColumnKey = useMemo(() => {
    const map = new Map<string, JsonColumnSchema>();
    for (const schema of catalogQuery.data?.json_schemas ?? []) {
      map.set(`${schema.table_ref}:${schema.column_name}`, schema);
    }
    return map;
  }, [catalogQuery.data]);

  const subsettingTablesKey = useMemo(
    () => encodeSubsettingTablesKey(displayedDefinition.tables),
    [displayedDefinition.tables],
  );
  const subsettingTables = useMemo(
    () => decodeSubsettingTablesKey(subsettingTablesKey),
    [subsettingTablesKey],
  );
  const includedTableModeByKey = useMemo(() => {
    const map = new Map<string, TableMode>();
    for (const t of subsettingTables) {
      const k = tableKey(t);
      if (!map.has(k)) {
        map.set(k, t.mode ?? 'de_identify');
      }
    }
    return map;
  }, [subsettingTables]);

  const orphanedPolicyVirtualFks = useMemo(
    () =>
      findOrphanedVirtualForeignKeys(
        displayedDefinition.virtual_foreign_keys ?? [],
        includedTableModeByKey,
      ),
    [displayedDefinition.virtual_foreign_keys, includedTableModeByKey],
  );

  const orphanedLegacyVirtualFks = useMemo(
    () =>
      findOrphanedVirtualForeignKeys(
        displayedDefinition.subsetting?.virtual_foreign_keys ?? [],
        includedTableModeByKey,
      ),
    [displayedDefinition.subsetting?.virtual_foreign_keys, includedTableModeByKey],
  );

  const orphanedVirtualFkMissingTables = useMemo(() => {
    const set = new Set<string>();
    for (const item of orphanedPolicyVirtualFks) {
      for (const tbl of item.missingTables) set.add(tbl);
    }
    for (const item of orphanedLegacyVirtualFks) {
      for (const tbl of item.missingTables) set.add(tbl);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [orphanedPolicyVirtualFks, orphanedLegacyVirtualFks]);

  const noRulesTablesKey = useMemo(
    () => encodeNoRulesTablesKey(displayedDefinition.tables),
    [displayedDefinition.tables],
  );
  const tablesWithNoRules = useMemo(
    () => (noRulesTablesKey ? new Set(noRulesTablesKey.split('\0')) : EMPTY_STRING_SET),
    [noRulesTablesKey],
  );

  const allTableKeys = useMemo(() => {
    const keys = new Set(catalogTableByKey.keys());
    for (const k of includedTableModeByKey.keys()) keys.add(k);
    return [...keys];
  }, [catalogTableByKey, includedTableModeByKey]);
  const visibleTableKeys = useMemo(
    () =>
      atRiskOnly
        ? allTableKeys.filter((key) => (tablePrivacyByRef.get(key)?.atRisk ?? 0) > 0)
        : allTableKeys,
    [allTableKeys, atRiskOnly, tablePrivacyByRef],
  );
  const filteredTableKeys = useMemo(() => {
    const term = tableSearch.trim().toLowerCase();
    return visibleTableKeys.filter((key) => {
      if (term && !key.toLowerCase().includes(term)) return false;
      if (tableModeFilter === 'all') return true;
      const mode = includedTableModeByKey.get(key);
      if (tableModeFilter === 'excluded') return mode === undefined;
      if (tableModeFilter === 'no_rules') return mode !== undefined && tablesWithNoRules.has(key);
      return mode === tableModeFilter;
    });
  }, [visibleTableKeys, tableSearch, tableModeFilter, includedTableModeByKey, tablesWithNoRules]);

  const effectiveSelectedTableKeys = useMemo(() => {
    if (selectedTableKeys.size === 0) return EMPTY_STRING_SET;
    const filteredSet = new Set(filteredTableKeys);
    const next = new Set<string>();
    for (const key of selectedTableKeys) {
      if (filteredSet.has(key)) next.add(key);
    }
    return next.size === 0 ? EMPTY_STRING_SET : next;
  }, [selectedTableKeys, filteredTableKeys]);

  const { selectedIncludedCount, selectedExcludedCount } = useMemo(() => {
    let includedCount = 0;
    let excludedCount = 0;
    for (const key of effectiveSelectedTableKeys) {
      if (includedTableModeByKey.has(key)) {
        includedCount += 1;
      } else {
        excludedCount += 1;
      }
    }
    return { selectedIncludedCount: includedCount, selectedExcludedCount: excludedCount };
  }, [effectiveSelectedTableKeys, includedTableModeByKey]);
  const firstIncluded = displayedDefinition.tables[0];
  const selectedTable = onSelectTable ? routeTable : localSelectedTable;
  const baseActiveKey =
    selectedTable ?? (firstIncluded ? tableKey(firstIncluded) : (allTableKeys[0] ?? null));
  const activeKey =
    atRiskOnly && baseActiveKey && !visibleTableKeys.includes(baseActiveKey)
      ? (visibleTableKeys[0] ?? baseActiveKey)
      : baseActiveKey;
  const activeAtRiskColumns = useMemo(
    () =>
      activeKey
        ? (tablePrivacyByRef.get(activeKey)?.atRiskColumns ?? new Set<string>())
        : new Set<string>(),
    [activeKey, tablePrivacyByRef],
  );

  const handleSelectTable = useCallback(
    (key: string) => {
      setActiveSimilarityFilter(null);
      setEditorViewMode('table');
      if (onSelectTable) {
        onSelectTable(policy.id, key);
      } else {
        setLocalSelectedTable(key);
      }
    },
    [onSelectTable, policy.id],
  );

  const updateDraftState = useCallback(
    (nextDraft: PolicyDefinition | ((current: PolicyDefinition) => PolicyDefinition)) => {
      setEditState((prev) => {
        const hasActiveDraft = prev !== null && prev.policyId === policy.id;
        let baseDefinition: PolicyDefinition;
        if (hasActiveDraft) {
          baseDefinition = prev.draft;
        } else if (latest?.definition) {
          baseDefinition = structuredClone(latest.definition);
          if (latest.definition.subsetting !== undefined) {
            baseDefinition.subsetting = latest.definition.subsetting;
          }
          if (latest.definition.virtual_foreign_keys !== undefined) {
            baseDefinition.virtual_foreign_keys = latest.definition.virtual_foreign_keys;
          }
        } else {
          baseDefinition = { tables: [] };
        }
        const nextDefinition =
          typeof nextDraft === 'function' ? nextDraft(baseDefinition) : nextDraft;
        return {
          policyId: policy.id,
          policyName: policy.name,
          baseVersionId: hasActiveDraft ? prev.baseVersionId : (latest?.id ?? null),
          baseVersionNumber: hasActiveDraft
            ? prev.baseVersionNumber
            : (latest?.version ?? policy.latest_version),
          draft: nextDefinition,
          updatedAt: new Date().toISOString(),
        };
      });
    },
    [policy.id, policy.name, policy.latest_version, latest],
  );

  const update = useCallback(
    (mutator: (tables: PolicyTableRule[]) => PolicyTableRule[]) => {
      setPendingUndo(null);
      updateDraftState((current) => ({ ...current, tables: mutator(current.tables) }));
      setMessage(null);
    },
    [updateDraftState, setMessage],
  );

  const updateSubsetting = useCallback(
    (nextSubsetting: PolicySubsettingConfig | null) => {
      setPendingUndo(null);
      updateDraftState((current) => ({ ...current, subsetting: nextSubsetting }));
      setMessage(null);
    },
    [updateDraftState, setMessage],
  );

  const updatePolicyVirtualForeignKeys = useCallback(
    (nextVirtualFks: PolicyVirtualForeignKey[]) => {
      setPendingUndo(null);
      updateDraftState((current) => ({
        ...current,
        virtual_foreign_keys: nextVirtualFks.length > 0 ? nextVirtualFks : undefined,
      }));
      setMessage(null);
    },
    [updateDraftState, setMessage],
  );

  const updateSubsettingAndPolicyVirtualForeignKeys = useCallback(
    (nextSubsetting: PolicySubsettingConfig, nextPolicyVirtualFks: PolicyVirtualForeignKey[]) => {
      setPendingUndo(null);
      updateDraftState((current) => ({
        ...current,
        subsetting: nextSubsetting,
        virtual_foreign_keys: nextPolicyVirtualFks.length > 0 ? nextPolicyVirtualFks : undefined,
      }));
      setMessage(null);
    },
    [updateDraftState, setMessage],
  );

  const handleRemoveOrphanedVirtualFks = useCallback(() => {
    if (!editable || orphanedPolicyVirtualFks.length === 0) return;
    const orphanedIndices = new Set(orphanedPolicyVirtualFks.map((item) => item.index));
    const current = displayedDefinition.virtual_foreign_keys ?? [];
    const next = current.filter((_, idx) => !orphanedIndices.has(idx));
    const removedCount = current.length - next.length;
    updatePolicyVirtualForeignKeys(next);
    if (removedCount > 0) {
      announce(
        `Removed ${removedCount} orphaned virtual foreign ${removedCount === 1 ? 'key' : 'keys'}.`,
      );
    }
  }, [
    editable,
    orphanedPolicyVirtualFks,
    displayedDefinition.virtual_foreign_keys,
    updatePolicyVirtualForeignKeys,
    announce,
  ]);

  const handleOverrideFkInheritance = useCallback(
    (targetTableKey: string, columnName: string, inheritance: ColumnFkInheritanceDto) => {
      setPendingUndo(null);
      updateDraftState((current) => ({
        ...current,
        tables: current.tables.map((t) => {
          if (tableKey(t) !== targetTableKey) return t;
          return {
            ...t,
            columns: t.columns.map((c) => {
              if (c.column !== columnName) return c;
              const isStillKeep = c.action === 'keep';
              return {
                ...c,
                fk_override: true,
                action: isStillKeep ? inheritance.inherited_action : c.action,
                key_name: isStillKeep ? (inheritance.inherited_key_name ?? null) : c.key_name,
                transform_params: isStillKeep
                  ? (inheritance.inherited_transform_params ?? null)
                  : c.transform_params,
              };
            }),
          };
        }),
      }));
      setMessage({
        tone: 'ok',
        text: `Overrode inherited FK rule for ${targetTableKey}.${columnName}.`,
      });
    },
    [updateDraftState, setMessage],
  );

  const handleRevertFkInheritance = useCallback(
    (targetTableKey: string, columnName: string) => {
      setPendingUndo(null);
      updateDraftState((current) => ({
        ...current,
        tables: current.tables.map((t) => {
          if (tableKey(t) !== targetTableKey) return t;
          return {
            ...t,
            columns: t.columns.map((c) => {
              if (c.column !== columnName) return c;
              return {
                ...c,
                fk_override: false,
                action: 'keep',
                key_name: null,
                transform_params: null,
                preset_id: null,
              };
            }),
          };
        }),
      }));
      setMessage({
        tone: 'ok',
        text: `Reverted ${targetTableKey}.${columnName} to inherited FK rule.`,
      });
    },
    [updateDraftState, setMessage],
  );

  const effectivePolicyOriginsByColumn = useMemo(() => {
    const map = new Map<string, PolicyColumnOrigin>();
    if (!isLinkedChild) return map;

    const liveColByKey = new Map<string, PolicyColumnRule>();
    for (const t of displayedDefinition.tables) {
      const tKey = tableKey(t);
      for (const c of t.columns) {
        liveColByKey.set(fkColumnKey(tKey, c.column), c);
      }
    }

    const columnMatchesParent = (
      col: PolicyColumnRule | undefined,
      parent: PolicyColumnRule | null | undefined,
    ): boolean => {
      if (!col && !parent) return true;
      if (!col || !parent) return false;
      return (
        col.action === parent.action &&
        (col.key_name ?? null) === (parent.key_name ?? null) &&
        (col.preset_id ?? null) === (parent.preset_id ?? null) &&
        (col.output_name ?? null) === (parent.output_name ?? null) &&
        (col.comment ?? null) === (parent.comment ?? null) &&
        (col.classification ?? null) === (parent.classification ?? null) &&
        JSON.stringify(col.transform_params ?? null) ===
          JSON.stringify(parent.transform_params ?? null)
      );
    };

    for (const item of policyInheritanceQuery.data?.column_origins ?? []) {
      const tKey = tableKey({ schema_name: item.schema_name, table_name: item.table_name });
      const key = fkColumnKey(tKey, item.column);
      if (!dirty || item.origin === 'locked_by_parent') {
        map.set(key, item);
        continue;
      }
      const liveCol = liveColByKey.get(key);
      if (item.parent_rule) {
        if (!columnMatchesParent(liveCol, item.parent_rule)) {
          map.set(key, { ...item, origin: 'overridden' });
        } else if (item.origin === 'overridden') {
          map.set(key, {
            ...item,
            origin: item.introduced_in_parent_version ? 'inherited_new' : 'inherited',
          });
        } else {
          map.set(key, item);
        }
      } else {
        map.set(key, { ...item, origin: 'child_only' });
      }
    }

    if (dirty) {
      for (const t of displayedDefinition.tables) {
        const tKey = tableKey(t);
        for (const c of t.columns) {
          const key = fkColumnKey(tKey, c.column);
          if (!map.has(key)) {
            map.set(key, {
              schema_name: t.schema_name,
              table_name: t.table_name,
              column: c.column,
              origin: 'child_only',
              parent_rule: null,
              introduced_in_parent_version: null,
            });
          }
        }
      }
    }

    return map;
  }, [
    isLinkedChild,
    dirty,
    policyInheritanceQuery.data?.column_origins,
    displayedDefinition.tables,
  ]);

  const liveOverrideCount = useMemo(() => {
    let count = 0;
    for (const origin of effectivePolicyOriginsByColumn.values()) {
      if (origin.origin === 'overridden' || origin.origin === 'child_only') {
        count += 1;
      }
    }
    return count;
  }, [effectivePolicyOriginsByColumn]);

  const handleRevertPolicyInheritance = useCallback(
    (targetTableKey: string, columnName: string) => {
      const origin = effectivePolicyOriginsByColumn.get(fkColumnKey(targetTableKey, columnName));
      if (!origin?.parent_rule) return;
      const parentRule = structuredClone(origin.parent_rule);
      setPendingUndo(null);
      updateDraftState((current) => ({
        ...current,
        tables: current.tables.map((t) => {
          if (tableKey(t) !== targetTableKey) return t;
          const exists = t.columns.some((c) => c.column === columnName);
          return {
            ...t,
            columns: exists
              ? t.columns.map((c) => (c.column === columnName ? { ...parentRule } : c))
              : [...t.columns, { ...parentRule }],
          };
        }),
      }));
      setMessage({
        tone: 'ok',
        text: `Reverted ${targetTableKey}.${columnName} to inherited parent rule.`,
      });
    },
    [effectivePolicyOriginsByColumn, updateDraftState, setMessage],
  );

  const handleSyncWithParent = useCallback(async () => {
    if (syncWithParent.isPending || !isLinkedChild) return;
    setMessage(null);
    setSyncConflicts([]);
    try {
      const result = await syncWithParent.mutateAsync({ policyId: policy.id });
      setSelectedVersionNumber(null);
      setSyncConflicts(result.conflicts);
      setMessage({
        tone: 'ok',
        text: `Synced with parent v${result.to_parent_version} as draft v${result.version.version} (${result.added_parent_rules} added, ${result.updated_parent_rules} updated, ${result.kept_overrides} local ${result.kept_overrides === 1 ? 'override' : 'overrides'} kept).`,
      });
    } catch (err) {
      setMessage({ tone: 'error', text: errorMessage(err) });
    }
  }, [syncWithParent, isLinkedChild, policy.id, setMessage]);

  const handleDetachPolicy = useCallback(async () => {
    if (detachPolicy.isPending || !isLinkedChild || dirty) return;
    setDetachError(null);
    setMessage(null);
    setSyncConflicts([]);
    try {
      const detached = await detachPolicy.mutateAsync(policy.id);
      setActivePanel('none');
      setMessage({
        tone: 'ok',
        text: `Detached "${detached.name}" from its parent policy. All current rules are now standalone.`,
      });
    } catch (err) {
      const errText = errorMessage(err);
      setDetachError(errText);
      setMessage({ tone: 'error', text: errText });
    }
  }, [detachPolicy, isLinkedChild, dirty, policy.id, setMessage]);

  const updateBulkColumns = (
    mutator: (tables: PolicyTableRule[]) => PolicyTableRule[],
    undoMessage: string | null,
  ) => {
    const snapshot = undoMessage ? (dirty && editState ? structuredClone(editState) : null) : null;
    updateDraftState((current) => ({ ...current, tables: mutator(current.tables) }));
    setMessage(null);
    if (undoMessage) {
      setPendingUndo({
        kind: 'bulk-columns',
        message: undoMessage,
        snapshot,
      });
    } else {
      setPendingUndo(null);
    }
  };

  const updateBulkTables = useCallback(
    (mutator: (tables: PolicyTableRule[]) => PolicyTableRule[], undoMessage: string | null) => {
      const snapshot = undoMessage
        ? dirty && editState
          ? structuredClone(editState)
          : null
        : null;
      updateDraftState((current) => ({ ...current, tables: mutator(current.tables) }));
      setMessage(null);
      if (undoMessage) {
        setPendingUndo({
          kind: 'bulk-tables',
          message: undoMessage,
          snapshot,
        });
      } else {
        setPendingUndo(null);
      }
    },
    [dirty, editState, updateDraftState, setMessage],
  );

  const handleBulkIncludeTables = useCallback(() => {
    if (!editable || effectiveSelectedTableKeys.size === 0) return;
    const toAdd = [...effectiveSelectedTableKeys].filter((k) => !includedTableModeByKey.has(k));
    if (toAdd.length === 0) return;
    const undoText = `Included ${formatNumber(toAdd.length)} ${toAdd.length === 1 ? 'table' : 'tables'} in the policy allow-list.`;
    updateBulkTables((tables) => {
      const existing = new Set(tables.map(tableKey));
      const additions: PolicyTableRule[] = [];
      for (const key of toAdd) {
        if (existing.has(key)) continue;
        const { schemaName, tableName } = parseTableKey(key);
        additions.push({ schema_name: schemaName, table_name: tableName, columns: [], rows: [] });
      }
      return additions.length > 0 ? [...tables, ...additions] : tables;
    }, undoText);
    announce(undoText);
  }, [editable, effectiveSelectedTableKeys, includedTableModeByKey, updateBulkTables, announce]);

  const handleBulkExcludeTables = useCallback(() => {
    if (!editable || effectiveSelectedTableKeys.size === 0) return;
    const includedSelected = [...effectiveSelectedTableKeys].filter((k) =>
      includedTableModeByKey.has(k),
    );
    const eligibleKeys: string[] = [];
    let skippedLockedCount = 0;
    for (const key of includedSelected) {
      if (isLinkedChild && isTableLockedByParent(effectivePolicyOriginsByColumn, key)) {
        skippedLockedCount += 1;
      } else {
        eligibleKeys.push(key);
      }
    }
    const toRemove = new Set(eligibleKeys);
    if (toRemove.size === 0) {
      if (skippedLockedCount > 0) {
        const msg = `Cannot exclude ${formatNumber(skippedLockedCount)} ${skippedLockedCount === 1 ? 'table' : 'tables'} containing parent-locked columns.`;
        setMessage({ tone: 'error', text: msg });
        announce(msg);
      }
      return;
    }
    const lockedSuffix =
      skippedLockedCount > 0
        ? ` (skipped ${formatNumber(skippedLockedCount)} ${skippedLockedCount === 1 ? 'table' : 'tables'} with parent-locked columns)`
        : '';
    const undoText = `Excluded ${formatNumber(toRemove.size)} ${toRemove.size === 1 ? 'table' : 'tables'} from the policy allow-list${lockedSuffix}.`;
    updateBulkTables((tables) => tables.filter((t) => !toRemove.has(tableKey(t))), undoText);
    announce(undoText);
  }, [
    editable,
    effectiveSelectedTableKeys,
    includedTableModeByKey,
    isLinkedChild,
    effectivePolicyOriginsByColumn,
    updateBulkTables,
    setMessage,
    announce,
  ]);

  const handleBulkApplyTableMode = useCallback(() => {
    if (!editable || effectiveSelectedTableKeys.size === 0) return;
    const includedTargets = new Set<string>();
    const excludedTargets: string[] = [];
    let skippedLockedCount = 0;
    for (const key of effectiveSelectedTableKeys) {
      if (includedTableModeByKey.has(key)) {
        if (isLinkedChild && isTableLockedByParent(effectivePolicyOriginsByColumn, key)) {
          skippedLockedCount += 1;
        } else {
          includedTargets.add(key);
        }
      } else if (autoIncludeExcludedTables) {
        excludedTargets.push(key);
      }
    }
    const totalAffected = includedTargets.size + excludedTargets.length;
    if (totalAffected === 0) {
      if (skippedLockedCount > 0) {
        const msg = `Cannot change table mode on ${formatNumber(skippedLockedCount)} ${skippedLockedCount === 1 ? 'table' : 'tables'} containing parent-locked columns.`;
        setMessage({ tone: 'error', text: msg });
        announce(msg);
      }
      return;
    }
    const modeLabel = formatTableModeLabel(bulkTableMode);
    let clearedFilterCount = 0;
    let clearedIncrementalCount = 0;
    for (const tableRule of draft.tables) {
      if (!includedTargets.has(tableKey(tableRule))) continue;
      const transition = applyTableModeTransition(
        tableRule,
        bulkTableMode,
        catalogTableByKey.get(tableKey(tableRule)),
      );
      if (transition.clearedWhereFilter) clearedFilterCount += 1;
      if (transition.clearedIncremental) clearedIncrementalCount += 1;
    }
    const lockedSuffix =
      skippedLockedCount > 0
        ? ` (skipped ${formatNumber(skippedLockedCount)} ${skippedLockedCount === 1 ? 'table' : 'tables'} with parent-locked columns)`
        : '';
    const clearedParts: string[] = [];
    if (clearedFilterCount > 0) {
      clearedParts.push(
        `${formatNumber(clearedFilterCount)} table ${clearedFilterCount === 1 ? 'filter' : 'filters'}`,
      );
    }
    if (clearedIncrementalCount > 0) {
      clearedParts.push(
        `${formatNumber(clearedIncrementalCount)} incremental ${clearedIncrementalCount === 1 ? 'setting' : 'settings'}`,
      );
    }
    const clearedSuffix = clearedParts.length > 0 ? ` Cleared ${clearedParts.join(' and ')}.` : '';
    const baseUndoText =
      excludedTargets.length > 0
        ? `Set ${formatNumber(totalAffected)} ${totalAffected === 1 ? 'table' : 'tables'} to ${modeLabel} (including ${formatNumber(excludedTargets.length)} previously excluded)${lockedSuffix}.`
        : `Set ${formatNumber(totalAffected)} ${totalAffected === 1 ? 'table' : 'tables'} to ${modeLabel}${lockedSuffix}.`;
    const undoText = `${baseUndoText}${clearedSuffix}`;
    updateBulkTables((tables) => {
      const next = tables.map((t) =>
        includedTargets.has(tableKey(t))
          ? applyTableModeTransition(t, bulkTableMode, catalogTableByKey.get(tableKey(t))).rule
          : t,
      );
      if (excludedTargets.length > 0) {
        const existing = new Set(next.map(tableKey));
        for (const key of excludedTargets) {
          if (existing.has(key)) continue;
          const { schemaName, tableName } = parseTableKey(key);
          const baseRule: PolicyTableRule = {
            schema_name: schemaName,
            table_name: tableName,
            mode: 'de_identify',
            columns: [],
            rows: [],
          };
          next.push(
            applyTableModeTransition(baseRule, bulkTableMode, catalogTableByKey.get(key)).rule,
          );
        }
      }
      return next;
    }, undoText);
    announce(undoText);
  }, [
    editable,
    effectiveSelectedTableKeys,
    includedTableModeByKey,
    isLinkedChild,
    effectivePolicyOriginsByColumn,
    autoIncludeExcludedTables,
    bulkTableMode,
    catalogTableByKey,
    draft.tables,
    updateBulkTables,
    setMessage,
    announce,
  ]);

  const deleteRowRule = (
    tableKeyToUpdate: string,
    nextRule: PolicyTableRule,
    ruleLabel: string,
    deletedRowIndex: number,
  ) => {
    const snapshot = dirty && editState ? structuredClone(editState) : null;
    updateDraftState((current) => ({
      ...current,
      tables: current.tables.map((t) => (tableKey(t) === tableKeyToUpdate ? nextRule : t)),
    }));
    setOverrideTarget((prev) => {
      if (!prev || prev.tableKey !== tableKeyToUpdate) return prev;
      if (prev.rowRuleIndex === deletedRowIndex) return null;
      if (deletedRowIndex < prev.rowRuleIndex) {
        return { ...prev, rowRuleIndex: prev.rowRuleIndex - 1 };
      }
      return prev;
    });
    setMessage(null);
    setPendingUndo({
      kind: 'row-rule',
      message: `Removed row rule "${ruleLabel}".`,
      snapshot,
    });
  };

  const toggleTable = useCallback(
    (key: string, include: boolean) => {
      if (!editable) return;
      if (!include && isLinkedChild) {
        const excludeLockReason = getTableExcludeLockReason(effectivePolicyOriginsByColumn, key);
        if (excludeLockReason) {
          setMessage({ tone: 'error', text: excludeLockReason });
          announce(excludeLockReason);
          return;
        }
      }
      const [schema_name = '', ...rest] = key.split('.');
      const table_name = rest.join('.');
      update((tables) =>
        include
          ? [...tables, { schema_name, table_name, columns: [], rows: [] }]
          : tables.filter((t) => tableKey(t) !== key),
      );
      if (!include) {
        const affectedEdges = getEffectiveVirtualForeignKeys(displayedDefinition).filter(
          (vfk) =>
            `${vfk.child_schema}.${vfk.child_table}` === key ||
            `${vfk.parent_schema}.${vfk.parent_table}` === key,
        );
        if (affectedEdges.length > 0) {
          announce(
            `Warning: Removing ${key} leaves ${affectedEdges.length} orphaned virtual foreign ${affectedEdges.length === 1 ? 'key' : 'keys'} that will block saving this policy.`,
          );
        }
      }
      if (editorViewMode === 'table') {
        handleSelectTable(key);
      }
    },
    [
      editable,
      isLinkedChild,
      effectivePolicyOriginsByColumn,
      setMessage,
      editorViewMode,
      handleSelectTable,
      update,
      displayedDefinition,
      announce,
    ],
  );

  const handleApplyRecommendedRules = (rules: readonly AppliedRecommendedRule[]) => {
    if (!editable || rules.length === 0) return;
    const byTable = new Map<string, AppliedRecommendedRule[]>();
    let appliedCount = 0;
    let skippedPreservedCount = 0;
    let skippedLockedCount = 0;
    const skippedPreservedTables = new Set<string>();

    for (const rule of rules) {
      const key = `${rule.schema_name}.${rule.table_name}`;
      const tableMode = includedTableModeByKey.get(key);
      if (tableMode === 'preserve_destination') {
        skippedPreservedCount += 1;
        skippedPreservedTables.add(key);
        continue;
      }
      if (tableMode === undefined) continue;
      if (
        isLinkedChild &&
        isColumnLockedByParent(effectivePolicyOriginsByColumn, key, rule.column_name)
      ) {
        skippedLockedCount += 1;
        continue;
      }
      appliedCount += 1;
      const list = byTable.get(key) ?? [];
      list.push(rule);
      byTable.set(key, list);
    }

    if (appliedCount > 0) {
      update((tables) =>
        tables.map((tbl) => {
          if (tbl.mode === 'preserve_destination') return tbl;
          const key = tableKey(tbl);
          const tableUpdates = byTable.get(key);
          if (!tableUpdates) return tbl;
          const updateByCol = new Map(tableUpdates.map((u) => [u.column_name, u]));
          const seen = new Set<string>();
          const nextColumns: PolicyColumnRule[] = tbl.columns.map((col) => {
            const applied = updateByCol.get(col.column);
            if (!applied) return col;
            seen.add(col.column);
            const actionPatch = applyRuleActionChange(
              {
                key_name: col.key_name,
                transform_params:
                  applied.transform_params !== undefined
                    ? applied.transform_params
                    : col.transform_params,
                classification: applied.label,
              },
              applied.action,
              {
                keyName: applied.key_name,
                environment: policy.environment,
                classification: applied.label,
              },
            );
            return {
              ...col,
              classification: applied.label,
              ...actionPatch,
              ...(applied.preset_id !== undefined ? { preset_id: applied.preset_id } : {}),
            };
          });
          for (const applied of tableUpdates) {
            if (seen.has(applied.column_name)) continue;
            const actionPatch = applyRuleActionChange(
              {
                key_name: null,
                transform_params: applied.transform_params ?? null,
                classification: applied.label,
              },
              applied.action,
              {
                keyName: applied.key_name,
                environment: policy.environment,
                classification: applied.label,
              },
            );
            nextColumns.push({
              column: applied.column_name,
              classification: applied.label,
              entity_type: tbl.entity_type ?? null,
              ...actionPatch,
              ...(applied.preset_id !== undefined ? { preset_id: applied.preset_id } : {}),
            });
          }
          return { ...tbl, columns: nextColumns };
        }),
      );
    }

    closeRecommendationsDrawer();
    const skippedTableCount = skippedPreservedTables.size;
    const skippedParts: string[] = [];
    if (skippedPreservedCount > 0) {
      skippedParts.push(
        `Skipped ${skippedPreservedCount} ${skippedPreservedCount === 1 ? 'rule' : 'rules'} across ${skippedTableCount} preserved ${skippedTableCount === 1 ? 'table' : 'tables'} (read-only).`,
      );
    }
    if (skippedLockedCount > 0) {
      skippedParts.push(
        `Skipped ${formatSkippedLockedColumnsPhrase(skippedLockedCount)} (locked by parent policy).`,
      );
    }
    const skippedSummary = skippedParts.join(' ');

    if (appliedCount === 0 && skippedSummary.length > 0) {
      const summaryText = `No rules applied. ${skippedSummary}`;
      setMessage({ tone: 'ok', text: summaryText });
      announce(summaryText);
      return;
    }

    if (appliedCount === 0) return;

    const summaryText =
      skippedSummary.length > 0
        ? `Applied ${appliedCount} recommended ${appliedCount === 1 ? 'rule' : 'rules'} to draft. ${skippedSummary} Save to persist a new policy version.`
        : `Applied ${appliedCount} recommended ${appliedCount === 1 ? 'rule' : 'rules'} to draft. Save to persist a new policy version.`;
    setMessage({ tone: 'ok', text: summaryText });
    announce(summaryText);
  };

  const discardDraft = useCallback(() => {
    const snapshot = dirty && editState ? structuredClone(editState) : null;
    cancelPendingDraftSave();
    lastPersistedDraftRef.current = null;
    clearPolicyDraft(user.id, workspaceId, policy.id);
    setEditState(null);
    setShowConflictDiff(false);
    if (snapshot) {
      setMessage(null);
      setPendingUndo({
        kind: 'discard',
        message: 'Unsaved draft discarded.',
        snapshot,
      });
    } else {
      setPendingUndo(null);
      setMessage({ tone: 'ok', text: 'Unsaved draft discarded.' });
    }
  }, [dirty, editState, user.id, workspaceId, policy.id, setMessage, cancelPendingDraftSave]);

  const handleUndo = useCallback(() => {
    if (!pendingUndo) return;
    const { kind, snapshot } = pendingUndo;
    setPendingUndo(null);
    cancelPendingDraftSave();
    if (snapshot) {
      const restored = structuredClone(snapshot);
      lastPersistedDraftRef.current = restored;
      savePolicyDraft(user.id, workspaceId, restored);
      setEditState(restored);
    } else {
      lastPersistedDraftRef.current = null;
      clearPolicyDraft(user.id, workspaceId, policy.id);
      setEditState(null);
    }
    const statusText =
      kind === 'row-rule'
        ? 'Row rule restored.'
        : kind === 'bulk-columns'
          ? 'Cross-table bulk changes undone.'
          : kind === 'bulk-tables'
            ? 'Bulk table changes undone.'
            : kind === 'restore' || kind === 'import' || kind === 'reload'
              ? 'Previous unsaved draft restored.'
              : 'Unsaved draft restored.';
    setMessage({
      tone: 'ok',
      text: statusText,
    });
  }, [pendingUndo, user.id, workspaceId, policy.id, setMessage, cancelPendingDraftSave]);

  const reloadLatestVersion = useCallback(() => {
    const snapshot = dirty && editState ? structuredClone(editState) : null;
    const versionNumber = latest?.version ?? policy.latest_version;
    cancelPendingDraftSave();
    lastPersistedDraftRef.current = null;
    clearPolicyDraft(user.id, workspaceId, policy.id);
    setEditState(null);
    setShowConflictDiff(false);
    if (snapshot) {
      setMessage(null);
      setPendingUndo({
        kind: 'reload',
        message: `Reloaded v${versionNumber}. Your previous unsaved edits can be restored.`,
        snapshot,
      });
    } else {
      setPendingUndo(null);
      setMessage({
        tone: 'ok',
        text: `Reloaded v${versionNumber}.`,
      });
    }
  }, [
    dirty,
    editState,
    user.id,
    workspaceId,
    policy.id,
    latest?.version,
    policy.latest_version,
    setMessage,
    cancelPendingDraftSave,
  ]);

  const missingRequiredKeyIssues = useMemo(() => {
    const issues: string[] = [];
    for (const t of draft.tables) {
      if (t.mode === 'preserve_destination') continue;
      const tKey = `${t.schema_name}.${t.table_name}`;
      for (const col of t.columns) {
        if (actionRequiresKeyName(col.action) && !col.key_name?.trim()) {
          issues.push(`${tKey}.${col.column}`);
        }
      }
      for (const row of t.rows ?? []) {
        for (const [colName, rawOverride] of Object.entries(row.column_overrides ?? {})) {
          const spec = normalizeRowOverride(rawOverride);
          if (actionRequiresKeyName(spec.action) && !spec.key_name?.trim()) {
            issues.push(`${tKey}.${colName} (row override)`);
          }
        }
      }
    }
    return issues;
  }, [draft.tables]);

  const missingRequiredKeyReason =
    missingRequiredKeyIssues.length === 0
      ? undefined
      : missingRequiredKeyIssues.length === 1
        ? `Select a tokenization key for ${missingRequiredKeyIssues[0]} before saving.`
        : `Select a tokenization key for ${missingRequiredKeyIssues.length} rules before saving (for example, ${missingRequiredKeyIssues[0]}).`;

  const compositeLeafValidationIssues = useMemo(() => {
    const issues: string[] = [];
    for (const t of draft.tables) {
      if (t.mode === 'preserve_destination') continue;
      const tKey = `${t.schema_name}.${t.table_name}`;
      const colClassificationByName = new Map<string, ClassificationLabel | null | undefined>();
      for (const col of t.columns) {
        colClassificationByName.set(col.column, col.classification);
        const leafIssues = collectCompositeLeafValidationIssues(col.action, col.transform_params, {
          columnContext: {
            environment: policy.environment,
            classification: col.classification,
          },
        });
        for (const issue of leafIssues) {
          issues.push(`${tKey}.${col.column} ${issue.location}: ${issue.message}`);
        }
      }
      for (const row of t.rows ?? []) {
        for (const [colName, rawOverride] of Object.entries(row.column_overrides ?? {})) {
          const spec = normalizeRowOverride(rawOverride);
          const leafIssues = collectCompositeLeafValidationIssues(
            spec.action,
            spec.transform_params,
            {
              columnContext: {
                environment: policy.environment,
                classification: colClassificationByName.get(colName),
              },
            },
          );
          for (const issue of leafIssues) {
            issues.push(`${tKey}.${colName} (row override) ${issue.location}: ${issue.message}`);
          }
        }
      }
    }
    return issues;
  }, [draft.tables, policy.environment]);

  const compositeLeafValidationReason =
    compositeLeafValidationIssues.length === 0
      ? undefined
      : compositeLeafValidationIssues.length === 1
        ? `Fix invalid nested rule in ${compositeLeafValidationIssues[0]} before saving.`
        : `Fix ${compositeLeafValidationIssues.length} invalid nested rules before saving (for example, ${compositeLeafValidationIssues[0]}).`;

  const [pendingFilterFocus, setPendingFilterFocus] = useState<{
    tableKey: string;
    token: number;
  } | null>(null);
  const [pendingRowRuleFocus, setPendingRowRuleFocus] = useState<{
    tableKey: string;
    token: number;
  } | null>(null);
  const [pendingSubsetPredicateFocus, setPendingSubsetPredicateFocus] = useState<{
    targetIndex: number;
    token: number;
  } | null>(null);

  const saveVersionAsync = useCallback(
    async (options?: {
      restoreFocusOnSuccess?: boolean;
      silent?: boolean;
    }): Promise<PolicyVersion | undefined> =>
      runSaveVersion(async () => {
        if (missingRequiredKeyReason) {
          if (!options?.silent) {
            setMessage({ tone: 'error', text: missingRequiredKeyReason });
          }
          return undefined;
        }
        if (compositeLeafValidationReason) {
          if (!options?.silent) {
            setMessage({ tone: 'error', text: compositeLeafValidationReason });
          }
          return undefined;
        }
        for (const tableRule of draft.tables) {
          const tKey = tableKey(tableRule);

          const catalog = catalogTableByKey.get(tKey);
          const availableColumns = catalog
            ? catalog.columns.map((c) => c.name)
            : tableRule.columns.map((c) => c.column);

          const rawWhere = tableRule.where_filter;
          const trimmedWhere = rawWhere?.trim() ?? '';
          if (trimmedWhere) {
            if (tableRule.mode === 'truncate' || tableRule.mode === 'preserve_destination') {
              if (!options?.silent) {
                setMessage({
                  tone: 'error',
                  text: `Table ${tKey} cannot set a table filter when mode is "${formatTableModeLabel(tableRule.mode)}".`,
                });
              }
              handleSelectTable(tKey);
              return undefined;
            }

            const whereResult = await validateRowPredicateWithServer({
              predicate: trimmedWhere,
              columns: availableColumns,
              tableName: tKey,
            });
            if (!whereResult.ok) {
              if (!options?.silent) {
                setMessage({
                  tone: 'error',
                  text:
                    whereResult.kind === 'invalid'
                      ? `Invalid table filter for ${tKey}: ${whereResult.message}`
                      : whereResult.message,
                });
              }
              handleSelectTable(tKey);
              setPendingFilterFocus((prev) => ({
                tableKey: tKey,
                token: (prev?.token ?? 0) + 1,
              }));
              return undefined;
            }
          }

          const rowRules = tableRule.rows ?? [];
          for (let rowIdx = 0; rowIdx < rowRules.length; rowIdx += 1) {
            const rowRule = rowRules[rowIdx];
            if (!rowRule) continue;
            const rowPredicates: ReadonlyArray<{
              kind: 'exclude_when' | 'when';
              raw: string | null | undefined;
            }> = [
              { kind: 'exclude_when', raw: rowRule.exclude_when },
              { kind: 'when', raw: rowRule.when },
            ];
            for (const { kind, raw } of rowPredicates) {
              const trimmedPred = raw?.trim() ?? '';
              if (!trimmedPred) continue;
              const rowResult = await validateRowPredicateWithServer({
                predicate: trimmedPred,
                columns: availableColumns,
                tableName: tKey,
              });
              if (!rowResult.ok) {
                if (!options?.silent) {
                  setMessage({
                    tone: 'error',
                    text:
                      rowResult.kind === 'unreachable'
                        ? `Could not verify RLIKE row rule #${rowIdx + 1} (${kind}) for ${tKey} because the validation endpoint is unreachable. Try again before saving.`
                        : `Invalid row rule #${rowIdx + 1} (${kind}) for ${tKey}: ${rowResult.message}`,
                  });
                }
                handleSelectTable(tKey);
                setPendingRowRuleFocus((prev) => ({
                  tableKey: tKey,
                  token: (prev?.token ?? 0) + 1,
                }));
                return undefined;
              }
            }
          }
        }

        if (draft.subsetting) {
          for (let targetIdx = 0; targetIdx < draft.subsetting.targets.length; targetIdx += 1) {
            const target = draft.subsetting.targets[targetIdx];
            if (!target) continue;
            const trimmedPred = target.root_predicate?.trim() ?? '';
            if (!trimmedPred) continue;
            const targetKey = `${target.target_schema}.${target.target_table}`;
            const catalog = catalogTableByKey.get(targetKey);
            const matchingTableRule = draft.tables.find(
              (t) => t.schema_name === target.target_schema && t.table_name === target.target_table,
            );
            const availableColumns = catalog
              ? catalog.columns.map((c) => c.name)
              : (matchingTableRule?.columns.map((c) => c.column) ?? []);
            const subsetResult = await validateRowPredicateWithServer({
              predicate: trimmedPred,
              columns: availableColumns,
              tableName: targetKey,
            });
            if (!subsetResult.ok) {
              if (!options?.silent) {
                setMessage({
                  tone: 'error',
                  text:
                    subsetResult.kind === 'unreachable'
                      ? `Could not verify RLIKE subsetting root predicate for ${targetKey} because the validation endpoint is unreachable. Try again before saving.`
                      : `Invalid subsetting root predicate for ${targetKey}: ${subsetResult.message}`,
                });
              }
              setPendingSubsetPredicateFocus((prev) => ({
                targetIndex: targetIdx,
                token: (prev?.token ?? 0) + 1,
              }));
              return undefined;
            }
          }
        }
        const normalizedDraft = draft.subsetting
          ? {
              ...draft,
              subsetting: {
                ...draft.subsetting,
                targets: draft.subsetting.targets.map((target) => ({
                  ...target,
                  root_predicate: target.root_predicate?.trim() || null,
                })),
              },
            }
          : draft;
        const created = await createVersion.mutateAsync(normalizedDraft);
        if (options?.restoreFocusOnSuccess) {
          armSaveFocusRestore();
        }
        cancelPendingDraftSave();
        lastPersistedDraftRef.current = null;
        clearPolicyDraft(user.id, workspaceId, policy.id);
        setEditState(null);
        setPendingUndo(null);
        setShowConflictDiff(false);
        if (!options?.silent) {
          setMessage({ tone: 'ok', text: `Saved as draft v${created.version}.` });
        }
        return created;
      }),
    [
      runSaveVersion,
      missingRequiredKeyReason,
      compositeLeafValidationReason,
      catalogTableByKey,
      handleSelectTable,
      createVersion,
      draft,
      armSaveFocusRestore,
      user.id,
      workspaceId,
      policy.id,
      setMessage,
      cancelPendingDraftSave,
    ],
  );

  const saveVersion = () => {
    if (saveVersionLock.isLocked() || createVersion.isPending) return;
    void saveVersionAsync({ restoreFocusOnSuccess: true }).catch((err: unknown) => {
      setMessage({ tone: 'error', text: errorMessage(err) });
    });
  };

  const saveVersionRef = useRef(saveVersionAsync);
  const discardDraftRef = useRef(discardDraft);
  useEffect(() => {
    saveVersionRef.current = saveVersionAsync;
    discardDraftRef.current = discardDraft;
  }, [saveVersionAsync, discardDraft]);

  useEffect(() => {
    if (!onRegisterDirtyGuard) return;
    if (!editable || !dirty) {
      onRegisterDirtyGuard(null);
      return;
    }
    const nextVersion = policy.latest_version + 1;
    onRegisterDirtyGuard({
      title: 'Unsaved policy changes',
      description: (
        <>
          You have unsaved draft edits on <strong>{policy.name}</strong>. Save them as draft v
          {nextVersion}, discard them, or stay on this policy?
        </>
      ),
      saveLabel: `Save as v${nextVersion} & continue`,
      canSave: true,
      discard: () => discardDraftRef.current(),
      save: async () => {
        await saveVersionRef.current();
      },
    });
    return () => onRegisterDirtyGuard(null);
  }, [editable, dirty, onRegisterDirtyGuard, policy.name, policy.latest_version]);

  const openPreSubmitDialog = () => {
    if (!latest) return;
    setPreSubmitError(null);
    setPreSubmitOpen(true);
  };

  const submitForApproval = () => {
    if (!latest || submitApprovalLock.isLocked() || submitVersion.isPending) return;
    const release = submitApprovalLock.acquire();
    if (!release) return;
    setPreSubmitError(null);
    try {
      submitVersion.mutate(latest.version, {
        onSuccess: (pv) => {
          setPreSubmitOpen(false);
          setMessage({
            tone: 'ok',
            text: `v${pv.version} submitted for approval.`,
            action: onNavigate
              ? {
                  label: 'Open in Approvals',
                  onClick: () =>
                    onNavigate({
                      screen: 'approvals',
                      params: { policyId: policy.id, versionId: pv.id },
                    }),
                }
              : undefined,
          });
        },
        onError: (err) => {
          const msg = errorMessage(err);
          setPreSubmitError(msg);
          setMessage({ tone: 'error', text: msg });
        },
        onSettled: release,
      });
    } catch (err) {
      release();
      throw err;
    }
  };

  const handleRestoreVersion = (version: PolicyVersion) => {
    if (!canAuthor || isArchived) return;
    const snapshot = dirty && editState ? structuredClone(editState) : null;
    setSelectedVersionNumber(null);
    const restored = structuredClone(version.definition);
    updateDraftState(restored);
    const firstRestoredTable = restored.tables[0];
    if (firstRestoredTable) {
      handleSelectTable(tableKey(firstRestoredTable));
    }
    if (snapshot) {
      setMessage(null);
      setPendingUndo({
        kind: 'restore',
        message: `Restored v${version.version} as an unsaved draft. Your previous unsaved edits can be restored.`,
        snapshot,
      });
    } else {
      setPendingUndo(null);
      setMessage({
        tone: 'ok',
        text: `Restored v${version.version} as an unsaved draft. Save to create v${policy.latest_version + 1}.`,
      });
    }
  };

  const importInputRef = useRef<HTMLInputElement | null>(null);

  const exportPolicyJson = () => {
    const exported = versionQuery.data;
    if (!exported) return;
    const includeDirtyDraft = !isViewingHistory && dirty;
    const filename = policyExportFilename(policy.name, exported.version.version, includeDirtyDraft);
    const content = formatPolicyExportJson(exported, includeDirtyDraft ? draft : undefined);
    triggerBlobDownload(content, filename, 'application/json; charset=utf-8');
    setMessage({
      tone: 'ok',
      text: includeDirtyDraft
        ? `Exported ${filename} (including unsaved draft changes).`
        : `Exported ${filename}.`,
    });
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !editable) return;

    if (file.size > MAX_POLICY_IMPORT_BYTES) {
      setMessage({
        tone: 'error',
        text: 'Policy JSON file exceeds the 1 MiB maximum size limit.',
      });
      return;
    }

    let raw: string;
    try {
      raw = await file.text();
    } catch (err) {
      setMessage({
        tone: 'error',
        text: `Unable to read policy JSON file: ${errorMessage(err)}`,
      });
      return;
    }

    const parsed = parsePolicyImportJson(raw);
    if (!parsed.ok) {
      setMessage({ tone: 'error', text: parsed.error });
      return;
    }

    const snapshot = dirty && editState ? structuredClone(editState) : null;
    updateDraftState(parsed.definition);

    const firstImportedTable = parsed.definition.tables[0];
    if (firstImportedTable) {
      handleSelectTable(tableKey(firstImportedTable));
    }

    const tableCount = parsed.definition.tables.length;
    if (snapshot) {
      setMessage(null);
      setPendingUndo({
        kind: 'import',
        message: `Imported ${tableCount} ${tableCount === 1 ? 'table' : 'tables'} from ${file.name} as an unsaved draft. Your previous unsaved edits can be restored.`,
        snapshot,
      });
    } else {
      setPendingUndo(null);
      setMessage({
        tone: 'ok',
        text: `Imported ${tableCount} ${tableCount === 1 ? 'table' : 'tables'} from ${file.name} as an unsaved draft.`,
      });
    }
  };

  const activeRule = activeKey ? tableRuleByKey.get(activeKey) : undefined;
  const activeCatalog = activeKey ? catalogTableByKey.get(activeKey) : undefined;
  const previewRule =
    canPreview && previewTarget ? tableRuleByKey.get(previewTarget.tableKey) : undefined;
  const activePreviewColumn =
    previewRule && (editorViewMode === 'all-columns' || previewTarget?.tableKey === activeKey)
      ? (previewRule.columns.find((c) => c.column === previewTarget?.column) ?? null)
      : null;
  const paramRule = paramTarget
    ? displayedDefinition.tables.find((t) => tableKey(t) === paramTarget.tableKey)
    : undefined;
  const activeParamColumn =
    paramRule && (editorViewMode === 'all-columns' || paramTarget?.tableKey === activeKey)
      ? (paramRule.columns.find((c) => c.column === paramTarget?.column) ?? null)
      : null;

  const overrideRule = overrideTarget
    ? displayedDefinition.tables.find((t) => tableKey(t) === overrideTarget.tableKey)
    : undefined;
  const activeOverrideRowRule =
    overrideRule && overrideTarget && overrideTarget.tableKey === activeKey
      ? (overrideRule.rows?.[overrideTarget.rowRuleIndex] ?? null)
      : null;
  const activeOverrideColumn =
    overrideRule && activeOverrideRowRule && overrideTarget
      ? (overrideRule.columns.find((c) => c.column === overrideTarget.column) ?? null)
      : null;
  const activeOverrideRaw =
    activeOverrideRowRule && overrideTarget
      ? activeOverrideRowRule.column_overrides?.[overrideTarget.column]
      : undefined;
  const activeOverrideSpec = activeOverrideRaw ? normalizeRowOverride(activeOverrideRaw) : null;

  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const paramTriggerRef = useRef<HTMLButtonElement | null>(null);
  const overrideTriggerRef = useRef<HTMLButtonElement | null>(null);

  const openVirtualFksModal = useCallback((trigger?: HTMLButtonElement | null) => {
    virtualFksTriggerRef.current = trigger ?? null;
    setVirtualFksModalOpen(true);
  }, []);

  const handlePreviewColumnForTable = (
    targetTableKey: string,
    column: string,
    trigger?: HTMLButtonElement | null,
  ) => {
    setParamTarget(null);
    setOverrideTarget(null);
    setPreviewTarget((prev) => {
      if (prev && prev.tableKey === targetTableKey && prev.column === column) {
        previewTriggerRef.current = null;
        return null;
      }
      previewTriggerRef.current = trigger ?? null;
      return { tableKey: targetTableKey, column };
    });
  };

  const handlePreviewColumn = (column: string, trigger?: HTMLButtonElement | null) => {
    if (!activeKey) return;
    handlePreviewColumnForTable(activeKey, column, trigger);
  };

  const handleConfigureColumnForTable = (
    targetTableKey: string,
    column: string,
    trigger?: HTMLButtonElement | null,
  ) => {
    setPreviewTarget(null);
    setOverrideTarget(null);
    setParamTarget((prev) => {
      if (prev && prev.tableKey === targetTableKey && prev.column === column) {
        paramTriggerRef.current = null;
        return null;
      }
      paramTriggerRef.current = trigger ?? null;
      return { tableKey: targetTableKey, column };
    });
  };

  const handleConfigureColumn = (column: string, trigger?: HTMLButtonElement | null) => {
    if (!activeKey) return;
    handleConfigureColumnForTable(activeKey, column, trigger);
  };

  const handleConfigureRowOverride = (
    rowRuleIndex: number,
    column: string,
    trigger?: HTMLButtonElement | null,
  ) => {
    if (!activeKey) return;
    setPreviewTarget(null);
    setParamTarget(null);
    setOverrideTarget((prev) => {
      if (
        prev &&
        prev.tableKey === activeKey &&
        prev.rowRuleIndex === rowRuleIndex &&
        prev.column === column
      ) {
        overrideTriggerRef.current = null;
        return null;
      }
      overrideTriggerRef.current = trigger ?? null;
      return { tableKey: activeKey, rowRuleIndex, column };
    });
  };

  const handleCloseParams = useCallback(() => {
    setParamTarget(null);
  }, []);
  const handleRequestParamGeoEditor = useCallback(() => {
    setParamTarget((prev) => (prev ? { ...prev, forceGeo: true } : prev));
  }, []);
  const handleClosePreview = useCallback(() => {
    setPreviewTarget(null);
  }, []);
  const handleCloseOverride = useCallback(() => {
    setOverrideTarget(null);
  }, []);

  const paramCatalogTable = paramRule ? catalogTableByKey.get(tableKey(paramRule)) : undefined;
  const paramCatalogClassifications = useMemo(
    () => buildCatalogClassificationsMap(paramCatalogTable),
    [paramCatalogTable],
  );
  const overrideCatalogTable = overrideRule
    ? catalogTableByKey.get(tableKey(overrideRule))
    : undefined;
  const overrideCatalogClassifications = useMemo(
    () => buildCatalogClassificationsMap(overrideCatalogTable),
    [overrideCatalogTable],
  );

  const applyParamColumnRulePatch = useCallback(
    (patch: Partial<PolicyColumnRule>) => {
      if (!editable || !paramTarget) return;
      if (editorViewMode !== 'all-columns' && paramTarget.tableKey !== activeKey) return;
      const targetTable = tableRuleByKey.get(paramTarget.tableKey);
      if (!targetTable || targetTable.mode === 'preserve_destination') return;
      const targetColumn = targetTable.columns.find((c) => c.column === paramTarget.column);
      if (!targetColumn) return;
      const targetTableKey = tableKey(targetTable);
      update((tables) =>
        tables.map((t) =>
          tableKey(t) === targetTableKey && t.mode !== 'preserve_destination'
            ? {
                ...t,
                columns: t.columns.map((c) =>
                  c.column === targetColumn.column ? { ...c, ...patch } : c,
                ),
              }
            : t,
        ),
      );
    },
    [activeKey, editable, editorViewMode, paramTarget, tableRuleByKey, update],
  );

  const applyParamColumnRulePairPatch = useCallback(
    (updates: readonly { column: string; patch: Partial<PolicyColumnRule> }[]) => {
      if (!editable || !paramTarget || updates.length === 0) return;
      if (editorViewMode !== 'all-columns' && paramTarget.tableKey !== activeKey) return;
      const targetTable = tableRuleByKey.get(paramTarget.tableKey);
      if (!targetTable || targetTable.mode === 'preserve_destination') return;
      const targetTableKey = tableKey(targetTable);
      const patchByColumn = new Map(updates.map((u) => [u.column, u.patch]));
      update((tables) =>
        tables.map((t) =>
          tableKey(t) === targetTableKey && t.mode !== 'preserve_destination'
            ? {
                ...t,
                columns: t.columns.map((c) => {
                  const patch = patchByColumn.get(c.column);
                  return patch ? { ...c, ...patch } : c;
                }),
              }
            : t,
        ),
      );
    },
    [activeKey, editable, editorViewMode, paramTarget, tableRuleByKey, update],
  );

  const inheritanceBlockedReason =
    inheritanceReadiness.status === 'loading' || inheritanceReadiness.status === 'error'
      ? inheritanceReadiness.reason
      : undefined;

  const saveDisabledReason = !canAuthor
    ? 'Saving policy versions requires the Data Steward or Admin role.'
    : isArchived
      ? 'Archived policies are read-only. Restore the policy to save new versions.'
      : inheritanceBlockedReason
        ? inheritanceBlockedReason
        : missingRequiredKeyReason
          ? missingRequiredKeyReason
          : compositeLeafValidationReason
            ? compositeLeafValidationReason
            : !dirty
              ? 'Make edits to the policy before saving a new draft version.'
              : undefined;

  const submitDisabledReason = !canAuthor
    ? 'Submitting policy versions for approval requires the Data Steward or Admin role.'
    : isArchived
      ? 'Archived policies cannot be submitted for approval.'
      : inheritanceBlockedReason
        ? inheritanceBlockedReason
        : dirty
          ? 'Save or discard draft changes before submitting for approval.'
          : latest && latest.state !== 'draft'
            ? 'Only draft versions can be submitted for approval.'
            : undefined;

  const workflowHelperText = !canAuthor
    ? 'Editing requires the Data Steward or Admin role.'
    : isArchived
      ? null
      : dirty
        ? 'Save or discard draft changes before submitting for approval.'
        : latest && latest.state !== 'draft'
          ? 'Only draft versions can be submitted for approval.'
          : null;

  const handleSaveDetails = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saveDetailsLock.isLocked() || updatePolicy.isPending) return;
    if (!editName.trim()) {
      setEditNameError('Policy name is required.');
      setEditError(null);
      focusFieldById('edit-policy-name');
      return;
    }
    await saveDetailsLock.run(async () => {
      setEditNameError(null);
      setEditError(null);
      try {
        const payload: {
          name: string;
          description: string;
          environment?: PolicyEnvironment;
          target_mode?: TargetMode;
          sink_id?: string;
        } = {
          name: editName.trim(),
          description: editDescription.trim(),
        };
        if (policy.latest_version === 0) {
          payload.environment = editEnvironment;
          payload.target_mode = editTargetMode;
          payload.sink_id = editSinkId;
        }
        const updated = await updatePolicy.mutateAsync(payload);
        setActivePanel('none');
        setMessage({ tone: 'ok', text: `Updated policy "${updated.name}".` });
      } catch (err) {
        setEditError(errorMessage(err));
      }
    });
  };

  const handleCreateClone = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (cloneLock.isLocked() || clonePolicy.isPending) return;
    if (!cloneName.trim()) {
      setCloneNameError('New policy name is required.');
      setCloneError(null);
      focusFieldById('clone-policy-name');
      return;
    }
    await cloneLock.run(async () => {
      setCloneNameError(null);
      setCloneError(null);
      try {
        const trimmedName = cloneName.trim();
        const trimmedDescription = cloneDescription.trim();
        if (dirty && cloneDraftMode === 'carry') {
          const cloned = await clonePolicy.mutateAsync({
            sourcePolicyId: policy.id,
            body: {
              name: trimmedName,
              description: trimmedDescription,
              environment: cloneEnvironment,
              sink_id: cloneSinkId || undefined,
              copy_rules: false,
            },
          });
          cancelPendingDraftSave();
          lastPersistedDraftRef.current = null;
          transferPolicyDraft(user.id, workspaceId, policy.id, cloned.id, cloned.name, draft);
          setEditState(null);
          setPendingUndo(null);
          setShowConflictDiff(false);
          onRegisterDirtyGuard?.(null);
          setActivePanel('none');
          onScreenMessage?.({
            tone: 'ok',
            text: `Cloned policy "${cloned.name}" with your unsaved edits ready as a local draft.`,
          });
          armCloneFocusRestore();
          onSelectPolicy?.(cloned.id);
          return;
        }

        if (dirty && cloneDraftMode === 'save_first') {
          const saved = await saveVersionAsync({ silent: true });
          if (!saved) return;
          setCloneSavedSourceVersion(saved.version);
          setCloneCopyRules(true);
          onRegisterDirtyGuard?.(null);
          const cloned = await clonePolicy.mutateAsync({
            sourcePolicyId: policy.id,
            body: {
              name: trimmedName,
              description: trimmedDescription,
              environment: cloneEnvironment,
              sink_id: cloneSinkId || undefined,
              copy_rules: true,
              source_version: saved.version,
            },
          });
          setCloneSavedSourceVersion(null);
          setActivePanel('none');
          onScreenMessage?.({
            tone: 'ok',
            text: `Saved v${saved.version} and cloned policy "${cloned.name}" with draft v1 rules.`,
          });
          armCloneFocusRestore();
          onSelectPolicy?.(cloned.id);
          return;
        }

        if (dirty && cloneDraftMode === 'clone_saved') {
          const cloned = await clonePolicy.mutateAsync({
            sourcePolicyId: policy.id,
            body: {
              name: trimmedName,
              description: trimmedDescription,
              environment: cloneEnvironment,
              sink_id: cloneSinkId || undefined,
              copy_rules: policy.latest_version > 0,
            },
          });
          setCloneSavedSourceVersion(null);
          setActivePanel('none');
          onScreenMessage?.({
            tone: 'ok',
            text: `Cloned policy "${cloned.name}"${cloned.latest_version > 0 ? ' with draft v1 rules' : ''}. Your unsaved edits remain on "${policy.name}".`,
            action: onSelectPolicy
              ? {
                  label: `Open ${cloned.name}`,
                  onClick: () => onSelectPolicy(cloned.id),
                }
              : undefined,
          });
          return;
        }

        const canCopyRules = cloneSavedSourceVersion !== null || policy.latest_version > 0;
        const linkAsChild =
          cloneLinkAsChild && !policy.parent_policy_id && policy.latest_approved_version !== null;
        const shouldCopyRules = linkAsChild || (canCopyRules && cloneCopyRules);
        const cloned = await clonePolicy.mutateAsync({
          sourcePolicyId: policy.id,
          body: {
            name: trimmedName,
            description: trimmedDescription,
            environment: cloneEnvironment,
            sink_id: cloneSinkId || undefined,
            copy_rules: shouldCopyRules,
            inheritance_mode: linkAsChild ? 'linked_child' : 'detached',
            ...(shouldCopyRules && !linkAsChild && cloneSavedSourceVersion !== null
              ? { source_version: cloneSavedSourceVersion }
              : {}),
          },
        });
        setCloneSavedSourceVersion(null);
        setCloneLinkAsChild(false);
        setActivePanel('none');
        onScreenMessage?.({
          tone: 'ok',
          text: linkAsChild
            ? `Created linked child policy "${cloned.name}" inheriting from "${policy.name}" v${cloned.inherited_parent_version ?? policy.latest_approved_version}.`
            : `Cloned policy "${cloned.name}"${cloned.latest_version > 0 ? ' with draft v1 rules' : ''}.`,
        });
        armCloneFocusRestore();
        onSelectPolicy?.(cloned.id);
      } catch (err) {
        setCloneError(errorMessage(err));
      }
    });
  };

  const handleConfirmArchive = async (mode: 'clean' | 'discard' | 'save' = 'clean') => {
    if (archiveLock.isLocked() || archivePolicy.isPending) return;
    await archiveLock.run(async () => {
      setArchiveError(null);
      setArchiveModePending(mode);
      const draftSnapshot =
        mode !== 'save' && dirty && editState ? structuredClone(editState) : null;
      try {
        let savedVersionNumber: number | null = null;
        if (mode === 'save' && dirty) {
          const saved = await saveVersionAsync({ silent: true });
          if (!saved) return;
          savedVersionNumber = saved.version;
          onRegisterDirtyGuard?.(null);
        } else {
          cancelPendingDraftSave();
          lastPersistedDraftRef.current = null;
          clearPolicyDraft(user.id, workspaceId, policy.id);
          setEditState(null);
          setPendingUndo(null);
          setShowConflictDiff(false);
          onRegisterDirtyGuard?.(null);
        }
        armArchiveFocusRestore();
        const archived = await archivePolicy.mutateAsync(policy.id);
        setActivePanel('none');
        onScreenMessage?.({
          tone: 'ok',
          text:
            savedVersionNumber !== null
              ? `Saved v${savedVersionNumber} and archived policy "${archived.name}".`
              : `Archived policy "${archived.name}".`,
        });
      } catch (err) {
        if (draftSnapshot) {
          lastPersistedDraftRef.current = draftSnapshot;
          savePolicyDraft(user.id, workspaceId, draftSnapshot);
          setEditState(draftSnapshot);
        }
        setArchiveError(errorMessage(err));
      } finally {
        setArchiveModePending(null);
      }
    });
  };

  const handleRestorePolicy = async () => {
    if (restoreLock.isLocked() || restorePolicy.isPending) return;
    await restoreLock.run(async () => {
      setMessage(null);
      try {
        armRestoreFocusRestore();
        const restored = await restorePolicy.mutateAsync(policy.id);
        setMessage({ tone: 'ok', text: `Restored policy "${restored.name}".` });
      } catch (err) {
        setMessage({ tone: 'error', text: errorMessage(err) });
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-xs space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Heading
                level="section"
                ref={policyHeadingRef}
                tabIndex={-1}
                className="focus-ring-visible"
              >
                {policy.name}
              </Heading>
              {isArchived && (
                <span className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                  Archived
                </span>
              )}
            </div>
            <p className="text-xs text-slate-600">
              {policy.description || 'No description'} ·{' '}
              {formatPolicyEnvironment(policy.environment)} · target{' '}
              {formatTargetMode(policy.target_mode)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {editable && dirty && (
              <span
                data-testid="unsaved-changes-badge"
                className="inline-flex items-center gap-1 rounded-full border border-amber-600 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-900"
              >
                <TriangleExclamationPoint className="h-3 w-3" aria-hidden="true" />
                Unsaved changes
              </span>
            )}
            {versions.length > 0 && (
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
                <RotateCcwClock className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                <span className="sr-only">Policy version</span>
                <Select
                  value={String(isViewingHistory ? selectedVersionNumber : policy.latest_version)}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setActiveSimilarityFilter(null);
                    setSelectedVersionNumber(next === policy.latest_version ? null : next);
                  }}
                  className="rounded-md px-2 py-1 text-xs font-medium"
                >
                  {versions.map((v) => (
                    <option key={v.id} value={String(v.version)}>
                      v{v.version} · {formatPolicyVersionState(v.state)}
                      {v.version === policy.latest_version ? ' (latest)' : ''}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            <LoadingStatus active={versionQuery.isLoading} as="p" className="text-slate-500">
              Loading version…
            </LoadingStatus>
            {versionQuery.isLoading ? null : versionQuery.error ? (
              <span className="font-medium text-rose-700">Version unavailable</span>
            ) : viewedVersion ? (
              <>
                <span className="font-mono">v{viewedVersion.version}</span>
                <PolicyStateBadge state={viewedVersion.state} />
              </>
            ) : (
              <span className="text-slate-500">No versions yet</span>
            )}
            <OutlinedButton
              ref={historyTriggerRef}
              disabled={policy.latest_version === 0}
              onClick={() => setHistoryOpen(true)}
              size="sm"
            >
              <RotateCcwClock className="h-3.5 w-3.5" aria-hidden="true" />
              Version History
            </OutlinedButton>
            {canAuthor && !isArchived && (
              <>
                <button
                  type="button"
                  {...editDisclosure.triggerProps}
                  onClick={editDisclosure.toggle}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                    editDisclosure.open
                      ? 'border-indigo-600 bg-indigo-50 text-indigo-700 font-semibold'
                      : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <Pencil className="h-3 w-3" aria-hidden="true" />
                  Edit details
                </button>
                <button
                  type="button"
                  {...cloneDisclosure.triggerProps}
                  onClick={cloneDisclosure.toggle}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                    cloneDisclosure.open
                      ? 'border-indigo-600 bg-indigo-50 text-indigo-700 font-semibold'
                      : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  Clone
                </button>
                {isLinkedChild && (
                  <button
                    type="button"
                    {...detachDisclosure.triggerProps}
                    onClick={detachDisclosure.toggle}
                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                      detachDisclosure.open
                        ? 'border-amber-600 bg-amber-50 text-amber-900 font-semibold'
                        : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <Unlink className="h-3 w-3" aria-hidden="true" />
                    Detach from parent
                  </button>
                )}
                <button
                  type="button"
                  {...archiveDisclosure.triggerProps}
                  onClick={archiveDisclosure.toggle}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                    archiveDisclosure.open
                      ? 'border-amber-600 bg-amber-50 text-amber-900 font-semibold'
                      : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <Archive className="h-3 w-3" aria-hidden="true" />
                  Archive
                </button>
              </>
            )}
            {canAuthor && isArchived && (
              <>
                <button
                  type="button"
                  {...cloneDisclosure.triggerProps}
                  onClick={cloneDisclosure.toggle}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                    cloneDisclosure.open
                      ? 'border-indigo-600 bg-indigo-50 text-indigo-700 font-semibold'
                      : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  Clone
                </button>
                <ActionButton
                  ref={restoreButtonRef}
                  tone="outlined"
                  pending={restoreLock.isPending || restorePolicy.isPending}
                  pendingLabel="Restoring…"
                  onClick={() => void handleRestorePolicy()}
                  icon={<ArchiveArrowUp className="h-3 w-3" aria-hidden="true" />}
                  size="sm"
                >
                  Restore
                </ActionButton>
              </>
            )}
          </div>
        </div>
        <LiveStatusRegion
          tone="neutral"
          bannerTestId="policy-archived-banner"
          icon={<Archive className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />}
          message={
            isArchived
              ? 'This policy is archived and read-only. Historical versions, approvals, and runs remain intact for compliance audits.'
              : null
          }
          className="rounded-lg px-3 py-2 text-xs font-normal"
        />
        <p role="note" className="flex items-center gap-2 text-xs text-slate-600">
          <ShieldCheck className="h-4 w-4 text-indigo-600" aria-hidden="true" />
          Table allow-list (deny-by-default): only the tables and columns listed in a version are
          read. The server validates every version when it is saved.
        </p>
        {isLinkedChild && inheritanceReadiness.status === 'loading' && (
          <div
            data-testid="policy-inheritance-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50/80 px-3.5 py-2.5 text-xs text-slate-700"
          >
            <div className="flex items-center gap-2">
              <LoaderCircle
                className="h-4 w-4 shrink-0 animate-spin text-indigo-600"
                aria-hidden="true"
              />
              <span>
                Loading parent inheritance rules for{' '}
                <strong className="font-semibold">
                  {policy.parent_policy_name ?? 'parent policy'}
                </strong>
                … Rule editing is locked until parent locks finish loading.
              </span>
            </div>
          </div>
        )}
        {isLinkedChild && inheritanceReadiness.status === 'error' && (
          <div
            data-testid="policy-inheritance-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-900"
          >
            <div role="alert" className="flex items-start gap-2 min-w-0">
              <TriangleExclamationPoint
                className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                aria-hidden="true"
              />
              <div className="min-w-0 space-y-0.5">
                <p className="font-semibold">
                  Failed to load parent inheritance rules. Rule editing is locked until parent locks
                  can be verified.
                </p>
                <p className="text-rose-800 wrap-break-word">
                  {errorMessage(policyInheritanceQuery.error)}
                </p>
              </div>
            </div>
            <OutlinedButton
              tone="danger"
              size="sm"
              aria-disabled={policyInheritanceQuery.isFetching}
              aria-busy={policyInheritanceQuery.isFetching}
              onClick={() => {
                if (!policyInheritanceQuery.isFetching) void policyInheritanceQuery.refetch();
              }}
            >
              <RefreshCw
                className={`h-3 w-3 ${policyInheritanceQuery.isFetching ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{policyInheritanceQuery.isFetching ? 'Retrying…' : 'Retry'}</span>
            </OutlinedButton>
          </div>
        )}
        {isLinkedChild &&
          inheritanceReadiness.status === 'ready' &&
          policyInheritanceQuery.data && (
            <div
              data-testid="policy-inheritance-banner"
              className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs ${
                policyInheritanceQuery.data.parent_update_available
                  ? 'border-amber-300 bg-amber-50/90 text-amber-950'
                  : 'border-slate-200 bg-slate-50/80 text-slate-700'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                {policyInheritanceQuery.data.parent_update_available ? (
                  <TriangleExclamationPoint
                    className="h-4 w-4 shrink-0 text-amber-700"
                    aria-hidden="true"
                  />
                ) : (
                  <LinkHorizontal className="h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
                )}
                <span>
                  Inherits from{' '}
                  <strong className="font-semibold">
                    {policyInheritanceQuery.data.parent_policy_name ?? 'parent policy'}
                  </strong>{' '}
                  {policyInheritanceQuery.data.parent_update_available &&
                  policyInheritanceQuery.data.parent_latest_approved_version !== null ? (
                    <>
                      (v{policyInheritanceQuery.data.inherited_parent_version ?? 0} &rarr; v
                      {policyInheritanceQuery.data.parent_latest_approved_version} available)
                      {policyInheritanceQuery.data.pending_new_parent_rules > 0 && (
                        <>
                          {' '}
                          &middot; {policyInheritanceQuery.data.pending_new_parent_rules} new parent{' '}
                          {policyInheritanceQuery.data.pending_new_parent_rules === 1
                            ? 'rule'
                            : 'rules'}
                        </>
                      )}
                      {policyInheritanceQuery.data.pending_updated_parent_rules > 0 && (
                        <>
                          {' '}
                          &middot; {policyInheritanceQuery.data.pending_updated_parent_rules}{' '}
                          updated parent{' '}
                          {policyInheritanceQuery.data.pending_updated_parent_rules === 1
                            ? 'rule'
                            : 'rules'}
                        </>
                      )}{' '}
                      &middot; {liveOverrideCount} local{' '}
                      {liveOverrideCount === 1 ? 'override' : 'overrides'} kept
                    </>
                  ) : (
                    <>
                      v{policyInheritanceQuery.data.inherited_parent_version ?? 0} &middot; Synced
                      &middot; {liveOverrideCount} local{' '}
                      {liveOverrideCount === 1 ? 'override' : 'overrides'}
                    </>
                  )}
                </span>
              </div>
              {policyInheritanceQuery.data.parent_update_available &&
                policyInheritanceQuery.data.parent_latest_approved_version !== null &&
                canAuthor &&
                !isArchived && (
                  <ActionButton
                    ref={syncWithParentButtonRef}
                    size="sm"
                    disabled={dirty || isViewingHistory}
                    disabledReason={
                      dirty
                        ? 'Save or discard your local draft before syncing with the parent policy.'
                        : isViewingHistory
                          ? 'Return to the latest version before syncing with the parent policy.'
                          : undefined
                    }
                    pending={syncWithParent.isPending}
                    pendingLabel="Syncing…"
                    onClick={() => void handleSyncWithParent()}
                  >
                    Sync with parent v{policyInheritanceQuery.data.parent_latest_approved_version}
                  </ActionButton>
                )}
            </div>
          )}
        <LiveStatusRegion
          message={
            syncConflicts.length > 0
              ? `Parent sync adjusted ${syncConflicts.length} ${syncConflicts.length === 1 ? 'rule' : 'rules'}`
              : null
          }
          tone="warning"
          liveRole="alert"
          bannerTestId="policy-inheritance-sync-conflicts"
          onDismiss={() => setSyncConflicts([])}
          returnFocusRef={syncWithParentButtonRef}
          fallbackRef={policyHeadingRef}
          className="rounded-lg border-amber-300 px-3.5 py-2.5 text-xs font-semibold"
        >
          {syncConflicts.length > 0 ? (
            <ul className="list-disc pl-4 space-y-0.5 text-[11px] font-normal">
              {syncConflicts.map((c, idx) => (
                <li key={`${c.schema_name}.${c.table_name}.${c.column ?? ''}-${idx}`}>
                  <span className="font-mono">
                    {c.schema_name}.{c.table_name}
                    {c.column ? `.${c.column}` : ''}
                  </span>
                  : {c.message}
                </li>
              ))}
            </ul>
          ) : undefined}
        </LiveStatusRegion>
        {hasApprover === false && !isArchived && (
          <NoApproverCallout
            context="policy-editor"
            canManageUsers={canManageUsers}
            onOpenUsers={onOpenUsers}
            testId="policy-editor-no-approver-callout"
          />
        )}
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {isViewingHistory ? (
                <ActionButton
                  tone="outlined-primary"
                  onClick={() => setSelectedVersionNumber(null)}
                  icon={<RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />}
                >
                  Return to latest (v{policy.latest_version})
                </ActionButton>
              ) : (
                <>
                  <ActionButton
                    disabled={
                      !editable ||
                      !dirty ||
                      missingRequiredKeyIssues.length > 0 ||
                      compositeLeafValidationIssues.length > 0
                    }
                    disabledReason={saveDisabledReason}
                    pending={saveVersionLock.isPending || createVersion.isPending}
                    pendingLabel="Saving…"
                    onClick={saveVersion}
                    icon={<Save className="h-3.5 w-3.5" aria-hidden="true" />}
                  >
                    Save as v{policy.latest_version + 1} (draft)
                  </ActionButton>
                  {dirty && (
                    <OutlinedButton
                      disabled={!canAuthor || createVersion.isPending}
                      onClick={() => {
                        armDiscardFocusRestore();
                        discardDraft();
                      }}
                      size="sm"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      Discard draft
                    </OutlinedButton>
                  )}
                  {latest && (
                    <ActionButton
                      ref={submitButtonRef}
                      tone="outlined"
                      disabled={!editable || dirty || latest?.state !== 'draft'}
                      disabledReason={submitDisabledReason}
                      pending={submitApprovalLock.isPending || submitVersion.isPending}
                      pendingLabel="Submitting…"
                      onClick={openPreSubmitDialog}
                      icon={<Send className="h-3.5 w-3.5" aria-hidden="true" />}
                    >
                      Submit v{policy.latest_version} for Approval
                    </ActionButton>
                  )}
                  {workflowHelperText && (
                    <span data-testid="policy-workflow-helper" className="text-xs text-slate-600">
                      {workflowHelperText}
                    </span>
                  )}
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {(policy.latest_version > 0 || dirty) && (
                <OutlinedButton
                  tone={showBaselineDiff ? 'primary' : 'neutral'}
                  aria-expanded={showBaselineDiff}
                  aria-controls={showBaselineDiff ? baselineDiffPanelId : undefined}
                  onClick={() => setShowBaselineDiff((v) => !v)}
                >
                  <GitCompare className="h-3.5 w-3.5" aria-hidden="true" />
                  {latestApprovedVersion
                    ? `Compare vs approved v${latestApprovedVersion.version}`
                    : 'Compare vs Initial version'}
                  {baselineDiff.length > 0 && (
                    <span className="rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800">
                      {baselineDiff.length}
                    </span>
                  )}
                </OutlinedButton>
              )}
              <OutlinedButton
                tone={effectiveVirtualFks.length > 0 ? 'primary' : 'neutral'}
                onClick={(e) => openVirtualFksModal(e.currentTarget)}
              >
                <LinkHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                Foreign keys ({policyFkStats.totalFkCount + effectiveVirtualFks.length})
              </OutlinedButton>
              <OutlinedButton disabled={!versionQuery.data} onClick={exportPolicyJson}>
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Export JSON
              </OutlinedButton>
              {!isViewingHistory && (
                <>
                  <OutlinedButton
                    disabled={!editable || createVersion.isPending}
                    disabledReason={
                      !canAuthor
                        ? 'Importing policy JSON requires the Data Steward or Admin role.'
                        : isArchived
                          ? 'Archived policies are read-only.'
                          : inheritanceBlockedReason
                    }
                    onClick={() => importInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    Import JSON
                  </OutlinedButton>
                  <input
                    ref={importInputRef}
                    type="file"
                    accept=".json,application/json"
                    tabIndex={-1}
                    aria-hidden="true"
                    aria-label="Import policy JSON file"
                    data-testid="policy-import-input"
                    className="hidden"
                    onChange={(e) => {
                      void handleImportFile(e);
                    }}
                  />
                </>
              )}
            </div>
          </div>

          <LiveStatusRegion
            message={pendingUndo?.message ?? null}
            tone="warning"
            icon={<RotateCcw className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />}
            action={pendingUndo ? { label: 'Undo', onClick: handleUndo } : undefined}
            actionRef={undoButtonRef}
            onDismiss={() => setPendingUndo(null)}
            bannerTestId="policy-undo-banner"
            className="mt-3"
          />

          {editDisclosure.open && (
            <div {...editDisclosure.panelProps}>
              <form
                aria-label="Edit policy details"
                noValidate
                onSubmit={(e) => void handleSaveDetails(e)}
                className="mt-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3"
              >
                <h3 className="text-xs font-semibold text-slate-800">
                  Edit policy details · {policy.name}
                </h3>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <FormField
                    id="edit-policy-name"
                    label="Policy name"
                    error={editNameError}
                    labelClassName="text-[11px] font-medium text-slate-600"
                  >
                    {(fieldProps) => (
                      <TextInput
                        {...fieldProps}
                        required
                        value={editName}
                        onChange={(e) => {
                          setEditName(e.target.value);
                          setEditNameError(null);
                        }}
                        className="w-full bg-white text-xs"
                      />
                    )}
                  </FormField>
                  <label className="block text-[11px] font-medium text-slate-600">
                    Description
                    <TextInput
                      value={editDescription}
                      onChange={(e) => setEditDescription(e.target.value)}
                      className="mt-1 w-full bg-white text-xs"
                    />
                  </label>
                  {policy.latest_version === 0 && (
                    <>
                      <label className="block text-[11px] font-medium text-slate-600">
                        Environment
                        <Select
                          value={editEnvironment}
                          onChange={(e) => setEditEnvironment(e.target.value as PolicyEnvironment)}
                          className="mt-1 w-full bg-white text-xs"
                        >
                          <option value="lower-env">{formatPolicyEnvironment('lower-env')}</option>
                          <option value="prod-analytics">
                            {formatPolicyEnvironment('prod-analytics')}
                          </option>
                        </Select>
                      </label>
                      <label className="block text-[11px] font-medium text-slate-600">
                        Target sink
                        <Select
                          value={editSinkId}
                          onChange={(e) => setEditSinkId(e.target.value)}
                          className="mt-1 w-full bg-white text-xs"
                        >
                          {sinks.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </Select>
                      </label>
                      <label className="block text-[11px] font-medium text-slate-600">
                        Target mode
                        <Select
                          value={editTargetMode}
                          onChange={(e) => setEditTargetMode(e.target.value as TargetMode)}
                          className="mt-1 w-full bg-white text-xs"
                        >
                          <option value="raw">{formatTargetMode('raw')}</option>
                          <option value="lake">{formatTargetMode('lake')}</option>
                        </Select>
                      </label>
                    </>
                  )}
                </div>
                <FormErrorSummary error={editError} />
                <div className="flex items-center justify-end gap-2 border-t border-slate-200/80 pt-3">
                  <OutlinedButton
                    disabled={saveDetailsLock.isPending || updatePolicy.isPending}
                    onClick={editDisclosure.close}
                  >
                    Cancel
                  </OutlinedButton>
                  <ActionButton
                    type="submit"
                    pending={saveDetailsLock.isPending || updatePolicy.isPending}
                    pendingLabel="Saving…"
                  >
                    Save details
                  </ActionButton>
                </div>
              </form>
            </div>
          )}

          {cloneDisclosure.open && (
            <div {...cloneDisclosure.panelProps}>
              <form
                aria-label="Clone policy"
                noValidate
                onSubmit={(e) => void handleCreateClone(e)}
                className="mt-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4"
              >
                <h3 className="mb-3 text-xs font-semibold text-slate-800">
                  Clone policy from {policy.name}
                </h3>
                {dirty && (
                  <fieldset
                    data-testid="clone-draft-disposition"
                    className="mb-3.5 rounded-lg border border-amber-300 bg-amber-50/80 p-3.5"
                  >
                    <legend className="sr-only">How to handle unsaved draft edits</legend>
                    <div className="mb-2.5 flex items-start gap-2 text-xs font-semibold text-amber-950">
                      <TriangleExclamationPoint
                        className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                        aria-hidden="true"
                      />
                      <span>You have unsaved draft edits</span>
                    </div>
                    <div className="space-y-2 pl-6">
                      <div className="flex items-start gap-2.5">
                        <input
                          id={`clone-draft-mode-carry-${policy.id}`}
                          type="radio"
                          name="clone-draft-mode"
                          value="carry"
                          checked={cloneDraftMode === 'carry'}
                          onChange={() => setCloneDraftMode('carry')}
                          className="mt-0.5 h-3.5 w-3.5 border-amber-400 text-indigo-600 focus:ring-indigo-500"
                        />
                        <label
                          htmlFor={`clone-draft-mode-carry-${policy.id}`}
                          className="cursor-pointer text-xs"
                        >
                          <span className="block font-medium text-slate-900">
                            Carry unsaved edits to clone as draft
                          </span>
                          <span className="block text-[11px] text-amber-900/90">
                            Creates the new policy with your local edits ready to review and save.
                          </span>
                        </label>
                      </div>
                      <div className="flex items-start gap-2.5">
                        <input
                          id={`clone-draft-mode-save-${policy.id}`}
                          type="radio"
                          name="clone-draft-mode"
                          value="save_first"
                          checked={cloneDraftMode === 'save_first'}
                          onChange={() => setCloneDraftMode('save_first')}
                          className="mt-0.5 h-3.5 w-3.5 border-amber-400 text-indigo-600 focus:ring-indigo-500"
                        />
                        <label
                          htmlFor={`clone-draft-mode-save-${policy.id}`}
                          className="cursor-pointer text-xs"
                        >
                          <span className="block font-medium text-slate-900">
                            Save as v{policy.latest_version + 1} first, then clone v
                            {policy.latest_version + 1}
                          </span>
                          <span className="block text-[11px] text-amber-900/90">
                            Saves draft v{policy.latest_version + 1} on this policy, then clones v
                            {policy.latest_version + 1} into the new policy.
                          </span>
                        </label>
                      </div>
                      <div className="flex items-start gap-2.5">
                        <input
                          id={`clone-draft-mode-saved-${policy.id}`}
                          type="radio"
                          name="clone-draft-mode"
                          value="clone_saved"
                          checked={cloneDraftMode === 'clone_saved'}
                          onChange={() => setCloneDraftMode('clone_saved')}
                          className="mt-0.5 h-3.5 w-3.5 border-amber-400 text-indigo-600 focus:ring-indigo-500"
                        />
                        <label
                          htmlFor={`clone-draft-mode-saved-${policy.id}`}
                          className="cursor-pointer text-xs"
                        >
                          <span className="block font-medium text-slate-900">
                            Clone saved v{policy.latest_version} and keep edits here
                          </span>
                          <span className="block text-[11px] text-amber-900/90">
                            Clones the last saved version and leaves your local edits untouched on
                            this policy.
                          </span>
                        </label>
                      </div>
                    </div>
                  </fieldset>
                )}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  <div className="space-y-3">
                    <FormField
                      id="clone-policy-name"
                      label="New policy name"
                      error={cloneNameError}
                      labelClassName="text-[11px] font-medium text-slate-600"
                    >
                      {(fieldProps) => (
                        <TextInput
                          {...fieldProps}
                          required
                          value={cloneName}
                          onChange={(e) => {
                            setCloneName(e.target.value);
                            setCloneNameError(null);
                          }}
                          className="w-full bg-white text-xs"
                        />
                      )}
                    </FormField>
                    <label className="block text-[11px] font-medium text-slate-600">
                      Description
                      <TextInput
                        value={cloneDescription}
                        onChange={(e) => setCloneDescription(e.target.value)}
                        className="mt-1 w-full bg-white text-xs"
                      />
                    </label>
                  </div>
                  <div className="space-y-3">
                    <label className="block text-[11px] font-medium text-slate-600">
                      Environment
                      <Select
                        value={cloneEnvironment}
                        onChange={(e) => setCloneEnvironment(e.target.value as PolicyEnvironment)}
                        className="mt-1 w-full bg-white text-xs"
                      >
                        <option value="lower-env">{formatPolicyEnvironment('lower-env')}</option>
                        <option value="prod-analytics">
                          {formatPolicyEnvironment('prod-analytics')}
                        </option>
                      </Select>
                    </label>
                    <label className="block text-[11px] font-medium text-slate-600">
                      Target sink
                      <Select
                        value={cloneSinkId}
                        onChange={(e) => setCloneSinkId(e.target.value)}
                        className="mt-1 w-full bg-white text-xs"
                      >
                        {sinks.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </Select>
                    </label>
                  </div>
                </div>
                <LiveStatusRegion
                  tone="success"
                  bannerTestId="clone-saved-version-note"
                  icon={
                    <CircleCheck
                      className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700"
                      aria-hidden="true"
                    />
                  }
                  message={
                    !dirty && cloneSavedSourceVersion !== null && !cloneLock.isPending
                      ? cloneCopyRules
                        ? `Draft v${cloneSavedSourceVersion} was saved on "${policy.name}" and will be copied when you retry.`
                        : `Draft v${cloneSavedSourceVersion} was saved on "${policy.name}". Creating the clone without copying rules will start it at v0.`
                      : null
                  }
                  className="mt-3 rounded-lg bg-emerald-50/80 px-3 py-2 text-xs font-normal"
                />
                <FormErrorSummary error={cloneError} className="mt-3" />
                <div
                  className={`mt-3.5 flex flex-wrap items-center gap-3 border-t border-slate-200/80 pt-3 ${
                    dirty ? 'justify-end' : 'justify-between'
                  }`}
                >
                  {!dirty &&
                    (() => {
                      const cloneSourceVersion =
                        cloneSavedSourceVersion ??
                        (policy.latest_version > 0 ? policy.latest_version : null);
                      const canLinkAsChild =
                        !policy.parent_policy_id && policy.latest_approved_version !== null;
                      return (
                        <div className="flex flex-col gap-1.5">
                          {canLinkAsChild && (
                            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-800">
                              <Checkbox
                                checked={cloneLinkAsChild}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setCloneLinkAsChild(checked);
                                  if (checked) setCloneCopyRules(true);
                                }}
                              />
                              <span>
                                Inherit rules from parent (linked child policy from approved v
                                {policy.latest_approved_version})
                              </span>
                            </label>
                          )}
                          {cloneSourceVersion !== null ? (
                            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                              <Checkbox
                                checked={cloneLinkAsChild || cloneCopyRules}
                                disabled={cloneLinkAsChild}
                                onChange={(e) => setCloneCopyRules(e.target.checked)}
                              />
                              <span>
                                Copy v{cloneSourceVersion} allow-list and column rules as draft v1
                              </span>
                            </label>
                          ) : (
                            <span className="text-xs text-slate-500">
                              Source policy has no versions yet; clone will start at v0.
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  <div className="flex items-center gap-2">
                    <OutlinedButton
                      disabled={cloneLock.isPending || clonePolicy.isPending}
                      onClick={cloneDisclosure.close}
                      size="sm"
                    >
                      Cancel
                    </OutlinedButton>
                    <ActionButton
                      type="submit"
                      pending={cloneLock.isPending || clonePolicy.isPending}
                      pendingLabel={createVersion.isPending ? 'Saving & cloning…' : 'Cloning…'}
                      size="sm"
                    >
                      Create Clone
                    </ActionButton>
                  </div>
                </div>
              </form>
            </div>
          )}

          {detachDisclosure.open && (
            <div {...detachDisclosure.panelProps}>
              <div
                role="region"
                aria-label="Detach from parent confirmation"
                className="mt-4 rounded-xl border border-amber-300 bg-amber-50/70 p-4 space-y-3"
              >
                <div className="flex items-start gap-2.5 text-xs text-amber-950">
                  <Unlink className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                  <div>
                    <p className="font-semibold">
                      Detach &ldquo;{policy.name}&rdquo; from{' '}
                      {policy.parent_policy_name ?? 'its parent policy'}?
                    </p>
                    <p className="mt-0.5 text-amber-900">
                      This converts the policy into a standalone policy. Existing rules stay in
                      place, but future parent updates and parent locks will no longer apply.
                    </p>
                  </div>
                </div>
                {dirty && (
                  <div
                    data-testid="detach-dirty-warning"
                    className="flex items-start gap-2 rounded-lg border border-amber-400/80 bg-amber-100/70 px-3 py-2 text-xs text-amber-950"
                  >
                    <TriangleExclamationPoint
                      className="mt-0.5 h-4 w-4 shrink-0 text-amber-800"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="font-semibold">You have unsaved draft edits</p>
                      <p className="mt-0.5 text-amber-900">
                        Save or discard your local draft before detaching from the parent policy.
                      </p>
                    </div>
                  </div>
                )}
                {detachError && (
                  <p role="alert" className="text-xs font-medium text-rose-700">
                    {detachError}
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <OutlinedButton
                    disabled={detachPolicy.isPending}
                    onClick={detachDisclosure.close}
                    size="sm"
                  >
                    Cancel
                  </OutlinedButton>
                  <ActionButton
                    tone="primary"
                    size="sm"
                    disabled={dirty}
                    disabledReason={
                      dirty
                        ? 'Save or discard your local draft before detaching from the parent policy.'
                        : undefined
                    }
                    pending={detachPolicy.isPending}
                    pendingLabel="Detaching…"
                    onClick={() => void handleDetachPolicy()}
                  >
                    Confirm detach
                  </ActionButton>
                </div>
              </div>
            </div>
          )}

          {archiveDisclosure.open && (
            <div {...archiveDisclosure.panelProps}>
              <div
                role="region"
                aria-label="Archive policy confirmation"
                className="mt-4 rounded-xl border border-amber-300 bg-amber-50/70 p-4 space-y-3"
              >
                <div className="flex items-start gap-2.5 text-xs text-amber-950">
                  <Archive className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                  <div>
                    <p className="font-semibold">Archive &ldquo;{policy.name}&rdquo;?</p>
                    <p className="mt-0.5 text-amber-900">
                      The policy will be hidden from the active sidebar and pipeline selectors while
                      preserving all historical versions, approvals, and runs. You can restore it
                      later via &ldquo;Show archived&rdquo;.
                    </p>
                  </div>
                </div>
                {dirty && (
                  <div
                    data-testid="archive-dirty-warning"
                    className="flex items-start gap-2 rounded-lg border border-amber-400/80 bg-amber-100/70 px-3 py-2 text-xs text-amber-950"
                  >
                    <TriangleExclamationPoint
                      className="mt-0.5 h-4 w-4 shrink-0 text-amber-800"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="font-semibold">You have unsaved draft edits</p>
                      <p className="mt-0.5 text-amber-900">
                        Save your local edits as draft v{policy.latest_version + 1} before
                        archiving, or discard them to archive with the last saved rules.
                      </p>
                    </div>
                  </div>
                )}
                {archiveError && (
                  <p role="alert" className="text-xs font-medium text-rose-700">
                    {archiveError}
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <OutlinedButton
                    disabled={archiveModePending !== null}
                    onClick={archiveDisclosure.close}
                    size="sm"
                  >
                    Cancel
                  </OutlinedButton>
                  {dirty ? (
                    <>
                      <ActionButton
                        tone="outlined"
                        disabled={archiveModePending !== null && archiveModePending !== 'discard'}
                        pending={archiveModePending === 'discard'}
                        pendingLabel="Archiving…"
                        onClick={() => void handleConfirmArchive('discard')}
                        size="sm"
                      >
                        Discard draft &amp; archive
                      </ActionButton>
                      <ActionButton
                        disabled={archiveModePending !== null && archiveModePending !== 'save'}
                        pending={archiveModePending === 'save'}
                        pendingLabel={
                          createVersion.isPending ? 'Saving & archiving…' : 'Archiving…'
                        }
                        onClick={() => void handleConfirmArchive('save')}
                        size="sm"
                      >
                        Save as v{policy.latest_version + 1} &amp; archive
                      </ActionButton>
                    </>
                  ) : (
                    <ActionButton
                      pending={archiveModePending === 'clean' || archivePolicy.isPending}
                      pendingLabel="Archiving…"
                      onClick={() => void handleConfirmArchive('clean')}
                      size="sm"
                    >
                      Confirm Archive
                    </ActionButton>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
        {versionQuery.error && (
          <QueryErrorBanner
            error={versionQuery.error}
            title="Unable to load policy version."
            onRetry={() => void versionQuery.refetch()}
            isRetrying={versionQuery.isFetching}
          />
        )}
      </div>

      {isViewingHistory && selectedVersionNumber !== null && (
        <section
          aria-label="Historical version notice"
          data-testid="historical-version-banner"
          className="rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs text-indigo-950 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2">
            <RotateCcwClock className="h-4 w-4 text-indigo-700 shrink-0" aria-hidden="true" />
            <span>
              Viewing historical version{' '}
              <strong className="font-mono">v{selectedVersionNumber}</strong> in read-only mode.
              {dirty && (
                <>
                  {' '}
                  Your unsaved local edits on{' '}
                  <strong className="font-mono">v{policy.latest_version}</strong> are preserved.
                </>
              )}
            </span>
          </div>
          <OutlinedButton tone="primary" onClick={() => setSelectedVersionNumber(null)} size="sm">
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            Return to latest (v{policy.latest_version})
          </OutlinedButton>
        </section>
      )}

      {showBaselineDiff && (
        <section
          id={baselineDiffPanelId}
          aria-label="Approved baseline comparison"
          data-testid="policy-baseline-diff"
          className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 shadow-xs space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-600">
              <GitCompare className="h-4 w-4 text-indigo-600" aria-hidden="true" />
              <span>
                {latestApprovedVersion
                  ? `Diff approved v${latestApprovedVersion.version} -> ${
                      isViewingHistory
                        ? `v${selectedVersionNumber}`
                        : dirty
                          ? 'current draft'
                          : `v${policy.latest_version}`
                    }`
                  : 'Initial version'}
              </span>
            </div>
            {!latestApprovedVersion && (
              <span className="text-xs text-slate-600">
                No approved version yet — all active rules appear as added.
              </span>
            )}
          </div>
          <LoadingStatus
            active={Boolean(latestApprovedVersion && baselineVersionQuery.isLoading)}
            as="p"
            className="text-xs text-slate-600"
          >
            {latestApprovedVersion
              ? `Loading approved baseline v${latestApprovedVersion.version}…`
              : null}
          </LoadingStatus>
          {latestApprovedVersion && baselineVersionQuery.isLoading ? null : latestApprovedVersion &&
            baselineVersionQuery.error ? (
            <QueryErrorBanner
              error={baselineVersionQuery.error}
              title={`Unable to load approved baseline v${latestApprovedVersion.version}.`}
              onRetry={() => void baselineVersionQuery.refetch()}
              isRetrying={baselineVersionQuery.isFetching}
            />
          ) : (
            <ErrorBoundary
              title="Unable to load policy diff."
              description="Something went wrong while loading the baseline comparison. Your policy edits are still intact."
              onReset={() => {
                PolicyDiffTable.reset();
              }}
            >
              <Suspense
                fallback={
                  <LoadingStatus as="p" className="text-xs text-slate-600">
                    Loading policy diff…
                  </LoadingStatus>
                }
              >
                <PolicyDiffTable
                  key={`${policy.id}:${latestApprovedVersion?.id ?? 'initial'}:${
                    isViewingHistory
                      ? `v${selectedVersionNumber}`
                      : dirty
                        ? `draft-v${policy.latest_version}`
                        : `v${policy.latest_version}`
                  }`}
                  entries={baselineDiff}
                  ariaLabel={
                    latestApprovedVersion
                      ? `${policy.name} diff against approved v${latestApprovedVersion.version}`
                      : `${policy.name} initial version diff`
                  }
                  keyPrefix={`${policy.id}:${latestApprovedVersion?.id ?? 'initial'}:${
                    isViewingHistory
                      ? `v${selectedVersionNumber}`
                      : dirty
                        ? `draft-v${policy.latest_version}`
                        : `v${policy.latest_version}`
                  }`}
                  beforeLabel={
                    latestApprovedVersion
                      ? `Approved v${latestApprovedVersion.version}`
                      : 'Baseline'
                  }
                  afterLabel={
                    isViewingHistory
                      ? `v${selectedVersionNumber}`
                      : dirty
                        ? 'Current draft'
                        : `v${policy.latest_version}`
                  }
                  emptyMessage={
                    latestApprovedVersion
                      ? `No differences from approved v${latestApprovedVersion.version}.`
                      : 'No tables or columns configured yet.'
                  }
                />
              </Suspense>
            </ErrorBoundary>
          )}
        </section>
      )}

      {viewedApprovals.length > 0 && (
        <section
          aria-label="Version review decisions"
          data-testid="policy-decision-banner"
          className="space-y-2"
        >
          {viewedApprovals.map((approval) => {
            const isRejected = approval.decision === 'rejected';
            const reviewerLabel = formatActorName(
              {
                id: approval.approver_id,
                displayName: approval.approver_display_name,
                username: approval.approver_username,
              },
              user.id,
            );
            return (
              <div
                key={approval.id}
                className={`rounded-xl border px-4 py-3 text-xs flex flex-wrap items-start justify-between gap-3 ${
                  isRejected
                    ? 'border-rose-200 bg-rose-50 text-rose-950'
                    : 'border-emerald-200 bg-emerald-50 text-emerald-950'
                }`}
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  {isRejected ? (
                    <CircleX className="h-4 w-4 text-rose-700 shrink-0 mt-0.5" aria-hidden="true" />
                  ) : (
                    <CircleCheck
                      className="h-4 w-4 text-emerald-700 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                  )}
                  <div className="space-y-0.5 min-w-0">
                    <div>
                      <span
                        className={`font-semibold capitalize ${
                          isRejected ? 'text-rose-800' : 'text-emerald-800'
                        }`}
                      >
                        {approval.decision}
                      </span>{' '}
                      by <strong>{reviewerLabel}</strong>
                    </div>
                    {approval.comment ? (
                      <p className="text-slate-800">“{approval.comment}”</p>
                    ) : (
                      <p className="text-slate-600">No review comment recorded.</p>
                    )}
                  </div>
                </div>
                <span className="font-mono text-[11px] text-slate-600 shrink-0">
                  {formatTimestamp(approval.created_at)}
                </span>
              </div>
            );
          })}
        </section>
      )}

      {!isViewingHistory && hasConflict && latest && editState && (
        <section
          aria-label="Policy version conflict"
          data-testid="policy-conflict-banner"
          className="rounded-xl border border-amber-600 bg-amber-50 px-4 py-3.5 text-amber-900 space-y-3"
        >
          <div className="flex items-start gap-2.5">
            <TriangleExclamationPoint
              className="h-4 w-4 shrink-0 mt-0.5 text-amber-700"
              aria-hidden="true"
            />
            <div role="alert" className="min-w-0 flex-1 space-y-1 text-xs">
              <p className="font-semibold text-sm text-amber-900">
                Newer version v{latest.version} is available
              </p>
              <p>
                Version <span className="font-mono font-semibold">v{latest.version}</span> was saved
                while you were editing{' '}
                <span className="font-mono font-semibold">v{editState.baseVersionNumber}</span>.
                Your local edits have been preserved.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <OutlinedButton
              aria-expanded={showConflictDiff}
              aria-controls={showConflictDiff ? conflictDiffId : undefined}
              onClick={() => setShowConflictDiff((v) => !v)}
            >
              <GitCompare className="h-3.5 w-3.5" aria-hidden="true" />
              {showConflictDiff ? 'Hide comparison' : 'Compare changes'}
            </OutlinedButton>
            <ActionButton
              disabled={!editable}
              pending={createVersion.isPending}
              pendingLabel="Saving…"
              onClick={saveVersion}
              icon={<Save className="h-3.5 w-3.5" aria-hidden="true" />}
            >
              Save my edits as v{policy.latest_version + 1}
            </ActionButton>
            <OutlinedButton disabled={createVersion.isPending} onClick={reloadLatestVersion}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Reload v{latest.version}
            </OutlinedButton>
          </div>

          {showConflictDiff && (
            <ScrollableRegion
              id={conflictDiffId}
              ariaLabel="Policy conflict diff table"
              data-testid="policy-conflict-diff"
              className="rounded-lg border border-amber-600 bg-white"
            >
              {conflictDiff.length === 0 ? (
                <p className="px-3.5 py-2.5 text-xs text-slate-600">
                  No differences between your local draft and v{latest.version}.
                </p>
              ) : (
                <table
                  aria-label="Policy conflict diff"
                  className="min-w-full divide-y divide-slate-200 text-left text-xs"
                >
                  <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <tr>
                      <th scope="col" className="px-3 py-2">
                        Change
                      </th>
                      <th scope="col" className="px-3 py-2">
                        Table
                      </th>
                      <th scope="col" className="px-3 py-2">
                        Target
                      </th>
                      <th scope="col" className="px-3 py-2">
                        Server v{latest.version}
                      </th>
                      <th scope="col" className="px-3 py-2">
                        Your draft
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {conflictDiff.map((entry, idx) => (
                      <tr key={`${entry.table}-${entry.target}-${idx}`}>
                        <td className="px-3 py-2 font-semibold capitalize text-slate-800">
                          {entry.changeType}
                        </td>
                        <td className="px-3 py-2 font-mono text-slate-900">{entry.table}</td>
                        <td className="px-3 py-2 font-mono text-slate-700">{entry.target}</td>
                        <td className="px-3 py-2 font-mono text-rose-800 bg-rose-50/40">
                          {entry.before ?? '—'}
                        </td>
                        <td className="px-3 py-2 font-mono text-emerald-900 bg-emerald-50/40">
                          {entry.after ?? '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </ScrollableRegion>
          )}
        </section>
      )}

      <PrivacyHubSummaryStrip
        summary={privacySummary}
        isLoading={privacySummaryQuery.isLoading || !privacySummaryReady}
        isFetching={privacySummaryQuery.isFetching}
        isSyncingCoverage={isSyncingCoverage}
        error={privacySummaryQuery.error}
        onRetry={() => void privacySummaryQuery.refetch()}
        atRiskOnly={atRiskOnly}
        onToggleAtRiskOnly={() => setAtRiskOnly((v) => !v)}
        onOpenRecommendations={openRecommendationsDrawer}
        recommendationsButtonRef={recommendationsTriggerRef}
        onExportCsv={() => {
          if (!resolvedPrivacySummary) return;
          const { summary, versionLabel, isDraft } = resolvedPrivacySummary;
          const activeDef = isViewingHistory ? viewedDefinition : dirty ? draft : latestDefinition;
          const summaryForExport = enrichPrivacySummaryComments(summary, activeDef);
          triggerBlobDownload(
            formatPrivacyReportCsv(summaryForExport, {
              policyName: policy.name,
              versionLabel,
              isDraft,
            }),
            `privacy-report-${policy.id.slice(0, 8)}-${versionLabel}.csv`,
            'text/csv; charset=utf-8',
          );
        }}
        onExportJson={() => {
          if (!resolvedPrivacySummary) return;
          const { summary, versionLabel, isDraft } = resolvedPrivacySummary;
          const activeDef = isViewingHistory ? viewedDefinition : dirty ? draft : latestDefinition;
          const summaryForExport = enrichPrivacySummaryComments(summary, activeDef);
          triggerBlobDownload(
            formatPrivacyReportJson(summaryForExport, {
              policyName: policy.name,
              versionLabel,
              isDraft,
            }),
            `privacy-report-${policy.id.slice(0, 8)}-${versionLabel}.json`,
            'application/json; charset=utf-8',
          );
        }}
        canAuthor={canAuthor}
      />

      <SubsettingPanel
        key={`${policy.id}:${(isViewingHistory ? viewedVersion?.id : latest?.id) ?? `v${viewedVersionNumber}`}`}
        policyId={policy.id}
        snapshotId={snapshot?.id ?? null}
        snapshotReady={snapshotsReady}
        tables={subsettingTables}
        catalogTables={catalogTables}
        subsetting={displayedDefinition.subsetting}
        policyVirtualForeignKeys={displayedDefinition.virtual_foreign_keys}
        editable={editable}
        onChange={updateSubsetting}
        onChangePolicyVirtualForeignKeys={updatePolicyVirtualForeignKeys}
        onMigrateLegacyVirtualForeignKey={updateSubsettingAndPolicyVirtualForeignKeys}
        predicateFocusRequest={pendingSubsetPredicateFocus}
      />

      {!isViewingHistory &&
        (orphanedPolicyVirtualFks.length > 0 || orphanedLegacyVirtualFks.length > 0) && (
          <section
            aria-label="Orphaned virtual foreign keys warning"
            data-testid="orphaned-virtual-fks-banner"
            className="rounded-xl border border-amber-600 bg-amber-50 px-4 py-3 text-amber-900 space-y-2.5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <TriangleExclamationPoint
                  className="h-4 w-4 shrink-0 mt-0.5 text-amber-700"
                  aria-hidden="true"
                />
                <div role="alert" className="min-w-0 space-y-1 text-xs">
                  <p className="font-semibold text-amber-900">
                    Orphaned virtual foreign{' '}
                    {orphanedPolicyVirtualFks.length + orphanedLegacyVirtualFks.length === 1
                      ? 'key'
                      : 'keys'}{' '}
                    will block policy save
                  </p>
                  <p>
                    {orphanedPolicyVirtualFks.length + orphanedLegacyVirtualFks.length} configured
                    virtual foreign{' '}
                    {orphanedPolicyVirtualFks.length + orphanedLegacyVirtualFks.length === 1
                      ? 'key references'
                      : 'keys reference'}{' '}
                    {orphanedVirtualFkMissingTables.length === 1
                      ? 'an unchecked table'
                      : 'unchecked tables'}{' '}
                    (
                    <span className="font-mono font-semibold">
                      {orphanedVirtualFkMissingTables.join(', ')}
                    </span>
                    ). Re-include the{' '}
                    {orphanedVirtualFkMissingTables.length === 1 ? 'table' : 'tables'} or remove the
                    affected{' '}
                    {orphanedPolicyVirtualFks.length + orphanedLegacyVirtualFks.length === 1
                      ? 'edge'
                      : 'edges'}{' '}
                    before saving.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <OutlinedButton
                  tone="warning"
                  size="sm"
                  onClick={(e) => openVirtualFksModal(e.currentTarget)}
                >
                  <LinkHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                  Open Virtual Foreign Keys
                </OutlinedButton>
                {editable && orphanedPolicyVirtualFks.length > 0 && (
                  <ActionButton
                    tone="outlined-danger"
                    size="sm"
                    onClick={handleRemoveOrphanedVirtualFks}
                    icon={<Trash className="h-3.5 w-3.5" aria-hidden="true" />}
                  >
                    Remove affected {orphanedPolicyVirtualFks.length === 1 ? 'edge' : 'edges'}
                  </ActionButton>
                )}
              </div>
            </div>
          </section>
        )}

      <div className="grid grid-cols-1 2xl:grid-cols-12 gap-4">
        <section
          aria-label="Table allow-list"
          className="2xl:col-span-4 min-w-0 rounded-xl border border-slate-200 bg-white shadow-xs self-start"
        >
          <div className="border-b border-slate-200 px-4 py-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-slate-900">Tables</h3>
                <p className="text-[11px] text-slate-500 truncate">
                  {snapshotsQuery.isLoading
                    ? 'Loading snapshots…'
                    : snapshotsQuery.error
                      ? 'Unable to load snapshots'
                      : snapshot
                        ? `From ${snapshot.snapshot_key}`
                        : 'No snapshot discovered for this source'}
                </p>
              </div>
              {allTableKeys.length > 0 && (
                <button
                  type="button"
                  aria-pressed={editorViewMode === 'all-columns'}
                  onClick={() => {
                    setActiveSimilarityFilter(null);
                    setEditorViewMode((m) => (m === 'all-columns' ? 'table' : 'all-columns'));
                  }}
                  className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                    editorViewMode === 'all-columns'
                      ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                      : 'border border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  All Columns
                </button>
              )}
            </div>
            {allTableKeys.length > 0 && (
              <div className="space-y-2">
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400"
                    aria-hidden="true"
                  />
                  <TextInput
                    type="search"
                    aria-label="Filter tables"
                    value={tableSearch}
                    onChange={(e) => setTableSearch(e.target.value)}
                    placeholder="Search schema or table…"
                    className="w-full rounded-md pl-8 pr-2.5 py-1 text-xs"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    role="group"
                    aria-label="Table mode filters"
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    {TABLE_MODE_FILTER_OPTIONS.map((option) => {
                      const active = tableModeFilter === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setTableModeFilter(option.value)}
                          className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors cursor-pointer ${
                            active
                              ? 'border-indigo-600 bg-indigo-100 font-semibold text-indigo-900'
                              : 'border-outline bg-white font-medium text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                  <div
                    data-testid="policy-table-match-count"
                    className="text-[11px] text-slate-500 tabular-nums"
                  >
                    Showing {formatNumber(filteredTableKeys.length)} of{' '}
                    {formatNumber(allTableKeys.length)}{' '}
                    {allTableKeys.length === 1 ? 'table' : 'tables'}
                  </div>
                </div>
                <BulkTableActionBar
                  editable={editable}
                  selectedCount={effectiveSelectedTableKeys.size}
                  selectedIncludedCount={selectedIncludedCount}
                  selectedExcludedCount={selectedExcludedCount}
                  bulkMode={bulkTableMode}
                  onChangeBulkMode={setBulkTableMode}
                  autoIncludeExcluded={autoIncludeExcludedTables}
                  onChangeAutoIncludeExcluded={setAutoIncludeExcludedTables}
                  onBulkInclude={handleBulkIncludeTables}
                  onBulkExclude={handleBulkExcludeTables}
                  onBulkApplyMode={handleBulkApplyTableMode}
                />
              </div>
            )}
          </div>
          <AsyncSection
            isLoading={snapshotsQuery.isLoading || (Boolean(snapshot) && catalogQuery.isLoading)}
            error={snapshotsQuery.error ?? catalogQuery.error}
            isEmpty={visibleTableKeys.length === 0}
            onRetry={() =>
              void (snapshotsQuery.error ? snapshotsQuery.refetch() : catalogQuery.refetch())
            }
            isRetrying={snapshotsQuery.error ? snapshotsQuery.isFetching : catalogQuery.isFetching}
            loadingLabel={
              snapshotsQuery.isLoading ? 'Loading snapshots…' : 'Loading catalog tables…'
            }
            loadingVariant="compact"
            loadingCount={6}
            loadingClassName="p-3"
            errorTitle={
              snapshotsQuery.error
                ? 'Unable to load source snapshots.'
                : 'Unable to load snapshot catalog.'
            }
            errorClassName="p-3"
            empty={
              <div className="p-3">
                <EmptyState
                  compact
                  title={
                    atRiskOnly && allTableKeys.length > 0
                      ? 'No at-risk tables'
                      : snapshot
                        ? 'No tables in this snapshot'
                        : 'No snapshot discovered'
                  }
                  description={
                    atRiskOnly && allTableKeys.length > 0
                      ? 'All included tables have zero unprotected sensitive columns.'
                      : snapshot
                        ? 'This snapshot has no cataloged tables yet.'
                        : 'Scan this source connection to discover tables for policy authoring.'
                  }
                />
              </div>
            }
          >
            <PolicyTableSidebarList
              filteredTableKeys={filteredTableKeys}
              tableSearch={tableSearch}
              atRiskOnly={atRiskOnly}
              tableModeFilter={tableModeFilter}
              includedTableModeByKey={includedTableModeByKey}
              unresolvedDriftSummaryByTable={unresolvedDriftSummaryByTable}
              tablePrivacyByRef={tablePrivacyByRef}
              activeTableKey={editorViewMode === 'table' ? activeKey : null}
              editable={editable}
              policyInheritanceByColumn={isLinkedChild ? effectivePolicyOriginsByColumn : undefined}
              selectedTableKeys={effectiveSelectedTableKeys}
              onSelectedTableKeysChange={setSelectedTableKeys}
              onToggleTable={toggleTable}
              onSelectTable={handleSelectTable}
            />
          </AsyncSection>
        </section>

        <div className="2xl:col-span-8 min-w-0 space-y-4">
          {editorViewMode === 'all-columns' ? (
            <AllColumnsRuleEditor
              allTableKeys={allTableKeys}
              tables={displayedDefinition.tables}
              catalogTables={catalogTables}
              unresolvedDriftByTable={unresolvedDriftByTable}
              environment={policy.environment}
              editable={editable}
              canPreview={canPreview}
              previewTarget={previewTarget}
              paramTarget={paramTarget}
              transformPresets={transformPresets}
              presetsQueryStatus={presetsQueryStatus}
              atRiskOnly={atRiskOnly}
              tablePrivacyByRef={tablePrivacyByRef}
              similarityByColumnKey={similarityByColumnKey}
              activeSimilarityFilter={activeSimilarityFilter}
              similarityPivotVersion={similarityPivotVersion}
              onFilterSimilarColumns={handleFilterSimilarColumns}
              onClearSimilarityFilter={handleClearSimilarityFilter}
              fkInheritanceByColumn={fkInheritanceByColumn}
              keyRoleByColumn={keyRoleByColumn}
              virtualFkCount={effectiveVirtualFks.length}
              showInheritedFks={showInheritedFks}
              onChangeShowInheritedFks={setShowInheritedFks}
              onOpenVirtualFks={openVirtualFksModal}
              onOverrideFkInheritance={handleOverrideFkInheritance}
              onRevertFkInheritance={handleRevertFkInheritance}
              isLinkedChild={isLinkedChild}
              policyInheritanceByColumn={isLinkedChild ? effectivePolicyOriginsByColumn : undefined}
              onRevertPolicyInheritance={isLinkedChild ? handleRevertPolicyInheritance : undefined}
              onPreviewColumn={handlePreviewColumnForTable}
              onConfigureColumn={handleConfigureColumnForTable}
              onSelectTable={handleSelectTable}
              onOpenKeys={onOpenKeys}
              onUpdateTables={updateBulkColumns}
            />
          ) : activeKey && activeRule ? (
            <TableRuleEditor
              key={activeKey}
              policyId={policy.id}
              whereFilterFocusToken={
                pendingFilterFocus?.tableKey === activeKey ? pendingFilterFocus.token : 0
              }
              rowRuleFocusToken={
                pendingRowRuleFocus?.tableKey === activeKey ? pendingRowRuleFocus.token : 0
              }
              snapshotId={snapshot?.id ?? null}
              sourceConnection={sourceConnection}
              onOpenConnection={handleOpenSourceConnection}
              canAuthor={canAuthor}
              rule={activeRule}
              catalog={activeCatalog}
              allTables={displayedDefinition.tables}
              catalogTables={catalogTableByKey}
              jsonSchemasByColumn={jsonSchemaByColumnKey}
              virtualForeignKeys={effectiveVirtualFks}
              unresolvedChanges={unresolvedDriftByTable.get(activeKey) ?? []}
              environment={policy.environment}
              editable={editable}
              canPreview={canPreview}
              previewColumn={activePreviewColumn?.column ?? null}
              atRiskOnly={atRiskOnly}
              atRiskColumnNames={activeAtRiskColumns}
              similarityByColumnKey={similarityByColumnKey}
              onFilterSimilarColumns={handleFilterSimilarColumns}
              fkInheritanceByColumn={fkInheritanceByColumn}
              keyRoleByColumn={keyRoleByColumn}
              virtualFkCount={effectiveVirtualFks.length}
              showInheritedFks={showInheritedFks}
              onChangeShowInheritedFks={setShowInheritedFks}
              onOpenVirtualFks={openVirtualFksModal}
              onOverrideFkInheritance={handleOverrideFkInheritance}
              onRevertFkInheritance={handleRevertFkInheritance}
              isLinkedChild={isLinkedChild}
              policyInheritanceByColumn={isLinkedChild ? effectivePolicyOriginsByColumn : undefined}
              onRevertPolicyInheritance={isLinkedChild ? handleRevertPolicyInheritance : undefined}
              activeParamColumn={activeParamColumn?.column ?? null}
              activeOverrideTarget={
                overrideTarget && overrideTarget.tableKey === activeKey
                  ? { rowRuleIndex: overrideTarget.rowRuleIndex, column: overrideTarget.column }
                  : null
              }
              transformPresets={transformPresets}
              presetsQueryStatus={presetsQueryStatus}
              onPreviewColumn={handlePreviewColumn}
              onConfigureColumn={handleConfigureColumn}
              onConfigureRowOverride={handleConfigureRowOverride}
              onOpenKeys={onOpenKeys}
              onManagePresets={
                onNavigate ? () => void onNavigate({ screen: 'presets', params: {} }) : undefined
              }
              onDeleteRowRule={(nextRule, ruleLabel, deletedRowIndex) =>
                deleteRowRule(activeKey, nextRule, ruleLabel, deletedRowIndex)
              }
              onChange={(next) =>
                update((tables) => tables.map((t) => (tableKey(t) === activeKey ? next : t)))
              }
            />
          ) : (
            <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-500">
              {activeKey
                ? `${activeKey} is not in the allow-list, so nothing from it is read.`
                : 'Select a table.'}
            </div>
          )}
        </div>
      </div>

      {previewRule && activePreviewColumn && (
        <LazyPolicyDialog
          loader={ColumnPreviewDrawer}
          title="Unable to open Column preview"
          description="Something went wrong while opening the column preview drawer. Your unsaved policy edits are still intact."
          chunkDescription="The column preview drawer could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
          loadingLabel="Loading column preview…"
          returnFocusRef={previewTriggerRef}
          onClose={handleClosePreview}
        >
          <ColumnPreviewDrawer
            key={`${policy.id}:${tableKey(previewRule)}:${activePreviewColumn.column}`}
            policyId={policy.id}
            snapshotId={snapshot?.id ?? null}
            tableRule={previewRule}
            columnRule={activePreviewColumn}
            onClose={handleClosePreview}
          />
        </LazyPolicyDialog>
      )}

      {paramRule && activeParamColumn && activeParamColumn.action === 'template' && (
        <LazyPolicyDialog
          loader={TemplateEditorDrawer}
          title="Unable to open Template editor"
          description="Something went wrong while opening the template editor drawer. Your unsaved policy edits are still intact."
          chunkDescription="The template editor drawer could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
          loadingLabel="Loading template editor…"
          returnFocusRef={paramTriggerRef}
          onClose={handleCloseParams}
        >
          <TemplateEditorDrawer
            key={`${policy.id}:${tableKey(paramRule)}:${activeParamColumn.column}:template`}
            policyId={policy.id}
            snapshotId={snapshot?.id ?? null}
            environment={policy.environment}
            tableRule={paramRule}
            columnRule={activeParamColumn}
            catalogClassifications={paramCatalogClassifications}
            editable={editable && paramRule.mode !== 'preserve_destination'}
            canPreview={canPreview}
            onApply={applyParamColumnRulePatch}
            onClose={handleCloseParams}
            returnFocusRef={paramTriggerRef}
          />
        </LazyPolicyDialog>
      )}

      {paramRule &&
        activeParamColumn &&
        (activeParamColumn.action === 'algebraic' ||
          activeParamColumn.action === 'cross_table_sum') && (
          <LazyPolicyDialog
            loader={NumericRuleDrawer}
            title="Unable to open Numeric rule editor"
            description="Something went wrong while opening the numeric rule drawer. Your unsaved policy edits are still intact."
            chunkDescription="The numeric rule drawer could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
            loadingLabel="Loading numeric rule editor…"
            returnFocusRef={paramTriggerRef}
            onClose={handleCloseParams}
          >
            <NumericRuleDrawer
              key={`${policy.id}:${tableKey(paramRule)}:${activeParamColumn.column}:numeric`}
              policyId={policy.id}
              snapshotId={snapshot?.id ?? null}
              environment={policy.environment}
              tableRule={paramRule}
              columnRule={activeParamColumn}
              allTables={displayedDefinition.tables}
              catalogTables={catalogTableByKey}
              virtualForeignKeys={[
                ...(displayedDefinition.virtual_foreign_keys ?? []),
                ...(displayedDefinition.subsetting?.virtual_foreign_keys ?? []),
              ]}
              catalogClassifications={paramCatalogClassifications}
              editable={editable && paramRule.mode !== 'preserve_destination'}
              canPreview={canPreview}
              onApply={applyParamColumnRulePatch}
              onClose={handleCloseParams}
              returnFocusRef={paramTriggerRef}
            />
          </LazyPolicyDialog>
        )}

      {paramRule &&
        activeParamColumn &&
        (activeParamColumn.action === 'geo' || paramTarget?.forceGeo) && (
          <LazyPolicyDialog
            loader={GeoRuleDrawer}
            title="Unable to open Geo rule editor"
            description="Something went wrong while opening the Geo rule drawer. Your unsaved policy edits are still intact."
            chunkDescription="The Geo rule drawer could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
            loadingLabel="Loading Geo rule editor…"
            returnFocusRef={paramTriggerRef}
            onClose={handleCloseParams}
          >
            <GeoRuleDrawer
              key={`${policy.id}:${tableKey(paramRule)}:${activeParamColumn.column}:geo`}
              policyId={policy.id}
              snapshotId={snapshot?.id ?? null}
              environment={policy.environment}
              tableRule={paramRule}
              columnRule={activeParamColumn}
              catalogTable={catalogTableByKey.get(tableKey(paramRule))}
              catalogClassifications={paramCatalogClassifications}
              editable={editable && paramRule.mode !== 'preserve_destination'}
              canPreview={canPreview}
              onApplyPair={applyParamColumnRulePairPatch}
              onClose={handleCloseParams}
              returnFocusRef={paramTriggerRef}
            />
          </LazyPolicyDialog>
        )}

      {paramRule &&
        activeParamColumn &&
        !paramTarget?.forceGeo &&
        activeParamColumn.action !== 'template' &&
        activeParamColumn.action !== 'algebraic' &&
        activeParamColumn.action !== 'cross_table_sum' &&
        activeParamColumn.action !== 'geo' && (
          <LazyPolicyDialog
            loader={TransformPresetDrawer}
            title="Unable to open Transform parameters"
            description="Something went wrong while opening the transform parameters drawer. Your unsaved policy edits are still intact."
            chunkDescription="The transform parameters drawer could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
            loadingLabel="Loading transform parameters…"
            returnFocusRef={paramTriggerRef}
            onClose={handleCloseParams}
          >
            <TransformPresetDrawer
              key={`${policy.id}:${tableKey(paramRule)}:${activeParamColumn.column}`}
              policyId={policy.id}
              snapshotId={snapshot?.id ?? null}
              environment={policy.environment}
              tableRule={paramRule}
              columnRule={activeParamColumn}
              catalogColumns={catalogTableByKey.get(tableKey(paramRule))?.columns.map((c) => ({
                name: c.name,
                dataType: c.logical_type,
                classification: (c.classification_label as ClassificationLabel | null) ?? null,
              }))}
              catalogClassifications={paramCatalogClassifications}
              allTables={displayedDefinition.tables}
              catalogTables={catalogTableByKey}
              virtualForeignKeys={effectiveVirtualFks}
              jsonColumnSchema={
                jsonSchemaByColumnKey.get(`${tableKey(paramRule)}:${activeParamColumn.column}`) ??
                null
              }
              presets={transformPresets}
              presetsQueryStatus={presetsQueryStatus}
              editable={editable && paramRule.mode !== 'preserve_destination'}
              canAuthor={canAuthor}
              canPreview={canPreview}
              onUpdateColumn={applyParamColumnRulePatch}
              onRequestGeoEditor={handleRequestParamGeoEditor}
              onClose={handleCloseParams}
              onManagePresets={
                onNavigate ? () => void onNavigate({ screen: 'presets', params: {} }) : undefined
              }
              returnFocusRef={paramTriggerRef}
            />
          </LazyPolicyDialog>
        )}

      {overrideTarget &&
        overrideRule &&
        activeOverrideRowRule &&
        activeOverrideColumn &&
        activeOverrideSpec && (
          <LazyPolicyDialog
            loader={TransformPresetDrawer}
            title="Unable to open Transform parameters"
            description="Something went wrong while opening the conditional override drawer. Your unsaved policy edits are still intact."
            chunkDescription="The transform parameters drawer could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
            loadingLabel="Loading transform parameters…"
            returnFocusRef={overrideTriggerRef}
            onClose={handleCloseOverride}
          >
            <TransformPresetDrawer
              key={`${policy.id}:${tableKey(overrideRule)}:row-${overrideTarget.rowRuleIndex}:${overrideTarget.column}`}
              policyId={policy.id}
              snapshotId={snapshot?.id ?? null}
              environment={policy.environment}
              tableRule={overrideRule}
              columnRule={activeOverrideColumn}
              catalogColumns={catalogTableByKey.get(tableKey(overrideRule))?.columns.map((c) => ({
                name: c.name,
                dataType: c.logical_type,
                classification: (c.classification_label as ClassificationLabel | null) ?? null,
              }))}
              catalogClassifications={overrideCatalogClassifications}
              allTables={displayedDefinition.tables}
              catalogTables={catalogTableByKey}
              virtualForeignKeys={effectiveVirtualFks}
              jsonColumnSchema={
                jsonSchemaByColumnKey.get(
                  `${tableKey(overrideRule)}:${activeOverrideColumn.column}`,
                ) ?? null
              }
              presets={transformPresets}
              presetsQueryStatus={presetsQueryStatus}
              editable={editable && overrideRule.mode !== 'preserve_destination'}
              canAuthor={canAuthor}
              canPreview={canPreview}
              onUpdateColumn={() => {
                // Unused in conditional-override mode; edits are committed via conditionalOverride.onApply.
              }}
              conditionalOverride={{
                rowRuleIndex: overrideTarget.rowRuleIndex,
                predicate: activeOverrideRowRule.when ?? '',
                override: activeOverrideSpec,
                siblingColumns: Object.keys(activeOverrideRowRule.column_overrides ?? {}).filter(
                  (col) => col !== overrideTarget.column,
                ),
                onApply: (nextPredicate: string, nextOverride: RowColumnOverrideSpec) => {
                  if (!editable || overrideRule.mode === 'preserve_destination') return;
                  const targetTableKey = tableKey(overrideRule);
                  const targetRowIdx = overrideTarget.rowRuleIndex;
                  const targetCol = overrideTarget.column;
                  if (
                    isLinkedChild &&
                    isColumnLockedByParent(
                      effectivePolicyOriginsByColumn,
                      targetTableKey,
                      targetCol,
                    )
                  ) {
                    return;
                  }
                  const compacted: RowColumnOverride = compactRowOverride(nextOverride);
                  update((tables) =>
                    tables.map((t) => {
                      if (tableKey(t) !== targetTableKey || t.mode === 'preserve_destination') {
                        return t;
                      }
                      const nextRows = (t.rows ?? []).map((rr, i) => {
                        if (i !== targetRowIdx) return rr;
                        return {
                          ...rr,
                          when: nextPredicate,
                          column_overrides: {
                            ...(rr.column_overrides ?? {}),
                            [targetCol]: compacted,
                          },
                        };
                      });
                      return { ...t, rows: nextRows };
                    }),
                  );
                  setOverrideTarget(null);
                },
              }}
              onClose={handleCloseOverride}
              onManagePresets={
                onNavigate ? () => void onNavigate({ screen: 'presets', params: {} }) : undefined
              }
              returnFocusRef={overrideTriggerRef}
            />
          </LazyPolicyDialog>
        )}

      {historyOpen && (
        <LazyPolicyDialog
          loader={PolicyVersionHistoryDrawer}
          title="Unable to open Version history"
          description="Something went wrong while opening version history. Your unsaved policy edits are still intact."
          chunkDescription="The version history drawer could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
          loadingLabel="Loading version history…"
          returnFocusRef={historyTriggerRef}
          onClose={() => setHistoryOpen(false)}
        >
          <PolicyVersionHistoryDrawer
            open={true}
            policy={policy}
            latest={latest}
            canAuthor={canAuthor && !isArchived}
            canReviewPreSubmit={Boolean(editable && !dirty && latest?.state === 'draft')}
            hasUnsavedChanges={dirty}
            onClose={() => setHistoryOpen(false)}
            onRestoreVersion={handleRestoreVersion}
            onOpenPreSubmitDiff={openPreSubmitDialog}
          />
        </LazyPolicyDialog>
      )}

      {privacySummary && effectiveRecommendationsOpen && (
        <LazyPolicyDialog
          loader={RecommendedRulesDrawer}
          title="Unable to open Recommended rules"
          description="Something went wrong while opening recommended rules. Your unsaved policy edits are still intact."
          chunkDescription="The recommended rules drawer could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
          loadingLabel="Loading recommended rules…"
          returnFocusRef={recommendationsTriggerRef}
          onClose={closeRecommendationsDrawer}
        >
          <RecommendedRulesDrawer
            open={true}
            openKey={recommendationsOpenKey}
            policy={policy}
            snapshotId={snapshot?.id ?? null}
            definition={displayedDefinition}
            summary={privacySummary}
            canAuthor={canAuthor}
            editable={editable}
            canPreview={canPreview}
            isSyncing={isSyncingCoverage}
            onClose={closeRecommendationsDrawer}
            onApplyRules={handleApplyRecommendedRules}
            returnFocusRef={recommendationsTriggerRef}
          />
        </LazyPolicyDialog>
      )}

      {virtualFksModalOpen && (
        <LazyPolicyDialog
          loader={PolicyVirtualForeignKeysModal}
          title="Unable to open Virtual foreign keys"
          description="Something went wrong while opening virtual foreign keys. Your unsaved policy edits are still intact."
          chunkDescription="The virtual foreign keys dialog could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
          loadingTitle="Opening dialog"
          loadingLabel="Loading virtual foreign keys…"
          returnFocusRef={virtualFksTriggerRef}
          onClose={() => setVirtualFksModalOpen(false)}
        >
          <PolicyVirtualForeignKeysModal
            open={true}
            onClose={() => setVirtualFksModalOpen(false)}
            editable={editable}
            catalogTables={catalogTables}
            includedTableModeByKey={includedTableModeByKey}
            policyVirtualFks={displayedDefinition.virtual_foreign_keys ?? []}
            legacySubsettingVirtualFks={displayedDefinition.subsetting?.virtual_foreign_keys ?? []}
            onSavePolicyVirtualFks={updatePolicyVirtualForeignKeys}
          />
        </LazyPolicyDialog>
      )}

      {latest && preSubmitOpen && (
        <LazyPolicyDialog
          loader={PreSubmitDiffDialog}
          title="Unable to open Submit for approval"
          description="Something went wrong while opening the pre-submit review dialog. Your unsaved policy edits are still intact."
          chunkDescription="The pre-submit review dialog could not be loaded after a brief network interruption. Your unsaved policy edits are still intact."
          loadingTitle="Opening dialog"
          loadingLabel="Loading pre-submit review…"
          returnFocusRef={submitButtonRef}
          onClose={() => setPreSubmitOpen(false)}
        >
          <PreSubmitDiffDialog
            open={true}
            policy={policy}
            candidate={latest}
            submitting={submitApprovalLock.isPending || submitVersion.isPending}
            submitError={preSubmitError}
            hasApprover={hasApprover}
            canManageUsers={canManageUsers}
            onOpenUsers={onOpenUsers}
            onClose={() => setPreSubmitOpen(false)}
            onConfirmSubmit={submitForApproval}
          />
        </LazyPolicyDialog>
      )}
    </div>
  );
}

interface TableRuleEditorProps {
  policyId: string;
  whereFilterFocusToken?: number;
  rowRuleFocusToken?: number;
  snapshotId: string | null;
  sourceConnection?: IncrementalSourceConnection | null;
  onOpenConnection?: () => void;
  canAuthor: boolean;
  rule: PolicyTableRule;
  catalog: CatalogTable | undefined;
  allTables?: readonly PolicyTableRule[];
  catalogTables?: ReadonlyMap<string, CatalogTable>;
  jsonSchemasByColumn?: ReadonlyMap<string, JsonColumnSchema>;
  virtualForeignKeys?: readonly PolicyVirtualForeignKey[];
  unresolvedChanges: readonly SchemaChange[];
  environment: PolicyEnvironment;
  editable: boolean;
  canPreview: boolean;
  previewColumn: string | null;
  atRiskOnly?: boolean;
  atRiskColumnNames?: ReadonlySet<string>;
  similarityByColumnKey?: ReadonlyMap<string, RowSimilarityInfo>;
  onFilterSimilarColumns?: (similarity: RowSimilarityInfo) => void;
  fkInheritanceByColumn?: ReadonlyMap<string, ColumnFkInheritanceDto>;
  keyRoleByColumn?: ReadonlyMap<string, ColumnKeyRole>;
  virtualFkCount?: number;
  showInheritedFks?: boolean;
  onChangeShowInheritedFks?: (next: boolean) => void;
  onOpenVirtualFks?: (trigger?: HTMLButtonElement | null) => void;
  onOverrideFkInheritance?: (
    tableKey: string,
    columnName: string,
    inheritance: ColumnFkInheritanceDto,
  ) => void;
  onRevertFkInheritance?: (tableKey: string, columnName: string) => void;
  isLinkedChild?: boolean;
  policyInheritanceByColumn?: ReadonlyMap<string, PolicyColumnOrigin>;
  onRevertPolicyInheritance?: (tableKey: string, columnName: string) => void;
  activeParamColumn: string | null;
  activeOverrideTarget?: { rowRuleIndex: number; column: string } | null;
  transformPresets: readonly TransformPresetRecord[];
  presetsQueryStatus?: PickerQueryStatus;
  onPreviewColumn?: (column: string, trigger?: HTMLButtonElement | null) => void;
  onConfigureColumn?: (column: string, trigger?: HTMLButtonElement | null) => void;
  onConfigureRowOverride?: (
    rowRuleIndex: number,
    column: string,
    trigger?: HTMLButtonElement | null,
  ) => void;
  onOpenKeys?: (secretId?: string) => void;
  onManagePresets?: () => void;
  onDeleteRowRule?: (next: PolicyTableRule, ruleLabel: string, deletedRowIndex: number) => void;
  onChange: (next: PolicyTableRule) => void;
}

interface CrossTableColumnRow extends ColumnRowView {
  rowKey: string;
  tableKey: string;
  tableIncluded: boolean;
  tablePreserved: boolean;
  drift: SchemaChange | undefined;
}

interface BulkPresetSelectProps {
  presetsQueryStatus?: PickerQueryStatus;
  disabled: boolean;
  value: string;
  onChange: (nextPresetId: string) => void;
  bulkPresetBlockReason: string | null;
  transformPresets: readonly TransformPresetRecord[];
  bulkBlockedPresetReasons: ReadonlyMap<string, string>;
}

function BulkPresetSelect({
  presetsQueryStatus,
  disabled,
  value,
  onChange,
  bulkPresetBlockReason,
  transformPresets,
  bulkBlockedPresetReasons,
}: BulkPresetSelectProps) {
  return (
    <QueryBackedSelect
      aria-label="Apply preset to selected columns"
      aria-invalid={Boolean(bulkPresetBlockReason) || undefined}
      isLoading={presetsQueryStatus?.isLoading}
      error={presetsQueryStatus?.error}
      isFetching={presetsQueryStatus?.isFetching}
      onRetry={presetsQueryStatus?.onRetry}
      loadingLabel="Loading presets…"
      errorTitle="Could not load presets"
      stateClassName="min-w-0"
      disabled={disabled}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={`rounded-md px-2 py-1 text-xs ${
        bulkPresetBlockReason
          ? 'border-rose-500 text-rose-900 focus:border-rose-600 focus:ring-rose-500'
          : ''
      }`}
    >
      <option value={UNCHANGED}>Apply preset…</option>
      <TransformPresetOptions
        presets={transformPresets}
        disabledPresetReasons={bulkBlockedPresetReasons}
      />
    </QueryBackedSelect>
  );
}

interface BulkColumnMutationConfig {
  bulkClassification: BulkClassificationValue;
  bulkAction: BulkActionValue;
  chosenPreset: TransformPresetRecord | null;
  trimmedKey: string;
  environment: PolicyEnvironment;
}

function applyBulkMutationToExistingColumn(
  col: PolicyColumnRule,
  {
    bulkClassification,
    bulkAction,
    chosenPreset,
    trimmedKey,
    environment,
  }: BulkColumnMutationConfig,
): PolicyColumnRule {
  const nextClassification =
    bulkClassification !== UNCHANGED ? asLabel(bulkClassification) : col.classification;
  if (chosenPreset) {
    const nextAction = chosenPreset.action;
    const nextTransformParams = applyPresetTransformParams(
      nextAction,
      chosenPreset.transform_params,
      col.transform_params,
    );
    const nextKeyName = chosenPreset.key_name
      ? chosenPreset.key_name
      : actionSupportsKeyName(nextAction, nextTransformParams)
        ? (col.key_name ?? null)
        : null;
    return {
      ...col,
      action: nextAction,
      classification: nextClassification,
      key_name: nextKeyName,
      transform_params: nextTransformParams,
      preset_id: chosenPreset.id,
    };
  }
  if (bulkAction !== UNCHANGED) {
    return {
      ...col,
      classification: nextClassification,
      ...applyRuleActionChange(col, bulkAction, {
        ...(trimmedKey ? { keyName: trimmedKey } : {}),
        environment,
        classification: nextClassification,
      }),
    };
  }
  return { ...col, classification: nextClassification };
}

function buildBulkAddedColumnRule(
  columnName: string,
  catalogLabel: string | null | undefined,
  {
    bulkClassification,
    bulkAction,
    chosenPreset,
    trimmedKey,
    environment,
  }: BulkColumnMutationConfig,
): PolicyColumnRule {
  const nextClassification =
    bulkClassification !== UNCHANGED ? asLabel(bulkClassification) : asLabel(catalogLabel);
  if (chosenPreset) {
    return {
      column: columnName,
      action: chosenPreset.action,
      classification: nextClassification,
      key_name: chosenPreset.key_name ?? null,
      transform_params: applyPresetTransformParams(
        chosenPreset.action,
        chosenPreset.transform_params,
        null,
      ),
      preset_id: chosenPreset.id,
    };
  }
  const nextAction: ColumnAction =
    bulkAction !== UNCHANGED ? bulkAction : defaultColumnAction(nextClassification, environment);
  return {
    column: columnName,
    classification: nextClassification,
    ...applyRuleActionChange(
      { key_name: null, transform_params: null, classification: nextClassification },
      nextAction,
      {
        keyName: trimmedKey || null,
        environment,
        classification: nextClassification,
      },
    ),
  };
}

function useBulkColumnEditorState({
  selectedCount,
  environment,
  editable,
  selectedColumnClassifications,
  transformPresets,
  presetsById,
}: {
  selectedCount: number;
  environment: PolicyEnvironment;
  editable: boolean;
  selectedColumnClassifications: readonly (ClassificationLabel | null | undefined)[];
  transformPresets: readonly TransformPresetRecord[];
  presetsById: ReadonlyMap<string, TransformPresetRecord>;
}) {
  const [bulkClassification, setBulkClassification] = useState<BulkClassificationValue>(UNCHANGED);
  const [bulkAction, setBulkAction] = useState<BulkActionValue>(UNCHANGED);
  const [bulkPresetId, setBulkPresetId] = useState<string>(UNCHANGED);
  const [bulkKeyName, setBulkKeyName] = useState('');

  const handleBulkActionChange = useCallback((next: BulkActionValue) => {
    setBulkAction(next);
    if (next !== UNCHANGED) setBulkPresetId(UNCHANGED);
  }, []);

  const handleBulkPresetIdChange = useCallback((next: string) => {
    setBulkPresetId(next);
    if (next !== UNCHANGED) setBulkAction(UNCHANGED);
  }, []);

  const bulkTargetClassifications = useMemo(() => {
    if (selectedCount === 0) return [];
    if (bulkClassification !== UNCHANGED) return [asLabel(bulkClassification)];
    return selectedColumnClassifications;
  }, [selectedCount, bulkClassification, selectedColumnClassifications]);

  const bulkForbiddenActions = useMemo(
    () => getUnionLowerEnvForbiddenActions(environment, bulkTargetClassifications),
    [environment, bulkTargetClassifications],
  );

  const bulkBlockedPresetReasons = useMemo(() => {
    const map = new Map<string, string>();
    if (selectedCount === 0 || environment !== 'lower-env') return map;
    for (const preset of transformPresets) {
      const reason = getPresetLowerEnvBlockReason(environment, bulkTargetClassifications, preset);
      if (reason) {
        map.set(preset.id, reason);
      }
    }
    return map;
  }, [selectedCount, environment, transformPresets, bulkTargetClassifications]);

  const bulkPresetBlockReason =
    bulkPresetId !== UNCHANGED ? (bulkBlockedPresetReasons.get(bulkPresetId) ?? null) : null;

  const isBulkActionForbidden =
    (bulkAction !== UNCHANGED && bulkForbiddenActions.includes(bulkAction)) ||
    Boolean(bulkPresetBlockReason);

  const canApplyBulkAttributes =
    editable &&
    selectedCount > 0 &&
    !isBulkActionForbidden &&
    (bulkClassification !== UNCHANGED || bulkAction !== UNCHANGED || bulkPresetId !== UNCHANGED);

  const chosenPreset = bulkPresetId !== UNCHANGED ? (presetsById.get(bulkPresetId) ?? null) : null;

  const mutationConfig: BulkColumnMutationConfig = {
    bulkClassification,
    bulkAction,
    chosenPreset,
    trimmedKey: bulkKeyName.trim(),
    environment,
  };

  return {
    editable,
    selectedCount,
    transformPresets,
    bulkClassification,
    setBulkClassification,
    bulkAction,
    handleBulkActionChange,
    bulkPresetId,
    handleBulkPresetIdChange,
    bulkKeyName,
    setBulkKeyName,
    bulkTargetClassifications,
    chosenPreset,
    mutationConfig,
    bulkForbiddenActions,
    bulkBlockedPresetReasons,
    bulkPresetBlockReason,
    canApplyBulkAttributes,
  };
}

type BulkColumnEditorState = ReturnType<typeof useBulkColumnEditorState>;

function PolicyBulkActionBar({
  bulkState,
  presetsQueryStatus,
  onBulkAllow,
  onBulkDeny,
  onBulkApply,
  extraControls,
}: {
  bulkState: BulkColumnEditorState;
  presetsQueryStatus?: PickerQueryStatus;
  onBulkAllow: () => void;
  onBulkDeny: () => void;
  onBulkApply: () => void;
  extraControls?: ReactNode;
}) {
  return (
    <BulkColumnActionBar
      editable={bulkState.editable}
      selectedCount={bulkState.selectedCount}
      bulkClassification={bulkState.bulkClassification}
      onChangeBulkClassification={bulkState.setBulkClassification}
      bulkAction={bulkState.bulkAction}
      onChangeBulkAction={bulkState.handleBulkActionChange}
      bulkKeyName={bulkState.bulkKeyName}
      onChangeBulkKeyName={bulkState.setBulkKeyName}
      canApplyBulkAttributes={bulkState.canApplyBulkAttributes}
      forbiddenActions={bulkState.bulkForbiddenActions}
      bulkAlertMessage={bulkState.bulkPresetBlockReason}
      onBulkAllow={onBulkAllow}
      onBulkDeny={onBulkDeny}
      onBulkApply={onBulkApply}
      beforeApplyControls={
        <BulkPresetSelect
          presetsQueryStatus={presetsQueryStatus}
          disabled={!bulkState.editable || bulkState.selectedCount === 0}
          value={bulkState.bulkPresetId}
          onChange={bulkState.handleBulkPresetIdChange}
          bulkPresetBlockReason={bulkState.bulkPresetBlockReason}
          transformPresets={bulkState.transformPresets}
          bulkBlockedPresetReasons={bulkState.bulkBlockedPresetReasons}
        />
      }
      extraControls={extraControls}
    />
  );
}

interface BulkColumnActionBarProps {
  editable: boolean;
  selectedCount: number;
  bulkClassification: BulkClassificationValue;
  onChangeBulkClassification: (value: BulkClassificationValue) => void;
  bulkAction: BulkActionValue;
  onChangeBulkAction: (value: BulkActionValue) => void;
  bulkKeyName: string;
  onChangeBulkKeyName: (value: string) => void;
  canApplyBulkAttributes: boolean;
  forbiddenActions?: readonly ColumnAction[];
  bulkAlertMessage?: string | null;
  onBulkAllow: () => void;
  onBulkDeny: () => void;
  onBulkApply: () => void;
  beforeApplyControls?: ReactNode;
  extraControls?: ReactNode;
}

export function BulkColumnActionBar({
  editable,
  selectedCount,
  bulkClassification,
  onChangeBulkClassification,
  bulkAction,
  onChangeBulkAction,
  bulkKeyName,
  onChangeBulkKeyName,
  canApplyBulkAttributes,
  forbiddenActions = [],
  bulkAlertMessage = null,
  onBulkAllow,
  onBulkDeny,
  onBulkApply,
  beforeApplyControls,
  extraControls,
}: BulkColumnActionBarProps) {
  const guardrailNoticeId = useId();
  const bulkAlertId = useId();
  const forbiddenSet = new Set<ColumnAction>(forbiddenActions);
  const isSelectedBulkActionForbidden = bulkAction !== UNCHANGED && forbiddenSet.has(bulkAction);
  const blockedHint = formatLowerEnvBlockedHint(forbiddenActions);
  const guardrailForbiddenReason =
    isSelectedBulkActionForbidden && !bulkAlertMessage ? blockedHint : null;
  const guardrailBlockedHint = isSelectedBulkActionForbidden ? null : blockedHint;
  return (
    <div
      role="region"
      aria-label="Bulk column actions"
      className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 flex flex-wrap items-center gap-2"
    >
      <span className="text-xs font-semibold text-indigo-900">
        {formatNumber(selectedCount)} selected
      </span>
      <OutlinedButton disabled={!editable || selectedCount === 0} onClick={onBulkAllow} size="sm">
        Allow
      </OutlinedButton>
      <OutlinedButton disabled={!editable || selectedCount === 0} onClick={onBulkDeny} size="sm">
        Deny
      </OutlinedButton>
      <div className="hidden sm:block h-4 w-px bg-indigo-200" aria-hidden="true" />
      <Select
        aria-label="Bulk classification"
        disabled={!editable || selectedCount === 0}
        value={bulkClassification}
        onChange={(e) => onChangeBulkClassification(e.target.value as BulkClassificationValue)}
        className="rounded-md px-2 py-1 text-xs"
      >
        <option value={UNCHANGED}>Keep classification</option>
        <option value="">Unclassified</option>
        {LABELS.map((l) => (
          <option key={l} value={l}>
            {formatClassificationLabel(l)}
          </option>
        ))}
      </Select>
      <ActionGuardrailField
        ariaLabel="Bulk action"
        value={bulkAction}
        actions={COLUMN_ACTIONS}
        leadingOption={{ value: UNCHANGED, label: 'Keep action' }}
        forbiddenSet={forbiddenSet}
        isCurrentActionForbidden={isSelectedBulkActionForbidden}
        disabled={!editable || selectedCount === 0}
        onChange={(nextValue) => onChangeBulkAction(nextValue as BulkActionValue)}
        forbiddenReason={guardrailForbiddenReason}
        blockedHint={guardrailBlockedHint}
        noticeId={guardrailNoticeId}
        extraDescribedBy={bulkAlertMessage ? bulkAlertId : undefined}
        renderNotice={false}
        selectClassName="rounded-md px-2 py-1 text-xs"
      />
      {bulkAction !== UNCHANGED && actionSupportsKeyName(bulkAction) && (
        <TextInput
          aria-label="Bulk key name"
          disabled={!editable || selectedCount === 0}
          value={bulkKeyName}
          onChange={(e) => onChangeBulkKeyName(e.target.value)}
          placeholder="Key name…"
          className="w-36 rounded-md px-2 py-1 text-xs font-mono"
        />
      )}
      {beforeApplyControls}
      <ActionButton
        tone="primary"
        size="sm"
        disabled={!editable || !canApplyBulkAttributes}
        onClick={onBulkApply}
      >
        Apply
      </ActionButton>
      {extraControls}
      {bulkAlertMessage && (
        <p id={bulkAlertId} role="alert" className="w-full text-[11px] font-medium text-rose-800">
          {bulkAlertMessage}
        </p>
      )}
      <LowerEnvGuardrailNotice
        id={guardrailNoticeId}
        forbiddenReason={guardrailForbiddenReason}
        blockedHint={guardrailBlockedHint}
        className="w-full"
      />
    </div>
  );
}

function resolveActiveSecretId(
  keys: readonly SecretRef[] | undefined,
  candidateKeyNames: readonly (string | null | undefined)[],
): string | undefined {
  if (!keys || keys.length === 0) return undefined;
  for (const raw of candidateKeyNames) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const match = keys.find((k) => k.name === trimmed || k.id === trimmed);
    if (match) return match.id;
  }
  return undefined;
}

const TABLE_GRID_INITIAL_RECT = { width: 800, height: 420 };
const ALL_COLUMNS_GRID_INITIAL_RECT = { width: 920, height: 460 };

type TableRuleTabId = 'rules' | 'preview';

const TABLE_RULE_TABS: readonly TabItem<TableRuleTabId>[] = [
  { id: 'rules', label: 'Rules' },
  { id: 'preview', label: 'Table Preview' },
];

function TableRuleEditor({
  policyId,
  whereFilterFocusToken = 0,
  rowRuleFocusToken = 0,
  snapshotId,
  sourceConnection = null,
  onOpenConnection,
  canAuthor,
  rule,
  catalog,
  allTables,
  catalogTables,
  jsonSchemasByColumn,
  virtualForeignKeys,
  unresolvedChanges,
  environment,
  editable,
  canPreview,
  previewColumn,
  atRiskOnly = false,
  atRiskColumnNames,
  similarityByColumnKey,
  onFilterSimilarColumns,
  fkInheritanceByColumn,
  keyRoleByColumn,
  virtualFkCount = 0,
  showInheritedFks = true,
  onChangeShowInheritedFks,
  onOpenVirtualFks,
  onOverrideFkInheritance,
  onRevertFkInheritance,
  isLinkedChild = false,
  policyInheritanceByColumn,
  onRevertPolicyInheritance,
  activeParamColumn,
  activeOverrideTarget = null,
  transformPresets,
  presetsQueryStatus,
  onPreviewColumn,
  onConfigureColumn,
  onConfigureRowOverride,
  onOpenKeys,
  onManagePresets,
  onDeleteRowRule,
  onChange,
}: TableRuleEditorProps) {
  const announce = useLiveAnnounce();
  const { hasPermission } = useSession();
  const keysQuery = useKeys(hasPermission('keys:read'));
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const whereFilterInputRef = useRef<HTMLInputElement | null>(null);
  const presetsById = useMemo(
    () => new Map(transformPresets.map((p) => [p.id, p])),
    [transformPresets],
  );
  const [activeSubTab, setActiveSubTab] = useState<TableRuleTabId>('rules');
  const [prevWhereFilterFocusToken, setPrevWhereFilterFocusToken] = useState(whereFilterFocusToken);
  if (whereFilterFocusToken !== prevWhereFilterFocusToken) {
    setPrevWhereFilterFocusToken(whereFilterFocusToken);
    if (whereFilterFocusToken && activeSubTab !== 'rules') {
      setActiveSubTab('rules');
    }
  }

  useEffect(() => {
    if (!whereFilterFocusToken || activeSubTab !== 'rules') return;
    whereFilterInputRef.current?.focus();
  }, [whereFilterFocusToken, activeSubTab]);

  const [prevRowRuleFocusToken, setPrevRowRuleFocusToken] = useState(rowRuleFocusToken);
  if (rowRuleFocusToken !== prevRowRuleFocusToken) {
    setPrevRowRuleFocusToken(rowRuleFocusToken);
    if (rowRuleFocusToken && activeSubTab !== 'rules') {
      setActiveSubTab('rules');
    }
  }

  useEffect(() => {
    if (!rowRuleFocusToken || activeSubTab !== 'rules') return;
    rowRuleExprInputRef.current?.focus();
  }, [rowRuleFocusToken, activeSubTab]);
  const [filter, setFilter] = useState('');
  const [classificationFilter, setClassificationFilter] = useState<ClassificationFilterValue>('');
  const [allowStateFilter, setAllowStateFilter] = useState<AllowStateFilter>('all');
  const [actionFilter, setActionFilter] = useState<ActionFilterValue>('');
  const [hasCommentOnly, setHasCommentOnly] = useState(false);
  const [overridesOnly, setOverridesOnly] = useState(false);

  const [selectedColumns, setSelectedColumns] = useState<Set<string>>(() => new Set());

  const [ruleKind, setRuleKind] = useState<'exclude_when' | 'when'>('exclude_when');
  const [ruleExpr, setRuleExpr] = useState('');
  const [ruleColumn, setRuleColumn] = useState('');
  const [ruleAction, setRuleAction] = useState<ColumnAction>('null');
  const [ruleError, setRuleError] = useState<{
    field: 'expr' | 'column' | 'action';
    message: string;
  } | null>(null);
  const [isAddingRowRule, setIsAddingRowRule] = useState(false);
  const ruleErrorId = useId();
  const rowRulePredicateErrorId = useId();
  const rowOverrideGuardrailNoticeId = useId();
  const rowRuleKindSelectRef = useRef<HTMLSelectElement | null>(null);
  const rowRuleExprInputRef = useRef<HTMLInputElement | null>(null);
  const rowRuleColumnSelectRef = useRef<HTMLSelectElement | null>(null);
  const rowRuleActionSelectRef = useRef<HTMLSelectElement | null>(null);
  const { armRemovalFocus: armRowRuleRemovalFocus, getItemRef: getRowRuleDeleteBtnRef } =
    useListRemovalFocus({
      itemCount: (rule.rows ?? []).length,
      fallbackRef: rowRuleKindSelectRef,
    });

  const rows = useMemo(
    () => buildColumnRows(catalog?.columns, rule.columns),
    [catalog, rule.columns],
  );

  const previewCatalogColumns = useMemo(
    () =>
      catalog?.columns.map((c) => ({
        name: c.name,
        dataType: c.logical_type,
        classification: (c.classification_label as ClassificationLabel | null) ?? null,
      })),
    [catalog],
  );

  const previewCatalogClassifications = useMemo(
    () => buildCatalogClassificationsMap(catalog),
    [catalog],
  );

  const isRowAtRisk = useCallback(
    (row: ColumnRowView) => !atRiskColumnNames || atRiskColumnNames.has(row.name),
    [atRiskColumnNames],
  );

  const currentTableRef = tableKey(rule);

  const tableCatalogColumnNames = useMemo(
    () => (catalog ? catalog.columns.map((c) => c.name) : rule.columns.map((c) => c.column)),
    [catalog, rule.columns],
  );

  const rowRuleValidation = useRowPredicateValidation({
    value: ruleExpr,
    tableName: currentTableRef,
    catalogColumnNames: tableCatalogColumnNames,
  });

  const tableFkStats = useMemo(() => {
    const scoped = new Map<string, ColumnFkInheritanceDto>();
    if (fkInheritanceByColumn) {
      for (const row of rows) {
        const key = fkColumnKey(currentTableRef, row.name);
        const info = fkInheritanceByColumn.get(key);
        if (info) scoped.set(key, info);
      }
    }
    return summarizeFkInheritance(scoped, virtualFkCount);
  }, [fkInheritanceByColumn, rows, currentTableRef, virtualFkCount]);

  const tableOverrideCount = useMemo(() => {
    if (!isLinkedChild || !policyInheritanceByColumn) return 0;
    let count = 0;
    for (const row of rows) {
      const origin = policyInheritanceByColumn.get(fkColumnKey(currentTableRef, row.name))?.origin;
      if (origin === 'overridden' || origin === 'child_only') {
        count += 1;
      }
    }
    return count;
  }, [isLinkedChild, policyInheritanceByColumn, rows, currentTableRef]);

  const visible = useMemo(() => {
    let base = filterColumnRows(
      rows,
      filter,
      classificationFilter,
      allowStateFilter,
      actionFilter,
      '',
      false,
      atRiskOnly,
      isRowAtRisk,
      false,
      hasCommentOnly,
    );
    if (!showInheritedFks && fkInheritanceByColumn) {
      base = base.filter(
        (row) =>
          fkInheritanceByColumn.get(fkColumnKey(currentTableRef, row.name))?.status !== 'inherited',
      );
    }
    if (isLinkedChild && overridesOnly && policyInheritanceByColumn) {
      base = base.filter((row) => {
        const origin = policyInheritanceByColumn.get(
          fkColumnKey(currentTableRef, row.name),
        )?.origin;
        return origin === 'overridden' || origin === 'child_only';
      });
    }
    return base;
  }, [
    rows,
    filter,
    classificationFilter,
    allowStateFilter,
    actionFilter,
    atRiskOnly,
    isRowAtRisk,
    hasCommentOnly,
    showInheritedFks,
    fkInheritanceByColumn,
    currentTableRef,
    isLinkedChild,
    overridesOnly,
    policyInheritanceByColumn,
  ]);

  const visibleNameSet = useMemo(() => new Set(visible.map((r) => r.name)), [visible]);
  const getTableRowRule = useCallback((index: number) => visible[index]?.rule, [visible]);
  const getTableRowFkInheritance = useCallback(
    (index: number) => {
      const item = visible[index];
      return item ? fkInheritanceByColumn?.get(fkColumnKey(currentTableRef, item.name)) : undefined;
    },
    [visible, fkInheritanceByColumn, currentTableRef],
  );
  const outputNameConflictByColumn = useMemo(
    () => computeTableOutputNameConflicts(rule.columns),
    [rule.columns],
  );
  const getTableRowOutputNameConflict = useCallback(
    (index: number) => {
      const item = visible[index];
      return item ? outputNameConflictByColumn.get(item.name) : undefined;
    },
    [visible, outputNameConflictByColumn],
  );
  const tableRowHeightDataKey = useMemo(
    () => ({ visible, fkInheritanceByColumn, outputNameConflictByColumn }),
    [visible, fkInheritanceByColumn, outputNameConflictByColumn],
  );
  const selectableVisible = useMemo(
    () =>
      visible.filter(
        (r) => !isColumnLockedByParent(policyInheritanceByColumn, currentTableRef, r.name),
      ),
    [visible, policyInheritanceByColumn, currentTableRef],
  );
  const visibleSelectedNames = useMemo(
    () => visible.filter((r) => selectedColumns.has(r.name)).map((r) => r.name),
    [visible, selectedColumns],
  );
  const selectedCount = visibleSelectedNames.length;
  const selectableSelectedCount = useMemo(
    () => selectableVisible.filter((r) => selectedColumns.has(r.name)).length,
    [selectableVisible, selectedColumns],
  );
  const allVisibleSelected =
    selectableVisible.length > 0 && selectableSelectedCount === selectableVisible.length;
  const someVisibleSelected = selectableSelectedCount > 0 && !allVisibleSelected;
  const hasActiveFilters =
    filter.trim().length > 0 ||
    classificationFilter !== '' ||
    allowStateFilter !== 'all' ||
    actionFilter !== '' ||
    hasCommentOnly ||
    overridesOnly;

  const pruneSelectionToVisible = (nextVisible: ReadonlySet<string>) => {
    setSelectedColumns((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const pruned = new Set<string>();
      for (const name of prev) {
        if (nextVisible.has(name)) pruned.add(name);
        else changed = true;
      }
      return changed ? pruned : prev;
    });
  };

  const pruneSelectionForFilters = (
    nextFilter: string,
    nextCls: ClassificationFilterValue,
    nextAllow: AllowStateFilter,
    nextAct: ActionFilterValue,
    nextHasComment = hasCommentOnly,
  ) => {
    if (selectedColumns.size === 0) return;
    const nextVisible = new Set(
      filterColumnRows(
        rows,
        nextFilter,
        nextCls,
        nextAllow,
        nextAct,
        '',
        false,
        atRiskOnly,
        isRowAtRisk,
        false,
        nextHasComment,
      ).map((r) => r.name),
    );
    pruneSelectionToVisible(nextVisible);
  };

  const pruneSelectionForColumns = (nextColumns: readonly PolicyColumnRule[]) => {
    if (selectedColumns.size === 0) return;
    const nextRows = buildColumnRows(catalog?.columns, nextColumns);
    const nextVisible = new Set(
      filterColumnRows(
        nextRows,
        filter,
        classificationFilter,
        allowStateFilter,
        actionFilter,
        '',
        false,
        atRiskOnly,
        isRowAtRisk,
        false,
        hasCommentOnly,
      ).map((r) => r.name),
    );
    pruneSelectionToVisible(nextVisible);
  };

  const clearFilters = () => {
    setFilter('');
    setClassificationFilter('');
    setAllowStateFilter('all');
    setActionFilter('');
    setHasCommentOnly(false);
    setOverridesOnly(false);
  };

  const toggleSelectColumn = (name: string) => {
    if (isColumnLockedByParent(policyInheritanceByColumn, currentTableRef, name)) return;
    setSelectedColumns((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    setSelectedColumns(
      allVisibleSelected ? new Set() : new Set(selectableVisible.map((r) => r.name)),
    );
  };

  const catalogLabelByName = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const r of rows) map.set(r.name, r.catalogLabel);
    return map;
  }, [rows]);

  const pruneRuleColumn = (nextColumns: readonly PolicyColumnRule[]) => {
    if (!ruleColumn) return;
    const stillOverridable = nextColumns.some(
      (c) =>
        c.column === ruleColumn &&
        c.action !== 'drop' &&
        canAddRowOverrideForColumn(policyInheritanceByColumn, currentTableRef, c.column),
    );
    if (!stillOverridable) {
      setRuleColumn('');
    }
  };

  const isPreserved = rule.mode === 'preserve_destination';
  const tableModeLockReason = getTableModeLockReason(policyInheritanceByColumn, currentTableRef);
  const tableModeLockNoteId = useId();
  const rulesEditable = editable && !isPreserved;
  const incrementalWatermarkStatus = useMemo(
    () =>
      rule.mode === 'incremental'
        ? evaluateIncrementalWatermarkValidation(rule, catalog, sourceConnection)
        : null,
    [rule, catalog, sourceConnection],
  );

  const setColumn = (name: string, next: PolicyColumnRule | null) => {
    if (!rulesEditable) return;
    if (isColumnLockedByParent(policyInheritanceByColumn, currentTableRef, name)) return;
    const others = rule.columns.filter((c) => c.column !== name);
    const nextColumns = next ? [...others, next] : others;
    pruneSelectionForColumns(nextColumns);
    pruneRuleColumn(nextColumns);
    onChange({ ...rule, columns: nextColumns });
  };

  const patchColumn = (name: string, patch: Partial<PolicyColumnRule>) => {
    if (!rulesEditable) return;
    if (isColumnLockedByParent(policyInheritanceByColumn, currentTableRef, name)) return;
    const current = rule.columns.find((c) => c.column === name);
    if (!current) return;
    const nextColumns = rule.columns.map((c) =>
      c.column === name ? mergeColumnRulePatch(c, patch) : c,
    );
    pruneSelectionForColumns(nextColumns);
    pruneRuleColumn(nextColumns);
    onChange({ ...rule, columns: nextColumns });
  };

  const applyBulkAllow = () => {
    if (!rulesEditable || visibleSelectedNames.length === 0) return;
    const { eligible, skippedLocked } = partitionBulkTargetsByParentLock(
      visibleSelectedNames,
      (name) => ({ tableKey: currentTableRef, column: name }),
      policyInheritanceByColumn,
    );
    if (eligible.length === 0) {
      if (skippedLocked.length > 0) {
        announce(`Skipped ${formatSkippedLockedColumnsPhrase(skippedLocked.length)}.`);
      }
      return;
    }
    const existingByName = new Map(rule.columns.map((c) => [c.column, c]));
    const additions: PolicyColumnRule[] = [];
    for (const name of eligible) {
      if (!existingByName.has(name)) {
        const label = asLabel(catalogLabelByName.get(name));
        additions.push({
          column: name,
          action: defaultColumnAction(label, environment),
          classification: label,
        });
      }
    }
    if (additions.length > 0) {
      const nextColumns = [...rule.columns, ...additions];
      pruneSelectionForColumns(nextColumns);
      onChange({ ...rule, columns: nextColumns });
    }
    const skippedSuffix =
      skippedLocked.length > 0
        ? ` (skipped ${formatSkippedLockedColumnsPhrase(skippedLocked.length)})`
        : '';
    announce(
      `Allowed ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'}${skippedSuffix}.`,
    );
  };

  const applyBulkDeny = () => {
    if (!rulesEditable || visibleSelectedNames.length === 0) return;
    const { eligible, skippedLocked } = partitionBulkTargetsByParentLock(
      visibleSelectedNames,
      (name) => ({ tableKey: currentTableRef, column: name }),
      policyInheritanceByColumn,
    );
    if (eligible.length === 0) {
      if (skippedLocked.length > 0) {
        announce(`Skipped ${formatSkippedLockedColumnsPhrase(skippedLocked.length)}.`);
      }
      return;
    }
    const targetSet = new Set(eligible);
    const nextColumns = rule.columns.filter((c) => !targetSet.has(c.column));
    if (nextColumns.length !== rule.columns.length) {
      pruneSelectionForColumns(nextColumns);
      pruneRuleColumn(nextColumns);
      onChange({ ...rule, columns: nextColumns });
    }
    const skippedSuffix =
      skippedLocked.length > 0
        ? ` (skipped ${formatSkippedLockedColumnsPhrase(skippedLocked.length)})`
        : '';
    announce(
      `Denied ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'}${skippedSuffix}.`,
    );
  };

  const selectedColumnClassifications = useMemo(() => {
    if (selectedCount === 0) return [];
    const existingByName = new Map(rule.columns.map((c) => [c.column, c]));
    return visibleSelectedNames
      .filter((name) => !isColumnLockedByParent(policyInheritanceByColumn, currentTableRef, name))
      .map(
        (name) => existingByName.get(name)?.classification ?? asLabel(catalogLabelByName.get(name)),
      );
  }, [
    selectedCount,
    rule.columns,
    visibleSelectedNames,
    policyInheritanceByColumn,
    currentTableRef,
    catalogLabelByName,
  ]);

  const bulkState = useBulkColumnEditorState({
    selectedCount,
    environment,
    editable: rulesEditable,
    selectedColumnClassifications,
    transformPresets,
    presetsById,
  });

  const applyBulkAttributes = () => {
    if (!rulesEditable || !bulkState.canApplyBulkAttributes) return;
    const { chosenPreset, mutationConfig, bulkTargetClassifications } = bulkState;
    if (
      chosenPreset &&
      getPresetLowerEnvBlockReason(environment, bulkTargetClassifications, chosenPreset)
    ) {
      return;
    }
    const { eligible, skippedLocked } = partitionBulkTargetsByParentLock(
      visibleSelectedNames,
      (name) => ({ tableKey: currentTableRef, column: name }),
      policyInheritanceByColumn,
    );
    if (eligible.length === 0) {
      if (skippedLocked.length > 0) {
        announce(`Skipped ${formatSkippedLockedColumnsPhrase(skippedLocked.length)}.`);
      }
      return;
    }
    const targetSet = new Set(eligible);
    const existingByName = new Map(rule.columns.map((c) => [c.column, c]));

    const updatedExisting = rule.columns.map((col) =>
      targetSet.has(col.column) ? applyBulkMutationToExistingColumn(col, mutationConfig) : col,
    );

    const additions: PolicyColumnRule[] = [];
    for (const name of eligible) {
      if (existingByName.has(name)) continue;
      additions.push(buildBulkAddedColumnRule(name, catalogLabelByName.get(name), mutationConfig));
    }

    const nextColumns = [...updatedExisting, ...additions];
    pruneSelectionForColumns(nextColumns);
    pruneRuleColumn(nextColumns);
    onChange({ ...rule, columns: nextColumns });
    const skippedSuffix =
      skippedLocked.length > 0
        ? ` (skipped ${formatSkippedLockedColumnsPhrase(skippedLocked.length)})`
        : '';
    announce(
      chosenPreset
        ? `Applied preset "${chosenPreset.name}" to ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'}${skippedSuffix}.`
        : `Updated ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'}${skippedSuffix}.`,
    );
  };

  const allowedNames = rule.columns
    .filter(
      (c) =>
        c.action !== 'drop' &&
        canAddRowOverrideForColumn(policyInheritanceByColumn, currentTableRef, c.column),
    )
    .map((c) => c.column);
  const effectiveRuleColumn = allowedNames.includes(ruleColumn) ? ruleColumn : '';
  const rowOverrideClassification =
    rule.columns.find((c) => c.column === effectiveRuleColumn)?.classification ?? null;
  const rowOverrideForbiddenActions = useMemo(
    () => getLowerEnvForbiddenActions(environment, rowOverrideClassification),
    [environment, rowOverrideClassification],
  );
  const rowOverrideForbiddenSet = useMemo(
    () => new Set<ColumnAction>(rowOverrideForbiddenActions),
    [rowOverrideForbiddenActions],
  );
  const rowOverrideBlockedHint = formatLowerEnvBlockedHint(rowOverrideForbiddenActions);

  const addRowRule = async () => {
    if (!rulesEditable || isAddingRowRule) return;
    const expr = ruleExpr.trim();
    if (!expr) {
      setRuleError({ field: 'expr', message: 'Enter a row rule expression.' });
      rowRuleExprInputRef.current?.focus();
      return;
    }

    setIsAddingRowRule(true);
    try {
      const validationResult = await rowRuleValidation.validateNow();
      if (validationResult.status === 'invalid' || validationResult.status === 'warning') {
        setRuleError({ field: 'expr', message: validationResult.message });
        rowRuleExprInputRef.current?.focus();
        return;
      }
      if (validationResult.status !== 'valid') {
        return;
      }

      if (
        ruleKind === 'when' &&
        ruleColumn &&
        !canAddRowOverrideForColumn(policyInheritanceByColumn, currentTableRef, ruleColumn)
      ) {
        setRuleError({
          field: 'column',
          message: getRowOverrideLockReason(currentTableRef, ruleColumn),
        });
        rowRuleColumnSelectRef.current?.focus();
        return;
      }
      if (ruleKind === 'when' && !effectiveRuleColumn) {
        setRuleError({ field: 'column', message: 'Select an allowed column to override.' });
        rowRuleColumnSelectRef.current?.focus();
        return;
      }
      if (
        ruleKind === 'when' &&
        !canAddRowOverrideForColumn(policyInheritanceByColumn, currentTableRef, effectiveRuleColumn)
      ) {
        setRuleError({
          field: 'column',
          message: getRowOverrideLockReason(currentTableRef, effectiveRuleColumn),
        });
        rowRuleColumnSelectRef.current?.focus();
        return;
      }
      if (ruleKind === 'when' && rowOverrideForbiddenSet.has(ruleAction)) {
        setRuleError({
          field: 'action',
          message: `\`${ruleAction}\` is blocked in lower-env for ${rowOverrideClassification ?? 'this'} column.`,
        });
        rowRuleActionSelectRef.current?.focus();
        return;
      }
      setRuleError(null);
      const rowColumnContext = {
        environment,
        classification: rule.columns.find((c) => c.column === effectiveRuleColumn)?.classification,
      };
      const seededParams = seedTransformParamsForAction(ruleAction, null, rowColumnContext);
      const initialOverride: RowColumnOverride = seededParams
        ? {
            action: ruleAction,
            transform_params: seededParams,
          }
        : ruleAction;
      const next: PolicyRowRule =
        ruleKind === 'exclude_when'
          ? { exclude_when: expr, column_overrides: {} }
          : {
              when: expr,
              column_overrides: { [effectiveRuleColumn]: initialOverride },
            };
      onChange({ ...rule, rows: [...(rule.rows ?? []), next] });
      setRuleExpr('');
      rowRuleValidation.resetServerValidation();
    } finally {
      setIsAddingRowRule(false);
    }
  };

  const driftByColumn = useMemo(() => {
    const map = new Map<string, SchemaChange>();
    for (const change of unresolvedChanges) {
      if (change.column_name) {
        const key = change.column_name.toLowerCase();
        const existing = map.get(key);
        if (!existing || (existing.severity !== 'breaking' && change.severity === 'breaking')) {
          map.set(key, change);
        }
      }
    }
    return map;
  }, [unresolvedChanges]);

  // Keep visibleNameSet referenced for clarity when checking active selection membership.
  const isRowSelected = (name: string) => visibleNameSet.has(name) && selectedColumns.has(name);
  const sectionSurfaceClass = isPreserved
    ? 'border-dashed border-slate-300 bg-slate-50'
    : 'border-slate-200 bg-white';
  const preservedLockBadgeClass =
    'inline-flex items-center gap-1 rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700';

  const handleUpdatePreviewColumn = useCallback(
    (columnName: string, patch: Partial<PolicyColumnRule>) => {
      if (!rulesEditable) return;
      if (isColumnLockedByParent(policyInheritanceByColumn, currentTableRef, columnName)) return;
      onChange({
        ...rule,
        columns: rule.columns.map((c) => (c.column === columnName ? { ...c, ...patch } : c)),
      });
    },
    [onChange, rule, rulesEditable, policyInheritanceByColumn, currentTableRef],
  );

  const handleUpdatePreviewColumns = useCallback(
    (updates: readonly GeoColumnPairUpdate[]) => {
      if (!rulesEditable || updates.length === 0) return;
      const eligibleUpdates = updates.filter(
        (u) => !isColumnLockedByParent(policyInheritanceByColumn, currentTableRef, u.column),
      );
      if (eligibleUpdates.length === 0) return;
      const patchByColumn = new Map(eligibleUpdates.map((u) => [u.column, u.patch]));
      onChange({
        ...rule,
        columns: rule.columns.map((c) => {
          const patch = patchByColumn.get(c.column);
          return patch ? { ...c, ...patch } : c;
        }),
      });
    },
    [onChange, rule, rulesEditable, policyInheritanceByColumn, currentTableRef],
  );

  return (
    <Tabs
      variant="segmented"
      ariaLabel={`Views for ${tableKey(rule)}`}
      tabs={TABLE_RULE_TABS}
      activeTab={activeSubTab}
      onTabChange={setActiveSubTab}
      className="space-y-3"
      renderPanel={(tabId) =>
        tabId === 'preview' ? (
          <ErrorBoundary
            title="Unable to load table preview."
            description="Something went wrong while loading the table preview panel. Your policy edits are still intact."
            onReset={() => {
              TablePreviewPanel.reset();
            }}
          >
            <Suspense
              fallback={
                <LoadingStatus as="p" className="text-xs text-slate-600">
                  Loading table preview…
                </LoadingStatus>
              }
            >
              <TablePreviewPanel
                policyId={policyId}
                snapshotId={snapshotId}
                environment={environment}
                tableRule={rule}
                catalogColumns={previewCatalogColumns}
                catalogClassifications={previewCatalogClassifications}
                allTables={allTables}
                catalogTables={catalogTables}
                jsonSchemasByColumn={jsonSchemasByColumn}
                virtualForeignKeys={virtualForeignKeys}
                presets={transformPresets}
                presetsQueryStatus={presetsQueryStatus}
                editable={rulesEditable}
                canAuthor={canAuthor}
                canPreview={canPreview}
                onUpdateColumn={handleUpdatePreviewColumn}
                onUpdateColumns={handleUpdatePreviewColumns}
                onManagePresets={onManagePresets}
              />
            </Suspense>
          </ErrorBoundary>
        ) : (
          <div className="space-y-4">
            <section
              aria-labelledby="table-mode-heading"
              className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 id="table-mode-heading" className="text-sm font-semibold text-slate-900">
                    Table mode · {tableKey(rule)}
                  </h3>
                  {rule.mode === 'incremental' && (
                    <span
                      data-testid="table-mode-watermark-badge"
                      className={
                        incrementalWatermarkStatus?.isReady
                          ? 'inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800'
                          : 'inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900'
                      }
                    >
                      <span
                        className={
                          incrementalWatermarkStatus?.isReady
                            ? 'h-1.5 w-1.5 rounded-full bg-emerald-600'
                            : 'h-1.5 w-1.5 rounded-full bg-amber-600'
                        }
                        aria-hidden="true"
                      />
                      <span>
                        {rule.incremental?.replication_method === 'wal_cdc'
                          ? incrementalWatermarkStatus?.isReady
                            ? 'WAL CDC active'
                            : 'WAL CDC setup needed'
                          : incrementalWatermarkStatus?.isReady
                            ? 'Watermark active'
                            : 'Watermark setup needed'}
                      </span>
                    </span>
                  )}
                  {rule.mode === 'full_refresh_append' && (
                    <span
                      data-testid="table-mode-full-refresh-append-badge"
                      className="inline-flex items-center gap-1.5 rounded-full border border-violet-200 bg-violet-50 px-2.5 py-0.5 text-[11px] font-semibold text-violet-800"
                    >
                      Appends snapshot each run
                    </span>
                  )}
                  {(rule.mode === 'truncate' || isPreserved) && (
                    <span
                      data-testid="table-mode-protected-badge"
                      className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800"
                    >
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {isPreserved
                          ? 'Protected via Preserve destination (no source rows emitted)'
                          : 'Protected via Truncate (no source rows emitted)'}
                      </span>
                    </span>
                  )}
                </div>
                <Select
                  aria-label={`Table mode for ${tableKey(rule)}`}
                  disabled={!editable || Boolean(tableModeLockReason)}
                  aria-describedby={tableModeLockReason ? tableModeLockNoteId : undefined}
                  value={rule.mode ?? 'de_identify'}
                  onChange={(e) => {
                    if (tableModeLockReason) return;
                    const nextMode = e.target.value as TableMode;
                    onChange(applyTableModeTransition(rule, nextMode, catalog).rule);
                  }}
                  className="rounded-md px-2.5 py-1 text-xs"
                >
                  <option value="de_identify">De-identify (full)</option>
                  <option value="full_refresh_append">
                    Full refresh append (snapshot history)
                  </option>
                  <option value="incremental">Incremental (new &amp; updated rows)</option>
                  <option value="truncate">Truncate (schema only, 0 rows)</option>
                  <option value="preserve_destination">
                    Preserve destination (skip read &amp; write)
                  </option>
                </Select>
              </div>
              {tableModeLockReason && (
                <p
                  id={tableModeLockNoteId}
                  data-testid="table-mode-parent-lock-note"
                  className="flex items-center gap-1.5 rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs text-indigo-900"
                >
                  <Lock className="h-3.5 w-3.5 shrink-0 text-indigo-700" aria-hidden="true" />
                  <span>{tableModeLockReason}</span>
                </p>
              )}
              {rule.mode === 'incremental' && (
                <LazyInlineSection
                  key={`${policyId}:${tableKey(rule)}`}
                  loader={IncrementalTableModeConfig}
                  headingLevel="h4"
                  title="Unable to load incremental configuration."
                  loadingLabel="Loading incremental configuration…"
                >
                  <IncrementalTableModeConfig
                    policyId={policyId}
                    rule={rule}
                    catalog={catalog}
                    sourceConnection={sourceConnection}
                    editable={editable}
                    onOpenConnection={onOpenConnection}
                    onChange={(nextIncremental) =>
                      onChange({ ...rule, incremental: nextIncremental })
                    }
                  />
                </LazyInlineSection>
              )}
              {rule.mode === 'full_refresh_append' && (
                <div
                  data-testid="full-refresh-append-notice"
                  className="flex items-start gap-2.5 rounded-lg border border-violet-200 bg-violet-50 px-3 py-2.5 text-xs text-violet-950"
                >
                  <Layers className="mt-0.5 h-4 w-4 shrink-0 text-violet-700" aria-hidden="true" />
                  <p className="leading-relaxed">
                    Full refresh append reads the full source table on every run and appends rows
                    without overwriting prior snapshots. Each run adds{' '}
                    <code className="rounded bg-violet-100 px-1 py-0.5 font-mono text-[11px] text-violet-900">
                      _unbak_run_id
                    </code>{' '}
                    and{' '}
                    <code className="rounded bg-violet-100 px-1 py-0.5 font-mono text-[11px] text-violet-900">
                      _unbak_extracted_at
                    </code>{' '}
                    metadata columns for historical queries.
                  </p>
                </div>
              )}
              {rule.mode !== 'truncate' && !isPreserved && (
                <TableFilterPanel
                  key={`where:${policyId}:${tableKey(rule)}`}
                  inputRef={whereFilterInputRef}
                  tableName={tableKey(rule)}
                  value={rule.where_filter}
                  catalogColumnNames={
                    catalog ? catalog.columns.map((c) => c.name) : rule.columns.map((c) => c.column)
                  }
                  sourceConnection={sourceConnection}
                  editable={editable}
                  onChange={(nextWhereFilter) => {
                    if (nextWhereFilter === undefined) {
                      const rest = { ...rule };
                      delete rest.where_filter;
                      onChange(rest);
                    } else {
                      onChange({ ...rule, where_filter: nextWhereFilter });
                    }
                  }}
                />
              )}
              {(rule.mode === 'truncate' || rule.mode === 'preserve_destination') &&
                typeof rule.where_filter === 'string' &&
                rule.where_filter.trim().length > 0 && (
                  <div
                    data-testid="stale-table-filter-notice"
                    className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-xs text-amber-950"
                  >
                    <div role="alert" className="flex items-start gap-2 min-w-0">
                      <TriangleExclamationPoint
                        className="mt-0.5 h-4 w-4 shrink-0 text-amber-700"
                        aria-hidden="true"
                      />
                      <div className="space-y-1 min-w-0">
                        <p className="font-medium leading-relaxed">
                          {formatTableModeLabel(rule.mode)} mode does not emit source rows, so the
                          table filter must be cleared before saving.
                        </p>
                        <p className="text-amber-900 wrap-break-word">
                          Stale filter:{' '}
                          <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px] text-amber-950">
                            {rule.where_filter.trim()}
                          </code>
                        </p>
                      </div>
                    </div>
                    <OutlinedButton
                      type="button"
                      size="sm"
                      disabled={!editable}
                      onClick={() => {
                        const rest = { ...rule };
                        delete rest.where_filter;
                        onChange(rest);
                      }}
                    >
                      Clear table filter
                    </OutlinedButton>
                  </div>
                )}
              {rule.mode === 'truncate' && (
                <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
                  Truncate mode skips source row scanning and emits an empty output table matching
                  the allow-listed output schema.
                </p>
              )}
              {isPreserved && (
                <div
                  data-testid="preserve-destination-notice"
                  className="flex items-start gap-2.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2.5 text-xs text-sky-950"
                >
                  <ShieldCheck
                    className="mt-0.5 h-4 w-4 shrink-0 text-sky-700"
                    aria-hidden="true"
                  />
                  <p className="leading-relaxed">
                    Preserve destination skips source reads and leaves existing destination rows
                    untouched. Saved column and row rules are kept read-only until you switch back
                    to De-identify.
                  </p>
                </div>
              )}
            </section>

            <section
              aria-labelledby="entity-binding-heading"
              className={`rounded-xl border p-4 shadow-xs space-y-2 ${sectionSurfaceClass}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3
                  id="entity-binding-heading"
                  className="flex items-center gap-2 text-sm font-semibold"
                >
                  <Users className="h-4 w-4 text-indigo-600" aria-hidden="true" />
                  Entity binding · {tableKey(rule)}
                </h3>
                {isPreserved && (
                  <span className={preservedLockBadgeClass}>
                    <Lock className="h-3 w-3" aria-hidden="true" />
                    Locked in Preserve destination mode
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <label htmlFor="entity-type">Entity type</label>
                <TextInput
                  id="entity-type"
                  disabled={!rulesEditable}
                  value={rule.entity_type ?? ''}
                  onChange={(e) => onChange({ ...rule, entity_type: e.target.value || null })}
                  placeholder="e.g. patient"
                  className="rounded-md px-2 py-1"
                />
                <label htmlFor="entity-key">Key column</label>
                <Select
                  id="entity-key"
                  disabled={!rulesEditable}
                  value={rule.entity_key_column ?? ''}
                  onChange={(e) => onChange({ ...rule, entity_key_column: e.target.value || null })}
                  className="rounded-md px-2 py-1 text-xs"
                >
                  <option value="">(none)</option>
                  {rows.map((r) => (
                    <option key={r.name} value={r.name}>
                      {r.name}
                    </option>
                  ))}
                </Select>
              </div>
            </section>

            <section
              aria-labelledby="column-rules-heading"
              className={`rounded-xl border shadow-xs overflow-hidden ${sectionSurfaceClass}`}
            >
              {unresolvedChanges.length > 0 && (
                <div
                  data-testid="policy-table-drift-banner"
                  className="border-b border-rose-200 bg-rose-50/70 px-4 py-2.5 text-xs text-rose-900 flex flex-wrap items-center gap-2"
                >
                  <TriangleExclamationPoint
                    className="h-3.5 w-3.5 shrink-0 text-rose-700"
                    aria-hidden="true"
                  />
                  <span className="font-semibold">
                    {unresolvedChanges.length} unresolved schema change
                    {unresolvedChanges.length === 1 ? '' : 's'} on {tableKey(rule)}:
                  </span>
                  <span className="text-rose-800">
                    {unresolvedChanges
                      .map((c) =>
                        c.column_name
                          ? `${c.column_name} (${formatChangeKindLabel(c.change_kind)})`
                          : formatChangeKindLabel(c.change_kind),
                      )
                      .join(', ')}
                  </span>
                </div>
              )}
              <div className="border-b border-slate-200 px-4 py-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 id="column-rules-heading" className="text-sm font-semibold text-slate-900">
                      Column allow-list ({formatNumber(rule.columns.length)} of{' '}
                      {formatNumber(rows.length)} allowed)
                    </h3>
                    {isPreserved && (
                      <span className={preservedLockBadgeClass}>
                        <Lock className="h-3 w-3" aria-hidden="true" />
                        Read-only
                      </span>
                    )}
                  </div>
                  <span className="text-xs text-slate-600" data-testid="policy-column-match-count">
                    Showing {formatNumber(visible.length)} matching{' '}
                    {visible.length === 1 ? 'column' : 'columns'}
                  </span>
                </div>

                {isPreserved && (
                  <div className="flex items-center gap-2 rounded-lg border border-slate-300 bg-slate-100 px-3 py-2 text-xs text-slate-700">
                    <Info className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                    <span>
                      Saved column rules are preserved and locked while table mode is set to
                      Preserve destination.
                    </span>
                  </div>
                )}

                {/* Filter row */}
                <PolicyColumnFilterBar
                  leadingControls={
                    <TextInput
                      ref={filterInputRef}
                      type="search"
                      aria-label="Filter columns"
                      value={filter}
                      onChange={(e) => {
                        const next = e.target.value;
                        setFilter(next);
                        pruneSelectionForFilters(
                          next,
                          classificationFilter,
                          allowStateFilter,
                          actionFilter,
                        );
                      }}
                      placeholder="Filter columns…"
                      className="min-w-0 w-full sm:w-44 rounded-md px-2.5 py-1 text-xs"
                    />
                  }
                  classificationFilter={classificationFilter}
                  onChangeClassificationFilter={(next) => {
                    setClassificationFilter(next);
                    pruneSelectionForFilters(filter, next, allowStateFilter, actionFilter);
                  }}
                  allowStateFilter={allowStateFilter}
                  onChangeAllowStateFilter={(next) => {
                    setAllowStateFilter(next);
                    pruneSelectionForFilters(filter, classificationFilter, next, actionFilter);
                  }}
                  actionFilter={actionFilter}
                  onChangeActionFilter={(next) => {
                    setActionFilter(next);
                    pruneSelectionForFilters(filter, classificationFilter, allowStateFilter, next);
                  }}
                  afterSelectsControls={
                    isLinkedChild ? (
                      <button
                        type="button"
                        aria-pressed={overridesOnly}
                        data-testid="overrides-only-toggle"
                        onClick={() => setOverridesOnly((v) => !v)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                          overridesOnly
                            ? 'border-indigo-600 bg-indigo-50 text-indigo-700 font-semibold'
                            : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                        }`}
                      >
                        Overrides only ({tableOverrideCount})
                      </button>
                    ) : undefined
                  }
                  hasCommentOnly={hasCommentOnly}
                  onChangeHasCommentOnly={(next) => {
                    setHasCommentOnly(next);
                    pruneSelectionForFilters(
                      filter,
                      classificationFilter,
                      allowStateFilter,
                      actionFilter,
                      next,
                    );
                  }}
                  hasActiveFilters={hasActiveFilters}
                  onClearFilters={clearFilters}
                  clearFocusReturnRef={filterInputRef}
                  onOpenKeys={
                    onOpenKeys
                      ? () => {
                          const activeColKey = activeParamColumn
                            ? rule.columns.find((c) => c.column === activeParamColumn)?.key_name
                            : null;
                          const selectedColKeys = rule.columns
                            .filter((c) => selectedColumns.has(c.column))
                            .map((c) => c.key_name);
                          const tableColKeys = rule.columns.map((c) => c.key_name);
                          const activeSecretId = resolveActiveSecretId(keysQuery.data, [
                            activeColKey,
                            bulkState.bulkKeyName,
                            ...selectedColKeys,
                            ...tableColKeys,
                          ]);
                          onOpenKeys(activeSecretId);
                        }
                      : undefined
                  }
                />

                {/* Inline bulk action bar */}
                <PolicyBulkActionBar
                  bulkState={bulkState}
                  presetsQueryStatus={presetsQueryStatus}
                  onBulkAllow={applyBulkAllow}
                  onBulkDeny={applyBulkDeny}
                  onBulkApply={applyBulkAttributes}
                />
                {onChangeShowInheritedFks && (
                  <FkPropagationSummaryBanner
                    stats={tableFkStats}
                    showInheritedFks={showInheritedFks}
                    onChangeShowInheritedFks={onChangeShowInheritedFks}
                    onOpenVirtualFks={onOpenVirtualFks}
                  />
                )}
              </div>

              {/* Virtualized column table */}
              <PolicyColumnGrid
                scrollContainerTestId="policy-column-grid"
                scrollContainerAriaLabel="Virtualized column allow-list"
                scrollContainerClassName="h-[420px] sm:h-[460px] scroll-pt-12"
                tableAriaLabelledBy="column-rules-heading"
                rowCount={visible.length}
                estimateRowHeight={56}
                initialRect={TABLE_GRID_INITIAL_RECT}
                rowHeightDataKey={tableRowHeightDataKey}
                getRowRule={getTableRowRule}
                getRowFkInheritance={getTableRowFkInheritance}
                getRowOutputNameConflict={getTableRowOutputNameConflict}
                getRow={(index): PolicyColumnGridRow | undefined => {
                  const item = visible[index];
                  if (!item) return undefined;
                  const { name, catalogLabel, rule: col } = item;
                  const currentTableKey = tableKey(rule);
                  const fkKey = fkColumnKey(currentTableKey, name);
                  return {
                    rowKey: name,
                    tableKey: currentTableKey,
                    name,
                    ariaLabelName: name,
                    catalogLabel,
                    rule: col,
                    drift: driftByColumn.get(name.toLowerCase()),
                    tableIncluded: true,
                    tablePreserved: isPreserved,
                    selected: isRowSelected(name),
                    isPreviewing: previewColumn === name,
                    isConfiguring: activeParamColumn === name,
                    similarity: similarityByColumnKey?.get(
                      columnSimilarityKey(currentTableKey, name),
                    ),
                    fkInheritance: fkInheritanceByColumn?.get(fkKey),
                    policyInheritance: policyInheritanceByColumn?.get(fkKey),
                    keyRole: keyRoleByColumn?.get(fkKey),
                    outputNameConflict: outputNameConflictByColumn.get(name),
                  };
                }}
                allVisibleSelected={allVisibleSelected}
                someVisibleSelected={someVisibleSelected}
                onToggleSelectAllVisible={toggleSelectAllVisible}
                editable={rulesEditable}
                parametersDisabled={isPreserved}
                environment={environment}
                canPreview={canPreview}
                presetsById={presetsById}
                showRuleSourceColumn={isLinkedChild}
                showLockForChildrenToggle={!isLinkedChild}
                onToggleSelectRow={toggleSelectColumn}
                onSetColumn={(_tableKey, name, next) => setColumn(name, next)}
                onPatchColumn={(_tableKey, name, patch) => patchColumn(name, patch)}
                onConfigureColumn={
                  onConfigureColumn
                    ? (_tableKey, name, trigger) => onConfigureColumn(name, trigger)
                    : undefined
                }
                onPreviewColumn={
                  onPreviewColumn
                    ? (_tableKey, name, trigger) => onPreviewColumn(name, trigger)
                    : undefined
                }
                onFilterSimilarColumns={onFilterSimilarColumns}
                onOverrideFkInheritance={onOverrideFkInheritance}
                onRevertFkInheritance={onRevertFkInheritance}
                onRevertPolicyInheritance={onRevertPolicyInheritance}
                announceFkStatus={false}
              />
            </section>

            <section
              aria-labelledby="row-rules-heading"
              className={`rounded-xl border p-4 shadow-xs space-y-3 ${sectionSurfaceClass}`}
            >
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 id="row-rules-heading" className="text-sm font-semibold text-slate-900">
                      Row rules
                    </h3>
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                      {(rule.rows ?? []).length} {(rule.rows ?? []).length === 1 ? 'rule' : 'rules'}
                    </span>
                  </div>
                  {isPreserved && (
                    <span className={preservedLockBadgeClass}>
                      <Lock className="h-3 w-3" aria-hidden="true" />
                      Read-only
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500">
                  Conditional row exclusions and column transform overrides evaluated in order.
                </p>
              </div>
              <ul className="space-y-2">
                {(rule.rows ?? []).length === 0 && (
                  <li className="text-xs text-slate-500">No row rules: every row is read.</li>
                )}
                {(rule.rows ?? []).map((rr, idx) => {
                  const overrideEntries = Object.entries(rr.column_overrides ?? {});
                  const predicateLabel = `when ${rr.when ?? '?'}`;
                  const ruleLabel = rr.exclude_when
                    ? `exclude when ${rr.exclude_when}`
                    : predicateLabel;
                  const isRuleActive = activeOverrideTarget?.rowRuleIndex === idx;
                  const isRowRuleLocked = isRowRuleLockedByParent(
                    policyInheritanceByColumn,
                    currentTableRef,
                    rr,
                  );
                  return (
                    <li
                      key={`${idx}-${ruleLabel}`}
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition-colors ${
                        isRuleActive
                          ? 'border-indigo-500 bg-indigo-50/40 ring-1 ring-indigo-500/25'
                          : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="min-w-0 flex-1 flex flex-wrap items-center gap-2">
                        {rr.exclude_when ? (
                          <>
                            <span className="inline-flex shrink-0 items-center rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-rose-700">
                              EXCLUDE
                            </span>
                            <span className="font-mono text-slate-800 break-all sm:break-normal">
                              exclude when {rr.exclude_when}
                            </span>
                          </>
                        ) : overrideEntries.length === 0 ? (
                          <>
                            <span className="inline-flex shrink-0 items-center rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-700">
                              OVERRIDE
                            </span>
                            <span className="font-mono text-slate-800 break-all sm:break-normal">
                              {predicateLabel}: (no column overrides)
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="inline-flex shrink-0 items-center rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-indigo-700">
                              OVERRIDE
                            </span>
                            <span className="font-mono text-slate-800 break-all sm:break-normal">
                              {predicateLabel}
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {overrideEntries.map(([colName, ov]) => {
                                const isColActive =
                                  isRuleActive && activeOverrideTarget?.column === colName;
                                const actionVerb = rulesEditable ? 'Edit' : 'View';
                                const visibleLabel =
                                  overrideEntries.length > 1
                                    ? `${actionVerb} ${colName}`
                                    : actionVerb;
                                const spec = normalizeRowOverride(ov);
                                const rawParamSummary = summarizeColumnParams({
                                  column: colName,
                                  action: spec.action,
                                  transform_params: spec.transform_params ?? null,
                                });
                                const paramSummary =
                                  rawParamSummary && rawParamSummary !== '—'
                                    ? rawParamSummary
                                    : null;
                                return (
                                  <span
                                    key={colName}
                                    className="inline-flex flex-wrap items-center gap-1.5"
                                  >
                                    <span className="inline-flex items-center rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-800">
                                      {colName} → {spec.action}
                                    </span>
                                    {spec.key_name && (
                                      <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-800">
                                        key: {spec.key_name}
                                      </span>
                                    )}
                                    {paramSummary && (
                                      <span className="inline-flex items-center rounded border border-indigo-200 bg-indigo-50/70 px-1.5 py-0.5 font-mono text-[10px] font-medium text-indigo-800">
                                        {paramSummary}
                                      </span>
                                    )}
                                    {onConfigureRowOverride && (
                                      <button
                                        type="button"
                                        aria-label={`${actionVerb} ${colName} override in row rule ${idx + 1}`}
                                        aria-pressed={isColActive}
                                        onClick={(e) =>
                                          onConfigureRowOverride(idx, colName, e.currentTarget)
                                        }
                                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-sans text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-indigo-600 ${
                                          isColActive
                                            ? 'border-indigo-500 bg-indigo-100 text-indigo-900'
                                            : 'border-outline bg-white text-indigo-700 hover:bg-indigo-50'
                                        }`}
                                      >
                                        <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
                                        <span>{visibleLabel}</span>
                                      </button>
                                    )}
                                  </span>
                                );
                              })}
                            </div>
                          </>
                        )}
                      </div>
                      <OutlinedButton
                        ref={getRowRuleDeleteBtnRef(idx)}
                        tone="danger"
                        size="sm"
                        aria-label={`Delete row rule ${ruleLabel}`}
                        disabled={!rulesEditable || isRowRuleLocked}
                        disabledReason={
                          isRowRuleLocked
                            ? 'Locked by parent policy — row rules governing parent-locked columns cannot be deleted.'
                            : undefined
                        }
                        onClick={() => {
                          if (isRowRuleLocked) return;
                          armRowRuleRemovalFocus(idx);
                          const nextRule = {
                            ...rule,
                            rows: (rule.rows ?? []).filter((_, i) => i !== idx),
                          };
                          if (onDeleteRowRule) {
                            onDeleteRowRule(nextRule, ruleLabel, idx);
                          } else {
                            onChange(nextRule);
                          }
                        }}
                        className="shrink-0 !p-1"
                      >
                        <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                      </OutlinedButton>
                    </li>
                  );
                })}
              </ul>
              {rulesEditable && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <Select
                      ref={rowRuleKindSelectRef}
                      aria-label="Row rule kind"
                      value={ruleKind}
                      onChange={(e) => {
                        setRuleKind(e.target.value as 'exclude_when' | 'when');
                        setRuleError(null);
                      }}
                      className="rounded-md px-2 py-1 text-xs"
                    >
                      <option value="exclude_when">exclude rows when</option>
                      <option value="when">override a column when</option>
                    </Select>
                    <RowPredicateField
                      layout="compact"
                      inputRef={rowRuleExprInputRef}
                      errorId={rowRulePredicateErrorId}
                      ariaLabel="Row rule expression"
                      tableName={currentTableRef}
                      value={ruleExpr}
                      catalogColumnNames={tableCatalogColumnNames}
                      editable={rulesEditable}
                      showValidateButton={false}
                      clearLabel="Clear row rule expression"
                      placeholder="facility_code = 'BH01'"
                      externalError={ruleError?.field === 'expr' ? ruleError.message : null}
                      validation={rowRuleValidation}
                      hideStatusBanner={true}
                      onChange={(next) => {
                        setRuleExpr(next);
                        setRuleError(null);
                      }}
                      onClear={() => {
                        setRuleExpr('');
                        setRuleError(null);
                      }}
                      className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[220px]"
                    />
                    {ruleKind === 'when' && (
                      <>
                        <Select
                          ref={rowRuleColumnSelectRef}
                          aria-label="Override column"
                          invalid={ruleError?.field === 'column'}
                          aria-describedby={ruleError?.field === 'column' ? ruleErrorId : undefined}
                          value={effectiveRuleColumn}
                          onChange={(e) => {
                            setRuleColumn(e.target.value);
                            setRuleError(null);
                          }}
                          className="rounded-md px-2 py-1 text-xs"
                        >
                          <option value="">(column)</option>
                          {allowedNames.map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </Select>
                        <ActionGuardrailField
                          selectRef={rowRuleActionSelectRef}
                          ariaLabel="Override action"
                          value={ruleAction}
                          actions={ROW_OVERRIDE_ACTIONS}
                          forbiddenSet={rowOverrideForbiddenSet}
                          isCurrentActionForbidden={rowOverrideForbiddenSet.has(ruleAction)}
                          invalid={ruleError?.field === 'action'}
                          extraDescribedBy={ruleError?.field === 'action' ? ruleErrorId : undefined}
                          blockedHint={rowOverrideBlockedHint}
                          noticeId={rowOverrideGuardrailNoticeId}
                          renderNotice={false}
                          onChange={(nextValue) => {
                            setRuleAction(nextValue as ColumnAction);
                            setRuleError(null);
                          }}
                          selectClassName="rounded-md px-2 py-1 text-xs"
                        />
                      </>
                    )}
                    <ActionButton
                      tone="primary"
                      size="sm"
                      disabled={isAddingRowRule}
                      onClick={() => void addRowRule()}
                    >
                      Add Rule
                    </ActionButton>
                  </div>
                  <RowPredicateStatusBanner
                    status={rowRuleValidation.status}
                    needsServerValidation={rowRuleValidation.needsServerValidation}
                    errorId={rowRulePredicateErrorId}
                    externalError={ruleError?.field === 'expr' ? ruleError.message : null}
                    bannerTestIds={{
                      valid: 'row-rule-predicate-valid-banner',
                      invalid: 'row-rule-predicate-error-banner',
                      checking: 'row-rule-predicate-checking-banner',
                      warning: 'row-rule-predicate-warning-banner',
                    }}
                    compact={true}
                  />
                  {ruleKind === 'when' && (
                    <LowerEnvGuardrailNotice
                      id={rowOverrideGuardrailNoticeId}
                      blockedHint={rowOverrideBlockedHint}
                    />
                  )}
                  <FieldError
                    id={ruleErrorId}
                    error={ruleError && ruleError.field !== 'expr' ? ruleError.message : null}
                  />
                </div>
              )}
            </section>
          </div>
        )
      }
    />
  );
}

interface AllColumnsRuleEditorProps {
  allTableKeys: readonly string[];
  tables: readonly PolicyTableRule[];
  catalogTables: readonly CatalogTable[];
  unresolvedDriftByTable: ReadonlyMap<string, SchemaChange[]>;
  environment: PolicyEnvironment;
  editable: boolean;
  canPreview: boolean;
  previewTarget: { tableKey: string; column: string } | null;
  paramTarget: { tableKey: string; column: string } | null;
  transformPresets: readonly TransformPresetRecord[];
  presetsQueryStatus?: PickerQueryStatus;
  atRiskOnly?: boolean;
  tablePrivacyByRef?: ReadonlyMap<string, { atRisk: number; atRiskColumns: ReadonlySet<string> }>;
  similarityByColumnKey?: ReadonlyMap<string, RowSimilarityInfo>;
  activeSimilarityFilter?: ActiveSimilarityFilter | null;
  similarityPivotVersion?: number;
  onFilterSimilarColumns?: (similarity: RowSimilarityInfo) => void;
  onClearSimilarityFilter?: () => void;
  fkInheritanceByColumn?: ReadonlyMap<string, ColumnFkInheritanceDto>;
  keyRoleByColumn?: ReadonlyMap<string, ColumnKeyRole>;
  virtualFkCount?: number;
  showInheritedFks?: boolean;
  onChangeShowInheritedFks?: (next: boolean) => void;
  onOpenVirtualFks?: (trigger?: HTMLButtonElement | null) => void;
  onOverrideFkInheritance?: (
    tableKey: string,
    columnName: string,
    inheritance: ColumnFkInheritanceDto,
  ) => void;
  onRevertFkInheritance?: (tableKey: string, columnName: string) => void;
  isLinkedChild?: boolean;
  policyInheritanceByColumn?: ReadonlyMap<string, PolicyColumnOrigin>;
  onRevertPolicyInheritance?: (tableKey: string, columnName: string) => void;
  onPreviewColumn?: (
    targetTableKey: string,
    column: string,
    trigger?: HTMLButtonElement | null,
  ) => void;
  onConfigureColumn?: (
    targetTableKey: string,
    column: string,
    trigger?: HTMLButtonElement | null,
  ) => void;
  onSelectTable: (targetTableKey: string) => void;
  onOpenKeys?: (secretId?: string) => void;
  onUpdateTables: (
    mutator: (tables: PolicyTableRule[]) => PolicyTableRule[],
    undoMessage: string | null,
  ) => void;
}

function crossTableRowKey(tKey: string, columnName: string): string {
  return `${tKey}\0${columnName}`;
}

function computeTableOutputNameConflicts(
  columns: readonly PolicyColumnRule[],
): Map<string, string> {
  const counts = new Map<string, number>();
  const resolvedByCol = new Map<string, string>();
  for (const c of columns) {
    if (c.action === 'drop') continue;
    const trimmed = c.output_name?.trim();
    const resolved = trimmed && trimmed.length > 0 ? trimmed : c.column;
    const lower = resolved.toLowerCase();
    counts.set(lower, (counts.get(lower) ?? 0) + 1);
    resolvedByCol.set(c.column, resolved);
  }
  const conflicts = new Map<string, string>();
  for (const [colName, resolved] of resolvedByCol) {
    if ((counts.get(resolved.toLowerCase()) ?? 0) > 1) {
      conflicts.set(colName, `Duplicate output name "${resolved}"`);
    }
  }
  return conflicts;
}

function buildCrossTableRows(
  allTableKeys: readonly string[],
  tables: readonly PolicyTableRule[],
  catalogTables: readonly CatalogTable[],
  unresolvedDriftByTable: ReadonlyMap<string, SchemaChange[]>,
): CrossTableColumnRow[] {
  const ruleByTable = new Map<string, PolicyTableRule>();
  for (const t of tables) ruleByTable.set(tableKey(t), t);

  const catalogByTable = new Map<string, CatalogTable>();
  for (const c of catalogTables) catalogByTable.set(tableKey(c), c);

  const result: CrossTableColumnRow[] = [];
  for (const tKey of allTableKeys) {
    const tableRule = ruleByTable.get(tKey);
    const catalog = catalogByTable.get(tKey);
    const tableIncluded = Boolean(tableRule);
    const tablePreserved = tableRule?.mode === 'preserve_destination';
    const driftByCol = new Map<string, SchemaChange>();
    for (const change of unresolvedDriftByTable.get(tKey) ?? []) {
      if (change.column_name) {
        const key = change.column_name.toLowerCase();
        const existing = driftByCol.get(key);
        if (!existing || (existing.severity !== 'breaking' && change.severity === 'breaking')) {
          driftByCol.set(key, change);
        }
      }
    }
    const colRows = buildColumnRows(catalog?.columns, tableRule?.columns ?? []);
    for (const col of colRows) {
      result.push({
        ...col,
        rowKey: crossTableRowKey(tKey, col.name),
        tableKey: tKey,
        tableIncluded,
        tablePreserved,
        drift: driftByCol.get(col.name.toLowerCase()),
      });
    }
  }
  return result;
}

function splitTableKey(
  tKey: string,
  catalogByTable: ReadonlyMap<string, CatalogTable>,
): { schema_name: string; table_name: string } {
  const catalog = catalogByTable.get(tKey);
  if (catalog) {
    return { schema_name: catalog.schema_name, table_name: catalog.table_name };
  }
  const [schema_name = '', ...rest] = tKey.split('.');
  return { schema_name, table_name: rest.join('.') };
}

function AllColumnsRuleEditor({
  allTableKeys,
  tables,
  catalogTables,
  unresolvedDriftByTable,
  environment,
  editable,
  canPreview,
  previewTarget,
  paramTarget,
  transformPresets,
  presetsQueryStatus,
  atRiskOnly = false,
  tablePrivacyByRef,
  similarityByColumnKey,
  activeSimilarityFilter = null,
  similarityPivotVersion = 0,
  onFilterSimilarColumns,
  onClearSimilarityFilter,
  fkInheritanceByColumn,
  keyRoleByColumn,
  virtualFkCount = 0,
  showInheritedFks = true,
  onChangeShowInheritedFks,
  onOpenVirtualFks,
  onOverrideFkInheritance,
  onRevertFkInheritance,
  isLinkedChild = false,
  policyInheritanceByColumn,
  onRevertPolicyInheritance,
  onPreviewColumn,
  onConfigureColumn,
  onSelectTable,
  onOpenKeys,
  onUpdateTables,
}: AllColumnsRuleEditorProps) {
  const announce = useLiveAnnounce();
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const similarityFilterClearRef = useRef<HTMLButtonElement | null>(null);
  const similarityReasonTooltipId = useId();
  const similarityTooltip = useHoverFocusTooltip({
    itemCount: activeSimilarityFilter ? 1 : 0,
  });
  const lastFocusedPivotVersionRef = useRef(0);
  const presetsById = useMemo(
    () => new Map(transformPresets.map((p) => [p.id, p])),
    [transformPresets],
  );
  const { hasPermission } = useSession();
  const canReadKeys = hasPermission('keys:read');
  const { keysQuery, tokenizationKeys, keysQueryStatus } = useTokenizationKeyPicker({
    enabled: canReadKeys,
  });

  const [filter, setFilter] = useState('');
  const [tableFilter, setTableFilter] = useState('');
  const [classificationFilter, setClassificationFilter] = useState<ClassificationFilterValue>('');
  const [allowStateFilter, setAllowStateFilter] = useState<AllowStateFilter>('all');
  const [actionFilter, setActionFilter] = useState<ActionFilterValue>('');
  const [includedTablesOnly, setIncludedTablesOnly] = useState(false);
  const [hidePreservedTables, setHidePreservedTables] = useState(false);
  const [hasCommentOnly, setHasCommentOnly] = useState(false);
  const [overridesOnly, setOverridesOnly] = useState(false);
  const [lastAppliedPivotVersion, setLastAppliedPivotVersion] = useState(similarityPivotVersion);

  const [selectedRowKeys, setSelectedRowKeys] = useState<Set<string>>(() => new Set());

  if (lastAppliedPivotVersion !== similarityPivotVersion) {
    setLastAppliedPivotVersion(similarityPivotVersion);
    setFilter('');
    setTableFilter('');
    setClassificationFilter('');
    setAllowStateFilter('all');
    setActionFilter('');
    setIncludedTablesOnly(false);
    setHidePreservedTables(false);
    setHasCommentOnly(false);
    setOverridesOnly(false);
    setSelectedRowKeys(new Set());
  }

  useEffect(() => {
    if (
      similarityPivotVersion === 0 ||
      activeSimilarityFilter === null ||
      lastFocusedPivotVersionRef.current === similarityPivotVersion
    ) {
      return;
    }
    lastFocusedPivotVersionRef.current = similarityPivotVersion;
    const clearBtn = similarityFilterClearRef.current;
    if (clearBtn && clearBtn.isConnected && !clearBtn.disabled) {
      clearBtn.focus();
      if (document.activeElement === clearBtn) return;
    }
    restoreFocusOrFallback(filterInputRef);
  }, [similarityPivotVersion, activeSimilarityFilter]);
  const [autoIncludeExcludedTables, setAutoIncludeExcludedTables] = useState(false);

  const catalogByTable = useMemo(() => {
    const map = new Map<string, CatalogTable>();
    for (const c of catalogTables) map.set(tableKey(c), c);
    return map;
  }, [catalogTables]);

  const rows = useMemo(
    () => buildCrossTableRows(allTableKeys, tables, catalogTables, unresolvedDriftByTable),
    [allTableKeys, tables, catalogTables, unresolvedDriftByTable],
  );

  const isCrossTableRowAtRisk = useCallback(
    (row: CrossTableColumnRow) =>
      !tablePrivacyByRef ||
      Boolean(tablePrivacyByRef.get(row.tableKey)?.atRiskColumns.has(row.name)),
    [tablePrivacyByRef],
  );

  const similarityMemberKeys = activeSimilarityFilter?.memberRowKeys ?? null;

  const allColumnsFkStats = useMemo(
    () => summarizeFkInheritance(fkInheritanceByColumn ?? new Map(), virtualFkCount),
    [fkInheritanceByColumn, virtualFkCount],
  );

  const allOverrideCount = useMemo(() => {
    if (!isLinkedChild || !policyInheritanceByColumn) return 0;
    let count = 0;
    for (const row of rows) {
      const origin = policyInheritanceByColumn.get(fkColumnKey(row.tableKey, row.name))?.origin;
      if (origin === 'overridden' || origin === 'child_only') {
        count += 1;
      }
    }
    return count;
  }, [isLinkedChild, policyInheritanceByColumn, rows]);

  const visible = useMemo(() => {
    let base = filterColumnRows(
      rows,
      filter,
      classificationFilter,
      allowStateFilter,
      actionFilter,
      tableFilter,
      includedTablesOnly,
      atRiskOnly,
      isCrossTableRowAtRisk,
      hidePreservedTables,
      hasCommentOnly,
      similarityMemberKeys,
    );
    if (!showInheritedFks && fkInheritanceByColumn) {
      base = base.filter(
        (row) =>
          fkInheritanceByColumn.get(fkColumnKey(row.tableKey, row.name))?.status !== 'inherited',
      );
    }
    if (isLinkedChild && overridesOnly && policyInheritanceByColumn) {
      base = base.filter((row) => {
        const origin = policyInheritanceByColumn.get(fkColumnKey(row.tableKey, row.name))?.origin;
        return origin === 'overridden' || origin === 'child_only';
      });
    }
    return base;
  }, [
    rows,
    filter,
    classificationFilter,
    allowStateFilter,
    actionFilter,
    tableFilter,
    includedTablesOnly,
    atRiskOnly,
    isCrossTableRowAtRisk,
    hidePreservedTables,
    hasCommentOnly,
    similarityMemberKeys,
    showInheritedFks,
    fkInheritanceByColumn,
    isLinkedChild,
    overridesOnly,
    policyInheritanceByColumn,
  ]);

  const visibleRowKeySet = useMemo(() => new Set(visible.map((r) => r.rowKey)), [visible]);
  const getAllColumnsRowRule = useCallback((index: number) => visible[index]?.rule, [visible]);
  const getAllColumnsRowFkInheritance = useCallback(
    (index: number) => {
      const item = visible[index];
      return item ? fkInheritanceByColumn?.get(fkColumnKey(item.tableKey, item.name)) : undefined;
    },
    [visible, fkInheritanceByColumn],
  );
  const outputNameConflictByRowKey = useMemo(() => {
    const conflicts = new Map<string, string>();
    for (const table of tables) {
      const tKey = tableKey(table);
      const tableConflicts = computeTableOutputNameConflicts(table.columns);
      for (const [colName, message] of tableConflicts) {
        conflicts.set(crossTableRowKey(tKey, colName), message);
      }
    }
    return conflicts;
  }, [tables]);
  const getAllColumnsRowOutputNameConflict = useCallback(
    (index: number) => {
      const item = visible[index];
      return item ? outputNameConflictByRowKey.get(item.rowKey) : undefined;
    },
    [visible, outputNameConflictByRowKey],
  );
  const allColumnsRowHeightDataKey = useMemo(
    () => ({ visible, fkInheritanceByColumn, outputNameConflictByRowKey }),
    [visible, fkInheritanceByColumn, outputNameConflictByRowKey],
  );
  const selectableVisible = useMemo(
    () =>
      visible.filter((r) => !isColumnLockedByParent(policyInheritanceByColumn, r.tableKey, r.name)),
    [visible, policyInheritanceByColumn],
  );
  const visibleSelectedRows = useMemo(
    () => visible.filter((r) => selectedRowKeys.has(r.rowKey)),
    [visible, selectedRowKeys],
  );
  const selectedCount = visibleSelectedRows.length;
  const selectableSelectedCount = useMemo(
    () => selectableVisible.filter((r) => selectedRowKeys.has(r.rowKey)).length,
    [selectableVisible, selectedRowKeys],
  );
  const selectedExcludedCount = useMemo(
    () => visibleSelectedRows.filter((r) => !r.tableIncluded).length,
    [visibleSelectedRows],
  );
  const selectedPreservedCount = useMemo(
    () => visibleSelectedRows.filter((r) => r.tablePreserved).length,
    [visibleSelectedRows],
  );
  const allVisibleSelected =
    selectableVisible.length > 0 && selectableSelectedCount === selectableVisible.length;
  const someVisibleSelected = selectableSelectedCount > 0 && !allVisibleSelected;
  const totalAllowedCount = useMemo(
    () => tables.reduce((sum, t) => sum + t.columns.length, 0),
    [tables],
  );
  const hasActiveFilters =
    filter.trim().length > 0 ||
    tableFilter.trim().length > 0 ||
    classificationFilter !== '' ||
    allowStateFilter !== 'all' ||
    actionFilter !== '' ||
    includedTablesOnly ||
    hidePreservedTables ||
    hasCommentOnly ||
    overridesOnly ||
    activeSimilarityFilter !== null;

  const pruneSelectionToVisible = (nextVisible: ReadonlySet<string>) => {
    setSelectedRowKeys((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const pruned = new Set<string>();
      for (const key of prev) {
        if (nextVisible.has(key)) pruned.add(key);
        else changed = true;
      }
      return changed ? pruned : prev;
    });
  };

  const pruneSelectionForFilters = (
    nextFilter: string,
    nextTableFilter: string,
    nextCls: ClassificationFilterValue,
    nextAllow: AllowStateFilter,
    nextAct: ActionFilterValue,
    nextIncludedOnly: boolean,
    nextHidePreserved: boolean,
    nextHasComment = hasCommentOnly,
  ) => {
    if (selectedRowKeys.size === 0) return;
    const nextVisible = new Set(
      filterColumnRows(
        rows,
        nextFilter,
        nextCls,
        nextAllow,
        nextAct,
        nextTableFilter,
        nextIncludedOnly,
        atRiskOnly,
        isCrossTableRowAtRisk,
        nextHidePreserved,
        nextHasComment,
        similarityMemberKeys,
      ).map((r) => r.rowKey),
    );
    pruneSelectionToVisible(nextVisible);
  };

  const pruneSelectionForNextTables = (nextTables: readonly PolicyTableRule[]) => {
    if (selectedRowKeys.size === 0) return;
    const nextRows = buildCrossTableRows(
      allTableKeys,
      nextTables,
      catalogTables,
      unresolvedDriftByTable,
    );
    const nextVisible = new Set(
      filterColumnRows(
        nextRows,
        filter,
        classificationFilter,
        allowStateFilter,
        actionFilter,
        tableFilter,
        includedTablesOnly,
        atRiskOnly,
        isCrossTableRowAtRisk,
        hidePreservedTables,
        hasCommentOnly,
        similarityMemberKeys,
      ).map((r) => r.rowKey),
    );
    pruneSelectionToVisible(nextVisible);
  };

  const clearFilters = () => {
    setFilter('');
    setTableFilter('');
    setClassificationFilter('');
    setAllowStateFilter('all');
    setActionFilter('');
    setIncludedTablesOnly(false);
    setHidePreservedTables(false);
    setHasCommentOnly(false);
    setOverridesOnly(false);
    onClearSimilarityFilter?.();
  };

  const toggleSelectRow = (rowKey: string) => {
    const row = visible.find((r) => r.rowKey === rowKey);
    if (row && isColumnLockedByParent(policyInheritanceByColumn, row.tableKey, row.name)) return;
    setSelectedRowKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    setSelectedRowKeys(
      allVisibleSelected ? new Set() : new Set(selectableVisible.map((r) => r.rowKey)),
    );
  };

  const setColumnForTable = (tKey: string, colName: string, next: PolicyColumnRule | null) => {
    const targetTable = tables.find((t) => tableKey(t) === tKey);
    if (!editable || !targetTable || targetTable.mode === 'preserve_destination') return;
    if (isColumnLockedByParent(policyInheritanceByColumn, tKey, colName)) return;
    const nextTables = tables.map((t) => {
      if (tableKey(t) !== tKey || t.mode === 'preserve_destination') return t;
      const others = t.columns.filter((c) => c.column !== colName);
      return { ...t, columns: next ? [...others, next] : others };
    });
    pruneSelectionForNextTables(nextTables);
    onUpdateTables(
      (currentTables) =>
        currentTables.map((t) => {
          if (tableKey(t) !== tKey || t.mode === 'preserve_destination') return t;
          const others = t.columns.filter((c) => c.column !== colName);
          return { ...t, columns: next ? [...others, next] : others };
        }),
      null,
    );
  };

  const patchColumnForTable = (tKey: string, colName: string, patch: Partial<PolicyColumnRule>) => {
    const targetTable = tables.find((t) => tableKey(t) === tKey);
    if (!editable || !targetTable || targetTable.mode === 'preserve_destination') return;
    if (isColumnLockedByParent(policyInheritanceByColumn, tKey, colName)) return;
    const nextTables = tables.map((t) => {
      if (tableKey(t) !== tKey || t.mode === 'preserve_destination') return t;
      return {
        ...t,
        columns: t.columns.map((c) => (c.column === colName ? mergeColumnRulePatch(c, patch) : c)),
      };
    });
    pruneSelectionForNextTables(nextTables);
    onUpdateTables(
      (currentTables) =>
        currentTables.map((t) => {
          if (tableKey(t) !== tKey || t.mode === 'preserve_destination') return t;
          return {
            ...t,
            columns: t.columns.map((c) =>
              c.column === colName ? mergeColumnRulePatch(c, patch) : c,
            ),
          };
        }),
      null,
    );
  };

  const formatBulkSkippedSummary = (
    skippedPreserved: number,
    skippedExcluded: number,
    skippedLocked = 0,
  ): string => {
    const parts: string[] = [];
    if (skippedPreserved > 0) parts.push(`${skippedPreserved} in preserved tables`);
    if (skippedExcluded > 0) parts.push(`${skippedExcluded} in excluded tables`);
    if (skippedLocked > 0) parts.push(formatSkippedLockedColumnsPhrase(skippedLocked));
    return parts.length > 0 ? `${parts.join(' and ')} skipped` : '';
  };

  const collectBulkTargets = () => {
    const { eligible: unlockedRows, skippedLocked: lockedRows } = partitionBulkTargetsByParentLock(
      visibleSelectedRows,
      (row) => ({ tableKey: row.tableKey, column: row.name }),
      policyInheritanceByColumn,
    );
    const skippedLocked = lockedRows.length;
    const skippedPreserved = unlockedRows.filter((r) => r.tablePreserved).length;
    const nonPreserved = unlockedRows.filter((r) => !r.tablePreserved);
    const eligible = nonPreserved.filter((r) => r.tableIncluded || autoIncludeExcludedTables);
    const skippedExcluded = nonPreserved.length - eligible.length;
    if (eligible.length === 0) {
      if (skippedLocked > 0 && skippedPreserved === 0 && skippedExcluded === 0) {
        announce(`Skipped ${formatSkippedLockedColumnsPhrase(skippedLocked)}.`);
      } else if (skippedPreserved > 0 && skippedExcluded === 0 && skippedLocked === 0) {
        announce(
          `Skipped ${skippedPreserved} ${skippedPreserved === 1 ? 'column' : 'columns'} in preserved tables. Switch table mode to De-identify to edit them.`,
        );
      } else if (skippedExcluded > 0 && skippedPreserved === 0 && skippedLocked === 0) {
        announce(
          `Skipped ${skippedExcluded} ${skippedExcluded === 1 ? 'column' : 'columns'} in excluded tables. Enable "Auto-include excluded tables" to include them.`,
        );
      } else {
        const summary = formatBulkSkippedSummary(skippedPreserved, skippedExcluded, skippedLocked);
        if (summary) {
          announce(`Skipped columns (${summary}).`);
        }
      }
      return null;
    }

    const targetsByTable = new Map<string, CrossTableColumnRow[]>();
    for (const row of eligible) {
      const list = targetsByTable.get(row.tableKey) ?? [];
      list.push(row);
      targetsByTable.set(row.tableKey, list);
    }

    return { eligible, skippedExcluded, skippedPreserved, skippedLocked, targetsByTable };
  };

  const buildAutoIncludedTables = (
    targetsByTable: Map<string, CrossTableColumnRow[]>,
    existingByKey: Map<string, PolicyTableRule>,
    buildColumnRule: (row: CrossTableColumnRow) => PolicyColumnRule,
  ): PolicyTableRule[] => {
    if (!autoIncludeExcludedTables) return [];
    const addedTables: PolicyTableRule[] = [];
    for (const [tKey, targets] of targetsByTable.entries()) {
      if (existingByKey.has(tKey)) continue;
      const { schema_name, table_name } = splitTableKey(tKey, catalogByTable);
      addedTables.push({
        schema_name,
        table_name,
        columns: targets.map(buildColumnRule),
        rows: [],
      });
    }
    return addedTables;
  };

  const applyBulkAllow = () => {
    if (!editable || visibleSelectedRows.length === 0) return;
    const bulkTargets = collectBulkTargets();
    if (!bulkTargets) return;
    const { eligible, skippedExcluded, skippedPreserved, skippedLocked, targetsByTable } =
      bulkTargets;

    const buildColumnRule = (row: CrossTableColumnRow): PolicyColumnRule => {
      const label = asLabel(row.catalogLabel);
      return {
        column: row.name,
        action: defaultColumnAction(label, environment),
        classification: label,
      };
    };

    const mutateTables = (currentTables: PolicyTableRule[]): PolicyTableRule[] => {
      const existingByKey = new Map(currentTables.map((t) => [tableKey(t), t]));
      const nextTables: PolicyTableRule[] = currentTables.map((t) => {
        if (t.mode === 'preserve_destination') return t;
        const tKey = tableKey(t);
        const targets = targetsByTable.get(tKey);
        if (!targets) return t;
        const existingCols = new Set(t.columns.map((c) => c.column));
        const additions: PolicyColumnRule[] = [];
        for (const row of targets) {
          if (!existingCols.has(row.name)) {
            additions.push(buildColumnRule(row));
          }
        }
        return additions.length > 0 ? { ...t, columns: [...t.columns, ...additions] } : t;
      });

      nextTables.push(...buildAutoIncludedTables(targetsByTable, existingByKey, buildColumnRule));
      return nextTables;
    };

    const previewNext = mutateTables([...tables]);
    const modifiedTables = new Set<string>();
    const prevByKey = new Map(tables.map((t) => [tableKey(t), t]));
    for (const nextTable of previewNext) {
      const tKey = tableKey(nextTable);
      const prevTable = prevByKey.get(tKey);
      if (!prevTable || prevTable.columns.length !== nextTable.columns.length) {
        modifiedTables.add(tKey);
      }
    }

    if (modifiedTables.size > 0) {
      pruneSelectionForNextTables(previewNext);
      const undoMessage =
        modifiedTables.size > 1
          ? `Allowed ${formatNumber(eligible.length)} ${eligible.length === 1 ? 'column' : 'columns'} across ${formatNumber(modifiedTables.size)} tables.`
          : null;
      onUpdateTables(mutateTables, undoMessage);
    }

    const skippedSummary = formatBulkSkippedSummary(
      skippedPreserved,
      skippedExcluded,
      skippedLocked,
    );
    announce(
      skippedSummary
        ? `Allowed ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'} (${skippedSummary}).`
        : `Allowed ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'} across ${targetsByTable.size} ${targetsByTable.size === 1 ? 'table' : 'tables'}.`,
    );
  };

  const applyBulkDeny = () => {
    if (!editable || visibleSelectedRows.length === 0) return;
    const { eligible: unlockedRows, skippedLocked: lockedRows } = partitionBulkTargetsByParentLock(
      visibleSelectedRows,
      (row) => ({ tableKey: row.tableKey, column: row.name }),
      policyInheritanceByColumn,
    );
    const skippedLocked = lockedRows.length;
    const skippedPreserved = unlockedRows.filter((r) => r.tablePreserved).length;
    const eligibleRows = unlockedRows.filter((r) => r.tableIncluded && !r.tablePreserved);
    if (eligibleRows.length === 0) {
      if (skippedLocked > 0 && skippedPreserved === 0) {
        announce(`Skipped ${formatSkippedLockedColumnsPhrase(skippedLocked)}.`);
      } else if (skippedPreserved > 0 && skippedLocked === 0) {
        announce(
          `Skipped ${skippedPreserved} ${skippedPreserved === 1 ? 'column' : 'columns'} in preserved tables. Switch table mode to De-identify to edit them.`,
        );
      } else if (skippedLocked > 0 || skippedPreserved > 0) {
        const summary = formatBulkSkippedSummary(skippedPreserved, 0, skippedLocked);
        announce(`Skipped columns (${summary}).`);
      }
      return;
    }

    const targetsByTable = new Map<string, Set<string>>();
    for (const row of eligibleRows) {
      const set = targetsByTable.get(row.tableKey) ?? new Set<string>();
      set.add(row.name);
      targetsByTable.set(row.tableKey, set);
    }

    const mutateTables = (currentTables: PolicyTableRule[]): PolicyTableRule[] =>
      currentTables.map((t) => {
        if (t.mode === 'preserve_destination') return t;
        const targetSet = targetsByTable.get(tableKey(t));
        if (!targetSet) return t;
        const nextCols = t.columns.filter((c) => !targetSet.has(c.column));
        return nextCols.length !== t.columns.length ? { ...t, columns: nextCols } : t;
      });

    const previewNext = mutateTables([...tables]);
    const modifiedTables = new Set<string>();
    const prevByKey = new Map(tables.map((t) => [tableKey(t), t]));
    for (const nextTable of previewNext) {
      const tKey = tableKey(nextTable);
      const prevTable = prevByKey.get(tKey);
      if (prevTable && prevTable.columns.length !== nextTable.columns.length) {
        modifiedTables.add(tKey);
      }
    }

    if (modifiedTables.size > 0) {
      pruneSelectionForNextTables(previewNext);
      const undoMessage =
        modifiedTables.size > 1
          ? `Denied ${formatNumber(eligibleRows.length)} ${eligibleRows.length === 1 ? 'column' : 'columns'} across ${formatNumber(modifiedTables.size)} tables.`
          : null;
      onUpdateTables(mutateTables, undoMessage);
    }

    const skippedSummary = formatBulkSkippedSummary(skippedPreserved, 0, skippedLocked);
    announce(
      skippedSummary
        ? `Denied ${eligibleRows.length} ${eligibleRows.length === 1 ? 'column' : 'columns'} (${skippedSummary}).`
        : `Denied ${eligibleRows.length} ${eligibleRows.length === 1 ? 'column' : 'columns'}.`,
    );
  };

  const eligibleSelectedRows = useMemo(
    () =>
      visibleSelectedRows.filter(
        (row) =>
          !row.tablePreserved &&
          (row.tableIncluded || autoIncludeExcludedTables) &&
          !isColumnLockedByParent(policyInheritanceByColumn, row.tableKey, row.name),
      ),
    [visibleSelectedRows, autoIncludeExcludedTables, policyInheritanceByColumn],
  );

  const selectedColumnClassifications = useMemo(() => {
    if (selectedCount === 0) return [];
    const guardrailRows =
      eligibleSelectedRows.length > 0 ? eligibleSelectedRows : visibleSelectedRows;
    return guardrailRows.map((row) => row.rule?.classification ?? asLabel(row.catalogLabel));
  }, [selectedCount, eligibleSelectedRows, visibleSelectedRows]);

  const bulkState = useBulkColumnEditorState({
    selectedCount,
    environment,
    editable,
    selectedColumnClassifications,
    transformPresets,
    presetsById,
  });

  const applyBulkAttributes = () => {
    if (!bulkState.canApplyBulkAttributes) return;
    const { bulkClassification, chosenPreset, mutationConfig } = bulkState;
    const bulkTargets = collectBulkTargets();
    if (!bulkTargets) return;
    const { eligible, skippedExcluded, skippedPreserved, skippedLocked, targetsByTable } =
      bulkTargets;

    const eligibleClassifications =
      bulkClassification !== UNCHANGED
        ? [asLabel(bulkClassification)]
        : eligible.map((row) => row.rule?.classification ?? asLabel(row.catalogLabel));
    if (
      chosenPreset &&
      getPresetLowerEnvBlockReason(environment, eligibleClassifications, chosenPreset)
    ) {
      return;
    }

    const buildAddedColumnRule = (row: CrossTableColumnRow): PolicyColumnRule =>
      buildBulkAddedColumnRule(row.name, row.catalogLabel, mutationConfig);

    const mutateTables = (currentTables: PolicyTableRule[]): PolicyTableRule[] => {
      const existingByKey = new Map(currentTables.map((t) => [tableKey(t), t]));
      const nextTables: PolicyTableRule[] = currentTables.map((t) => {
        if (t.mode === 'preserve_destination') return t;
        const tKey = tableKey(t);
        const targets = targetsByTable.get(tKey);
        if (!targets) return t;
        const targetNames = new Set(targets.map((r) => r.name));
        const existingCols = new Map(t.columns.map((c) => [c.column, c]));

        const updatedExisting = t.columns.map((col) =>
          targetNames.has(col.column)
            ? applyBulkMutationToExistingColumn(col, mutationConfig)
            : col,
        );

        const additions: PolicyColumnRule[] = [];
        for (const row of targets) {
          if (existingCols.has(row.name)) continue;
          additions.push(buildAddedColumnRule(row));
        }

        return { ...t, columns: [...updatedExisting, ...additions] };
      });

      nextTables.push(
        ...buildAutoIncludedTables(targetsByTable, existingByKey, buildAddedColumnRule),
      );

      return nextTables;
    };

    const previewNext = mutateTables([...tables]);
    pruneSelectionForNextTables(previewNext);
    const affectedTableCount = targetsByTable.size;
    const undoMessage =
      affectedTableCount > 1
        ? chosenPreset
          ? `Applied preset "${chosenPreset.name}" to ${formatNumber(eligible.length)} ${eligible.length === 1 ? 'column' : 'columns'} across ${formatNumber(affectedTableCount)} tables.`
          : `Updated ${formatNumber(eligible.length)} ${eligible.length === 1 ? 'column' : 'columns'} across ${formatNumber(affectedTableCount)} tables.`
        : null;
    onUpdateTables(mutateTables, undoMessage);

    const skippedSummary = formatBulkSkippedSummary(
      skippedPreserved,
      skippedExcluded,
      skippedLocked,
    );
    if (chosenPreset) {
      announce(
        skippedSummary
          ? `Applied preset "${chosenPreset.name}" to ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'} (${skippedSummary}).`
          : `Applied preset "${chosenPreset.name}" to ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'} across ${affectedTableCount} ${affectedTableCount === 1 ? 'table' : 'tables'}.`,
      );
    } else {
      announce(
        skippedSummary
          ? `Updated ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'} (${skippedSummary}).`
          : `Updated ${eligible.length} ${eligible.length === 1 ? 'column' : 'columns'} across ${affectedTableCount} ${affectedTableCount === 1 ? 'table' : 'tables'}.`,
      );
    }
  };

  const isRowSelected = (rowKey: string) =>
    visibleRowKeySet.has(rowKey) && selectedRowKeys.has(rowKey);

  return (
    <section
      aria-labelledby="all-columns-rules-heading"
      className="rounded-xl border border-slate-200 bg-white shadow-xs overflow-hidden"
    >
      <div className="border-b border-slate-200 px-4 py-3 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 id="all-columns-rules-heading" className="text-sm font-semibold text-slate-900">
              All Columns ({formatNumber(totalAllowedCount)} of {formatNumber(rows.length)} allowed
              across {formatNumber(allTableKeys.length)}{' '}
              {allTableKeys.length === 1 ? 'table' : 'tables'})
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Apply column rules across multiple tables in one draft update. Row rules and entity
              bindings remain scoped to individual tables.
            </p>
          </div>
          <span className="text-xs text-slate-600" data-testid="policy-all-columns-match-count">
            Showing {formatNumber(visible.length)} matching{' '}
            {visible.length === 1 ? 'column' : 'columns'}
          </span>
        </div>

        {/* Filter row */}
        <PolicyColumnFilterBar
          leadingControls={
            <>
              <TextInput
                ref={filterInputRef}
                type="search"
                aria-label="Filter columns"
                value={filter}
                onChange={(e) => {
                  const next = e.target.value;
                  setFilter(next);
                  pruneSelectionForFilters(
                    next,
                    tableFilter,
                    classificationFilter,
                    allowStateFilter,
                    actionFilter,
                    includedTablesOnly,
                    hidePreservedTables,
                  );
                }}
                placeholder="Filter columns…"
                className="min-w-0 w-full sm:w-40 rounded-md px-2.5 py-1 text-xs"
              />
              <TextInput
                type="search"
                aria-label="Filter by table name"
                value={tableFilter}
                onChange={(e) => {
                  const next = e.target.value;
                  setTableFilter(next);
                  pruneSelectionForFilters(
                    filter,
                    next,
                    classificationFilter,
                    allowStateFilter,
                    actionFilter,
                    includedTablesOnly,
                    hidePreservedTables,
                  );
                }}
                placeholder="Filter tables…"
                className="min-w-0 w-full sm:w-40 rounded-md px-2.5 py-1 text-xs"
              />
            </>
          }
          classificationFilter={classificationFilter}
          onChangeClassificationFilter={(next) => {
            setClassificationFilter(next);
            pruneSelectionForFilters(
              filter,
              tableFilter,
              next,
              allowStateFilter,
              actionFilter,
              includedTablesOnly,
              hidePreservedTables,
            );
          }}
          allowStateFilter={allowStateFilter}
          onChangeAllowStateFilter={(next) => {
            setAllowStateFilter(next);
            pruneSelectionForFilters(
              filter,
              tableFilter,
              classificationFilter,
              next,
              actionFilter,
              includedTablesOnly,
              hidePreservedTables,
            );
          }}
          actionFilter={actionFilter}
          onChangeActionFilter={(next) => {
            setActionFilter(next);
            pruneSelectionForFilters(
              filter,
              tableFilter,
              classificationFilter,
              allowStateFilter,
              next,
              includedTablesOnly,
              hidePreservedTables,
            );
          }}
          afterSelectsControls={
            <>
              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 cursor-pointer whitespace-nowrap">
                <Checkbox
                  checked={includedTablesOnly}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setIncludedTablesOnly(next);
                    pruneSelectionForFilters(
                      filter,
                      tableFilter,
                      classificationFilter,
                      allowStateFilter,
                      actionFilter,
                      next,
                      hidePreservedTables,
                    );
                  }}
                />
                Included tables only
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 cursor-pointer whitespace-nowrap">
                <Checkbox
                  checked={hidePreservedTables}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setHidePreservedTables(next);
                    pruneSelectionForFilters(
                      filter,
                      tableFilter,
                      classificationFilter,
                      allowStateFilter,
                      actionFilter,
                      includedTablesOnly,
                      next,
                    );
                  }}
                />
                Hide preserved tables
              </label>
              {isLinkedChild && (
                <button
                  type="button"
                  aria-pressed={overridesOnly}
                  data-testid="overrides-only-toggle"
                  onClick={() => setOverridesOnly((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                    overridesOnly
                      ? 'border-indigo-600 bg-indigo-50 text-indigo-700 font-semibold'
                      : 'border-outline bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  Overrides only ({allOverrideCount})
                </button>
              )}
              {activeSimilarityFilter && (
                <span className="relative inline-flex">
                  <span
                    data-testid="active-similarity-filter-chip"
                    onMouseEnter={() => similarityTooltip.onTriggerMouseEnter(0)}
                    onMouseLeave={() => similarityTooltip.onTriggerMouseLeave(0)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-sky-200 bg-sky-50 pl-2.5 pr-1 py-0.5 text-xs font-medium text-sky-900"
                  >
                    <span>
                      Similar to{' '}
                      <span className="font-mono font-semibold">
                        {activeSimilarityFilter.anchorTableKey}.
                        {activeSimilarityFilter.anchorColumnName}
                      </span>{' '}
                      ({activeSimilarityFilter.matchCount})
                    </span>
                    <button
                      ref={similarityFilterClearRef}
                      type="button"
                      aria-label="Clear similar columns filter"
                      aria-describedby={
                        similarityTooltip.activeIndex === 0 ? similarityReasonTooltipId : undefined
                      }
                      onFocus={() => similarityTooltip.onTriggerFocus(0)}
                      onBlur={() => similarityTooltip.onTriggerBlur(0)}
                      onClick={() => {
                        onClearSimilarityFilter?.();
                        restoreFocusOrFallback(filterInputRef);
                      }}
                      className="inline-flex h-6 w-6 items-center justify-center rounded-full text-sky-700 hover:bg-sky-200/70 hover:text-sky-950 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-600 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </span>
                  {similarityTooltip.activeIndex === 0 && (
                    <div
                      id={similarityReasonTooltipId}
                      role="tooltip"
                      onMouseEnter={similarityTooltip.onTooltipMouseEnter}
                      onMouseLeave={similarityTooltip.onTooltipMouseLeave}
                      className="absolute left-0 top-full z-30 mt-1.5 w-max max-w-xs rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-normal text-slate-700 shadow-md"
                    >
                      {activeSimilarityFilter.matchReason}
                    </div>
                  )}
                </span>
              )}
            </>
          }
          hasCommentOnly={hasCommentOnly}
          onChangeHasCommentOnly={(next) => {
            setHasCommentOnly(next);
            pruneSelectionForFilters(
              filter,
              tableFilter,
              classificationFilter,
              allowStateFilter,
              actionFilter,
              includedTablesOnly,
              hidePreservedTables,
              next,
            );
          }}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={clearFilters}
          clearFocusReturnRef={filterInputRef}
          onOpenKeys={
            onOpenKeys
              ? () => {
                  const paramColKey = paramTarget
                    ? tables
                        .find((t) => tableKey(t) === paramTarget.tableKey)
                        ?.columns.find((c) => c.column === paramTarget.column)?.key_name
                    : null;
                  const selectedColKeys = rows
                    .filter((r) => selectedRowKeys.has(r.rowKey))
                    .map((r) => r.rule?.key_name);
                  const allPolicyColKeys = tables.flatMap((t) => t.columns.map((c) => c.key_name));
                  const activeSecretId = resolveActiveSecretId(keysQuery.data, [
                    paramColKey,
                    bulkState.bulkKeyName,
                    ...selectedColKeys,
                    ...allPolicyColKeys,
                  ]);
                  onOpenKeys(activeSecretId);
                }
              : undefined
          }
        />

        {/* Shared bulk action bar with excluded-table opt-in */}
        <PolicyBulkActionBar
          bulkState={bulkState}
          presetsQueryStatus={presetsQueryStatus}
          onBulkAllow={applyBulkAllow}
          onBulkDeny={applyBulkDeny}
          onBulkApply={applyBulkAttributes}
          extraControls={
            <label className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-950 cursor-pointer whitespace-nowrap ml-auto">
              <Checkbox
                disabled={!editable}
                checked={autoIncludeExcludedTables}
                onChange={(e) => setAutoIncludeExcludedTables(e.target.checked)}
              />
              Auto-include excluded tables
            </label>
          }
        />
        <LiveStatusRegion
          message={
            selectedExcludedCount > 0 && !autoIncludeExcludedTables
              ? `${formatNumber(selectedExcludedCount)} selected ${selectedExcludedCount === 1 ? 'column belongs' : 'columns belong'} to excluded tables and will be skipped unless \u201cAuto-include excluded tables\u201d is enabled.`
              : null
          }
          tone="warning"
          variant="inline"
          testId={
            selectedExcludedCount > 0 && !autoIncludeExcludedTables
              ? 'excluded-tables-guardrail-note'
              : undefined
          }
        />
        <LiveStatusRegion
          message={
            selectedPreservedCount > 0
              ? `${formatNumber(selectedPreservedCount)} selected ${selectedPreservedCount === 1 ? 'column belongs' : 'columns belong'} to preserved tables and will be skipped.`
              : null
          }
          tone="warning"
          variant="compact"
          icon={<Lock className="h-3.5 w-3.5 shrink-0 text-amber-700" aria-hidden="true" />}
          className="flex rounded-md px-2.5 py-1.5 text-[11px] font-medium"
          testId={selectedPreservedCount > 0 ? 'preserved-tables-guardrail-note' : undefined}
        />
        {onChangeShowInheritedFks && (
          <FkPropagationSummaryBanner
            stats={allColumnsFkStats}
            showInheritedFks={showInheritedFks}
            onChangeShowInheritedFks={onChangeShowInheritedFks}
            onOpenVirtualFks={onOpenVirtualFks}
          />
        )}
      </div>

      {/* Virtualized cross-table column grid */}
      <PolicyColumnGrid
        scrollContainerTestId="policy-all-columns-grid"
        scrollContainerAriaLabel="Virtualized cross-table column allow-list"
        scrollContainerClassName="h-[460px] sm:h-[520px] scroll-pt-12"
        tableAriaLabelledBy="all-columns-rules-heading"
        rowCount={visible.length}
        estimateRowHeight={58}
        initialRect={ALL_COLUMNS_GRID_INITIAL_RECT}
        rowHeightDataKey={allColumnsRowHeightDataKey}
        getRowRule={getAllColumnsRowRule}
        getRowFkInheritance={getAllColumnsRowFkInheritance}
        getRowOutputNameConflict={getAllColumnsRowOutputNameConflict}
        getRow={(index): PolicyColumnGridRow | undefined => {
          const item = visible[index];
          if (!item) return undefined;
          const {
            rowKey,
            tableKey: tKey,
            tableIncluded,
            tablePreserved,
            name,
            catalogLabel,
            rule: col,
            drift,
          } = item;
          const fkKey = fkColumnKey(tKey, name);
          return {
            rowKey,
            tableKey: tKey,
            name,
            ariaLabelName: `${tKey}.${name}`,
            catalogLabel,
            rule: col,
            drift,
            tableIncluded,
            tablePreserved,
            selected: isRowSelected(rowKey),
            isPreviewing: previewTarget?.tableKey === tKey && previewTarget?.column === name,
            isConfiguring: paramTarget?.tableKey === tKey && paramTarget?.column === name,
            similarity: similarityByColumnKey?.get(columnSimilarityKey(tKey, name)),
            fkInheritance: fkInheritanceByColumn?.get(fkKey),
            policyInheritance: policyInheritanceByColumn?.get(fkKey),
            keyRole: keyRoleByColumn?.get(fkKey),
            outputNameConflict: outputNameConflictByRowKey.get(rowKey),
            allowDisabledTitle: !tableIncluded
              ? `${tKey} is excluded from the policy allow-list. Include the table in the sidebar or use bulk auto-include.`
              : tablePreserved
                ? `${tKey} is in Preserve destination mode. Saved column rules are read-only until you switch table mode.`
                : undefined,
          };
        }}
        allVisibleSelected={allVisibleSelected}
        someVisibleSelected={someVisibleSelected}
        onToggleSelectAllVisible={toggleSelectAllVisible}
        editable={editable}
        environment={environment}
        canPreview={canPreview}
        presetsById={presetsById}
        showRuleSourceColumn={isLinkedChild}
        showLockForChildrenToggle={!isLinkedChild}
        tableColumn={{ onSelectTable }}
        keyNameColumn={{ canReadKeys, tokenizationKeys, keysQueryStatus }}
        onToggleSelectRow={toggleSelectRow}
        onSetColumn={setColumnForTable}
        onPatchColumn={patchColumnForTable}
        onConfigureColumn={onConfigureColumn}
        onPreviewColumn={onPreviewColumn}
        onFilterSimilarColumns={onFilterSimilarColumns}
        onOverrideFkInheritance={onOverrideFkInheritance}
        onRevertFkInheritance={onRevertFkInheritance}
        onRevertPolicyInheritance={onRevertPolicyInheritance}
        announceFkStatus={false}
      />
    </section>
  );
}
