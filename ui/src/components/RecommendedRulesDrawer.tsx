import { memo, useCallback, useId, useMemo, useRef, useState, type RefObject } from 'react';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  CircleExclamationPoint,
  Eye,
  LoaderCircle,
  Lock,
  Sparkles,
  X,
} from 'lucide-react';
import { errorMessage } from '../api/client';
import { previewPolicyColumns } from '../api/hooks';
import type {
  ClassificationLabel,
  ColumnAction,
  Policy,
  PolicyDefinition,
  PolicyEnvironment,
  PolicyPrivacySummaryResponse,
  PolicyTableRule,
  PreviewSamplePair,
  RecommendedColumnRule,
  SecretRef,
  SensitivityRecommendationGroup,
  TransformParams,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatRowActionLabel } from '../lib/format';
import {
  formatLowerEnvBlockedHint,
  getLowerEnvRecommendedSafeAction,
  getPresetLowerEnvBlockReason,
  isLowerEnvActionForbiddenWithParams,
} from '../lib/lowerEnvGuardrails';
import { POLICY_COLUMN_ACTIONS } from '../lib/policyJson';
import { formatColumnAction } from '../lib/presentation';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { actionSupportsKeyName } from '../lib/transformParams';
import { useDismissFocusRestore } from '../lib/useDismissFocusRestore';
import { useTokenizationKeyPicker } from '../lib/useTokenizationKeyPicker';
import { DetailPopover } from './DetailPopover';
import { ActionButton, Checkbox, Heading, OutlinedButton, Select, TextInput } from './FormControls';
import { LiveStatusRegion, LoadingStatus } from './LiveStatusRegion';
import { QueryErrorBanner } from './QueryErrorBanner';
import { SlideOverDrawer } from './SlideOverDrawer';
import { ScrollableRegion } from './ScrollableRegion';
import { ClassificationBadge } from './StatusBadge';
import { useDisclosureProps } from './useDisclosureProps';
import { VirtualizedList } from './VirtualizedList';

const PROTECTIVE_ACTIONS: readonly ColumnAction[] = POLICY_COLUMN_ACTIONS.filter(
  (action) => action !== 'keep',
);

const GROUP_HEADER_ESTIMATE_PX = 48;
const SUBSEQUENT_GROUP_HEADER_ESTIMATE_PX = 64;
const ITEM_ROW_ESTIMATE_PX = 124;
const VIRTUAL_OVERSCAN = 6;
const RECOMMENDED_LIST_INITIAL_RECT = { width: 440, height: 560 } as const;

export interface AppliedRecommendedRule {
  schema_name: string;
  table_name: string;
  column_name: string;
  label: ClassificationLabel;
  action: ColumnAction;
  key_name: string | null;
  transform_params?: TransformParams | null;
  preset_id?: string | null;
}

export interface RecommendedRulesDrawerProps {
  open: boolean;
  openKey: number;
  policy: Policy;
  snapshotId: string | null;
  definition: PolicyDefinition;
  summary: PolicyPrivacySummaryResponse;
  canAuthor: boolean;
  editable: boolean;
  canPreview: boolean;
  isSyncing?: boolean;
  onClose: () => void;
  onApplyRules: (rules: readonly AppliedRecommendedRule[]) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

function itemKey(item: Pick<RecommendedColumnRule, 'table_ref' | 'column_name'>): string {
  return `${item.table_ref}.${item.column_name}`;
}

function sanitizeDomIdToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'row';
}

export function RecommendedRulesDrawer({
  open,
  openKey,
  policy,
  snapshotId,
  definition,
  summary,
  canAuthor,
  editable,
  canPreview,
  isSyncing = false,
  onClose,
  onApplyRules,
  returnFocusRef,
}: RecommendedRulesDrawerProps) {
  const armCloseFocusRestore = useDismissFocusRestore({
    isVisible: open,
    returnFocusRef,
  });

  const handleClose = useCallback(() => {
    armCloseFocusRestore();
    onClose();
  }, [armCloseFocusRestore, onClose]);

  const handleApplyRules = useCallback(
    (rules: readonly AppliedRecommendedRule[]) => {
      armCloseFocusRestore();
      onApplyRules(rules);
    },
    [armCloseFocusRestore, onApplyRules],
  );

  if (!open) return null;

  return (
    <RecommendedRulesDrawerContent
      key={`${policy.id}:${openKey}`}
      policy={policy}
      snapshotId={snapshotId}
      definition={definition}
      summary={summary}
      canAuthor={canAuthor}
      editable={editable}
      canPreview={canPreview}
      isSyncing={isSyncing}
      onClose={handleClose}
      onApplyRules={handleApplyRules}
      returnFocusRef={returnFocusRef}
    />
  );
}

interface PreviewEntry {
  loading: boolean;
  pair: PreviewSamplePair | null;
  dropped: boolean;
  error: string | null;
}

type FlattenedRecommendationRow =
  | {
      kind: 'group-header';
      group: SensitivityRecommendationGroup;
      isFirstGroup: boolean;
      isExpanded: boolean;
      hasItems: boolean;
    }
  | {
      kind: 'item';
      item: RecommendedColumnRule;
      rowKey: string;
      isLastInGroup: boolean;
    };

interface RecommendationGroupHeaderRowProps {
  group: SensitivityRecommendationGroup;
  environment: PolicyEnvironment;
  isFirstGroup: boolean;
  isExpanded: boolean;
  hasItems: boolean;
  controlledItemIds: string;
  allChecked: boolean;
  someChecked: boolean;
  disabled: boolean;
  onToggleChecked: (label: ClassificationLabel) => void;
  onToggleExpanded: (label: ClassificationLabel) => void;
}

const RecommendationGroupHeaderRow = memo(function RecommendationGroupHeaderRow({
  group,
  environment,
  isFirstGroup,
  isExpanded,
  hasItems,
  controlledItemIds,
  allChecked,
  someChecked,
  disabled,
  onToggleChecked,
  onToggleExpanded,
}: RecommendationGroupHeaderRowProps) {
  const showAttachedRows = isExpanded && hasItems;
  const { triggerProps } = useDisclosureProps({
    open: isExpanded,
    controlledIds: controlledItemIds ? controlledItemIds.split(' ') : [],
  });
  const safeGroupAction = isLowerEnvActionForbiddenWithParams(
    environment,
    group.label,
    group.recommended_action,
  )
    ? getLowerEnvRecommendedSafeAction(group.label)
    : group.recommended_action;

  return (
    <div className={isFirstGroup ? '' : 'pt-4'}>
      <div
        data-testid={`recommendation-group-${group.label}`}
        className={`flex items-center justify-between gap-2 border border-slate-200 bg-slate-50 px-3.5 py-2.5 ${
          showAttachedRows ? 'rounded-t-lg' : 'rounded-lg'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <Checkbox
            aria-label={`Select all ${group.label} recommendations`}
            checked={allChecked}
            aria-checked={someChecked ? 'mixed' : allChecked}
            ref={(el) => {
              if (el) {
                el.indeterminate = someChecked;
              }
            }}
            disabled={disabled}
            onChange={() => onToggleChecked(group.label)}
          />
          <ClassificationBadge label={group.label} />
          <span className="text-xs font-semibold text-slate-800 tabular-nums">
            ({group.column_count} {group.column_count === 1 ? 'column' : 'columns'})
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {!isExpanded && (
            <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-800">
              {formatColumnAction(safeGroupAction)}
            </span>
          )}
          <button
            {...triggerProps}
            type="button"
            aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${group.label} group`}
            onClick={() => onToggleExpanded(group.label)}
            className="inline-flex items-center justify-center rounded-md px-2 py-1 text-xs text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
          >
            {isExpanded ? (
              <ChevronUp className="h-4 w-4" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
});

interface RecommendationItemRowProps {
  domId: string;
  item: RecommendedColumnRule;
  environment: PolicyEnvironment;
  rowKey: string;
  isLastInGroup: boolean;
  isChecked: boolean;
  action: ColumnAction;
  tokenKey: string;
  preview: PreviewEntry | undefined;
  disabled: boolean;
  canReadKeys: boolean;
  keysLoading: boolean;
  hasKeysError: boolean;
  canPreview: boolean;
  presetBlockReason: string | null;
  tokenizationKeys: readonly SecretRef[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onToggleChecked: (key: string) => void;
  onActionChange: (key: string, nextAction: ColumnAction) => void;
  onKeyChange: (key: string, nextKey: string) => void;
  onLoadPreview: (
    item: RecommendedColumnRule,
    action: ColumnAction,
    tokenKey: string,
  ) => Promise<void>;
}

const RecommendationItemRow = memo(function RecommendationItemRow({
  domId,
  item,
  environment,
  rowKey,
  isLastInGroup,
  isChecked,
  action,
  tokenKey,
  preview,
  disabled,
  canReadKeys,
  keysLoading,
  hasKeysError,
  canPreview,
  presetBlockReason,
  tokenizationKeys,
  scrollContainerRef,
  onToggleChecked,
  onActionChange,
  onKeyChange,
  onLoadPreview,
}: RecommendationItemRowProps) {
  const blockedHint = formatLowerEnvBlockedHint(
    POLICY_COLUMN_ACTIONS.filter((opt) => {
      const effectiveParams =
        item.recommended_preset_id && opt === item.recommended_action
          ? item.recommended_transform_params
          : null;
      return isLowerEnvActionForbiddenWithParams(environment, item.label, opt, effectiveParams);
    }),
  );
  const manualKeyHint = !canReadKeys
    ? 'Manual entry while key list is unavailable'
    : hasKeysError
      ? 'Manual entry while key list is unavailable'
      : keysLoading
        ? 'Loading key list… You can enter a key name manually.'
        : null;
  const safeRowId = sanitizeDomIdToken(rowKey);
  const presetBlockAlertId = `recommendation-preset-block-${safeRowId}`;
  const manualKeyHintId = `rec-key-hint-${safeRowId}`;
  const hasPresetBlock = Boolean(presetBlockReason);
  const previewActionLabel =
    !preview || preview.loading
      ? 'Preview masked output'
      : preview.error
        ? 'Retry masked preview'
        : 'Refresh masked preview';

  return (
    <div
      id={domId}
      data-testid={`recommendation-row-${rowKey}`}
      className={`border-x border-b border-slate-200 bg-white p-3.5 space-y-2 ${
        isLastInGroup ? 'rounded-b-lg' : ''
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Checkbox
            aria-label={`Select ${rowKey}`}
            checked={isChecked}
            disabled={disabled}
            invalid={hasPresetBlock}
            aria-describedby={hasPresetBlock ? presetBlockAlertId : undefined}
            onChange={() => onToggleChecked(rowKey)}
          />
          <div className="min-w-0">
            <DetailPopover
              heading="Column"
              content={rowKey}
              ariaLabel={`Full column path for ${rowKey}`}
              contentMonospace
              scrollContainerRef={scrollContainerRef}
              triggerClassName="block max-w-full truncate rounded text-left font-mono text-xs font-medium text-slate-900 hover:text-indigo-800 cursor-pointer"
            >
              {rowKey}
            </DetailPopover>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
              <span className="font-mono">{item.logical_type}</span>
              {item.confidence_score != null && (
                <span className="tabular-nums">
                  · {Math.round(item.confidence_score * 100)}% confidence
                </span>
              )}
              {item.detector && <span className="font-mono truncate">· {item.detector}</span>}
              {item.recommended_preset_name && (
                <span
                  data-testid={`recommendation-preset-badge-${rowKey}`}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                    action === item.recommended_action
                      ? presetBlockReason
                        ? 'border-rose-200 bg-rose-50 text-rose-800'
                        : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : 'border-slate-200 bg-slate-100 text-slate-600 line-through'
                  }`}
                >
                  Preset: {item.recommended_preset_name}
                </span>
              )}
            </div>
          </div>
        </div>

        <Select
          aria-label={`Recommended action for ${rowKey}`}
          value={action}
          disabled={disabled}
          invalid={hasPresetBlock}
          aria-describedby={hasPresetBlock ? presetBlockAlertId : undefined}
          onChange={(e) => onActionChange(rowKey, e.target.value as ColumnAction)}
          className="shrink-0 w-40 text-xs py-1 px-2"
        >
          {PROTECTIVE_ACTIONS.map((opt) => {
            const effectiveParams =
              item.recommended_preset_id && opt === item.recommended_action
                ? item.recommended_transform_params
                : null;
            const blocked = isLowerEnvActionForbiddenWithParams(
              environment,
              item.label,
              opt,
              effectiveParams,
            );
            return (
              <option key={opt} value={opt} disabled={blocked}>
                {formatColumnAction(opt)}
                {blocked ? ' (blocked in lower-env)' : ''}
              </option>
            );
          })}
        </Select>
      </div>

      {item.rationale && (
        <p
          data-testid={`recommendation-rationale-${rowKey}`}
          className="ml-6 text-[11px] leading-snug text-slate-600"
        >
          {item.rationale}
        </p>
      )}

      {blockedHint && (
        <p
          data-testid={`recommendation-blocked-hint-${rowKey}`}
          className="ml-6 text-[11px] leading-snug text-slate-500"
        >
          {blockedHint}
        </p>
      )}

      {presetBlockReason && (
        <div
          id={presetBlockAlertId}
          role="alert"
          data-testid={`recommendation-preset-block-${rowKey}`}
          className="ml-6 flex items-start gap-2 rounded border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800"
        >
          <CircleExclamationPoint
            className="h-3.5 w-3.5 shrink-0 mt-0.5 text-rose-600"
            aria-hidden="true"
          />
          <span>{presetBlockReason} Choose another action or uncheck this row to apply.</span>
        </div>
      )}

      {actionSupportsKeyName(action) && (
        <div className="ml-6 space-y-1">
          <div className="flex items-center gap-2">
            <label
              htmlFor={`rec-key-${rowKey}`}
              className="text-xs font-medium text-slate-600 shrink-0"
            >
              Key:
            </label>
            {canReadKeys && tokenizationKeys.length > 0 ? (
              <Select
                id={`rec-key-${rowKey}`}
                aria-label={`Tokenization key for ${rowKey}`}
                value={tokenKey}
                disabled={disabled}
                onChange={(e) => onKeyChange(rowKey, e.target.value)}
                className="flex-1 font-mono text-xs py-1 px-2"
              >
                <option value="">Default key</option>
                {tokenKey && !tokenizationKeys.some((k) => k.name === tokenKey) && (
                  <option value={tokenKey}>{tokenKey}</option>
                )}
                {tokenizationKeys.map((k) => (
                  <option key={k.id} value={k.name}>
                    {k.name}
                  </option>
                ))}
              </Select>
            ) : (
              <TextInput
                id={`rec-key-${rowKey}`}
                aria-label={`Tokenization key for ${rowKey}`}
                aria-describedby={manualKeyHint ? manualKeyHintId : undefined}
                value={tokenKey}
                disabled={disabled}
                placeholder="Key name (e.g. patient-token-key)"
                onChange={(e) => onKeyChange(rowKey, e.target.value)}
                className="flex-1 rounded-md font-mono text-xs py-1 px-2"
              />
            )}
          </div>
          {!(canReadKeys && tokenizationKeys.length > 0) && manualKeyHint && (
            <p id={manualKeyHintId} className="text-[11px] text-slate-500">
              {manualKeyHint}
            </p>
          )}
        </div>
      )}

      {canPreview && (
        <div className="ml-6 space-y-1.5">
          <button
            type="button"
            aria-label={formatRowActionLabel(previewActionLabel, rowKey)}
            aria-busy={preview?.loading ?? false}
            aria-disabled={preview?.loading ?? false}
            onClick={() => void onLoadPreview(item, action, tokenKey)}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 hover:underline aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            <Eye className="h-3 w-3" aria-hidden="true" />
            {previewActionLabel}
          </button>

          <LoadingStatus
            active={Boolean(preview?.loading)}
            className="rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600"
          >
            Loading masked preview…
          </LoadingStatus>
          <LiveStatusRegion
            tone="neutral"
            icon={null}
            bannerTestId={`recommendation-preview-${rowKey}`}
            message={
              preview && !preview.loading && !preview.error && !preview.dropped && !preview.pair
                ? 'No sample rows available for preview.'
                : null
            }
            className="rounded px-2.5 py-1.5 text-[11px] font-normal text-slate-600"
          />
          {preview &&
            !preview.loading &&
            (preview.error ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800"
              >
                <CircleExclamationPoint
                  className="h-3.5 w-3.5 shrink-0 mt-0.5 text-rose-600"
                  aria-hidden="true"
                />
                <span className="wrap-break-word">{preview.error}</span>
              </div>
            ) : preview.dropped ? (
              <div
                data-testid={`recommendation-preview-${rowKey}`}
                className="rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700"
              >
                Column omitted from output (drop)
              </div>
            ) : preview.pair ? (
              <ScrollableRegion
                axis="x"
                ariaLabel={`Masked output preview for ${rowKey}`}
                data-testid={`recommendation-preview-${rowKey}`}
                className="flex items-center gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700"
              >
                <span className="whitespace-nowrap shrink-0">{preview.pair.input ?? 'NULL'}</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                <span className="whitespace-nowrap shrink-0 font-medium text-emerald-800">
                  {preview.pair.output ?? 'NULL'}
                </span>
              </ScrollableRegion>
            ) : null)}
        </div>
      )}
    </div>
  );
});

function RecommendedRulesDrawerContent({
  policy,
  snapshotId,
  definition,
  summary,
  canAuthor,
  editable,
  canPreview,
  isSyncing = false,
  onClose,
  onApplyRules,
  returnFocusRef,
}: Omit<RecommendedRulesDrawerProps, 'open' | 'openKey'>) {
  const titleId = useId();
  const itemRowIdPrefix = useId();
  const getItemDomId = useCallback(
    (rowKey: string) => `${itemRowIdPrefix}-rec-item-${sanitizeDomIdToken(rowKey)}`,
    [itemRowIdPrefix],
  );
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const listScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const loadingPreviewKeysRef = useRef<Set<string>>(new Set());
  const previewRequestSeqRef = useRef<Record<string, number>>({});
  const announce = useLiveAnnounce();
  const { hasPermission } = useSession();
  const canReadKeys = hasPermission('keys:read');
  const { keysQuery, tokenizationKeys } = useTokenizationKeyPicker({ enabled: canReadKeys });
  const keysLoading = canReadKeys && keysQuery.isLoading;
  const keysError = canReadKeys ? keysQuery.error : null;
  const keysFetching = canReadKeys && keysQuery.isFetching;
  const hasKeysError = Boolean(keysError);
  const handleRetryKeys = useCallback(() => {
    void keysQuery.refetch();
  }, [keysQuery]);
  const defaultTokenKey = tokenizationKeys[0]?.name ?? '';
  const controlsDisabled = !canAuthor || !editable;

  const allItems = useMemo(
    () => summary.recommendation_groups.flatMap((g) => g.items),
    [summary.recommendation_groups],
  );

  const itemByKey = useMemo(() => {
    const map = new Map<string, RecommendedColumnRule>();
    for (const item of allItems) {
      map.set(itemKey(item), item);
    }
    return map;
  }, [allItems]);

  const tableRuleByRef = useMemo(() => {
    const map = new Map<string, PolicyTableRule>();
    for (const table of definition.tables) {
      map.set(`${table.schema_name}.${table.table_name}`, table);
    }
    return map;
  }, [definition.tables]);

  const groupKeysByLabel = useMemo(() => {
    const map = new Map<ClassificationLabel, readonly string[]>();
    for (const group of summary.recommendation_groups) {
      map.set(
        group.label,
        group.items.map((item) => itemKey(item)),
      );
    }
    return map;
  }, [summary.recommendation_groups]);

  // Initialize checked set with all recommended items selected by default, and reconcile
  // live coverage updates while preserving explicit user toggles.
  const [reconciledGroups, setReconciledGroups] = useState(summary.recommendation_groups);
  const [seenItemKeys, setSeenItemKeys] = useState<Set<string>>(
    () => new Set(allItems.map((item) => itemKey(item))),
  );
  const [seenGroupLabels, setSeenGroupLabels] = useState<Set<ClassificationLabel>>(
    () => new Set(summary.recommendation_groups.map((g) => g.label)),
  );
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(
    () => new Set(allItems.map((item) => itemKey(item))),
  );
  const [actionOverrides, setActionOverrides] = useState<Record<string, ColumnAction>>({});
  const [keyOverrides, setKeyOverrides] = useState<Record<string, string>>({});
  const [expandedGroups, setExpandedGroups] = useState<Set<ClassificationLabel>>(
    () => new Set(summary.recommendation_groups.map((g) => g.label)),
  );
  const [previews, setPreviews] = useState<Record<string, PreviewEntry>>({});

  if (summary.recommendation_groups !== reconciledGroups) {
    setReconciledGroups(summary.recommendation_groups);
    const currentItemKeys = new Set(allItems.map((item) => itemKey(item)));
    const currentGroupLabels = new Set(summary.recommendation_groups.map((g) => g.label));

    setCheckedKeys((prev) => {
      const next = new Set<string>();
      for (const key of currentItemKeys) {
        if (prev.has(key) || !seenItemKeys.has(key)) {
          next.add(key);
        }
      }
      return next;
    });

    setExpandedGroups((prev) => {
      const next = new Set<ClassificationLabel>();
      for (const label of currentGroupLabels) {
        if (prev.has(label) || !seenGroupLabels.has(label)) {
          next.add(label);
        }
      }
      return next;
    });

    setSeenItemKeys(currentItemKeys);
    setSeenGroupLabels(currentGroupLabels);
  }

  const groupSelectionByLabel = useMemo(() => {
    const map = new Map<ClassificationLabel, { allChecked: boolean; someChecked: boolean }>();
    for (const [label, keys] of groupKeysByLabel) {
      let checkedInGroup = 0;
      for (const key of keys) {
        if (checkedKeys.has(key)) checkedInGroup += 1;
      }
      const allChecked = keys.length > 0 && checkedInGroup === keys.length;
      const someChecked = checkedInGroup > 0 && !allChecked;
      map.set(label, { allChecked, someChecked });
    }
    return map;
  }, [groupKeysByLabel, checkedKeys]);

  const flattenedRows = useMemo<FlattenedRecommendationRow[]>(() => {
    const rows: FlattenedRecommendationRow[] = [];
    for (let groupIdx = 0; groupIdx < summary.recommendation_groups.length; groupIdx += 1) {
      const group = summary.recommendation_groups[groupIdx]!;
      const isExpanded = expandedGroups.has(group.label);
      rows.push({
        kind: 'group-header',
        group,
        isFirstGroup: groupIdx === 0,
        isExpanded,
        hasItems: group.items.length > 0,
      });
      if (isExpanded) {
        const itemCount = group.items.length;
        for (let itemIdx = 0; itemIdx < itemCount; itemIdx += 1) {
          const item = group.items[itemIdx]!;
          rows.push({
            kind: 'item',
            item,
            rowKey: itemKey(item),
            isLastInGroup: itemIdx === itemCount - 1,
          });
        }
      }
    }
    return rows;
  }, [summary.recommendation_groups, expandedGroups]);

  const toggleGroupExpanded = useCallback((label: ClassificationLabel) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  }, []);

  const toggleGroupChecked = useCallback(
    (label: ClassificationLabel) => {
      const groupKeys = groupKeysByLabel.get(label);
      if (!groupKeys || groupKeys.length === 0) return;
      setCheckedKeys((prev) => {
        const allChecked = groupKeys.every((k) => prev.has(k));
        const next = new Set(prev);
        for (const k of groupKeys) {
          if (allChecked) next.delete(k);
          else next.add(k);
        }
        return next;
      });
    },
    [groupKeysByLabel],
  );

  const toggleItemChecked = useCallback((key: string) => {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const clearPreview = useCallback((key: string) => {
    previewRequestSeqRef.current[key] = (previewRequestSeqRef.current[key] ?? 0) + 1;
    loadingPreviewKeysRef.current.delete(key);
    setPreviews((prev) => {
      if (!Object.hasOwn(prev, key)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  }, []);

  const handleActionChange = useCallback(
    (key: string, nextAction: ColumnAction) => {
      const item = itemByKey.get(key);
      const effectiveParams =
        item && item.recommended_preset_id && nextAction === item.recommended_action
          ? item.recommended_transform_params
          : null;
      if (
        !item ||
        isLowerEnvActionForbiddenWithParams(
          policy.environment,
          item.label,
          nextAction,
          effectiveParams,
        )
      ) {
        return;
      }
      setActionOverrides((prev) => ({ ...prev, [key]: nextAction }));
      clearPreview(key);
    },
    [clearPreview, itemByKey, policy.environment],
  );

  const handleKeyChange = useCallback(
    (key: string, nextKey: string) => {
      setKeyOverrides((prev) => ({ ...prev, [key]: nextKey }));
      clearPreview(key);
    },
    [clearPreview],
  );

  const handleLoadPreview = useCallback(
    async (item: RecommendedColumnRule, action: ColumnAction, tokenKey: string) => {
      const key = itemKey(item);
      if (loadingPreviewKeysRef.current.has(key)) return;

      const keyName = actionSupportsKeyName(action) ? tokenKey || null : null;
      const tableRule = tableRuleByRef.get(`${item.schema_name}.${item.table_name}`);

      const requestSeq = (previewRequestSeqRef.current[key] ?? 0) + 1;
      previewRequestSeqRef.current[key] = requestSeq;
      loadingPreviewKeysRef.current.add(key);

      setPreviews((prev) => ({
        ...prev,
        [key]: { loading: true, pair: null, dropped: false, error: null },
      }));
      announce(`Loading masked preview for ${key}.`);

      try {
        const resp = await previewPolicyColumns(policy.id, {
          table_rule: {
            schema_name: item.schema_name,
            table_name: item.table_name,
            entity_type: tableRule?.entity_type ?? null,
            entity_key_column: tableRule?.entity_key_column ?? null,
            columns: [
              {
                column: item.column_name,
                classification: item.label,
                action,
                entity_type: tableRule?.entity_type ?? null,
                key_name: keyName,
                ...(item.recommended_preset_id && action === item.recommended_action
                  ? {
                      transform_params: item.recommended_transform_params ?? null,
                      preset_id: item.recommended_preset_id,
                    }
                  : {}),
              },
            ],
            rows: tableRule?.rows ?? [],
          },
          snapshot_id: snapshotId,
          column: item.column_name,
          use_unmasked: false,
          reason: null,
        });
        if (previewRequestSeqRef.current[key] !== requestSeq) return;
        const colResult = resp.columns[0];
        const pair = colResult?.samples[0] ?? null;
        const dropped = Boolean(colResult?.dropped);
        setPreviews((prev) => ({
          ...prev,
          [key]: {
            loading: false,
            pair,
            dropped,
            error: null,
          },
        }));
        if (dropped) {
          announce(`Preview loaded for ${key}: column omitted from output.`);
        } else if (pair) {
          announce(`Masked preview loaded for ${key}.`);
        } else {
          announce(`No sample rows available for preview for ${key}.`);
        }
      } catch (err) {
        if (previewRequestSeqRef.current[key] !== requestSeq) return;
        const message = errorMessage(err, 'Preview unavailable for this column.');
        setPreviews((prev) => ({
          ...prev,
          [key]: {
            loading: false,
            pair: null,
            dropped: false,
            error: message,
          },
        }));
      } finally {
        if (previewRequestSeqRef.current[key] === requestSeq) {
          loadingPreviewKeysRef.current.delete(key);
        }
      }
    },
    [announce, policy.id, snapshotId, tableRuleByRef],
  );

  const selectedItems = useMemo(
    () => allItems.filter((item) => checkedKeys.has(itemKey(item))),
    [allItems, checkedKeys],
  );
  const resolveEffectiveAction = useCallback(
    (item: RecommendedColumnRule, key: string): ColumnAction => {
      const candidate = actionOverrides[key] ?? item.recommended_action;
      const effectiveParams =
        item.recommended_preset_id && candidate === item.recommended_action
          ? item.recommended_transform_params
          : null;
      return isLowerEnvActionForbiddenWithParams(
        policy.environment,
        item.label,
        candidate,
        effectiveParams,
      )
        ? getLowerEnvRecommendedSafeAction(item.label)
        : candidate;
    },
    [actionOverrides, policy.environment],
  );
  const getActivePresetBlockReason = useCallback(
    (item: RecommendedColumnRule, action: ColumnAction): string | null => {
      if (!item.recommended_preset_id || action !== item.recommended_action) {
        return null;
      }
      return getPresetLowerEnvBlockReason(policy.environment, item.label, {
        action: item.recommended_action,
        transform_params: item.recommended_transform_params ?? null,
      });
    },
    [policy.environment],
  );
  const blockedSelectedPresetCount = useMemo(() => {
    let count = 0;
    for (const item of selectedItems) {
      const key = itemKey(item);
      const action = resolveEffectiveAction(item, key);
      if (getActivePresetBlockReason(item, action)) {
        count += 1;
      }
    }
    return count;
  }, [getActivePresetBlockReason, resolveEffectiveAction, selectedItems]);
  const selectedCount = selectedItems.length;
  const totalCount = allItems.length;
  const canApply =
    canAuthor && editable && !isSyncing && selectedCount > 0 && blockedSelectedPresetCount === 0;

  const handleApply = () => {
    if (!canApply) return;
    const rules: AppliedRecommendedRule[] = [];
    for (const item of selectedItems) {
      const key = itemKey(item);
      const action = resolveEffectiveAction(item, key);
      const presetStillActive =
        Boolean(item.recommended_preset_id) && action === item.recommended_action;
      const effectiveParams = presetStillActive
        ? (item.recommended_transform_params ?? null)
        : null;
      if (
        isLowerEnvActionForbiddenWithParams(policy.environment, item.label, action, effectiveParams)
      ) {
        continue;
      }
      if (getActivePresetBlockReason(item, action)) {
        continue;
      }
      const defaultItemKey =
        presetStillActive && item.recommended_key_name
          ? item.recommended_key_name
          : defaultTokenKey;
      const rawKey = Object.hasOwn(keyOverrides, key) ? (keyOverrides[key] ?? '') : defaultItemKey;
      const keyName = actionSupportsKeyName(action) ? rawKey.trim() || null : null;
      rules.push({
        schema_name: item.schema_name,
        table_name: item.table_name,
        column_name: item.column_name,
        label: item.label,
        action,
        key_name: keyName,
        ...(presetStillActive
          ? {
              transform_params: item.recommended_transform_params ?? null,
              preset_id: item.recommended_preset_id ?? null,
            }
          : {}),
      });
    }
    if (rules.length === 0) return;
    onApplyRules(rules);
  };

  const estimateRowSize = useCallback(
    (index: number) => {
      const row = flattenedRows[index];
      if (!row) return ITEM_ROW_ESTIMATE_PX;
      if (row.kind === 'group-header') {
        return row.isFirstGroup ? GROUP_HEADER_ESTIMATE_PX : SUBSEQUENT_GROUP_HEADER_ESTIMATE_PX;
      }
      return ITEM_ROW_ESTIMATE_PX;
    },
    [flattenedRows],
  );

  const getRowKey = useCallback(
    (row: FlattenedRecommendationRow) =>
      row.kind === 'group-header' ? `group:${row.group.label}` : `item:${row.rowKey}`,
    [],
  );

  const renderRow = useCallback(
    (
      row: FlattenedRecommendationRow,
      _index: number,
      mountedRows: readonly FlattenedRecommendationRow[],
    ) => {
      if (row.kind === 'group-header') {
        const selection = groupSelectionByLabel.get(row.group.label);
        const controlledItemIds = row.isExpanded
          ? mountedRows
              .filter(
                (mountedRow): mountedRow is Extract<FlattenedRecommendationRow, { kind: 'item' }> =>
                  mountedRow.kind === 'item' && mountedRow.item.label === row.group.label,
              )
              .map((mountedRow) => getItemDomId(mountedRow.rowKey))
              .join(' ')
          : '';
        return (
          <RecommendationGroupHeaderRow
            group={row.group}
            environment={policy.environment}
            isFirstGroup={row.isFirstGroup}
            isExpanded={row.isExpanded}
            hasItems={row.hasItems}
            controlledItemIds={controlledItemIds}
            allChecked={selection?.allChecked ?? false}
            someChecked={selection?.someChecked ?? false}
            disabled={controlsDisabled}
            onToggleChecked={toggleGroupChecked}
            onToggleExpanded={toggleGroupExpanded}
          />
        );
      }

      const { item, rowKey, isLastInGroup } = row;
      const action = resolveEffectiveAction(item, rowKey);
      const presetBlockReason = getActivePresetBlockReason(item, action);
      const defaultItemKey =
        item.recommended_preset_id &&
        action === item.recommended_action &&
        item.recommended_key_name
          ? item.recommended_key_name
          : defaultTokenKey;
      const tokenKey = Object.hasOwn(keyOverrides, rowKey)
        ? (keyOverrides[rowKey] ?? '')
        : defaultItemKey;

      return (
        <RecommendationItemRow
          domId={getItemDomId(rowKey)}
          item={item}
          environment={policy.environment}
          rowKey={rowKey}
          isLastInGroup={isLastInGroup}
          isChecked={checkedKeys.has(rowKey)}
          action={action}
          tokenKey={tokenKey}
          preview={previews[rowKey]}
          disabled={controlsDisabled}
          canReadKeys={canReadKeys}
          keysLoading={keysLoading}
          hasKeysError={hasKeysError}
          canPreview={canPreview}
          presetBlockReason={presetBlockReason}
          tokenizationKeys={tokenizationKeys}
          scrollContainerRef={listScrollContainerRef}
          onToggleChecked={toggleItemChecked}
          onActionChange={handleActionChange}
          onKeyChange={handleKeyChange}
          onLoadPreview={handleLoadPreview}
        />
      );
    },
    [
      canPreview,
      canReadKeys,
      checkedKeys,
      controlsDisabled,
      defaultTokenKey,
      getActivePresetBlockReason,
      getItemDomId,
      groupSelectionByLabel,
      handleActionChange,
      handleKeyChange,
      handleLoadPreview,
      hasKeysError,
      keyOverrides,
      keysLoading,
      policy.environment,
      previews,
      resolveEffectiveAction,
      toggleGroupChecked,
      toggleGroupExpanded,
      toggleItemChecked,
      tokenizationKeys,
    ],
  );

  return (
    <SlideOverDrawer
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeBtnRef}
      returnFocusRef={returnFocusRef}
      dialogTestId="recommended-rules-drawer"
      widthClassName="max-w-[480px]"
      panelClassName="overflow-hidden"
    >
      {/* Header */}
      <div className="shrink-0">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <Heading level="drawer" id={titleId} className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
              Recommended Rules
            </Heading>
            <p className="mt-0.5 text-xs text-slate-600 tabular-nums">
              {totalCount} unprotected sensitive {totalCount === 1 ? 'column' : 'columns'} in{' '}
              <span className="font-mono font-medium text-slate-900">{policy.name}</span>
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="Close Recommended Rules"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Read-only RBAC notice */}
        {!canAuthor && (
          <div
            role="note"
            data-testid="recommended-rules-readonly-notice"
            className="border-b border-slate-200 bg-slate-50 px-5 py-3 text-xs text-slate-700 flex items-start gap-2"
          >
            <Lock className="h-4 w-4 shrink-0 text-slate-500 mt-0.5" aria-hidden="true" />
            <p>
              Read-only view. {formatRbacRequirement('policies:author')} Apply controls are
              disabled.
            </p>
          </div>
        )}

        {canAuthor && !editable && (
          <div
            data-testid="recommended-rules-locked-notice"
            className="border-b border-amber-200 bg-amber-50 px-5 py-3 text-xs text-amber-950"
          >
            This policy version is currently read-only. Return to the latest editable draft to apply
            recommended rules.
          </div>
        )}

        <LiveStatusRegion
          tone="info"
          bannerTestId="recommended-rules-syncing-notice"
          icon={
            <LoaderCircle
              className="h-3.5 w-3.5 animate-spin shrink-0 text-indigo-700"
              aria-hidden="true"
            />
          }
          message={
            isSyncing
              ? 'Updating coverage… Apply is disabled until coverage finishes updating.'
              : null
          }
          className="rounded-none border-x-0 border-t-0 px-5 py-3 text-xs font-normal"
        />

        <LoadingStatus
          active={keysLoading}
          testId="recommended-rules-keys-loading"
          className="border-b border-slate-200 bg-slate-50 px-5 py-2.5 text-xs text-slate-700 flex items-center gap-2"
        >
          <LoaderCircle
            className="h-3.5 w-3.5 animate-spin shrink-0 text-slate-600"
            aria-hidden="true"
          />
          <span>Loading tokenization keys…</span>
        </LoadingStatus>

        {keysError && (
          <QueryErrorBanner
            tone="warning"
            compact
            error={keysError}
            title="Could not load tokenization keys"
            fallback="Enter a key name manually or retry."
            onRetry={handleRetryKeys}
            isRetrying={keysFetching}
            returnFocusRef={closeBtnRef}
            testId="recommended-rules-keys-error"
            className="rounded-none border-x-0 border-t-0 px-5 py-2.5"
          />
        )}
      </div>

      {/* Body */}
      {summary.recommendation_groups.length === 0 ? (
        <ScrollableRegion axis="y" ariaLabelledBy={titleId} className="flex-1 min-h-0 p-5">
          <p className="text-sm text-slate-600">
            No unprotected sensitive columns require recommendations.
          </p>
        </ScrollableRegion>
      ) : (
        <VirtualizedList
          ariaLabelledBy={titleId}
          items={flattenedRows}
          estimateSize={estimateRowSize}
          getItemKey={getRowKey}
          renderItem={renderRow}
          measureElement={true}
          overscan={VIRTUAL_OVERSCAN}
          initialRect={RECOMMENDED_LIST_INITIAL_RECT}
          scrollContainerRef={listScrollContainerRef}
          className="flex-1 min-h-0 p-5"
          data-testid="recommended-rules-list"
        />
      )}

      {/* Footer */}
      <div className="shrink-0 flex items-center justify-between gap-3 border-t border-slate-200 bg-white px-5 py-3.5">
        <span
          data-testid="recommended-rules-selection-count"
          className="text-xs font-medium text-slate-600 tabular-nums"
        >
          {selectedCount} of {totalCount} {totalCount === 1 ? 'rule' : 'rules'} selected
        </span>
        <div className="flex items-center gap-2">
          <OutlinedButton onClick={onClose}>Cancel</OutlinedButton>
          <ActionButton
            disabled={!canApply}
            disabledReason={
              isSyncing
                ? 'Waiting for coverage to finish updating'
                : blockedSelectedPresetCount > 0
                  ? 'Resolve or uncheck presets blocked by lower-env guardrails before applying'
                  : undefined
            }
            onClick={handleApply}
            data-testid="recommended-rules-apply-btn"
            className="tabular-nums"
          >
            Apply {selectedCount} {selectedCount === 1 ? 'Rule' : 'Rules'} to Draft
          </ActionButton>
        </div>
      </div>
    </SlideOverDrawer>
  );
}
