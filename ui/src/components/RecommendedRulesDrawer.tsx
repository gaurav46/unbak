import { useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, Eye, Lock, Sparkles, X } from 'lucide-react';
import { previewPolicyColumns, useKeys } from '../api/hooks';
import type {
  ClassificationLabel,
  ColumnAction,
  Policy,
  PolicyDefinition,
  PolicyPrivacySummaryResponse,
  PreviewSamplePair,
  RecommendedColumnRule,
  SensitivityRecommendationGroup,
} from '../api/types';
import { useLiveAnnounce } from '../context/LiveAnnouncerContext';
import { useSession } from '../context/SessionContext';
import { formatRbacRequirement } from '../lib/rbacGuidance';
import { actionSupportsKeyName } from '../lib/transformParams';
import { ActionButton, Checkbox, OutlinedButton, Select, TextInput } from './FormControls';
import { LoadingStatus } from './LiveStatusRegion';
import { ModalDialog } from './ModalDialog';
import { ScrollableRegion } from './ScrollableRegion';
import { ClassificationBadge } from './StatusBadge';

const PROTECTIVE_ACTIONS: readonly ColumnAction[] = [
  'tokenize',
  'fake',
  'date_shift',
  'generalize',
  'redact',
  'null',
  'drop',
];

export interface AppliedRecommendedRule {
  schema_name: string;
  table_name: string;
  column_name: string;
  label: ClassificationLabel;
  action: ColumnAction;
  key_name: string | null;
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
  onClose: () => void;
  onApplyRules: (rules: readonly AppliedRecommendedRule[]) => void;
}

function itemKey(item: Pick<RecommendedColumnRule, 'table_ref' | 'column_name'>): string {
  return `${item.table_ref}.${item.column_name}`;
}

function sanitizeIdSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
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
  onClose,
  onApplyRules,
}: RecommendedRulesDrawerProps) {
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
      onClose={onClose}
      onApplyRules={onApplyRules}
    />
  );
}

interface PreviewEntry {
  loading: boolean;
  pair: PreviewSamplePair | null;
  dropped: boolean;
  error: string | null;
}

function RecommendedRulesDrawerContent({
  policy,
  snapshotId,
  definition,
  summary,
  canAuthor,
  editable,
  canPreview,
  onClose,
  onApplyRules,
}: Omit<RecommendedRulesDrawerProps, 'open' | 'openKey'>) {
  const titleId = useId();
  const groupPanelIdPrefix = useId();
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const loadingPreviewKeysRef = useRef<Set<string>>(new Set());
  const previewRequestSeqRef = useRef<Record<string, number>>({});
  const announce = useLiveAnnounce();
  const { hasPermission } = useSession();
  const canReadKeys = hasPermission('keys:read');
  const keysQuery = useKeys(canReadKeys);
  const tokenizationKeys = useMemo(
    () => (keysQuery.data ?? []).filter((k) => k.purpose === 'tokenization'),
    [keysQuery.data],
  );
  const defaultTokenKey = tokenizationKeys[0]?.name ?? '';

  const allItems = useMemo(
    () => summary.recommendation_groups.flatMap((g) => g.items),
    [summary.recommendation_groups],
  );

  // Initialize checked set with all recommended items selected by default.
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(
    () => new Set(allItems.map((item) => itemKey(item))),
  );
  const [actionOverrides, setActionOverrides] = useState<Record<string, ColumnAction>>({});
  const [keyOverrides, setKeyOverrides] = useState<Record<string, string>>({});
  const [expandedGroups, setExpandedGroups] = useState<Set<ClassificationLabel>>(
    () => new Set(summary.recommendation_groups.map((g) => g.label)),
  );
  const [previews, setPreviews] = useState<Record<string, PreviewEntry>>({});

  const effectiveActionFor = (item: RecommendedColumnRule): ColumnAction =>
    actionOverrides[itemKey(item)] ?? item.recommended_action;

  const effectiveKeyFor = (item: RecommendedColumnRule): string => {
    const key = itemKey(item);
    if (Object.hasOwn(keyOverrides, key)) return keyOverrides[key] ?? '';
    return defaultTokenKey;
  };

  const toggleGroupExpanded = (label: ClassificationLabel) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const toggleGroupChecked = (group: SensitivityRecommendationGroup) => {
    const groupKeys = group.items.map((i) => itemKey(i));
    const allChecked = groupKeys.every((k) => checkedKeys.has(k));
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      for (const k of groupKeys) {
        if (allChecked) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  };

  const toggleItemChecked = (key: string) => {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const clearPreview = (key: string) => {
    previewRequestSeqRef.current[key] = (previewRequestSeqRef.current[key] ?? 0) + 1;
    loadingPreviewKeysRef.current.delete(key);
    setPreviews((prev) => {
      if (!Object.hasOwn(prev, key)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  };

  const handleLoadPreview = async (item: RecommendedColumnRule) => {
    const key = itemKey(item);
    if (previews[key]?.loading || loadingPreviewKeysRef.current.has(key)) return;

    const action = effectiveActionFor(item);
    const keyName = actionSupportsKeyName(action) ? effectiveKeyFor(item) || null : null;
    const tableRule = definition.tables.find(
      (t) => t.schema_name === item.schema_name && t.table_name === item.table_name,
    );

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
    } catch {
      if (previewRequestSeqRef.current[key] !== requestSeq) return;
      setPreviews((prev) => ({
        ...prev,
        [key]: {
          loading: false,
          pair: null,
          dropped: false,
          error: 'Preview unavailable for this column.',
        },
      }));
    } finally {
      if (previewRequestSeqRef.current[key] === requestSeq) {
        loadingPreviewKeysRef.current.delete(key);
      }
    }
  };

  const selectedItems = allItems.filter((item) => checkedKeys.has(itemKey(item)));
  const selectedCount = selectedItems.length;
  const totalCount = allItems.length;
  const canApply = canAuthor && editable && selectedCount > 0;

  const handleApply = () => {
    if (!canApply) return;
    const rules: AppliedRecommendedRule[] = selectedItems.map((item) => {
      const action = effectiveActionFor(item);
      const keyName = actionSupportsKeyName(action) ? effectiveKeyFor(item).trim() || null : null;
      return {
        schema_name: item.schema_name,
        table_name: item.table_name,
        column_name: item.column_name,
        label: item.label,
        action,
        key_name: keyName,
      };
    });
    onApplyRules(rules);
  };

  return (
    <ModalDialog
      open
      onClose={onClose}
      labelledBy={titleId}
      initialFocusRef={closeBtnRef}
      backdropClassName="fixed inset-0 z-50 flex justify-end bg-slate-900/25"
      className="flex h-full w-full max-w-[480px] flex-col border-l border-slate-200 bg-white shadow-2xl"
    >
      {/* Header */}
      <div
        data-testid="recommended-rules-drawer"
        className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4 shrink-0"
      >
        <div className="min-w-0">
          <h2
            id={titleId}
            className="flex items-center gap-2 text-base font-semibold text-slate-900"
          >
            <Sparkles className="h-4 w-4 text-indigo-600 shrink-0" aria-hidden="true" />
            Recommended Rules
          </h2>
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
            Read-only view. {formatRbacRequirement('policies:author')} Apply controls are disabled.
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

      {/* Scrollable Accordion Groups */}
      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {summary.recommendation_groups.length === 0 ? (
          <p className="text-sm text-slate-600">
            No unprotected sensitive columns require recommendations.
          </p>
        ) : (
          summary.recommendation_groups.map((group) => {
            const isExpanded = expandedGroups.has(group.label);
            const panelId = `${groupPanelIdPrefix}-group-${sanitizeIdSegment(group.label)}`;
            const groupKeys = group.items.map((i) => itemKey(i));
            const checkedInGroup = groupKeys.filter((k) => checkedKeys.has(k)).length;
            const allChecked = groupKeys.length > 0 && checkedInGroup === groupKeys.length;
            const someChecked = checkedInGroup > 0 && !allChecked;

            return (
              <div
                key={group.label}
                data-testid={`recommendation-group-${group.label}`}
                className="overflow-hidden rounded-lg border border-slate-200 bg-white"
              >
                <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3.5 py-2.5">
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
                      disabled={!canAuthor || !editable}
                      onChange={() => toggleGroupChecked(group)}
                    />
                    <ClassificationBadge label={group.label} />
                    <span className="text-xs font-semibold text-slate-800 tabular-nums">
                      ({group.column_count} {group.column_count === 1 ? 'column' : 'columns'})
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!isExpanded && (
                      <span className="rounded-full bg-slate-200 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-800">
                        {group.recommended_action}
                      </span>
                    )}
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      aria-controls={panelId}
                      aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${group.label} group`}
                      onClick={() => toggleGroupExpanded(group.label)}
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

                <div id={panelId} hidden={!isExpanded} className="divide-y divide-slate-200">
                  {isExpanded &&
                    group.items.map((item) => {
                      const key = itemKey(item);
                      const isChecked = checkedKeys.has(key);
                      const action = effectiveActionFor(item);
                      const tokenKey = effectiveKeyFor(item);
                      const preview = previews[key];

                      return (
                        <div
                          key={key}
                          data-testid={`recommendation-row-${key}`}
                          className="p-3.5 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <Checkbox
                                aria-label={`Select ${key}`}
                                checked={isChecked}
                                disabled={!canAuthor || !editable}
                                onChange={() => toggleItemChecked(key)}
                              />
                              <div className="min-w-0">
                                <div
                                  className="truncate font-mono text-xs font-medium text-slate-900"
                                  title={key}
                                >
                                  {key}
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                                  <span className="font-mono">{item.logical_type}</span>
                                  {item.confidence_score != null && (
                                    <span className="tabular-nums">
                                      · {Math.round(item.confidence_score * 100)}% confidence
                                    </span>
                                  )}
                                  {item.detector && (
                                    <span className="font-mono truncate">· {item.detector}</span>
                                  )}
                                </div>
                              </div>
                            </div>

                            <Select
                              aria-label={`Recommended action for ${key}`}
                              value={action}
                              disabled={!canAuthor || !editable}
                              onChange={(e) => {
                                const nextAction = e.target.value as ColumnAction;
                                setActionOverrides((prev) => ({ ...prev, [key]: nextAction }));
                                clearPreview(key);
                              }}
                              className="shrink-0 font-mono text-xs py-1 px-2"
                            >
                              {PROTECTIVE_ACTIONS.map((opt) => (
                                <option key={opt} value={opt}>
                                  {opt}
                                </option>
                              ))}
                            </Select>
                          </div>

                          {actionSupportsKeyName(action) && (
                            <div className="ml-6 flex items-center gap-2">
                              <label
                                htmlFor={`rec-key-${key}`}
                                className="text-xs font-medium text-slate-600 shrink-0"
                              >
                                Key:
                              </label>
                              {canReadKeys && tokenizationKeys.length > 0 ? (
                                <Select
                                  id={`rec-key-${key}`}
                                  aria-label={`Tokenization key for ${key}`}
                                  value={tokenKey}
                                  disabled={!canAuthor || !editable}
                                  onChange={(e) => {
                                    setKeyOverrides((prev) => ({ ...prev, [key]: e.target.value }));
                                    clearPreview(key);
                                  }}
                                  className="flex-1 font-mono text-xs py-1 px-2"
                                >
                                  <option value="">Default key</option>
                                  {tokenizationKeys.map((k) => (
                                    <option key={k.id} value={k.name}>
                                      {k.name}
                                    </option>
                                  ))}
                                </Select>
                              ) : (
                                <TextInput
                                  id={`rec-key-${key}`}
                                  aria-label={`Tokenization key for ${key}`}
                                  value={tokenKey}
                                  disabled={!canAuthor || !editable}
                                  placeholder="Key name (e.g. patient-token-key)"
                                  onChange={(e) => {
                                    setKeyOverrides((prev) => ({ ...prev, [key]: e.target.value }));
                                    clearPreview(key);
                                  }}
                                  className="flex-1 rounded-md font-mono text-xs py-1 px-2"
                                />
                              )}
                            </div>
                          )}

                          {canPreview && (
                            <div className="ml-6 space-y-1.5">
                              <button
                                type="button"
                                aria-busy={preview?.loading ?? false}
                                aria-disabled={preview?.loading ?? false}
                                onClick={() => void handleLoadPreview(item)}
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:text-indigo-900 hover:underline aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                              >
                                <Eye className="h-3 w-3" aria-hidden="true" />
                                {!preview || preview.loading
                                  ? 'Preview masked output'
                                  : preview.error
                                    ? 'Retry masked preview'
                                    : 'Refresh masked preview'}
                              </button>

                              {preview &&
                                (preview.loading ? (
                                  <LoadingStatus className="rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600">
                                    Loading masked preview…
                                  </LoadingStatus>
                                ) : preview.error ? (
                                  <div
                                    role="alert"
                                    className="rounded border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800"
                                  >
                                    {preview.error}
                                  </div>
                                ) : preview.dropped ? (
                                  <div
                                    data-testid={`recommendation-preview-${key}`}
                                    className="rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700"
                                  >
                                    Column omitted from output (drop)
                                  </div>
                                ) : preview.pair ? (
                                  <ScrollableRegion
                                    axis="x"
                                    ariaLabel={`Masked output preview for ${key}`}
                                    data-testid={`recommendation-preview-${key}`}
                                    className="flex items-center gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700"
                                  >
                                    <span className="whitespace-nowrap shrink-0">
                                      {preview.pair.input ?? 'NULL'}
                                    </span>
                                    <ArrowRight
                                      className="h-3.5 w-3.5 shrink-0 text-slate-500"
                                      aria-hidden="true"
                                    />
                                    <span className="whitespace-nowrap shrink-0 font-medium text-emerald-800">
                                      {preview.pair.output ?? 'NULL'}
                                    </span>
                                  </ScrollableRegion>
                                ) : (
                                  <div
                                    role="status"
                                    aria-live="polite"
                                    aria-atomic="true"
                                    data-testid={`recommendation-preview-${key}`}
                                    className="rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600"
                                  >
                                    No sample rows available for preview.
                                  </div>
                                ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Sticky Footer */}
      <div className="flex items-center justify-between gap-3 border-t border-slate-200 bg-white px-5 py-3.5 shrink-0">
        <span
          data-testid="recommended-rules-selection-count"
          className="text-xs font-medium text-slate-600 tabular-nums"
        >
          {selectedCount} of {totalCount} {totalCount === 1 ? 'rule' : 'rules'} selected
        </span>
        <div className="flex items-center gap-2">
          <OutlinedButton
            onClick={onClose}
            className="rounded-lg px-3.5 py-2 text-xs font-semibold"
          >
            Cancel
          </OutlinedButton>
          <ActionButton
            disabled={!canApply}
            onClick={handleApply}
            data-testid="recommended-rules-apply-btn"
            className="rounded-lg px-4 py-2 text-xs font-semibold tabular-nums"
          >
            Apply {selectedCount} {selectedCount === 1 ? 'Rule' : 'Rules'} to Draft
          </ActionButton>
        </div>
      </div>
    </ModalDialog>
  );
}
